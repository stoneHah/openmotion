// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider, type Locale } from '../i18n/I18n';
import { translate } from '../i18n/messages';
import { AccountSettings, buildLoginUrl, type CloudAccountSummary, type PersonalAccessTokenRecord } from './AccountSettings';
import { BLACK_FRIDAY_ENDS_AT, BLACK_FRIDAY_STARTS_AT } from './campaignAttribution';
import { getBrowserTrackingDeviceId, resetBrowserTrackingDeviceIdForTests } from './trackingDeviceId';
import { getPrivateSwrIdentity } from './swrCache';
import { notifyProvidersChanged } from './useProviderDirectory';

const hooks = vi.hoisted(() => ({
  summary: undefined as unknown,
  tokens: [] as PersonalAccessTokenRecord[],
  request: vi.fn(),
  settingsClick: vi.fn(),
}));
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./pageTracking', async importOriginal => ({ ...await importOriginal<typeof import('./pageTracking')>(), reportSettingsClick: hooks.settingsClick }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(
  account: Partial<CloudAccountSummary> & Record<string, unknown>,
  locale: Locale = 'en',
  section: 'account' | 'subscription' = 'account',
  tokens: PersonalAccessTokenRecord[] = [],
  options?: { openSubscription?: () => void; billingPlans?: unknown },
) {
  hooks.summary = { consoleUrl: 'https://open-design.ai/cloud', ...account };
  hooks.tokens = tokens;
  hooks.request.mockImplementation(async (path: string, method = 'GET', body?: Record<string, unknown>) => {
    if (path.startsWith('account/summary')) return hooks.summary;
    if (path === 'billing/plans' && options?.billingPlans !== undefined) return options.billingPlans;
    if (path === 'connections' && method === 'GET') return { connections: [] };
    if (path === 'tokens' && method === 'GET') return { tokens: hooks.tokens };
    if (path === 'tokens' && method === 'POST') {
      const created: PersonalAccessTokenRecord = {
        id: 'pat-new',
        name: String(body?.name ?? 'CI'),
        tokenPrefix: 'om_pat_abcd',
        scopes: ['projects:read', 'projects:write', 'assets:read', 'assets:write', 'exports:write', 'media:generate', 'mcp:tools'],
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: '2026-11-20T00:00:00.000Z',
      };
      hooks.tokens = [created, ...hooks.tokens];
      // Matches flat CreatedPatResult returned by POST /motion-api/tokens (src/auth/pat.ts)
      return {
        id: created.id,
        name: created.name,
        tokenPrefix: created.tokenPrefix,
        token: 'om_pat_abcd_secret_once',
        scopes: created.scopes,
        expiresAt: created.expiresAt,
        createdAt: created.createdAt,
      };
    }
    if (path.startsWith('tokens/') && method === 'DELETE') {
      const id = path.slice('tokens/'.length);
      hooks.tokens = hooks.tokens.filter(item => item.id !== id);
      return { ok: true, id };
    }
    return hooks.summary;
  });
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<I18nProvider initialLocale={locale}><AccountSettings subscription={section === 'subscription'} openProviders={() => {}} openSubscription={options?.openSubscription} /></I18nProvider>));
  return container;
}

const findButton = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label);

it('shows Local Dev Mode banner when AUTH_MODE=dev and hides OIDC sign-out', async () => {
  const page = await open({
    authenticated: true,
    authMode: 'dev',
    authMethod: 'dev_bypass',
    user: { id: 'u1', email: 'dev@localhost', displayName: 'Local Developer' },
    activeWorkspace: { id: 'ws-dev', slug: 'default', name: 'Local Workspace', role: 'owner' },
    workspaces: [{ id: 'ws-dev', slug: 'default', name: 'Local Workspace', role: 'owner' }],
  });
  expect(page.querySelector('[data-dev-mode="true"]')?.textContent).toContain('AUTH_MODE=dev');
  expect(page.textContent).toContain('Local Dev Mode');
  expect(findButton(page, 'Sign out')).toBeUndefined();
});

const studioA = { id: 'ws-1', slug: 'studio-a', name: 'Studio A', role: 'owner' } as const;
const studioB = { id: 'ws-2', slug: 'studio-b', name: 'Studio B', role: 'editor' } as const;
const cookieAccount = {
  authenticated: true,
  authMode: 'oidc' as const,
  authMethod: 'session_cookie' as const,
  user: { id: 'u1', email: 'ada@example.test', displayName: 'Ada' },
  activeWorkspace: studioA,
  workspaces: [studioB, studioA],
};

async function workspaceOptions(trigger: HTMLButtonElement) {
  await act(async () => trigger.click());
  return [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];
}

