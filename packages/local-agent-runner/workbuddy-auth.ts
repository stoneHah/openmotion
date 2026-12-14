import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Protocol reference: @magpie-community/opencode-workbuddy-auth 0.2.60 (MIT).
// https://github.com/magpie-community/plugins/tree/main/packages/workbuddy
const ENDPOINT = 'https://copilot.tencent.com';
const SIGN_IN_MS = 5 * 60_000;
const refreshes = new Map<string, Promise<WorkBuddyCredentials>>();

export interface WorkBuddyCredentials {
  readonly access: string;
  readonly refresh: string;
  readonly expires: number;
  readonly refreshExpiresAt?: number;
  readonly uid: string;
  readonly domain: string;
  readonly enterpriseId?: string;
}

export function workBuddyAuthFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKBUDDY_AUTH_FILE?.trim() || path.join(os.homedir(), '.config/openmotion/workbuddy-auth.json');
}

class WorkBuddyAuthError extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`WorkBuddy authorization failed (${code}). Sign in again to connect your account.`);
    this.code = code;
  }
}

async function call(
  request: typeof fetch,
  method: string,
  route: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  const response = await request(`${ENDPOINT}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'WorkBuddy/5.11.3', ...headers },
    ...(method === 'POST' ? { body: '{}' } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  const envelope = await response.json() as { code?: number | string; data?: Record<string, unknown> };
  if (!response.ok || Number(envelope.code ?? 0) !== 0) throw new WorkBuddyAuthError(Number(envelope.code) || response.status);
  return envelope.data ?? {};
}

function tokenExpiry(token: string): number {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp;
    return typeof exp === 'number' && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function mergeTokens(previous: WorkBuddyCredentials, token: Record<string, unknown>): WorkBuddyCredentials {
  if (typeof token.accessToken !== 'string' || !token.accessToken) throw new Error('WorkBuddy did not return an access token.');
  const refresh = typeof token.refreshToken === 'string' && token.refreshToken ? token.refreshToken : previous.refresh;
  const expires = Number(token.expiresAt) || (Number(token.expiresIn) > 0 ? Date.now() + Number(token.expiresIn) * 1000 : tokenExpiry(token.accessToken));
  const refreshExpiresAt = Number(token.refreshExpiresAt)
    || (Number(token.refreshExpiresIn) > 0 ? Date.now() + Number(token.refreshExpiresIn) * 1000 : tokenExpiry(refresh))
    || (refresh === previous.refresh ? previous.refreshExpiresAt : undefined);
  return {
    ...previous, access: token.accessToken, refresh, expires, refreshExpiresAt,
    domain: typeof token.domain === 'string' && token.domain ? token.domain : previous.domain,
  };
}

export async function saveWorkBuddyCredentials(file: string, credentials: WorkBuddyCredentials): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(credentials), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
    await chmod(file, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readWorkBuddyCredentials(file: string): Promise<WorkBuddyCredentials | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as WorkBuddyCredentials;
    if (!value || typeof value !== 'object' || typeof value.access !== 'string' || !value.access || typeof value.refresh !== 'string'
      || typeof value.uid !== 'string' || !value.uid || typeof value.domain !== 'string'
      || typeof value.expires !== 'number' || !Number.isFinite(value.expires)) return null;
    return value;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function getWorkBuddyCredentials(file: string, request: typeof fetch = fetch): Promise<WorkBuddyCredentials> {
  const active = refreshes.get(file);
  if (active) return active;
  const operation = (async () => {
    const saved = await readWorkBuddyCredentials(file);
    if (!saved) throw new Error('Connect WorkBuddy in Settings → General before starting a conversation.');
    const now = Date.now();
    const refreshSoon = saved.refreshExpiresAt && saved.refreshExpiresAt > now && saved.refreshExpiresAt < now + 86_400_000;
    if ((!saved.expires || saved.expires > now + 60_000) && !refreshSoon) return saved;
    if (!saved.refresh || (saved.refreshExpiresAt && saved.refreshExpiresAt <= now)) {
      throw new Error('Your WorkBuddy authorization has expired. Sign in again to connect your account.');
    }
    const token = await call(request, 'POST', '/v2/plugin/auth/token/refresh', {
      'X-Refresh-Token': saved.refresh,
      'X-Auth-Refresh-Source': 'plugin',
      'X-Domain': saved.domain || 'copilot.tencent.com',
      ...(saved.enterpriseId ? { 'X-Enterprise-Id': saved.enterpriseId, 'X-Tenant-Id': saved.enterpriseId } : {}),
    });
    const next = mergeTokens(saved, token);
    await saveWorkBuddyCredentials(file, next);
    return next;
  })();
  refreshes.set(file, operation);
  try {
    return await operation;
  } finally {
    refreshes.delete(file);
  }
}

export function workBuddyAuthorizationStatus(credentials: WorkBuddyCredentials | null): 'required' | 'connected' | 'expired' {
  if (!credentials) return 'required';
  const now = Date.now();
  const accessValid = !credentials.expires || credentials.expires > now;
  const refreshValid = credentials.refresh && (!credentials.refreshExpiresAt || credentials.refreshExpiresAt > now);
  return accessValid || refreshValid ? 'connected' : 'expired';
}

/** A separate browser authorization; never imports another application's saved account. */
export async function beginWorkBuddySignIn(request: typeof fetch = fetch) {
  const state = await call(request, 'POST', '/v2/plugin/auth/state?platform=workbuddy', {
    'X-No-Authorization': 'true', 'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true', 'X-No-Department-Info': 'true',
  });
  if (typeof state.state !== 'string' || !state.state || typeof state.authUrl !== 'string') throw new Error('WorkBuddy did not return a sign-in page.');
  const url = new URL(state.authUrl);
  if (url.protocol !== 'https:' || !['www.workbuddy.cn', 'workbuddy.cn'].includes(url.hostname) || url.username || url.password || url.port) {
    throw new Error('WorkBuddy returned an unrecognized sign-in page.');
  }
  url.searchParams.set('version', '5.11.3');
  url.searchParams.set('loginSessionId', randomUUID().replaceAll('-', ''));
  const deadline = Date.now() + SIGN_IN_MS;
  const query = encodeURIComponent(state.state);
  async function poll(route: string, retryCode: number, headers: Record<string, string>, signal: AbortSignal) {
    while (Date.now() < deadline) {
      try {
        const value = await call(request, 'GET', `${route}?state=${query}`, headers, signal);
        if (Object.keys(value).length) return value;
      } catch (error) {
        if (!(error instanceof WorkBuddyAuthError) || error.code !== retryCode) throw error;
      }
      await delay(1000, undefined, { signal });
    }
    throw new Error('WorkBuddy sign-in expired. Start sign-in again.');
  }
  return {
    url: url.toString(),
    expiresAt: deadline,
    async complete(signal: AbortSignal = AbortSignal.timeout(SIGN_IN_MS)): Promise<WorkBuddyCredentials> {
      const token = await poll('/v2/plugin/auth/token', 11217, {}, signal);
      const credentials = mergeTokens({ access: '', refresh: '', expires: 0, uid: '', domain: 'copilot.tencent.com' }, token);
      const account = await poll('/v2/plugin/login/account', 12151, {
        Authorization: `Bearer ${credentials.access}`, 'X-Domain': credentials.domain,
        'X-No-User-Id': 'true', 'X-No-Enterprise-Id': 'true',
      }, signal);
      if (typeof account.uid !== 'string' || !account.uid) throw new Error('WorkBuddy did not identify the authorized account.');
      if (account.type && account.type !== 'personal' && !account.enterpriseId) {
        throw new Error('WorkBuddy did not identify the selected team. Sign in with a personal account.');
      }
      return { ...credentials, uid: account.uid, ...(typeof account.enterpriseId === 'string' && account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}) };
    },
  };
}
