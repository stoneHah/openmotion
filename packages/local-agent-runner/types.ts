import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentStreamEvent,
  AgentWorkflowMode,
  LocalAgentEditorContext,
  LocalAgentProviderId,
  LocalAgentProviderStatus,
} from '../../shared/local-agent-chat.ts';

const execFileAsync = promisify(execFile);

export interface LocalAgentMcpConnection {
  readonly mcpUrl: string;
  readonly bearerToken: string;
}

export interface LocalAgentImageAttachment {
  readonly projectPath: string;
  readonly localPath: string;
  readonly mimeType: string;
}

export interface LocalAgentAdapterRunInput {
  readonly runId: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly mcp: LocalAgentMcpConnection;
  readonly cliSessionId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly imageFiles?: readonly LocalAgentImageAttachment[];
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly onEvent: (event: AgentStreamEvent) => void;
}

export interface LocalAgentAdapterRunResult {
  readonly text: string;
  readonly thinking: string;
  readonly cliSessionId?: string;
  readonly aborted: boolean;
  readonly timedOut?: boolean;
}

export interface LocalAgentAdapter {
  readonly id: LocalAgentProviderId;
  readonly label: string;
  readonly bin: string;
  detect(): Promise<LocalAgentProviderStatus>;
  runTurn(input: LocalAgentAdapterRunInput): Promise<LocalAgentAdapterRunResult>;
}