async function submitToken(page: HTMLElement, name: string) {
  const input = page.querySelector<HTMLInputElement>('input[aria-label="Token name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => page.querySelector('#account-tokens form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
}

it('switches once through the workspace dropdown and updates the active workspace after refresh', async () => {
  const page = await open(cookieAccount);
  const section = page.querySelector<HTMLElement>('section[aria-label="Workspaces"]')!;
  const trigger = section.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Switch workspace"]')!;
  expect(section.querySelectorAll('button')).toHaveLength(1);
  expect(trigger.textContent).toBe('Studio A');
  expect(section.textContent).toContain('studio-a · owner');

  const [other, active] = await workspaceOptions(trigger);
  expect(other.textContent).toContain('Studio B');
  expect(other.textContent).toContain('studio-b · editor');
  expect(active.getAttribute('aria-selected')).toBe('true');
  await act(async () => active.click());
  expect(hooks.request.mock.calls.some(([path]) => path === 'account/workspaces/switch')).toBe(false);

  const [target] = await workspaceOptions(trigger);
  const change = Promise.withResolvers<void>();
  hooks.request.mockReturnValueOnce(change.promise);
  const dispatch = vi.spyOn(window, 'dispatchEvent');
  await act(async () => { target.click(); target.click(); });
  expect(hooks.request.mock.calls.filter(([path]) => path === 'account/workspaces/switch')).toEqual([
    ['account/workspaces/switch', 'POST', { workspaceId: studioB.id }],
  ]);
  expect(trigger.disabled).toBe(true);
  expect(trigger.textContent).toBe('Studio A');
  expect(section.textContent).toContain('Switching…');

  hooks.summary = { ...cookieAccount, activeWorkspace: studioB };
  await act(async () => change.resolve());
  expect(hooks.request).toHaveBeenCalledWith('account/summary?refresh=true');
  expect(getPrivateSwrIdentity()).toBe('u1:ws-2');
  expect(notifyProvidersChanged).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'motion:account-changed' }));
  expect(trigger.disabled).toBe(false);
  expect(trigger.textContent).toBe('Studio B');
  expect(section.textContent).toContain('studio-b · editor');
  expect(document.querySelector('.hf-toast-viewport [role="status"]')?.textContent).toBe('Workspace switched');
});

it('shows each workspace role in Chinese in the badge, current workspace and menu', async () => {
  const workspaces = [studioA, studioB,
    { id: 'ws-3', slug: 'studio-c', name: 'Studio C', role: 'admin' as const },
    { id: 'ws-4', slug: 'studio-d', name: 'Studio D', role: 'viewer' as const },
  ];
  const page = await open({ ...cookieAccount, activeWorkspace: studioB, workspaces }, 'zh-CN');
  expect(page.querySelector('.om-settings-tags .om-badge:last-child')?.textContent).toBe('编辑者');
  const section = page.querySelector('section[aria-label="工作空间"]')!;
  expect(section.textContent).toContain('studio-b · 编辑者');
  const options = await workspaceOptions(section.querySelector('[role="combobox"]')!);
  expect(options.map(option => option.textContent)).toEqual([
    'Studio Astudio-a · 所有者', 'Studio Bstudio-b · 编辑者',
    'Studio Cstudio-c · 管理员', 'Studio Dstudio-d · 查看者',
  ]);
});

it('keeps the current workspace and enables another choice after a rejected switch', async () => {
  const page = await open(cookieAccount);
  const trigger = page.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Switch workspace"]')!;
  const [target] = await workspaceOptions(trigger);
  hooks.request.mockRejectedValueOnce(new Error('Failed to fetch'));
  await act(async () => target.click());
  expect(document.querySelector('.hf-toast-viewport [role="alert"]')?.textContent).toBe('Connection lost.');
  expect(trigger.disabled).toBe(false);
  expect(trigger.textContent).toBe('Studio A');
  expect(getPrivateSwrIdentity()).toBe('u1:ws-1');
  expect(notifyProvidersChanged).not.toHaveBeenCalled();
  expect(hooks.request).not.toHaveBeenCalledWith('account/summary?refresh=true');
  expect(await workspaceOptions(trigger)).toHaveLength(2);
});

it('replaces the workspace token list and one-time secret without replaying late responses', async () => {
  const page = await open(cookieAccount);
  await submitToken(page, 'Studio A runner');
  const tokensA = hooks.tokens;
  expect(page.querySelector('#account-tokens')?.textContent).toContain('om_pat_abcd_secret_once');

  const oldList = Promise.withResolvers<{ tokens: PersonalAccessTokenRecord[] }>();
  hooks.request.mockReturnValueOnce(oldList.promise);
  await act(async () => page.querySelector<HTMLButtonElement>('[aria-label="Refresh tokens"]')!.click());
  const oldCreate = Promise.withResolvers<{ token: string }>();
  hooks.request.mockReturnValueOnce(oldCreate.promise);
  await submitToken(page, 'Another Studio A token');

  const [target] = await workspaceOptions(page.querySelector<HTMLButtonElement>('[aria-label="Switch workspace"]')!);
  hooks.tokens = [{ ...tokensA[0], id: 'pat-b', name: 'Studio B runner', tokenPrefix: 'om_pat_bbbb' }];
  hooks.summary = { ...cookieAccount, activeWorkspace: studioB };
  const connectionReads = () => hooks.request.mock.calls.filter(([path]) => path === 'connections').length;
  const beforeSwitch = connectionReads();
  await act(async () => target.click());

  const panel = page.querySelector('#account-tokens')!;
  expect(panel.textContent).toContain('Studio B runner');
  expect(panel.textContent).not.toContain('Studio A runner');
  expect(panel.querySelector('[data-pat-created]')).toBeNull();
  expect(panel.querySelector('input')?.value).toBe('');
  expect(connectionReads()).toBe(beforeSwitch);

  await act(async () => {
    oldList.resolve({ tokens: tokensA });
    oldCreate.resolve({ token: 'om_pat_late_secret' });
  });
  expect(panel.textContent).toContain('Studio B runner');
  expect(panel.textContent).not.toContain('Studio A runner');
  expect(panel.querySelector('[data-pat-created]')).toBeNull();
});

