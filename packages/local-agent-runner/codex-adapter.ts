import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type {
  AgentStreamEvent,
  LocalAgentModelOption,
  LocalAgentProviderStatus,
} from '../../shared/local-agent-chat.ts';
import {
  buildAugmentedPath,
  normalizeToolName,
  probeCliVersion,
  resolveCliBinary,
  truncatePreview,
  type LocalAgentAdapter,
  type LocalAgentAdapterRunInput,
  type LocalAgentAdapterRunResult,
} from './types.ts';

const execFileAsync = promisify(execFile);

export function parseCodexDebugModels(rawJson: string): LocalAgentModelOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const list =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
      ? ((parsed as { models: unknown[] }).models as Array<Record<string, unknown>>)
      : [];

  const visible = list
    .filter((item) => {
      if (!item || typeof item !== 'object' || typeof item.slug !== 'string' || !item.slug.trim()) return false;
      return item.visibility !== 'hide';
    })
    .sort((a, b) => {
      const pa = typeof a.priority === 'number' ? a.priority : 999;
      const pb = typeof b.priority === 'number' ? b.priority : 999;
      return pa - pb;
    });

  const seen = new Set<string>();
  const models: LocalAgentModelOption[] = [];
  for (const item of visible) {
    const id = String(item.slug).trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const label =
      typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : id;
    const description =
      typeof item.description === 'string' && item.description.trim()
        ? item.description.trim().slice(0, 100)
        : undefined;
    models.push({ id, label, ...(description ? { description } : {}) });
  }
  return models;
}

async function readCodexConfiguredModel(): Promise<string | undefined> {
  try {
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
    const raw = await readFile(path.join(codexHome, 'config.toml'), 'utf8');
    const match = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
    if (match?.[1]?.trim()) return match[1].trim();
  } catch {
    // ignore missing config.toml
  }
  return undefined;
}

async function probeCodexModels(binPath: string): Promise<LocalAgentModelOption[]> {
  try {
    const { stdout } = await execFileAsync(binPath, ['debug', 'models'], {
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, PATH: buildAugmentedPath() },
    });
    return parseCodexDebugModels(stdout);
  } catch {
    return [];
  }
}

interface CodexParserState {
  cliSessionId?: string;
  streamedText: string;
  streamedThinking: string;
  itemTextLengths: Map<string, number>;
  itemThinkingLengths: Map<string, number>;
  emittedToolCalls: Set<string>;
  completedToolCalls: Set<string>;
  turnError?: string;
}

export interface CodexStreamParser {
  feedLine(line: string): void;
  getState(): Readonly<CodexParserState>;
}

function tomlQuote(value: string): string {
  return JSON.stringify(value);
}

export function buildCodexArgs(input: {
  mcpUrl: string;
  cliSessionId?: string;
  model?: string;
  effort?: string;
  imagePaths?: readonly string[];
}): string[] {
  const args: string[] = ['exec'];
  if (input.cliSessionId) {
    args.push('resume');
  }
  args.push(
    '--json',
    '--skip-git-repo-check',
    '-c',
    'sandbox_mode="read-only"',
    '-c',
    'web_search="live"',
    // Preserve user's ~/.codex/config.toml provider/gateway/catalog settings (e.g. custom model_provider)
    // while scoping MCP servers to the ephemeral OpenMotion endpoint and pre-approving its tools
    // so non-interactive `codex exec` (approval_policy=never) can call open-world media/asset tools.
    '-c',
    `mcp_servers={openmotion={url=${tomlQuote(input.mcpUrl)},bearer_token_env_var="OPENMOTION_TURN_TOKEN",default_tools_approval_mode="approve"}}`,
  );
  if (input.model?.trim()) {
    args.push('-m', input.model.trim());
  }
  if (input.effort?.trim()) {
    args.push('-c', `model_reasoning_effort=${tomlQuote(input.effort.trim())}`);
  }
  if (input.imagePaths?.length) {
    for (const imagePath of input.imagePaths) {
      const trimmed = imagePath.trim();
      if (trimmed) args.push('-i', trimmed);
    }
  }
  if (input.cliSessionId) {
    args.push(input.cliSessionId);
  }
  args.push('-');
  return args;
}

