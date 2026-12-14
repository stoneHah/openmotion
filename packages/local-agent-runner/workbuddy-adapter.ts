import { execFile } from 'node:child_process';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LocalAgentModelOption, LocalAgentProviderStatus } from '../../shared/local-agent-chat.ts';
import { runClaudeCompatibleTurn } from './claude-adapter.ts';
import type { LocalAgentAdapter, LocalAgentAdapterRunInput, LocalAgentAdapterRunResult } from './types.ts';
import { getWorkBuddyCredentials, readWorkBuddyCredentials, workBuddyAuthFile, workBuddyAuthorizationStatus } from './workbuddy-auth.ts';

interface WorkBuddyRuntime {
  readonly launcher: string;
  readonly version?: string;
  readonly configPath?: string;
  readonly defaultModel?: string;
  readonly models: readonly LocalAgentModelOption[];
  readonly env: NodeJS.ProcessEnv;
  readonly usingCustomLocation: boolean;
}

/** WorkBuddy publishes model metadata for its bundled engine. */
async function readProductConfig(configDir: string) {
  const cacheDir = path.join(configDir, 'cache');
  const names = await readdir(cacheDir).catch(() => [] as string[]);
  const candidates = await Promise.all(names
    .filter((name) => /^acc-product-config-v3-\d+-[\w-]+\.json$/.test(name))
    .map(async (name) => {
      const file = path.join(cacheDir, name);
      return { file, modified: (await stat(file).catch(() => null))?.mtimeMs ?? 0 };
    }));
  for (const { file } of candidates.sort((a, b) => b.modified - a.modified)) {
    try {
      const config = JSON.parse(await readFile(file, 'utf8'));
      if (config?.productName !== 'WorkBuddy' || !Array.isArray(config.models)) continue;
      const allowedModels = config.agents?.find((agent: { name?: string }) => agent.name === 'cli')?.models;
      const models: LocalAgentModelOption[] = [];
      const seen = new Set<string>();
      for (const model of config.models) {
        if (!model || typeof model.id !== 'string' || !model.id.trim() || model.disabled === true || model.supportsToolCall !== true) continue;
        const id = model.id.trim();
        if (Array.isArray(allowedModels) && !allowedModels.includes(id)) continue;
        if (seen.has(id)) continue;
        seen.add(id);
        models.push({ id, label: typeof model.name === 'string' && model.name.trim() ? model.name.trim() : id });
      }
      return { configPath: file, models };
    } catch {
      // A concurrent WorkBuddy config refresh may replace or remove the cache entry.
    }
  }
  return { configPath: undefined, models: [] as LocalAgentModelOption[] };
}