it('hides the Workspaces card and workspace badges for single-workspace accounts', async () => {
  const page = await open({ ...cookieAccount, workspaces: [studioA] });
  expect(page.querySelector('section[aria-label="Workspaces"]')).toBeNull();
  expect(page.querySelector('.om-account-summary')?.textContent).not.toContain('Studio A');
});

it.each([
  ['pat', [studioB, studioA]],
  ['oauth_bearer', [studioB, studioA]],
  ['oidc_jwt', [studioB, studioA]],
  ['dev_bypass', [studioB, studioA]],
] as const)('shows only the current workspace as text when switching is unavailable (%s)', async (authMethod, memberships) => {
  const page = await open({ ...cookieAccount, authMethod, workspaces: [...memberships] });
  const section = page.querySelector('section[aria-label="Workspaces"]')!;
  expect(section.textContent).toContain('Studio A');
  expect(section.textContent).toContain('studio-a · owner');
  expect(section.textContent).not.toContain('Studio B');
  expect(section.querySelector('button, [role="combobox"]')).toBeNull();
});

it('signs out cleanly in OIDC mode', async () => {
  const fetchSpy = vi.fn(async () => {
    hooks.summary = { authenticated: false, authMode: 'oidc', consoleUrl: 'https://open-design.ai/cloud' };
    return Response.json({ ok: true });
  });
  vi.stubGlobal('fetch', fetchSpy);
  const page = await open(cookieAccount);
  await act(async () => findButton(page, 'Sign out')!.click());
  expect(fetchSpy).toHaveBeenCalledWith('/auth/logout', expect.objectContaining({ method: 'POST' }));
  expect(page.querySelector('[data-guide="sign-in"]')).not.toBeNull();
});

it('creates, copies once, and revokes Personal Access Tokens (PAT)', async () => {
  const copy = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  const page = await open({
    authenticated: true,
    authMode: 'oidc',
    authMethod: 'session_cookie',
    user: { id: 'u1', email: 'ada@example.test', displayName: 'Ada' },
  });
  await submitToken(page, 'Cursor Laptop');
  const createCall = hooks.request.mock.calls.find(([p, m]) => p === 'tokens' && m === 'POST');
  expect(createCall?.[2]).toEqual({ name: 'Cursor Laptop', expiresInDays: 90 });
  expect(page.textContent).toContain('media:generate');
  expect(page.textContent).toContain('mcp:tools');
  expect(page.textContent).not.toContain('mcp:read');
  expect(page.querySelector('[data-pat-created="true"]')?.textContent).toContain('om_pat_abcd_secret_once');
  expect(page.querySelector('[data-pat-created="true"]')?.textContent).toContain('Cursor Laptop');
  await act(async () => findButton(page, 'Copy token')!.click());
  expect(copy).toHaveBeenCalledWith('om_pat_abcd_secret_once');
  await act(async () => findButton(page, 'Revoke')!.click());
  expect(hooks.request).toHaveBeenCalledWith('tokens/pat-new', 'DELETE');
});

it('shows the account email once, under the name only when the account has a different one', async () => {
  const identity = async (user: CloudAccountSummary['user']) => {
    const page = await open({ state: 'signed-in', user, plan: 'pro', balance: '1.00' });
    const result = [page.querySelector('.om-account-identity h1')?.textContent, page.querySelector('.om-account-identity p')?.textContent];
    act(() => root!.unmount()); document.body.innerHTML = '';
    return result;
  };
  expect(await identity({ email: 'ada@example.test' })).toEqual(['ada@example.test', 'Your creative workspace, connected.']);
  expect(await identity({ name: 'Ada@Example.test', email: 'ada@example.test' })).toEqual(['ada@example.test', 'Your creative workspace, connected.']);
  expect(await identity({ name: 'Ada', email: 'ada@example.test' })).toEqual(['Ada', 'ada@example.test']);
});

