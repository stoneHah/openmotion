import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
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

interface ClaudeParserState {
  cliSessionId?: string;
  streamedText: string;
  streamedThinking: string;
  sawDeltaText: boolean;
  emittedToolCalls: Set<string>;
  toolNameById: Map<string, string>;
  sawResult: boolean;
  resultError?: string;
  fallbackResultText?: string;
}

export interface ClaudeStreamParser {
  feedLine(line: string): void;
  getState(): Readonly<ClaudeParserState>;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

export function createClaudeStreamParser(
  runId: string,
  emit: (event: AgentStreamEvent) => void,
): ClaudeStreamParser {
  const state: ClaudeParserState = {
    streamedText: '',
    streamedThinking: '',
    sawDeltaText: false,
    emittedToolCalls: new Set(),
    toolNameById: new Map(),
    sawResult: false,
  };

  function emitText(delta: string, fromStreamEvent: boolean) {
    if (!delta) return;
    if (fromStreamEvent) state.sawDeltaText = true;
    state.streamedText += delta;
    emit({ type: 'text_delta', runId, delta });
  }

  function emitThinking(delta: string) {
    if (!delta) return;
    state.streamedThinking += delta;
    emit({ type: 'thinking_delta', runId, delta });
  }

  function emitToolCall(callId: string, rawName: string, input?: unknown) {
    const name = normalizeToolName(rawName);
    state.toolNameById.set(callId, name);
    const preview = truncatePreview(input);
    const nonEmptyPreview = preview && preview !== '{}' ? preview : undefined;
    if (state.emittedToolCalls.has(callId)) {
      if (nonEmptyPreview) {
        emit({
          type: 'tool_call',
          runId,
          callId,
          name,
          inputPreview: nonEmptyPreview,
        });
      }
      return;
    }
    state.emittedToolCalls.add(callId);
    emit({
      type: 'tool_call',
      runId,
      callId,
      name,
      inputPreview: nonEmptyPreview,
    });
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

    if (typeof payload.session_id === 'string' && payload.session_id.trim()) {
      state.cliSessionId = payload.session_id.trim();
    }

    const type = payload.type;

    if (type === 'stream_event' && payload.event && typeof payload.event === 'object') {
      const ev = payload.event as Record<string, unknown>;
      if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
        const delta = ev.delta as Record<string, unknown>;
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          emitText(delta.text, true);
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          emitThinking(delta.thinking);
        }
      } else if (ev.type === 'content_block_start' && ev.content_block && typeof ev.content_block === 'object') {
        const block = ev.content_block as Record<string, unknown>;
        if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          emitToolCall(block.id, block.name, block.input);
        }
      }
      return;
    }

    if (type === 'assistant' && payload.message && typeof payload.message === 'object') {
      const message = payload.message as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          emitToolCall(block.id, block.name, block.input);
        } else if (block.type === 'text' && typeof block.text === 'string' && !state.sawDeltaText) {
          emitText(block.text, false);
        }
      }
      return;
    }

    if (type === 'user' && payload.message && typeof payload.message === 'object') {
      const message = payload.message as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const callId = block.tool_use_id;
          const name = state.toolNameById.get(callId) ?? 'tool';
          const ok = block.is_error !== true;
          const summary = truncatePreview(extractTextFromContent(block.content));
          emit({
            type: 'tool_result',
            runId,
            callId,
            name,
            ok,
            summary,
          });
        }
      }
      return;
    }

    if (type === 'result') {
      state.sawResult = true;
      if (payload.is_error === true || (typeof payload.subtype === 'string' && payload.subtype.startsWith('error'))) {
        const errors = Array.isArray(payload.errors) ? payload.errors.map(String).join('; ') : '';
        state.resultError =
          errors ||
          (typeof payload.result === 'string' && payload.result.trim()) ||
          'Claude Code reported an error.';
      } else if (typeof payload.result === 'string' && payload.result.trim()) {
        state.fallbackResultText = payload.result;
      }
    }
  }

  return {
    feedLine,
    getState: () => state,
  };
}

const CLAUDE_BUILTIN_MODELS: readonly LocalAgentModelOption[] = [
  { id: 'sonnet', label: 'Sonnet', description: 'Balanced speed & quality' },
  { id: 'opus', label: 'Opus', description: 'Deepest reasoning & creative quality' },
  { id: 'haiku', label: 'Haiku', description: 'Fastest lightweight edits' },
  { id: 'sonnet[1m]', label: 'Sonnet (1M)', description: 'Extended 1M context window' },
  { id: 'opus[1m]', label: 'Opus (1M)', description: 'Extended 1M context window' },
];

async function readClaudeConfiguredModel(): Promise<string | undefined> {
  try {
    const raw = await readFile(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw) as { model?: unknown };
    if (typeof parsed.model === 'string' && parsed.model.trim()) {
      return parsed.model.trim();
    }
  } catch {
    // ignore missing or unreadable settings.json
  }
  return undefined;
}

