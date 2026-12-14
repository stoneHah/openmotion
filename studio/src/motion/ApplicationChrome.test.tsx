// @vitest-environment happy-dom
import React, { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanupMounted, mountHost, trackedRoot } from '../components/ui/mountHost.testHelpers';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../i18n/I18n';
import { readStudioUiPreferences } from '../utils/studioUiPreferences';
import { setVideoStudioOnlyOverride } from '../../../shared/product-profile';
import { ApplicationAccountMenu, ApplicationHeader, ApplicationPreferencesMenu } from './ApplicationChrome';
import { HOME_DRAFT_STORAGE_KEY, readAuthPendingDraft } from './authRecoveryStore';
import { SettingsCenter } from './SettingsCenter';
import { resetMotionTrackingForTests } from './tracking';
import { getBrowserTrackingDeviceId } from './trackingDeviceId';

const accountHook = vi.hoisted(() => ({
  account: null as Record<string, unknown> | null,
  refresh: vi.fn(async () => {}),
  setAccount: vi.fn(),
  syncIdentity: vi.fn(),
  resetIdentity: vi.fn(),
  tracertEnabled: false,
}));
vi.mock('./WorkspaceFrame', () => ({ useWorkspaceChrome: () => ({ openHome: vi.fn(), openLibrary: vi.fn(), openAssets: vi.fn(), assetsOpen: false, switchingDisabled: false, navigationCollapsed: false }) }));
vi.mock('./AccountSettings', () => ({ useAccountSummary: () => ({ account: accountHook.account, refresh: accountHook.refresh, setAccount: accountHook.setAccount }), AccountSettings: () => null, buildLoginUrl: () => `/auth/login?${new URLSearchParams({ returnTo: `${location.pathname}${location.search}${location.hash}` })}` }));
vi.mock('./tracertClient', () => ({
  captureTracertEvent: vi.fn(),
  configureTracert: vi.fn(),
  flushTracert: vi.fn(async () => {}),
  getTracertStatus: () => ({ configured: false, enabled: accountHook.tracertEnabled, loaded: false, pendingOps: 0 }),
  isTracertEnabled: () => accountHook.tracertEnabled,
  resetTracertForTests: vi.fn(),
  setTracertEnabled: vi.fn(),
  setTracertIdentityResetListener: vi.fn(),
  syncTracertIdentity: accountHook.syncIdentity,
  resetTracertIdentity: accountHook.resetIdentity,
}));
vi.mock('./ModelSwitcher', () => ({ ModelSwitcher: () => null }));
vi.mock('./GitHubLink', () => ({ GitHubLink: () => null }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: vi.fn(async () => ({ version: 'test' })) }));