it('explains that account models still work when the plan and balance cannot be read', async () => {
  const page = await open({ state: 'signed-in', user: { email: 'ada@example.test' }, billingUnavailable: true }, 'zh-CN', 'subscription');
  expect(page.textContent).toContain('暂时无法读取订阅和余额。账户模型不受影响，可以照常使用。');
});

it('reloads credits immediately after a successful payment', async () => {
  await open({ state: 'signed-in', user: { email: 'ada@example.test' } }, 'zh-CN', 'subscription');
  const creditCalls = () => hooks.request.mock.calls.filter(([path]) => path === 'billing/account').length;
  expect(creditCalls()).toBe(1);
  await act(async () => window.dispatchEvent(new Event('motion:billing-changed')));
  expect(creditCalls()).toBe(2);
});

it('does not flash the legacy plan card while self-hosted plans are loading', async () => {
  const deferred = Promise.withResolvers<unknown>();
  const page = await open(
    { state: 'signed-in', user: { email: 'ada@example.test' } },
    'zh-CN',
    'subscription',
    [],
    { billingPlans: deferred.promise },
  );
  expect(page.querySelector('.om-plan-usage')).toBeNull();
  expect(page.querySelector('[data-billing="self-hosted"] .om-skeleton')).not.toBeNull();

  await act(async () => deferred.resolve({ available: false }));
  expect(page.querySelector('.om-plan-usage')).not.toBeNull();
});

it('passes a fresh subscription entry on ordinary and middle clicks without account credentials', async () => {
  const page = await open({ state: 'signed-in', user: { email: 'ada@example.test' }, plan: 'plus', balance: '12.00' }, 'en', 'subscription');
  const link = page.querySelector<HTMLAnchorElement>('.om-plan-usage-console')!;
  link.addEventListener('click', event => event.preventDefault());
  link.addEventListener('auxclick', event => event.preventDefault());
  const ids = new Set<string>();
  for (const [type, mouseButton] of [['click', 0], ['click', 0], ['auxclick', 1]] as const) {
    const before = Date.now();
    await act(async () => { link.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: mouseButton })); });
    const prepared = link.href;
    await act(async () => { link.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: mouseButton, detail: 1 })); });
    expect(link.href).toBe(prepared);
    const url = new URL(link.href), params = url.searchParams;
    expect(url.origin + url.pathname).toBe('https://open-design.ai/cloud/dashboard');
    expect([...params.keys()].sort()).toEqual(['billing', 'od_entry_at', 'od_entry_id', 'od_entry_source', 'od_origin']);
    expect(params.get('billing')).toBe('plan');
    expect(params.get('od_origin')).toBe('openmotion');
    expect(params.get('od_entry_source')).toBe('openmotion_manage_subscription');
    expect(params.get('od_entry_id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const at = params.get('od_entry_at')!;
    expect(new Date(at).toISOString()).toBe(at);
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(at)).toBeLessThanOrEqual(Date.now());
    ids.add(params.get('od_entry_id')!);
    // The click reports the id of the address it opens, so the click joins the Pricing visit and payment.
    expect(hooks.settingsClick).toHaveBeenLastCalledWith('account', 'open_console', expect.objectContaining({ entry_id: params.get('od_entry_id') }));
  }
  expect(ids.size).toBe(3);
  await act(async () => { link.click(); });
  expect(ids.has(new URL(link.href).searchParams.get('od_entry_id')!)).toBe(false);
  expect(hooks.settingsClick).toHaveBeenLastCalledWith('account', 'open_console', expect.objectContaining({ entry_id: new URL(link.href).searchParams.get('od_entry_id') }));
  expect(link.target).toBe('_blank'); expect(link.rel).toBe('noreferrer');
});

it('replaces missing billing metrics with a dashboard link on 403 and restores them on retry', async () => {
  const page = await open({ state: 'signed-in', billingUnavailable: true, billingError: { status: 403 } }, 'zh-CN', 'subscription');
  expect(page.textContent).toContain('账单服务拒绝了本次查询');
  expect(page.querySelector('.om-account-metrics')).toBeNull();
  expect(page.querySelector('.om-plan-usage')).toBeNull();
  const url = new URL(page.querySelector('a')!.href);
  expect(url.origin + url.pathname).toBe('https://open-design.ai/cloud/dashboard');
  expect(url.searchParams.get('billing')).toBe('plan');
  expect(url.searchParams.get('od_origin')).toBe('openmotion');
  hooks.summary = { state: 'signed-in', plan: 'pro', balance: '0.00', consoleUrl: 'https://open-design.ai/cloud' };
  await act(async () => page.querySelector<HTMLButtonElement>('button[aria-label="刷新账户"]')!.click());
  expect(page.querySelector('.om-plan-usage')?.textContent).toContain('$0.00');
  expect(page.querySelector('.om-plan-usage')?.textContent).toContain('Pro');
  expect(page.textContent).not.toContain('账单服务拒绝了本次查询');
});