export function createCodexStreamParser(
  runId: string,
  emit: (event: AgentStreamEvent) => void,
): CodexStreamParser {
  const state: CodexParserState = {
    streamedText: '',
    streamedThinking: '',
    itemTextLengths: new Map(),
    itemThinkingLengths: new Map(),
    emittedToolCalls: new Set(),
    completedToolCalls: new Set(),
  };

  function emitIncrementalText(itemId: string, fullText: string) {
    const prevLen = state.itemTextLengths.get(itemId) ?? 0;
    if (fullText.length <= prevLen) return;
    let delta = fullText.slice(prevLen);
    if (prevLen === 0 && state.streamedText.length > 0 && !state.streamedText.endsWith('\n')) {
      delta = `\n\n${delta}`;
    }
    state.itemTextLengths.set(itemId, fullText.length);
    state.streamedText += delta;
    emit({ type: 'text_delta', runId, delta });
  }

  function emitIncrementalThinking(itemId: string, fullText: string) {
    const prevLen = state.itemThinkingLengths.get(itemId) ?? 0;
    if (fullText.length <= prevLen) return;
    const delta = fullText.slice(prevLen);
    state.itemThinkingLengths.set(itemId, fullText.length);
    state.streamedThinking += delta;
    emit({ type: 'thinking_delta', runId, delta });
  }

  function feedLine(rawLine: string) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = payload.type;

    if (type === 'thread.started' && typeof payload.thread_id === 'string' && payload.thread_id.trim()) {
      state.cliSessionId = payload.thread_id.trim();
      return;
    }

    if (type === 'error' && typeof payload.message === 'string') {
      state.turnError = payload.message;
      return;
    }

    if (type === 'turn.failed') {
      const errObj = payload.error as Record<string, unknown> | undefined;
      state.turnError =
        (errObj && typeof errObj.message === 'string' && errObj.message) ||
        (typeof payload.message === 'string' && payload.message) ||
        'Codex turn failed.';
      return;
    }

    if (
      (type === 'item.started' || type === 'item.updated' || type === 'item.completed') &&
      payload.item &&
      typeof payload.item === 'object'
    ) {
      const item = payload.item as Record<string, unknown>;
      const itemId = typeof item.id === 'string' ? item.id : `item_${state.itemTextLengths.size + 1}`;
      const itemType = item.type;

      if (itemType === 'agent_message' && typeof item.text === 'string') {
        emitIncrementalText(itemId, item.text);
        return;
      }

      if (itemType === 'reasoning' && typeof item.text === 'string') {
        emitIncrementalThinking(itemId, item.text);
        return;
      }

      if (itemType === 'web_search') {
        const action =
          item.action && typeof item.action === 'object'
            ? (item.action as Record<string, unknown>)
            : undefined;
        const query =
          typeof item.query === 'string' && item.query.trim()
            ? item.query.trim()
            : typeof action?.query === 'string' && action.query.trim()
              ? action.query.trim()
              : undefined;
        const url =
          typeof action?.url === 'string' && action.url.trim() ? action.url.trim() : undefined;
        const name = action?.type === 'open_page' ? 'WebFetch' : 'WebSearch';
        const inputPayload = query ? { query } : url ? { url } : action;
        if (!state.emittedToolCalls.has(itemId)) {
          state.emittedToolCalls.add(itemId);
          emit({
            type: 'tool_call',
            runId,
            callId: itemId,
            name,
            inputPreview: truncatePreview(inputPayload),
          });
        }
        if (type === 'item.completed' && !state.completedToolCalls.has(itemId)) {
          state.completedToolCalls.add(itemId);
          const ok = item.status !== 'failed' && !item.error;
          emit({
            type: 'tool_result',
            runId,
            callId: itemId,
            name,
            ok,
            summary: ok
              ? truncatePreview(query ?? url ?? 'Completed')
              : truncatePreview(item.error ?? 'Web search failed'),
          });
        }
        return;
      }

      if (itemType === 'mcp_tool_call') {
        const rawTool = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : 'mcp_tool';
        const name = normalizeToolName(rawTool);
        if (!state.emittedToolCalls.has(itemId)) {
          state.emittedToolCalls.add(itemId);
          emit({
            type: 'tool_call',
            runId,
            callId: itemId,
            name,
            inputPreview: truncatePreview(item.arguments ?? item.input),
          });
        }
        if (type === 'item.completed' && !state.completedToolCalls.has(itemId)) {
          state.completedToolCalls.add(itemId);
          const ok = item.status !== 'failed' && !item.error;
          const summary = ok
            ? truncatePreview(item.result)
            : truncatePreview(item.error ?? 'Tool call failed');
          emit({
            type: 'tool_result',
            runId,
            callId: itemId,
            name,
            ok,
            summary,
          });
        }
      }
    }
  }

  return {
    feedLine,
    getState: () => state,
  };
}