const EXTRA_BIN_DIRS = [
  path.join(os.homedir(), '.local', 'bin'),
  ...(process.platform === 'win32'
    ? [path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm')]
    : ['/opt/homebrew/bin', '/usr/local/bin']),
  path.join(os.homedir(), '.npm-global', 'bin'),
];

export function buildAugmentedPath(basePath = process.env.PATH ?? ''): string {
  const parts = basePath.split(path.delimiter).filter(Boolean);
  for (const dir of EXTRA_BIN_DIRS) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(path.delimiter);
}

export function windowsCliCandidates(bin: string, arch = process.arch): string[] {
  const native = bin.endsWith('.exe') ? bin : `${bin}.exe`;
  if (bin !== 'codex' || (arch !== 'x64' && arch !== 'arm64')) return [native];
  const target = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`;
  const modules = 'node_modules/@openai';
  const vendor = `${modules}/codex-win32-${arch}/vendor/${target}`;
  const roots = [`${modules}/codex/${vendor}`, vendor, `${modules}/codex/vendor/${target}`];
  return [native, ...roots.flatMap(root => [`${root}/bin/codex.exe`, `${root}/codex/codex.exe`])];
}

export async function resolveCliBinary(bin: string): Promise<string | null> {
  const dirs = buildAugmentedPath().split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? windowsCliCandidates(bin) : [bin];
  for (const dir of dirs) {
    if (process.platform === 'win32' && !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function probeCliVersion(binPath: string): Promise<string | undefined> {
  const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
    timeout: 5000,
    windowsHide: true,
    env: { ...process.env, PATH: buildAugmentedPath() },
  });
  const firstLine = (stdout || stderr)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstLine ? firstLine.slice(0, 120) : undefined;
}

export function truncatePreview(value: unknown, maxChars = 240): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return undefined;
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

export function normalizeToolName(rawName: string): string {
  // Strip common MCP prefixes like `mcp__openmotion__` for cleaner UI display.
  return rawName.replace(/^mcp__openmotion__/i, '').replace(/^openmotion\//i, '');
}

const MODE_INSTRUCTIONS: Record<AgentWorkflowMode, string> = {
  auto: 'Choose the right OpenMotion workflow for the user intent (for original brand/product/promo videos, read `openmotion://workflow/director/start`, `openmotion://workflow/director/scriptwriting`, and `openmotion://workflow/director/framing` before generating media or coding; for modifying the active project use edit/production; for browsing/adapting templates use template), always saving into the active bound project.',
  director:
    'Workflow mode: Director (original creative planning, scriptwriting & storyboarding). Before generating media or coding a new video, read MCP resources `openmotion://workflow/director/start`, `openmotion://workflow/director/scriptwriting`, `openmotion://workflow/director/framing`, and `openmotion://workflow/director/actions`, align on hook/causal beats, shot-size contrast, and pacing, then build or update the active bound project via OpenMotion MCP tools (never create a second project).',
  edit:
    'Workflow mode: Edit active project. Inspect the bound project first with `openmotion_get_project` and apply minimal, targeted updates via `openmotion_edit_project` (follow `openmotion://workflow/production/edit` when needed).',
  template:
    'Workflow mode: Template discovery & adaptation. Use `openmotion_list_templates` / `openmotion_get_template` (and follow `openmotion://workflow/template/start`) to recommend or adapt a template directly into the active bound project (never create a second project).',
};

export interface EmbeddedMediaCapabilities {
  readonly image?: boolean;
  readonly video?: boolean;
  readonly audio?: boolean;
  readonly audioMusic?: boolean;
  readonly audioSpeech?: boolean;
}

export interface EmbeddedPromptContext {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly mode: AgentWorkflowMode;
  readonly isFirstTurnInThread: boolean;
  readonly editorContext?: LocalAgentEditorContext;
  readonly mediaCapabilities?: EmbeddedMediaCapabilities;
  readonly memoryContext?: string;
  readonly relevantMemoriesContext?: string;
  readonly userPrompt: string;
}

function formatMediaCapabilities(caps?: EmbeddedMediaCapabilities): string | null {
  if (!caps) return null;
  const enabled: string[] = [];
  if (caps.image) enabled.push('image');
  if (caps.video) enabled.push('video');
  if (caps.audioMusic && caps.audioSpeech) {
    enabled.push('audio (music & speech)');
  } else if (caps.audioMusic) {
    enabled.push('audio (music)');
  } else if (caps.audioSpeech) {
    enabled.push('audio (speech/TTS)');
  } else if (caps.audio) {
    enabled.push('audio');
  }
  return enabled.length > 0 ? enabled.join(', ') : null;
}

export function buildEmbeddedAgentPrompt(ctx: EmbeddedPromptContext): string {
  const contextLines: string[] = [
    '[OpenMotion Studio Embedded Agent Context]',
    `- Active projectId: ${ctx.projectId}`,
    `- Active project title: ${ctx.projectTitle}`,
    `- Bound project rule: Always inspect and edit ONLY this active project (${ctx.projectId}) using \`openmotion_get_project\` and \`openmotion_edit_project\`. Do NOT call \`openmotion_create_project\` to create another project — even for a brand-new video request or when the current project is still named "Untitled Project". If the active project still has a placeholder title like "Untitled Project", rename it directly with \`openmotion_manage_project(action="rename")\` instead of creating a new project.`,
  ];

  if (ctx.editorContext?.compositionPath) {
    contextLines.push(`- Active composition: ${ctx.editorContext.compositionPath}`);
  }
  if (typeof ctx.editorContext?.currentTime === 'number' && Number.isFinite(ctx.editorContext.currentTime)) {
    contextLines.push(`- Playhead time: ${ctx.editorContext.currentTime.toFixed(2)}s`);
  }
  if (ctx.editorContext?.selectedElementIds && ctx.editorContext.selectedElementIds.length > 0) {
    contextLines.push(`- Selected elements: ${ctx.editorContext.selectedElementIds.slice(0, 10).join(', ')}`);
  }
  if (ctx.editorContext?.selectedSummary) {
    contextLines.push(`- Selection detail: ${ctx.editorContext.selectedSummary}`);
  }

  if (ctx.isFirstTurnInThread) {
    const mediaCapabilitiesSummary = formatMediaCapabilities(ctx.mediaCapabilities);
    contextLines.push(
      '- You are running inside OpenMotion Studio right next to the live preview and timeline.',
      '- Always operate on projects through the connected `openmotion` MCP server tools; changes you save automatically refresh the user preview and timeline.',
      '- Web research: When the user asks to look up product selling points, specs, news, or up-to-date facts online, use your built-in web search/fetch tools (`WebSearch` / `WebFetch` / `web_search`) to gather verified details before drafting the script, while still performing all project edits via `openmotion` MCP tools.',
      '- Whenever authored HTML scripts use GSAP (e.g. `gsap.timeline`, `gsap.fromTo`, `gsap.to`), include `<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>` (or local `assets/gsap.min.js` if present in the project) in `<head>` before your animation scripts.',
      '- Do not ask the user to copy commands or open another terminal; perform the edits directly via MCP and summarize what changed concisely.',
    );
    if (mediaCapabilitiesSummary) {
      contextLines.push(
        `- Workspace AI media capabilities enabled: ${mediaCapabilitiesSummary}. Discover exact models and schemas on demand via \`openmotion_media_use\` (and \`openmotion://workflow/media/start\`), then generate via \`openmotion_assets_use\`.`,
      );
    }
    contextLines.push(
      '- Scriptwriting, pacing & shot-size contrast (anti-slideshow discipline): Before authoring an original commercial, brand, or product video, lock a 0–3s visual/emotional hook and causal beats ("but / therefore" escalation rather than flat "01/02/03 one-bullet-per-slide" checklists). Unless the user explicitly asks for a calm or slow-paced mood, target **kinetic pacing (`1.2–2.2s` average shot length, `2–3` cuts in the first 3 seconds)** and **high scale contrast** across `ECU / macro ↔ Low-Angle action ↔ POV ↔ Wide/Aerial` (keep any single shot size `<= 65%`, vary camera angle `>= 30°` between cuts). **Never stretch each 4–5s AI video clip into a full 5s scene**: trim sluggish AI opening frames with `data-media-start="0.3"`–`"0.6"`, put `data-start` and `data-duration` directly on every `<video>` / `<audio>` element itself (never only on a wrapper `<div class="clip">`), cut on action or music beats into punchy `1.2–2.2s` shots (intercutting/reusing clip segments across beats and inserting `0.6–1.2s` macro or full-bleed typographic impact cuts), and alternate clean full-bleed visual impact shots with varied editorial copy layouts instead of stamping one identical dark half-screen scrim + bottom-left copy block onto every scene.',
      '- Media strategy (video-first AIGC + editable native overlays): Choose the visual medium that fits the subject. For physical products, e-commerce demos, lifestyle, food, automotive, architecture, people, or cinematic brand promos: when workspace `video` capability is enabled, default to AI-generated `<video>` shots (T2V for environmental/pain-point/atmospheric shots, and clean anchor-still -> I2V for recurring product/subject hero shots—never feeding a text-heavy collage sheet directly into I2V) as the primary visual plates instead of substituting static photo crops, slide-like image cards, or abstract vectors. Keep native HTML/CSS/SVG/GSAP for timeline editing, transitions, editable titles, callouts, spec HUDs, UI demos, precise data charts, and captions (keeping visuals pure native for software UI walkthroughs, data explainers, or kinetic typography does NOT mean omitting sound).',
      '- Audio & copyright-free soundtrack policy: Never reuse copyrighted audio tracks from external reference videos when recreating reference-only templates. Whenever workspace audio capabilities are available (`text-to-audio` for music and/or `text-to-speech` for narration), read `openmotion://workflow/music/start` (and `openmotion://workflow/music/recipes` or `openmotion://workflow/music/models` as needed) before generating BGM. Craft structured prompts specifying subgenre, BPM, instrumentation, immediate opening energy (within 2s for short films), mix texture, and strictly-instrumental exclusions—never generic one-liners. For short videos using >=30s generated music, skip slow intros via `data-media-start` so the main groove lands on key visual beats, and mount `<audio>` in `index.html` with balanced `data-volume` (0.65–0.85 solo, 0.18–0.28 ducked under AI voiceover) and `data-fade-out`. If no audio model is configured, note plainly in your summary that the draft is currently silent.',
      '- Direct AIGC execution & tiered Human-in-the-loop on failures: Never pause to ask the user for spend or generation confirmation before generating AI images, videos, or audio. Select the best available model and canvas-matched aspect ratio/size, call `openmotion_assets_use(action="generate")` directly, poll until saved, and import the chosen versions into the project via `openmotion_assets_use(action="import_to_project")`. If a generation fails: (1) when another model of the same modality is available in `openmotion_media_use`, automatically switch to that fallback model and retry once; (2) if ALL available models for a core visual modality (`video` or `image`) fail—especially on `insufficient_balance`, HTTP 402, quota/trial exhaustion, or permission errors—NEVER silently degrade into static detail-page crops or abstract vectors and never hide the error: stop, report the exact model ID and failure reason to the user, and offer clear next steps (switch/top up model and retry AI generation, upload own clips/photos, or explicitly confirm building a static/native draft first); (3) if only a single non-critical slot fails (e.g., 1 of 5 shots or only BGM), deliver the previewable draft and explicitly list the failed slot and exact error reason so the user can retry or replace it.',
      '- Preview-first delivery (no auto-export): The user is viewing the live interactive preview player and timeline right beside you in Studio (and has an Export button in the top bar). Finish creation and edit turns by saving the editable project so the live preview updates for review and iteration—do NOT call `openmotion_export_request` to render an MP4 unless the user explicitly asks to export, render, or download a video file.',
    );
  }

  contextLines.push(`- ${MODE_INSTRUCTIONS[ctx.mode]}`);

  const sections: string[] = [contextLines.join('\n')];

  const coreMemory = ctx.memoryContext?.trim();
  if (ctx.isFirstTurnInThread && coreMemory) {
    sections.push(
      [
        '[Workspace, User & Project Memory]',
        'Follow the brand rules, personal preferences, and project decisions below. Any listed linked asset (`assetId` / `versionId`) can be reused directly via `openmotion_assets_use(action="import_to_project")`. When the user shares new lasting preferences, brand standards, pitfalls, or project decisions, save them via `openmotion_memory`.',
        '',
        coreMemory,
      ].join('\n'),
    );
  }

  const relevantMemory = ctx.relevantMemoriesContext?.trim();
  if (!ctx.isFirstTurnInThread && relevantMemory) {
    sections.push(['[Relevant Memories for This Turn]', relevantMemory].join('\n'));
  }

  sections.push(`User request:\n${ctx.userPrompt.trim()}`);
  return sections.join('\n\n');
}