it.each(['account', 'subscription'] as const)('shows the evergreen sign-in benefits outside the Black Friday window on the %s page', async section => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_ENDS_AT + 60_000);
  const page = await open({ state: 'signed-out' }, 'zh-CN', section);
  expect(page.querySelector('.om-plan-guide h2')?.textContent).toBe(translate('zh-CN', 'Sign in to start multimodal generation'));
  expect(page.querySelector('.om-plan-guide .om-badge')?.textContent).toBe('Plus 及以上');
  expect(page.querySelector('.om-plan-guide .om-button')?.textContent).toBe(translate('zh-CN', 'Sign in'));
  expect([...page.querySelectorAll('.om-account-capabilities li')].map(item => item.textContent)).toEqual(['图片', '视频', '配音', '音乐']);
  expect(page.querySelector('[data-guide="upgrade"]')).toBeNull();
});

it.each(['account', 'subscription'] as const)('shows the Black Friday sign-in and upgrade conversion cards during the campaign window on the %s page', async section => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
  const signedOutPage = await open({ state: 'signed-out' }, 'zh-CN', section);
  const signInCard = signedOutPage.querySelector('[data-generation-offer="sign_in"][data-guide="sign-in"]');
  expect(signInCard).not.toBeNull();
  expect(signInCard?.textContent).toContain('7天无限用');
  expect(signInCard?.textContent).toContain('年度 Pro / Max 专享');
  expect(signInCard?.textContent).toContain('GPT Image 2.0');
  expect(signInCard?.textContent).toContain('Seedream 5.5');
  expect(signInCard?.textContent).toContain('立即登录');

  act(() => root!.unmount());
  document.body.innerHTML = '';

  const freePage = await open({ state: 'signed-in', user: { email: 'ada@example.test' }, plan: 'free', balance: '0.20' }, 'zh-CN', section);
  const upgradeCard = freePage.querySelector('[data-generation-offer="upgrade"][data-guide="upgrade"]');
  expect(upgradeCard).not.toBeNull();
  expect(upgradeCard?.textContent).toContain('7天无限用');
  expect(upgradeCard?.textContent).toContain('年度 Pro / Max 专享');
  expect(upgradeCard?.textContent).toContain('$100/月');
  expect(upgradeCard?.textContent).toContain('8 折');
  const upgradeLink = upgradeCard?.querySelector<HTMLAnchorElement>('a')!;
  expect(upgradeLink.textContent).toContain('立即升级');
  expect(new URL(upgradeLink.href).searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');

  const usageCard = freePage.querySelector('.om-plan-usage');
  if (section === 'subscription') {
    expect(usageCard).not.toBeNull();
    expect(usageCard?.textContent).toContain('免费版');
    expect(usageCard?.textContent).toContain('$0.20');
    expect(usageCard?.textContent).toContain('前往控制台');
    expect(usageCard?.textContent).toContain('充值');
    expect(usageCard?.querySelector('.om-plan-usage-upgrade')).toBeNull();
  } else {
    // Account tab surfaces compact plan & balance in the top summary card without duplicating PlanUsagePanel.
    expect(usageCard).toBeNull();
    expect(freePage.querySelector('[data-account-plan]')?.textContent).toBe('免费版');
    expect(freePage.querySelector('[data-account-balance]')?.textContent).toContain('$0.20');
  }
});

it('prioritizes upgrade banner and plan/balance summary above PAT on Account without duplicating Subscription & usage', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
  const openSubscription = vi.fn();
  const page = await open(
    {
      ...cookieAccount,
      billing: { plan: 'free', mediaEntitlement: 'not-included', balanceUsd: 12.5 },
    },
    'zh-CN',
    'account',
    [],
    { openSubscription },
  );
  const sections = [...page.querySelectorAll(':scope > .om-settings-page > section')];
  const upgradeIndex = sections.findIndex(el => el.getAttribute('data-guide') === 'upgrade');
  const summaryIndex = sections.findIndex(el => el.classList.contains('om-account-summary'));
  const workspacesIndex = sections.findIndex(el => el.getAttribute('aria-label') === '工作空间');
  const tokensIndex = sections.findIndex(el => el.id === 'account-tokens');
  expect(upgradeIndex).toBe(0);
  expect(summaryIndex).toBe(1);
  expect(workspacesIndex).toBeGreaterThan(summaryIndex);
  expect(tokensIndex).toBeGreaterThan(workspacesIndex);
  expect(page.querySelector('.om-plan-usage')).toBeNull();
  expect(page.querySelector('[data-account-plan]')?.textContent).toBe('免费版');
  expect(page.querySelector('[data-account-balance]')?.textContent).toContain('$12.50');
  const subButton = findButton(page, '订阅与用量');
  expect(subButton).toBeDefined();
  await act(async () => subButton!.click());
  expect(openSubscription).toHaveBeenCalledTimes(1);
});