export class ClaudeCliAdapter implements LocalAgentAdapter {
  readonly id = 'claude' as const;
  readonly label = 'Claude Code';
  readonly bin = 'claude';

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
    const defaultModel = await readClaudeConfiguredModel();
    const models: LocalAgentModelOption[] =
      defaultModel && !CLAUDE_BUILTIN_MODELS.some((m) => m.id === defaultModel)
        ? [{ id: defaultModel, label: defaultModel, description: 'Configured in Claude settings' }, ...CLAUDE_BUILTIN_MODELS]
        : [...CLAUDE_BUILTIN_MODELS];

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
      throw new Error('Claude Code CLI (`claude`) was not found on PATH.');
    }

    return runClaudeCompatibleTurn(input, { command: binPath, provider: this.id, label: this.label });
  }
}

/** Execute the shared stream-json protocol without changing either Agent's account settings. */
export async function runClaudeCompatibleTurn(
  input: LocalAgentAdapterRunInput,
  runtime: {
    readonly command: string;
    readonly provider: string;
    readonly label: string;
    readonly prefixArgs?: readonly string[];
    readonly extraArgs?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly promptAsArgument?: boolean;
    readonly imageTool?: 'Read' | 'ViewImage';
    readonly eagerMcpTools?: boolean;
  },
): Promise<LocalAgentAdapterRunResult> {
  const tempConfigPath = path.join(os.tmpdir(), `openmotion-${runtime.provider}-mcp-${randomUUID()}.json`);
  const mcpConfig = {
    mcpServers: {
      openmotion: {
        type: 'http',
        ...(runtime.eagerMcpTools ? { defer_loading: false } : {}),
        url: input.mcp.mcpUrl,
        headers: {
          Authorization: `Bearer ${input.mcp.bearerToken}`,
        },
      },
    },
  };
  await writeFile(tempConfigPath, JSON.stringify(mcpConfig, null, 2), { encoding: 'utf8', mode: 0o600 });
  await chmod(tempConfigPath, 0o600).catch(() => {});

  const hasImageFiles = Boolean(input.imageFiles?.length);
  const imageTool = runtime.imageTool ?? 'Read';
  const promptPayload = hasImageFiles && input.imageFiles
    ? `${input.prompt}\n\n[Attached image files staged locally for visual inspection — call ${imageTool} on these paths to view the image contents:\n${input.imageFiles
      .map((img) => `- ${img.localPath} (project path: ${img.projectPath})`)
      .join('\n')}]`
    : input.prompt;
  const args: string[] = [
    ...(runtime.prefixArgs ?? []),
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--strict-mcp-config',
    '--mcp-config',
    tempConfigPath,
    '--allowedTools',
    'mcp__openmotion__*',
    'WebSearch',
    'WebFetch',
    ...(hasImageFiles ? [imageTool] : []),
  ];
  args.push(...(runtime.extraArgs ?? []));
  if (hasImageFiles && input.imageFiles) {
    const dirs = Array.from(new Set(input.imageFiles.map((item) => path.dirname(item.localPath))));
    for (const dir of dirs) {
      args.push('--add-dir', dir);
    }
  }
  if (input.cliSessionId) {
    args.push('--resume', input.cliSessionId);
  }
  if (input.model?.trim()) {
    args.push('--model', input.model.trim());
  }
  if (input.effort?.trim()) {
    args.push('--effort', input.effort.trim());
  }
  if (runtime.promptAsArgument) args.push('--', promptPayload);

  const childEnv: NodeJS.ProcessEnv = {
    ...(runtime.env ?? process.env),
    PATH: buildAugmentedPath(),
  };
  // Prevent nested Claude Code session guard if the dev server was launched from Claude Code.
  delete childEnv.CLAUDECODE;
  delete childEnv.CLAUDE_CODE_ENTRYPOINT;

  const parser = createClaudeStreamParser(input.runId, input.onEvent);
  const stderrChunks: string[] = [];

  try {
    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      aborted: boolean;
      timedOut: boolean;
    }>((resolve, reject) => {
      const child = spawn(runtime.command, args, {
        cwd: input.cwd,
        env: childEnv,
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let settled = false;
      let aborted = false;
      let timedOut = false;
      let killTimer: NodeJS.Timeout | null = null;

      const terminate = () => {
        if (settled || aborted) return;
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
      child.stdin.end(runtime.promptAsArgument ? undefined : promptPayload, 'utf8');
    });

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

    if (state.resultError) {
      throw new Error(state.resultError === 'Claude Code reported an error.' ? `${runtime.label} reported an error.` : state.resultError);
    }

    if (result.code !== 0) {
      const stderrText = stderrChunks.join('').trim();
      throw new Error(
        stderrText
          ? `${runtime.label} exited with code ${result.code}: ${stderrText.slice(0, 400)}`
          : `${runtime.label} exited with code ${result.code ?? 'unknown'}.`,
      );
    }

    if (!state.sawResult) {
      throw new Error(`${runtime.label} exited without a completion result. Check its runtime compatibility and authentication.`);
    }

    let finalText = state.streamedText;
    if (!finalText.trim() && state.fallbackResultText) {
      finalText = state.fallbackResultText;
      input.onEvent({ type: 'text_delta', runId: input.runId, delta: finalText });
    }

    if (!finalText.trim() && state.emittedToolCalls.size === 0) {
      throw new Error(`${runtime.label} returned no reply or tool activity. Check its runtime compatibility and authentication.`);
    }

    return {
      text: finalText,
      thinking: state.streamedThinking,
      cliSessionId: state.cliSessionId,
      aborted: false,
    };
  } finally {
    await rm(tempConfigPath, { force: true }).catch(() => {});
  }
}