export class CodexCliAdapter implements LocalAgentAdapter {
  readonly id = 'codex' as const;
  readonly label = 'Codex CLI';
  readonly bin = 'codex';

  async detect(): Promise<LocalAgentProviderStatus> {
    const resolvedPath = await resolveCliBinary(this.bin);
    if (!resolvedPath) {
      return {
        id: this.id,
        label: this.label,
        bin: this.bin,
        installed: false,
        models: [],
      };
    }
    const [defaultModel, discovered] = await Promise.all([
      readCodexConfiguredModel(),
      probeCodexModels(resolvedPath),
    ]);
    const models: LocalAgentModelOption[] =
      defaultModel && !discovered.some((m) => m.id === defaultModel)
        ? [{ id: defaultModel, label: defaultModel, description: 'Configured in Codex config.toml' }, ...discovered]
        : discovered;

    try {
      const version = await probeCliVersion(resolvedPath);
      return {
        id: this.id,
        label: this.label,
        bin: this.bin,
        installed: true,
        resolvedPath,
        version,
        ...(defaultModel ? { defaultModel } : {}),
        models,
      };
    } catch (error) {
      return {
        id: this.id,
        label: this.label,
        bin: this.bin,
        installed: true,
        resolvedPath,
        ...(defaultModel ? { defaultModel } : {}),
        models,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async runTurn(input: LocalAgentAdapterRunInput): Promise<LocalAgentAdapterRunResult> {
    const binPath = await resolveCliBinary(this.bin);
    if (!binPath) {
      throw new Error('Codex CLI (`codex`) was not found on PATH.');
    }

    const args = buildCodexArgs({
      mcpUrl: input.mcp.mcpUrl,
      cliSessionId: input.cliSessionId,
      model: input.model,
      effort: input.effort,
      imagePaths: input.imageFiles?.map((item) => item.localPath),
    });

    const parser = createCodexStreamParser(input.runId, input.onEvent);
    const stderrChunks: string[] = [];

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      aborted: boolean;
      timedOut: boolean;
    }>((resolve, reject) => {
      const child = spawn(binPath, args, {
        cwd: input.cwd,
        env: {
          ...process.env,
          PATH: buildAugmentedPath(),
          OPENMOTION_TURN_TOKEN: input.mcp.bearerToken,
        },
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let settled = false;
      let aborted = false;
      let timedOut = false;
      let killTimer: NodeJS.Timeout | null = null;

      const terminate = () => {
        if (settled) return;
        aborted = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 3000);
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, input.timeoutMs);

        const onAbort = () => terminate();
        if (input.signal.aborted) {
          terminate();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }

        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          parser.feedLine(line);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          if (stderrChunks.length < 20) {
            stderrChunks.push(chunk.toString('utf8'));
          }
        });

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          if (killTimer) clearTimeout(killTimer);
          input.signal.removeEventListener('abort', onAbort);
          rl.close();
          reject(err);
        });

        child.on('close', (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          if (killTimer) clearTimeout(killTimer);
          input.signal.removeEventListener('abort', onAbort);
          rl.close();
          resolve({ code, signal, aborted, timedOut });
        });

        child.stdin.on('error', () => {
          // ignore broken pipe if process exited early
        });
        child.stdin.end(input.prompt, 'utf8');
      },
    );

    const state = parser.getState();
    if (result.timedOut) {
      return {
        text: state.streamedText,
        thinking: state.streamedThinking,
        cliSessionId: state.cliSessionId,
        aborted: false,
        timedOut: true,
      };
    }

    if (result.aborted) {
      return {
        text: state.streamedText,
        thinking: state.streamedThinking,
        cliSessionId: state.cliSessionId,
        aborted: true,
      };
    }

    if (state.turnError) {
      throw new Error(state.turnError);
    }

    if (result.code !== 0) {
      const stderrText = stderrChunks.join('').trim();
      throw new Error(
        stderrText
          ? `Codex CLI exited with code ${result.code}: ${stderrText.slice(0, 400)}`
          : `Codex CLI exited with code ${result.code ?? 'unknown'}.`,
      );
    }

    return {
      text: state.streamedText,
      thinking: state.streamedThinking,
      cliSessionId: state.cliSessionId,
      aborted: false,
    };
  }
}