it('offers Free and Go accounts an upgrade through the registered entry source, and shows console Upgrade for Plus/Pro only', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_ENDS_AT + 60_000);
  for (const plan of ['free', 'go']) {
    const page = await open({ state: 'signed-in', user: { email: 'ada@example.test' }, plan, balance: '0.00' }, 'en', 'subscription');
    const upgrade = page.querySelector<HTMLAnchorElement>('[data-guide="upgrade"] a')!;
    const manage = [...page.querySelectorAll<HTMLAnchorElement>('a')].find(item => item.textContent?.includes('Manage subscription'))!;
    expect(page.querySelector('.om-plan-name')?.textContent).toBe(plan === 'free' ? 'Free plan' : 'Go');
    expect(new URL(upgrade.href).searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');
    expect(upgrade.textContent).toContain('Upgrade to Plus');
    expect(new URL(manage.href).searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');
    expect(page.querySelector('.om-account-summary')).toBeNull();
    act(() => root!.unmount());
    document.body.innerHTML = '';
  }
  const paid = await open({ state: 'signed-in', user: { email: 'ada@example.test' }, plan: 'plus', balance: '12.00' }, 'en', 'subscription');
  expect(paid.querySelector('[data-guide="upgrade"]')).toBeNull();
  expect(paid.querySelector('[data-desktop-billing-hint="true"]')).toBeNull();
  expect(paid.querySelector('.om-plan-usage .om-plan-usage-upgrade')?.textContent).toContain('Upgrade');
  expect(paid.querySelector('.om-plan-usage')?.textContent).toContain('$12.00');
  // Avoid redundant standalone "Manage subscription" button when PlanUsagePanel is already shown.
  expect([...paid.querySelectorAll('a')].some(a => a.textContent?.includes('Manage subscription'))).toBe(false);

  act(() => root!.unmount());
  document.body.innerHTML = '';

  const max = await open({ state: 'signed-in', user: { email: 'ada@example.test' }, plan: 'max', balance: '99.50' }, 'en', 'subscription');
  expect(max.querySelector('.om-plan-usage .om-plan-usage-upgrade')).toBeNull();
  expect(max.querySelector('.om-plan-usage')?.textContent).toContain('Max');
  expect(max.querySelector('.om-plan-usage')?.textContent).toContain('$99.50');
});

it('shows a calm account-verification hint before external billing links in desktop app mode', async () => {
  window.__OPENMOTION_HOST__ = {
    info: async () => ({
      hostKind: 'desktop',
      shellVersion: '0.2.1',
      contractVersion: '1.0',
      platform: 'darwin',
      arch: 'arm64',
      releaseChannel: 'stable',
      isPackaged: true,
    }),
    capabilities: async () => [],
    invoke: async () => ({ ok: true, data: {} }),
    subscribe: () => () => {},
  };
  try {
    const freePage = await open(
      { state: 'signed-in', user: { email: 'ada@example.test' }, plan: 'free', balance: '0.00' },
      'en',
      'subscription',
    );
    const upgradeHint = freePage.querySelector('[data-desktop-billing-hint="true"]');
    expect(upgradeHint).not.toBeNull();
    expect(upgradeHint?.textContent).toContain('ada@example.test');
    expect(upgradeHint?.textContent).toContain('Refresh');

    const paidPage = await open(
      { state: 'signed-in', user: { email: 'ada@example.test' }, plan: 'plus', balance: '12.00' },
      'zh-CN',
      'subscription',
    );
    const paidHint = paidPage.querySelector('[data-desktop-billing-hint="true"]');
    expect(paidHint).not.toBeNull();
    expect(paidHint?.textContent).toContain('ada@example.test');
    expect(paidHint?.textContent).toContain('刷新');
  } finally {
    delete window.__OPENMOTION_HOST__;
  }
});