export function workBuddyWindowsLauncher(displayIcon: string): string | undefined {
  const executable = displayIcon.trim().replace(/,\s*-?\d+$/, '').replace(/^"(.+)"$/, '$1');
  if (!/^[a-z]:\\/i.test(executable) || path.win32.basename(executable).toLowerCase() !== 'workbuddy.exe') return;
  return path.win32.join(path.win32.dirname(executable), 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
}

export function workBuddyLauncherCandidatesFromLocation(
  location: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const clean = location.trim();
  if (!clean || /[\r\n\0]/.test(clean)) return [];
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(clean)) return [];
  } else if (!pathApi.isAbsolute(clean)) {
    return [];
  }
  const normalized = pathApi.normalize(clean).replace(/[\\/]+$/, '') || clean;
  const base = pathApi.basename(normalized).toLowerCase();
  const parent = pathApi.dirname(normalized);
  const parentBase = pathApi.basename(parent).toLowerCase();
  const candidates: string[] = [];

  if (base === 'codebuddy' && parentBase === 'bin') {
    candidates.push(normalized);
  }
  if (platform === 'darwin') {
    if (base.endsWith('.app')) {
      candidates.push(pathApi.join(normalized, 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'));
    }
    if (parentBase === 'macos' && pathApi.basename(pathApi.dirname(parent)).toLowerCase() === 'contents') {
      candidates.push(pathApi.join(pathApi.dirname(parent), 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'));
    }
    candidates.push(
      pathApi.join(normalized, 'WorkBuddy.app', 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'bin', 'codebuddy'),
    );
  } else {
    if (platform === 'win32' && base === 'workbuddy.exe') {
      candidates.push(pathApi.join(parent, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'));
    }
    candidates.push(
      pathApi.join(normalized, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'cli', 'bin', 'codebuddy'),
      pathApi.join(normalized, 'bin', 'codebuddy'),
    );
  }
  return [...new Set(candidates)];
}

export async function validateWorkBuddyLocation(
  location: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  for (const candidate of workBuddyLauncherCandidatesFromLocation(location, platform)) {
    const cliDir = path.dirname(path.dirname(candidate));
    try {
      const launcherStat = await stat(candidate);
      if (!launcherStat.isFile()) continue;
      const bundleStat = await stat(path.join(cliDir, 'dist', 'codebuddy-lite-wb.mjs'));
      if (!bundleStat.isFile()) continue;
      JSON.parse(await readFile(path.join(cliDir, 'package.json'), 'utf8'));
      return candidate;
    } catch {
      // Try next candidate layout.
    }
  }
  return null;
}

async function windowsLaunchers(env: NodeJS.ProcessEnv): Promise<string[]> {
  const registry = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const key = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\BFD312E9-1019-4F57-9F44-F86246833B50';
  const registered = await Promise.all(['HKCU', 'HKLM'].map(async hive => {
    try {
      const { stdout } = await promisify(execFile)(registry, ['query', `${hive}\\${key}`, '/v', 'DisplayIcon'], {
        windowsHide: true, timeout: 2000,
      });
      return workBuddyWindowsLauncher(stdout.match(/DisplayIcon\s+REG_SZ\s+(.+)/i)?.[1] ?? '');
    } catch {
      return undefined;
    }
  }));
  const defaults = [
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'),
    env.ProgramFiles,
  ].map(root => root && workBuddyWindowsLauncher(path.join(root, 'WorkBuddy', 'WorkBuddy.exe')));
  return [...new Set([...registered, ...defaults].filter((item): item is string => Boolean(item)))];
}

async function resolveRuntime(
  env: NodeJS.ProcessEnv,
  customCliPath?: string,
): Promise<WorkBuddyRuntime | null> {
  let candidates: Array<{ readonly launcher: string; readonly usingCustomLocation: boolean }>;
  if (env.WORKBUDDY_CLI_PATH?.trim()) {
    candidates = [{ launcher: env.WORKBUDDY_CLI_PATH.trim(), usingCustomLocation: false }];
  } else {
    const customCandidates = customCliPath?.trim()
      ? workBuddyLauncherCandidatesFromLocation(customCliPath)
      : [];
    const autoCandidates = process.platform === 'darwin'
      ? ['/Applications/WorkBuddy.app', path.join(os.homedir(), 'Applications/WorkBuddy.app')]
        .map((app) => path.join(app, 'Contents/Resources/app.asar.unpacked/cli/bin/codebuddy'))
      : process.platform === 'win32'
        ? await windowsLaunchers(env)
        : [];
    const seen = new Set<string>();
    candidates = [];
    for (const launcher of customCandidates) {
      if (seen.has(launcher)) continue;
      seen.add(launcher);
      candidates.push({ launcher, usingCustomLocation: true });
    }
    for (const launcher of autoCandidates) {
      if (seen.has(launcher)) continue;
      seen.add(launcher);
      candidates.push({ launcher, usingCustomLocation: false });
    }
  }
  for (const { launcher, usingCustomLocation } of candidates) {
    if (!path.isAbsolute(launcher)) continue;
    const cliDir = path.dirname(path.dirname(launcher));
    try {
      await access(launcher);
      await access(path.join(cliDir, 'dist/codebuddy-lite-wb.mjs'));
      const pkg = JSON.parse(await readFile(path.join(cliDir, 'package.json'), 'utf8'));
      const configDir = env.WORKBUDDY_CONFIG_DIR?.trim() || path.join(os.homedir(), '.workbuddy');
      const product = await readProductConfig(configDir);
      let defaultModel: string | undefined;
      try {
        const settings = JSON.parse(await readFile(path.join(configDir, 'settings.json'), 'utf8'));
        if (typeof settings?.model === 'string' && settings.model.trim()) defaultModel = settings.model.trim();
      } catch {
        // The bundled engine can use its product default without user settings.
      }
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
        WORKBUDDY_CONFIG_DIR: configDir,
        CODEBUDDY_CONFIG_DIR: configDir,
        WORKBUDDY_RESOURCES_PATH: path.resolve(cliDir, '../..'),
        ACC_PRODUCT_CONFIG_PATH: product.configPath,
        CODEBUDDY_DISABLE_PLUGIN_INSTALLS: '1',
        CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT: '0',
      };
      // A backend launched from another Agent must not override the WorkBuddy identity.
      for (const key of ['ACC_PRODUCT_CONFIG_V2', 'ACC_PRODUCT_CONFIG_V3', 'CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN', 'ACC_USER_ID', 'ACC_USER_NICKNAME', 'CODEBUDDY_CUSTOM_HEADERS']) {
        delete childEnv[key];
      }
      return {
        launcher,
        version: typeof pkg.version === 'string' ? pkg.version : undefined,
        ...product,
        defaultModel,
        env: childEnv,
        usingCustomLocation,
      };
    } catch {
      // Continue to the next candidate if this installation is unavailable.
    }
  }
  return null;
}

export class WorkBuddyCliAdapter implements LocalAgentAdapter {
  readonly id = 'workbuddy' as const;
  readonly label = 'WorkBuddy';
  readonly bin = 'workbuddy';
  private readonly env: NodeJS.ProcessEnv;
  private readonly getCustomCliPath?: () => string | undefined;

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    options?: { readonly getCustomCliPath?: () => string | undefined },
  ) {
    this.env = env;
    this.getCustomCliPath = options?.getCustomCliPath;
  }

  async detect(): Promise<LocalAgentProviderStatus> {
    const runtime = await resolveRuntime(this.env, this.getCustomCliPath?.());
    const credentials = runtime ? await readWorkBuddyCredentials(workBuddyAuthFile(this.env)) : null;
    return {
      id: this.id,
      label: this.label,
      bin: this.bin,
      installed: runtime !== null,
      ...(runtime ? { resolvedPath: runtime.launcher, version: runtime.version } : {}),
      ...(runtime?.defaultModel ? { defaultModel: runtime.defaultModel } : {}),
      models: runtime?.models ?? [],
      authorization: workBuddyAuthorizationStatus(credentials),
      setupRequired: Boolean(runtime && !runtime.configPath),
      ...(runtime?.usingCustomLocation ? { customLocation: true } : {}),
      ...(runtime && !runtime.configPath
        ? { error: 'Open WorkBuddy to generate its runtime configuration, then refresh its models.' }
        : runtime && !credentials
          ? { error: 'Connect WorkBuddy in Settings → General before starting a conversation.' }
          : {}),
    };
  }

  async runTurn(input: LocalAgentAdapterRunInput): Promise<LocalAgentAdapterRunResult> {
    const runtime = await resolveRuntime(this.env, this.getCustomCliPath?.());
    if (!runtime) throw new Error('WorkBuddy was not found. Install WorkBuddy or set WORKBUDDY_CLI_PATH to its bundled cli/bin/codebuddy launcher.');
    if (!runtime.configPath) throw new Error('WorkBuddy runtime configuration is unavailable. Open WorkBuddy, then refresh its models.');
    const credentials = await getWorkBuddyCredentials(workBuddyAuthFile(this.env));
    runtime.env.CODEBUDDY_AUTH_TOKEN = credentials.access;
    runtime.env.ACC_USER_ID = credentials.uid;
    runtime.env.CODEBUDDY_CUSTOM_HEADERS = [
      `X-Domain: ${credentials.domain}`,
      ...(credentials.enterpriseId ? [`X-Enterprise-Id: ${credentials.enterpriseId}`, `X-Tenant-Id: ${credentials.enterpriseId}`] : []),
    ].join('\n');
    try {
      return await runClaudeCompatibleTurn({ ...input, model: input.model?.trim() || runtime.defaultModel }, {
        command: process.execPath,
        prefixArgs: [runtime.launcher],
        provider: this.id,
        label: this.label,
        env: runtime.env,
        promptAsArgument: true,
        imageTool: 'ViewImage',
        eagerMcpTools: true,
        extraArgs: [
          '--tools', ['WebSearch', 'WebFetch', ...(input.imageFiles?.length ? ['ViewImage'] : [])].join(','),
          '--permission-mode', 'dontAsk',
          '--setting-sources', 'none',
          '--no-plugin-management',
        ],
      });
    } catch (error) {
      if (error instanceof Error && /Authentication required|sign in|\/login/i.test(error.message)) {
        throw new Error('WorkBuddy could not use its authorization. Connect WorkBuddy again in Settings → General.');
      }
      throw error;
    }
  }
}