beforeEach(() => {
  accountHook.account = { state: 'signed-in', authMode: 'oidc', user: { name: 'Ada' } };
  accountHook.refresh.mockClear();
  accountHook.tracertEnabled = false;
  accountHook.syncIdentity.mockClear();
  accountHook.resetIdentity.mockClear();
  localStorage.clear();
  sessionStorage.clear();
  delete window.google;
  resetMotionTrackingForTests();
  history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanupMounted();
  setVideoStudioOnlyOverride(null);
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themePreference;
  delete window.google;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const click = async (element: Element | null) => { expect(element).not.toBeNull(); act(() => (element as HTMLElement).click()); await settle(); };

it('switches the shared locale from interface preferences and keeps settings in sync', async () => {
  mountHost(<I18nProvider initialLocale="en"><ApplicationPreferencesMenu /><SettingsCenter section="general" onSection={() => {}} openConnections={() => {}} /></I18nProvider>);
  await click(document.querySelector('[aria-label="Interface preferences"]'));
  const language = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Language'))!;
  act(() => { language.focus(); language.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
  await settle();
  expect(document.querySelector('[role="menu"][aria-label="Language"]')).not.toBeNull();
  await click([...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === '简体中文')!);
  expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(document.querySelector('.om-preference-control')?.textContent).toContain('简体中文');
  expect(document.querySelector('.om-settings-main')?.getAttribute('aria-label')).toBe('通用');
  await click(document.querySelector('[aria-label="界面偏好"]'));
  const translatedLanguage = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('语言'))!;
  await click(translatedLanguage);
  expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe('简体中文');
});

it('hides upstream GitHub and community links in the account menu and settings resources', async () => {
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings="help" openSettings={() => {}} /><SettingsCenter section="help" onSection={() => {}} openConnections={() => {}} /></I18nProvider>);
  await settle();
  await click(document.querySelector('[aria-label="Account menu"]'));
  const anchors = [...document.querySelectorAll<HTMLAnchorElement>('a')];
  expect(anchors.some(link => /github\.com\/nexu-io\/openmotion/i.test(link.href))).toBe(false);
  expect(anchors.some(link => /discord\.com|feishu\.cn/i.test(link.href))).toBe(false);
});

it('switches the theme from the appearance submenu without navigating to settings', async () => {
  const openSettings = vi.fn();
  mountHost(<I18nProvider initialLocale="en"><ApplicationPreferencesMenu /></I18nProvider>);
  const avatar = document.querySelector('[aria-label="Interface preferences"]');
  const appearance = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Interface preferences"] [role="menuitem"][aria-haspopup="menu"] .om-menu-label')!
    .closest<HTMLElement>('[role="menuitem"]')!;
  const submenu = () => document.querySelector('[role="menu"][aria-label="Appearance"]');
  const light = () => [...submenu()!.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === 'Light')!;

  await click(avatar);
  expect(appearance().textContent).toBe('AppearanceSystem');
  act(() => {
    appearance().focus();
    appearance().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  });
  await settle();
  expect(submenu()?.querySelector('[aria-checked="true"]')?.textContent).toBe('System');
  expect([...submenu()!.querySelectorAll('[role="menuitemradio"]')].map(item => item.textContent)).toEqual(['Light', 'Dark', 'System']);
  await click(light());

  expect(openSettings).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.theme).toBe('paper');
  expect(readStudioUiPreferences().theme).toBe('light');
  await click(avatar);
  expect(appearance().textContent).toBe('AppearanceLight');
  await click(appearance());
  expect(light().getAttribute('aria-checked')).toBe('true');
});

it('offers guests direct sign-in with their return URL and text draft, without an account or promotional menu', async () => {
  accountHook.account = { state: 'signed-out', authMode: 'oidc' };
  history.replaceState(null, '', '/motion?session=s1#draft');
  localStorage.setItem(HOME_DRAFT_STORAGE_KEY, 'An unfinished video idea');
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
  const openSettings = vi.fn();
  mountHost(<I18nProvider initialLocale="en"><ApplicationPreferencesMenu /><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
  expect(document.querySelector('[aria-label="Account menu"]')).toBeNull();
  const signIn = [...document.querySelectorAll('button')].find(button => button.textContent === 'Sign in')!;
  expect(signIn.disabled).toBe(false);
  await click(signIn);
  expect(assign).toHaveBeenCalledTimes(1);
  expect(new URL(assign.mock.calls[0]![0], location.origin).searchParams.get('returnTo')).toBe('/motion?session=s1#draft');
  expect(readAuthPendingDraft()).toMatchObject({ action: 'generic', homeDraftSnapshot: 'An unfinished video idea' });
  expect(readAuthPendingDraft()?.autoResume).toBeUndefined();
  expect(document.querySelector('.om-epm-dialog')).toBeNull();
  await click(document.querySelector('[aria-label="Help"]'));
  expect(openSettings).toHaveBeenCalledWith('help');
  await click(document.querySelector('[aria-label="Interface preferences"]'));
  const menu = document.querySelector('[role="menu"][aria-label="Interface preferences"]')!;
  expect([...menu.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(['AppearanceSystem', 'LanguageEnglish']);
});

it('does not expose account actions while authentication is still being checked', () => {
  accountHook.account = null;
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={vi.fn()} /></I18nProvider>);
  expect(document.querySelector('[aria-label="Account menu"]')).toBeNull();
  const signIn = [...document.querySelectorAll('button')].find(button => button.textContent === 'Sign in')!;
  expect(signIn.disabled).toBe(true);
  expect(signIn.getAttribute('aria-busy')).toBe('true');
});

it('keeps private settings and irrelevant billing out of the guest help navigation and self-hosted account menu', async () => {
  accountHook.account = { state: 'signed-out', authMode: 'oidc' };
  mountHost(<I18nProvider initialLocale="en"><SettingsCenter section="help" onSection={vi.fn()} openConnections={vi.fn()} /></I18nProvider>);
  expect([...document.querySelectorAll('.om-settings-sections button')].map(item => item.textContent)).toEqual(['Help', expect.stringMatching(/^About /)]);
  cleanupMounted();
  accountHook.account = { state: 'signed-in', authMode: 'oidc', plan: 'self-hosted', billingUnavailable: false, upgradeHandoffEnabled: false, user: { name: 'Owner' } };
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={vi.fn()} /></I18nProvider>);
  await click(document.querySelector('[aria-label="Account menu"]'));
  const labels = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent);
  expect(labels.some(label => label?.startsWith('Settings'))).toBe(true);
  expect(labels).toContain('Sign out');
  expect(labels).not.toContain('Subscription & usage');
  expect(labels.some(label => label?.includes('Appearance') || label?.includes('Language'))).toBe(false);
});

it('checks response.ok before suppressing One Tap and broadcasting sign-out from the header menu', async () => {
  accountHook.account = {
    state: 'signed-in',
    authMode: 'oidc',
    userId: 'om_u1',
    appUserId: 'usr_app_1',
    user: { name: 'Ada', email: 'ada@example.test' },
    consoleUrl: 'https://open-design.ai/cloud',
  };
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
  const openSettings = vi.fn();
  const accountChanged = vi.fn();
  window.addEventListener('motion:account-changed', accountChanged);

  try {
    // 1. Failed logout (HTTP 500) must NOT suppress One Tap or dispatch motion:account-changed
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'failed' }), { status: 500 })));
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
    await click(document.querySelector('[aria-label="Account menu"]'));
    const signOutFailed = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Sign out'))!;
    await click(signOutFailed);
    expect(sessionStorage.getItem('od_onetap_suppressed_once')).toBeNull();
    expect(disableAutoSelect).not.toHaveBeenCalled();
    expect(accountChanged).not.toHaveBeenCalled();
    expect(openSettings).toHaveBeenCalledWith('account');

    // 2. Confirmed logout (HTTP 200) writes od_onetap_suppressed_once, disables auto-select, and dispatches motion:account-changed
    openSettings.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true }, { status: 200 })));
    await click(document.querySelector('[aria-label="Account menu"]'));
    const signOutOk = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Sign out'))!;
    await click(signOutOk);
    expect(sessionStorage.getItem('od_onetap_suppressed_once')).toBe('1');
    expect(disableAutoSelect).toHaveBeenCalledTimes(1);
    expect(accountChanged).toHaveBeenCalledTimes(1);
    expect(openSettings).not.toHaveBeenCalled();
    // The header switches to signed-out in the same step (no flash) and the browser stays opted out of
    // background OpenDesign sync and One Tap until the next sign-in.
    expect(accountHook.setAccount).toHaveBeenCalledWith(expect.objectContaining({ state: 'signed-out' }));
    expect(localStorage.getItem('om_od_silent_signin_opt_out')).toBe('1');
  } finally {
    window.removeEventListener('motion:account-changed', accountChanged);
  }
});