it('shows the upgrade guide and honest billing notice when billing is unavailable and zero models are available', async () => {
  const page = await open(
    {
      authenticated: true,
      authMode: 'oidc',
      user: { id: 'u1', email: 'free@example.test', displayName: 'Free User' },
      billing: { plan: 'cloud', mediaEntitlement: 'unknown', unavailable: true },
      modelGateway: { provider: 'opendesign', mode: 'opendesign', availableModelCount: 0 },
    },
    'zh-CN',
    'subscription',
  );
  const guide = page.querySelector('[data-guide="upgrade"]');
  expect(guide).not.toBeNull();
  expect(guide?.querySelector('h2')?.textContent).toBe('当前暂无可用媒体模型');
  expect(guide?.querySelector('.om-plan-name')).toBeNull();
  expect(guide?.querySelector('.om-badge')?.textContent).toBe('Plus 及以上');
  const [upgrade, manage] = guide!.querySelectorAll<HTMLAnchorElement>('a');
  expect(upgrade.textContent).toContain('升级到 Plus');
  expect(new URL(upgrade.href).searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');
  expect(new URL(manage.href).searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');
  expect(page.textContent).toContain(translate('zh-CN', "Couldn't load your plan and balance. No media models are currently available for this workspace — check or upgrade your plan in OpenDesign."));
  expect(page.textContent).not.toContain('账户模型不受影响，可以照常使用');
});

it('routes upgrade links through /auth/upgrade-handoff with attribution in OIDC web mode and suppresses One Tap on confirmed sign-out', async () => {
  sessionStorage.clear();
  const disableAutoSelect = vi.fn();
  window.google = {
    accounts: {
      id: {
        initialize: vi.fn(),
        prompt: vi.fn(),
        disableAutoSelect,
        cancel: vi.fn(),
      },
    },
  };
  try {
    const subscriptionPage = await open(
      {
        authenticated: true,
        authMode: 'oidc',
        authMethod: 'session_cookie',
        user: { id: 'u1', appUserId: 'usr_app_1', email: 'ada@example.test', displayName: 'Ada' },
        billing: { plan: 'free', mediaEntitlement: 'not-included', balanceUsd: 0 },
      },
      'en',
      'subscription',
    );
    const upgrade = subscriptionPage.querySelector<HTMLAnchorElement>('[data-guide="upgrade"] a')!;
    const consoleLink = subscriptionPage.querySelector<HTMLAnchorElement>('.om-plan-usage-console')!;
    const upgradeUrl = new URL(upgrade.href);
    expect(upgradeUrl.pathname).toBe('/auth/upgrade-handoff');
    expect(upgradeUrl.searchParams.get('targetPath')).toBe('/dashboard');
    expect(upgradeUrl.searchParams.get('billing')).toBe('plan');
    expect(upgradeUrl.searchParams.get('od_origin')).toBe('openmotion');
    expect(upgradeUrl.searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');
    expect(upgradeUrl.searchParams.get('od_entry_id')).toBeTruthy();
    expect(upgradeUrl.searchParams.get('od_entry_at')).toBeTruthy();

    const consoleUrl = new URL(consoleLink.href);
    expect(consoleUrl.pathname).toBe('/auth/upgrade-handoff');
    expect(consoleUrl.searchParams.get('targetPath')).toBe('/dashboard');
    expect(consoleUrl.searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');

    act(() => root!.unmount());
    document.body.innerHTML = '';

    const accountPage = await open(
      {
        authenticated: true,
        authMode: 'oidc',
        authMethod: 'session_cookie',
        user: { id: 'u1', appUserId: 'usr_app_1', email: 'ada@example.test', displayName: 'Ada' },
        billing: { plan: 'free', mediaEntitlement: 'not-included', balanceUsd: 0 },
      },
      'en',
      'account',
    );

    // Failed logout does NOT write suppression flag
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 500 })));
    await act(async () => findButton(accountPage, 'Sign out')!.click());
    expect(sessionStorage.getItem('od_onetap_suppressed_once')).toBeNull();
    expect(disableAutoSelect).not.toHaveBeenCalled();

    // Confirmed logout writes od_onetap_suppressed_once and calls disableAutoSelect
    vi.stubGlobal('fetch', vi.fn(async () => {
      hooks.summary = { authenticated: false, authMode: 'oidc', consoleUrl: 'https://open-design.ai/cloud' };
      return Response.json({ ok: true });
    }));
    await act(async () => findButton(accountPage, 'Sign out')!.click());
    expect(sessionStorage.getItem('od_onetap_suppressed_once')).toBe('1');
    expect(disableAutoSelect).toHaveBeenCalledTimes(1);
  } finally {
    sessionStorage.clear();
    delete window.google;
  }
});

it('hides the Model gateway button when openProviders is omitted', async () => {
  hooks.summary = {
    consoleUrl: 'https://open-design.ai/cloud',
    authenticated: true,
    authMode: 'oidc',
    user: { id: 'u1', email: 'ada@example.test', displayName: 'Ada' },
  };
  hooks.request.mockImplementation(async (path: string) => {
    if (path.startsWith('account/summary')) return hooks.summary;
    if (path === 'connections') return { connections: [] };
    if (path === 'tokens') return { tokens: [] };
    return hooks.summary;
  });
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<I18nProvider initialLocale="en"><AccountSettings /></I18nProvider>));
  expect(container.textContent).toContain('Unified model gateway');
  expect(findButton(container, 'Model gateway')).toBeUndefined();
});

it('falls back to direct console dashboard links when server reports upgradeHandoffEnabled=false', async () => {
  const page = await open(
    {
      authenticated: true,
      authMode: 'oidc',
      authMethod: 'session_cookie',
      upgradeHandoffEnabled: false,
      user: { id: 'u1', appUserId: 'usr_app_1', email: 'ada@example.test', displayName: 'Ada' },
      billing: { plan: 'free', mediaEntitlement: 'not-included', balanceUsd: 0 },
    },
    'en',
    'subscription',
  );
  const upgrade = page.querySelector<HTMLAnchorElement>('[data-guide="upgrade"] a')!;
  const consoleLink = page.querySelector<HTMLAnchorElement>('.om-plan-usage-console')!;
  const upgradeUrl = new URL(upgrade.href);
  expect(upgradeUrl.origin + upgradeUrl.pathname).toBe('https://open-design.ai/cloud/dashboard');
  expect(upgradeUrl.searchParams.get('od_entry_source')).toBe('openmotion_manage_subscription');
  const consoleUrl = new URL(consoleLink.href);
  expect(consoleUrl.origin + consoleUrl.pathname).toBe('https://open-design.ai/cloud/dashboard');
});