it('syncs canonical appUserId and externalWorkspaceId to tracking and resets identity on sign-out', async () => {
  accountHook.account = {
    state: 'signed-in',
    userId: 'local-uuid-1',
    appUserId: 'amr-app-user-42',
    authMode: 'oidc',
    plan: 'plus',
    billingUnavailable: false,
    user: { name: 'Ada', email: 'ada@example.test' },
    activeWorkspace: {
      id: 'local-ws-1',
      slug: 'personal',
      name: 'Personal',
      role: 'owner',
      externalWorkspaceId: 'amr-ws-99',
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));

  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
  await settle();

  expect(accountHook.syncIdentity).toHaveBeenCalledWith({
    signedIn: true,
    userId: 'amr-app-user-42',
    workspaceId: 'amr-ws-99',
    workspaceRole: 'owner',
    planTier: 'plus',
  });

  await click(document.querySelector('[aria-label="Account menu"]'));
  const signOutItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Sign out'))!;
  await click(signOutItem);

  expect(accountHook.resetIdentity).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it('rotates browser tracking device_id through ApplicationAccountMenu when a PostHog-only session expires', async () => {
  accountHook.tracertEnabled = false;
  const initialDeviceId = getBrowserTrackingDeviceId();
  accountHook.account = {
    state: 'signed-in',
    userId: 'local-uuid-2',
    appUserId: 'amr-app-user-expired',
    authMode: 'oidc',
    plan: 'plus',
    billingUnavailable: false,
    user: { name: 'Ada', email: 'ada@example.test' },
    activeWorkspace: {
      id: 'local-ws-2',
      slug: 'personal',
      name: 'Personal',
      role: 'owner',
      externalWorkspaceId: 'amr-ws-expired',
    },
  };

  const host = document.createElement('div');
  document.body.append(host);
  const root = trackedRoot(host);
  act(() => {
    root.render(
      <I18nProvider initialLocale="en">
        <ApplicationAccountMenu settings={null} openSettings={() => {}} />
      </I18nProvider>,
    );
  });
  await settle();
  expect(getBrowserTrackingDeviceId()).toBe(initialDeviceId);

  // Session expires without clicking Sign out (account transitions to signed-out).
  accountHook.account = {
    state: 'signed-out',
    authMode: 'oidc',
    activeWorkspace: null,
  };
  act(() => {
    root.render(
      <I18nProvider initialLocale="en">
        <ApplicationAccountMenu settings={null} openSettings={() => {}} />
      </I18nProvider>,
    );
  });
  await settle();
  host.remove();

  const rotatedDeviceId = getBrowserTrackingDeviceId();
  expect(rotatedDeviceId).toBeTruthy();
  expect(rotatedDeviceId).not.toBe(initialDeviceId);
});

it('shows plan, quota ring, and available balance in the account popover without Personal workspace or PAT clutter', async () => {
  accountHook.account = {
    state: 'signed-in',
    userId: 'u-1',
    authMode: 'oidc',
    plan: 'plus',
    balance: '85',
    quota: { kind: '7d', remainingPercent: 72, resetsAt: '2026-12-09T00:00:00Z' },
    billingUnavailable: false,
    user: { name: 'Eli-Beta', email: 'eli@example.test' },
    activeWorkspace: { id: 'ws-1', slug: 'personal-workspace', name: 'Personal workspace', role: 'owner' },
  };
  const openSettings = vi.fn();
  mountHost(
    <I18nProvider initialLocale="zh-CN">
      <ApplicationAccountMenu settings={null} openSettings={openSettings} trackingPage="explore" />
    </I18nProvider>,
  );

  // Signed-in trigger uses the round avatar framed by the remaining-credits ring.
  const avatar = document.querySelector('.om-account-trigger .om-avatar[data-round]');
  expect(avatar).not.toBeNull();
  expect(avatar?.querySelector('svg[data-share="72"]')).not.toBeNull();

  await click(document.querySelector('[aria-label="账户菜单"]'));
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const texts = items.map(item => item.textContent ?? '');
  expect(texts[0]).toContain('Eli-Beta');
  expect(texts[0]).toContain('Plus 套餐');
  expect(texts[1]).toContain('套餐额度');
  expect(texts[1]).toContain('剩余 72%');
  expect(texts[1]).toContain('可用余额 $85.00');
  expect(texts.some(text => text.includes('Personal workspace'))).toBe(false);
  expect(texts.some(text => text.includes('个人访问令牌'))).toBe(false);

  // Clicking the balance/quota item opens Subscription & usage directly.
  await click(items[1]!);
  expect(openSettings).toHaveBeenCalledWith('subscription');

  // Returning to Studio triggers a billing refresh.
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(accountHook.refresh).toHaveBeenCalledWith(true);
});

it('shows wallet balance alone in the account popover when quota is absent', async () => {
  accountHook.account = {
    state: 'signed-in',
    userId: 'u-2',
    authMode: 'oidc',
    plan: 'free',
    balance: '12.5',
    billingUnavailable: false,
    user: { name: 'Mason', email: 'mason@example.test' },
  };
  mountHost(
    <I18nProvider initialLocale="zh-CN">
      <ApplicationAccountMenu settings={null} openSettings={() => {}} />
    </I18nProvider>,
  );
  const avatar = document.querySelector('.om-account-trigger .om-avatar[data-round]');
  expect(avatar).not.toBeNull();
  expect(avatar?.querySelector('svg[data-share]')).toBeNull();

  await click(document.querySelector('[aria-label="账户菜单"]'));
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items[0]?.textContent).toContain('Mason');
  expect(items[0]?.textContent).toContain('免费版');
  expect(items[1]?.textContent).toContain('可用余额');
  expect(items[1]?.textContent).toContain('剩余 $12.50');
});

it('renders focused video studio header navigation with Home and Projects tabs', async () => {
  setVideoStudioOnlyOverride(true);
  const openMotion = vi.fn();
  const openProjects = vi.fn();
  const openTemplates = vi.fn();
  mountHost(
    <I18nProvider initialLocale="en">
      <ApplicationHeader
        settings={null}
        atExploreHome
        onSkill={vi.fn()}
        openAsset={vi.fn()}
        onCommunity={vi.fn()}
        openSettings={vi.fn()}
        openMotion={openMotion}
        openProjects={openProjects}
        projectsActive={false}
        openTemplates={openTemplates}
        templatesOpen={false}
        specialty="motion"
        onChooseStudio={vi.fn()}
        destination={null}
        motionActive
        onNavigate={vi.fn()}
      />
    </I18nProvider>,
  );
  const nav = document.querySelector('.om-app-header nav.om-creative-navigation');
  const strip = nav?.querySelector('.om-creative-strip');
  expect(nav).not.toBeNull();
  expect(strip).not.toBeNull();
  const navButtons = [...(strip?.querySelectorAll('button.om-nav-item') ?? [])];
  expect(navButtons.map(button => button.textContent?.trim())).toEqual(['Home', 'Projects', 'Templates', 'Assets']);
  expect(navButtons[0]?.getAttribute('aria-current')).toBe('page');
  expect(navButtons[1]?.getAttribute('aria-current')).toBeNull();

  await click(navButtons[1]!);
  expect(openProjects).toHaveBeenCalledTimes(1);
  await click(navButtons[0]!);
  expect(openMotion).toHaveBeenCalledTimes(1);
});

it('highlights Projects when the editor workspace route is active in focused mode', () => {
  setVideoStudioOnlyOverride(true);
  mountHost(
    <I18nProvider initialLocale="en">
      <ApplicationHeader
        settings={null}
        atExploreHome={false}
        onSkill={vi.fn()}
        openAsset={vi.fn()}
        onCommunity={vi.fn()}
        openSettings={vi.fn()}
        openMotion={vi.fn()}
        openProjects={vi.fn()}
        projectsActive
        openTemplates={vi.fn()}
        templatesOpen={false}
        specialty="motion"
        onChooseStudio={vi.fn()}
        destination={null}
        motionActive={false}
        onNavigate={vi.fn()}
      />
    </I18nProvider>,
  );
  const navButtons = [...document.querySelectorAll('.om-app-header .om-creative-strip button.om-nav-item')];
  expect(navButtons[0]?.getAttribute('aria-current')).toBeNull();
  expect(navButtons[1]?.getAttribute('aria-current')).toBe('page');
});