it('attaches the browser tracking device_id to buildLoginUrl for OIDC sign-in attribution', () => {
  resetBrowserTrackingDeviceIdForTests();
  const deviceId = getBrowserTrackingDeviceId();
  const url = new URL(buildLoginUrl('/studio', { hookId: 'bf_banner', entryId: '11111111-1111-4111-8111-111111111111' }), 'https://cloud.example.test');
  expect(url.pathname).toBe('/auth/login');
  expect(url.searchParams.get('returnTo')).toBe('/studio');
  expect(url.searchParams.get('prompt')).toBe('login');
  expect(url.searchParams.get('hook_id')).toBe('bf_banner');
  expect(url.searchParams.get('entry_id')).toBe('11111111-1111-4111-8111-111111111111');
  expect(url.searchParams.get('device_id')).toBe(deviceId);

  const plainUrl = new URL(buildLoginUrl('/'), 'https://cloud.example.test');
  expect(plainUrl.searchParams.get('device_id')).toBe(deviceId);
  resetBrowserTrackingDeviceIdForTests();
});

it('omits device_id and avoids persisting one when Do Not Track is enabled', () => {
  resetBrowserTrackingDeviceIdForTests();
  window.localStorage.removeItem('openmotion:tracking:device_id');
  vi.spyOn(navigator, 'doNotTrack', 'get').mockReturnValue('1');
  const url = new URL(buildLoginUrl('/studio', { hookId: 'bf_banner' }), 'https://cloud.example.test');
  expect(url.pathname).toBe('/auth/login');
  expect(url.searchParams.get('hook_id')).toBe('bf_banner');
  expect(url.searchParams.get('device_id')).toBeNull();
  expect(window.localStorage.getItem('openmotion:tracking:device_id')).toBeNull();
});

it('hides the upgrade guide immediately when switching from a Free workspace to a Plus workspace without firing redundant un-refreshed summary reads', async () => {
  const freeWs = { id: 'ws-free', slug: 'free-space', name: 'Free Space', role: 'owner' as const };
  const plusWs = { id: 'ws-plus', slug: 'plus-space', name: 'Plus Space', role: 'owner' as const };
  const freeAccount = {
    authenticated: true,
    authMode: 'oidc' as const,
    authMethod: 'session_cookie' as const,
    user: { id: 'u-switch', email: 'mason@example.test', displayName: 'Mason' },
    activeWorkspace: freeWs,
    workspaces: [freeWs, plusWs],
    billing: { plan: 'free', mediaEntitlement: 'not-included' as const, balanceUsd: 0 },
    modelGateway: { provider: 'opendesign', mode: 'opendesign' as const, availableModelCount: 0 },
  };
  const page = await open(freeAccount, 'zh-CN', 'account');
  expect(page.querySelector('[data-guide="upgrade"]')).not.toBeNull();

  const trigger = page.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="切换工作空间"]')!;
  const options = await workspaceOptions(trigger);
  const plusOption = options.find(opt => opt.textContent?.includes('Plus Space'))!;
  hooks.request.mockClear();

  hooks.summary = {
    ...freeAccount,
    activeWorkspace: plusWs,
    billing: { plan: 'plus', mediaEntitlement: 'included', balanceUsd: 223.41 },
    modelGateway: { provider: 'opendesign', mode: 'opendesign', availableModelCount: 4 },
  };
  await act(async () => plusOption.click());

  expect(hooks.request.mock.calls.filter(([path]) => path.startsWith('account/summary'))).toEqual([
    ['account/summary?refresh=true'],
  ]);
  expect(notifyProvidersChanged).toHaveBeenCalledOnce();
  expect(page.querySelector('[data-guide="upgrade"]')).toBeNull();
  expect(page.textContent).toContain('Plus');
  expect(page.textContent).toContain('$223.41');
});

it('does not show the Upgrade to Plus guide when the active workspace already has Plus media entitlement even if zero models are currently returned', async () => {
  const page = await open(
    {
      authenticated: true,
      authMode: 'oidc',
      authMethod: 'session_cookie',
      user: { id: 'u-plus', email: 'mason@example.test', displayName: 'Mason' },
      billing: { plan: 'plus', mediaEntitlement: 'included', balanceUsd: 223.41 },
      modelGateway: { provider: 'opendesign', mode: 'opendesign', availableModelCount: 0 },
    },
    'zh-CN',
    'account',
  );
  expect(page.querySelector('[data-guide="upgrade"]')).toBeNull();
  expect(page.textContent).not.toContain('当前暂无可用媒体模型');
  expect(page.textContent).toContain('Plus');
  expect(page.textContent).toContain('$223.41');
});
