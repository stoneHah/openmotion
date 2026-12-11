import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import * as tracking from './pageTracking';
import { isBrowserTrackingSuppressed } from './tracking';
import { getBrowserTrackingDeviceId } from './trackingDeviceId';
import { resetMotionTrackingIdentity } from './trackingIdentity';
import { Tooltip } from '../components/ui/Tooltip';
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import type { AccountSummary } from '../../../shared/provider-directory';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { Select } from '../components/ui/Select';
import { useMountEffect } from '../hooks/useMountEffect';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { gatewayRequest, type CloudApiError } from './gatewayClient';
import { notifyProvidersChanged } from './useProviderDirectory';
import { clearPrivateSwrCache, setPrivateSwrIdentity } from './swrCache';
import { markAuthenticatedSession } from './authRecoveryStore';
import { markOdSilentSignInResolved, optOutOfOdSilentSignIn, resetOdSilentSignInAfterSignIn, startOdSilentSignInIfEligible } from './odSilentSignIn';
import { activeAccountOffer, buildSubscriptionUrl, MULTIMODAL_CAPABILITIES, resolveDefaultConsoleUrl, subscriptionEntryId } from './accountOffer';
import { SelfHostedBillingPanel } from './SelfHostedBillingPanel';
import { AccountCreditsSummary } from './AccountCreditsSummary';
import { isDisplayablePlan, planLabel } from './BalanceEntry';
import { BLACK_FRIDAY_CAMPAIGN, blackFridayActive, useBlackFridayActive } from './campaignAttribution';
import { suppressOneTapAfterConfirmedLogout } from './googleOneTap';
import { ModelAvatar, SettingsError, SettingsLoading } from './settingsPrimitives';
import offerStyles from './GenerationOffer.module.css';
import { useShownStudioTheme } from '../utils/studioTheme';
// Same watercolor as the OpenDesign console plan card (AMR seats-plan-background), so both surfaces match.
import planCardBackground from './scene-art/plan-card-background.webp';
import {
  isDesktopApp,
  openBillingAndRefreshOnFocus,
  startDesktopBrowserLogin,
} from '../utils/platformHost';

export interface CloudWorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  role: 'owner' | 'admin' | 'editor' | 'viewer';
  externalWorkspaceId?: string | null;
}

export interface CloudAccountSummary extends AccountSummary {
  userId?: string;
  appUserId?: string | null;
  authMode?: 'oidc' | 'dev';
  authMethod?: 'session_cookie' | 'pat' | 'oauth_bearer' | 'oidc_jwt' | 'dev_bypass';
  upgradeHandoffEnabled?: boolean;
  activeWorkspace?: CloudWorkspaceSummary | null;
  workspaces?: CloudWorkspaceSummary[];
  mediaEntitlement?: 'included' | 'not-included' | 'unknown';
  modelGateway?: {
    provider: string;
    mode: 'opendesign' | 'mock';
    availableModelCount?: number;
  };
}

export interface ConnectedApplicationRecord {
  clientId: string;
  clientName: string;
  redirectHost: string;
  redirectUris: string[];
  workspaceId: string;
  scopes: string[];
  firstAuthorizedAt: string;
  lastUsedAt: string | null;
  activeTokenCount: number;
}

export interface PersonalAccessTokenRecord {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface CloudSummaryApiResponse {
  authenticated?: boolean;
  authMode?: 'oidc' | 'dev';
  authMethod?: CloudAccountSummary['authMethod'];
  upgradeHandoffEnabled?: boolean;
  consoleUrl?: string;
  user?: {
    id?: string;
    appUserId?: string | null;
    email?: string | null;
    displayName?: string | null;
    name?: string | null;
    avatarUrl?: string | null;
    planTier?: string | null;
  } | null;
  activeWorkspace?: CloudWorkspaceSummary | null;
  workspaces?: CloudWorkspaceSummary[];
  billing?: {
    plan?: string;
    mediaEntitlement?: 'included' | 'not-included' | 'unknown';
    hasBalance?: boolean;
    balanceUsd?: number | null;
    quota?: AccountSummary['quota'];
    unavailable?: boolean;
  };
  modelGateway?: {
    provider: string;
    mode: 'opendesign' | 'mock';
    availableModelCount?: number;
  };
  // Legacy AccountSummary fields (accepted for mocked unit tests)
  state?: AccountSummary['state'];
  plan?: string;
  balance?: string | number | null;
  quota?: AccountSummary['quota'];
  billingUnavailable?: boolean;
  billingError?: { status: number; code?: string };
  error?: string;
  errorCode?: AccountSummary['errorCode'];
}

const DEFAULT_PAT_SCOPES = [
  'projects:read',
  'projects:write',
  'assets:read',
  'assets:write',
  'exports:write',
  'media:generate',
  'mcp:tools',
] as const;

function normalizeBalance(value: string | number | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  return typeof value === 'number' ? String(value) : value;
}

function normalizeAccountSummary(raw: CloudSummaryApiResponse): CloudAccountSummary {
  const consoleUrl = raw.consoleUrl || resolveDefaultConsoleUrl();
  if (raw.state) {
    return {
      state: raw.state,
      userId: raw.user?.id,
      appUserId: raw.user?.appUserId ?? null,
      consoleUrl,
      user: raw.user ? { name: raw.user.name ?? raw.user.displayName ?? undefined, email: raw.user.email ?? undefined } : undefined,
      plan: raw.plan,
      balance: normalizeBalance(raw.balance),
      quota: raw.quota ?? raw.billing?.quota,
      billingUnavailable: raw.billingUnavailable,
      billingError: raw.billingError,
      error: raw.error,
      errorCode: raw.errorCode,
      authMode: raw.authMode,
      authMethod: raw.authMethod,
      upgradeHandoffEnabled: raw.upgradeHandoffEnabled,
      activeWorkspace: raw.activeWorkspace,
      workspaces: raw.workspaces,
      modelGateway: raw.modelGateway,
    };
  }
  const authenticated = Boolean(raw.authenticated && raw.user);
  const plan = raw.billing?.plan ?? raw.user?.planTier ?? undefined;
  return {
    state: authenticated ? 'signed-in' : 'signed-out',
    userId: raw.user?.id,
    appUserId: raw.user?.appUserId ?? null,
    consoleUrl,
    user: raw.user
      ? {
          name: raw.user.displayName ?? raw.user.name ?? undefined,
          email: raw.user.email ?? undefined,
        }
      : undefined,
    plan,
    balance: normalizeBalance(raw.billing?.balanceUsd),
    quota: raw.billing?.quota ?? raw.quota,
    billingUnavailable: raw.billing?.unavailable,
    billingError: raw.billingError,
    authMode: raw.authMode ?? 'oidc',
    authMethod: raw.authMethod,
    upgradeHandoffEnabled: raw.upgradeHandoffEnabled,
    activeWorkspace: raw.activeWorkspace ?? null,
    workspaces: Array.isArray(raw.workspaces) ? raw.workspaces : [],
    mediaEntitlement: raw.billing?.mediaEntitlement,
    modelGateway: raw.modelGateway,
  };
}

export function buildLoginUrl(returnTo?: string, attribution?: { hookId?: string; entryId?: string; deviceId?: string }): string {
  const target = returnTo ?? (typeof window !== 'undefined'
    ? `${window.location.pathname}${window.location.search}${window.location.hash}`
    : '/');
  const params = new URLSearchParams({ returnTo: target || '/', prompt: 'login' });
  if (attribution?.hookId) params.set('hook_id', attribution.hookId);
  if (attribution?.entryId) params.set('entry_id', attribution.entryId);
  const deviceId = attribution?.deviceId
    ?? (typeof window !== 'undefined' && !isBrowserTrackingSuppressed() ? getBrowserTrackingDeviceId() : undefined);
  if (deviceId) params.set('device_id', deviceId);
  return `/auth/login?${params.toString()}`;
}

export function upgradePlan(account: CloudAccountSummary | null | undefined): 'free' | 'go' | undefined {
  const plan = account?.state === 'signed-in' && !account.billingUnavailable ? account.plan?.trim().toLowerCase() : undefined;
  return plan === 'free' || plan === 'go' ? plan : undefined;
}

export type ResolutionTier = '1K' | '2K' | '4K';

const RESOLUTION_RANK: Record<ResolutionTier, number> = { '1K': 1, '2K': 2, '4K': 4 };

export function parseResolutionScore(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toUpperCase();
  const kMatch = /^(\d+(?:\.\d+)?)K$/.exec(trimmed);
  if (kMatch) {
    const score = Number.parseFloat(kMatch[1]!);
    return Number.isFinite(score) && score > 0 ? score : undefined;
  }
  const dimMatch = /^(\d{3,5})\s*[X×]\s*(\d{3,5})$/.exec(trimmed);
  if (dimMatch) {
    const longest = Math.max(Number.parseInt(dimMatch[1]!, 10), Number.parseInt(dimMatch[2]!, 10));
    if (Number.isFinite(longest) && longest > 0) return longest / 1024;
  }
  return undefined;
}

export function parseResolutionTier(value: unknown): ResolutionTier | undefined {
  if (typeof value !== 'string') return undefined;
  const upper = value.trim().toUpperCase();
  if (upper === '1K' || upper === '2K' || upper === '4K') return upper;
  return undefined;
}

export function imageResolutionCap(account: CloudAccountSummary | null | undefined, modelId?: string): ResolutionTier | undefined {
  if (account?.state !== 'signed-in' || account.billingUnavailable) return undefined;
  const plan = account.plan?.trim().toLowerCase();
  if (!plan) return undefined;
  if (plan === 'plus' || plan === 'go plus' || plan === 'go_plus') {
    if (modelId === 'gpt-image-2') return '2K';
    return modelId && /gpt[-_\s]?image[-_\s]?2\.0|gpt[-_\s]?2\.0/i.test(modelId) ? '2K' : '1K';
  }
  if (plan === 'pro' || plan === 'go pro' || plan === 'go_pro') return '2K';
  if (plan === 'max' || plan === 'go max' || plan === 'go_max') return '4K';
  return undefined;
}

export function exceedsResolutionCap(selectedResolution: unknown, cap: ResolutionTier | undefined): boolean {
  if (!cap) return false;
  const score = parseResolutionScore(selectedResolution);
  return Boolean(score !== undefined && score > RESOLUTION_RANK[cap]);
}

export function isInsufficientBalanceError(error: string | null | undefined): boolean {
  if (!error) return false;
  // Never show top-up CTA for rate limits, concurrency limits, timeouts, or 503/5xx outages.
  if (/\b(429|503|502|504)\b|rate[\s_-]?limit|too many requests|concurrent|service unavailable|timed?\s?out/i.test(error)) {
    return false;
  }
  return /\b402\b|insufficient[\s_-]?(balance|credit|credits|funds|quota)|balance is too low|low[\s_-]?balance|out of credits|not enough credits|余额不足|额度不足/i.test(error);
}

let cachedAccountSummary: CloudAccountSummary | null = null;
const accountSummaryListeners = new Set<(value: CloudAccountSummary | null) => void>();
let accountRequestSequence = 0;
let lastPublishedRequest = 0;

function publishAccountSummary(value: CloudAccountSummary | null, request = ++accountRequestSequence): void {
  lastPublishedRequest = request;
  cachedAccountSummary = value;
  for (const listener of accountSummaryListeners) {
    listener(value);
  }
}

/** Test hook: clear cached account summary between isolated component tests. */
export function resetAccountSummaryCacheForTest(): void {
  publishAccountSummary(null);
}

export async function refreshAccountSummary(billing: boolean, options?: {
  notifyAccountChanged?: boolean;
  isCurrent?: () => boolean;
}): Promise<CloudAccountSummary | undefined> {
  const request = ++accountRequestSequence;
  // Consumers share one account and private cache identity. Compare reads across all of them.
  const obsolete = () => request < lastPublishedRequest || options?.isCurrent?.() === false;
  let raw: CloudSummaryApiResponse;
  try {
    raw = await gatewayRequest<CloudSummaryApiResponse>('account/summary' + (billing ? '?refresh=true' : ''));
  } catch (error) {
    if (obsolete()) return;
    if ((error as CloudApiError).status !== 401) throw error;
    // A signed-out first load may still hold an OpenDesign session: keep the account loading (syncing avatar,
    // One Tap on hold) while the background sync runs, then read the account again and publish that result.
    const silentSync = startOdSilentSignInIfEligible();
    if (silentSync) {
      await silentSync;
      return refreshAccountSummary(billing, { notifyAccountChanged: options?.notifyAccountChanged });
    }
    setPrivateSwrIdentity(null);
    const signedOut = { state: 'signed-out', consoleUrl: resolveDefaultConsoleUrl(), authMode: 'oidc' } as const;
    publishAccountSummary(signedOut, request);
    return signedOut;
  }
  if (obsolete()) return;
  const account = normalizeAccountSummary(raw);
  markOdSilentSignInResolved();
  if (account.state === 'signed-in') {
    markAuthenticatedSession(true);
    resetOdSilentSignInAfterSignIn();
  }
  const scopeChanged = setPrivateSwrIdentity(account.state === 'signed-in' ? {
    userId: account.userId ?? account.user?.email ?? 'signed-in',
    workspaceId: account.activeWorkspace?.id ?? 'default',
  } : null);
  publishAccountSummary(account, request);
  if (scopeChanged || options?.notifyAccountChanged) {
    window.dispatchEvent(new CustomEvent('motion:account-changed', { detail: { accountSynced: true } }));
  }
  return account;
}

export function useAccountSummary(options?: { eager?: boolean }) {
  const eager = options?.eager ?? true;
  const [account, updateAccountState] = useState<CloudAccountSummary | null>(() => cachedAccountSummary);
  useEffect(() => {
    if (cachedAccountSummary !== null) {
      updateAccountState(cachedAccountSummary);
    }
    const listener = (value: CloudAccountSummary | null) => {
      updateAccountState(value);
    };
    accountSummaryListeners.add(listener);
    return () => {
      accountSummaryListeners.delete(listener);
    };
  }, []);
  const [error, setError] = useState(false);
  const request = useRef(0);
  const setAccount = useCallback((value: CloudAccountSummary) => {
    request.current++;
    publishAccountSummary(value);
    setError(false);
  }, []);
  const refresh = useCallback(async (billing = false, options?: { notifyAccountChanged?: boolean }): Promise<void> => {
    const current = ++request.current;
    try {
      const result = await refreshAccountSummary(billing, { ...options, isCurrent: () => current === request.current });
      if (result && current === request.current) setError(false);
    } catch {
      if (current === request.current) setError(true);
    }
  }, []);
  useEffect(() => {
    if (eager) void refresh();
    const update = (event: Event) => {
      if (event instanceof CustomEvent && (event.detail as { accountSynced?: boolean } | null)?.accountSynced) return;
      void refresh();
    };
    window.addEventListener('motion:account-changed', update);
    return () => {
      request.current++;
      window.removeEventListener('motion:account-changed', update);
    };
  }, [eager, refresh]);
  return { account, error, refresh, setAccount };
}
function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleDateString();
}

function formatUsd(value: string | null | undefined): string {
  const amount = value == null ? NaN : Number(value);
  return Number.isFinite(amount) ? '$' + amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
}

const subscriptionImageModels = [
  { id: 'gpt-image-2', name: 'GPT Image 2.0' },
  { id: 'nano-banana-2', name: 'Nano Banana 2' },
  { id: 'seedream-5.0', name: 'Seedream 5.0' },
  { id: 'seedream-5.5', name: 'Seedream 5.5' },
] as const;

type SubscriptionLinkElement = 'manage_subscription' | 'view_plans' | 'open_console' | 'recharge';
type SubscriptionLinkBuilder = (source: string, element: SubscriptionLinkElement) => {
  href: string;
  target: string;
  rel: string;
  onPointerDown: (event: MouseEvent<HTMLAnchorElement>) => void;
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
  onAuxClick: (event: MouseEvent<HTMLAnchorElement>) => void;
};

function SubscriptionGuide({ kind, children }: { kind: 'sign-in' | 'upgrade'; children: ReactNode }) {
  const { t } = useI18n();
  const headingId = useId();
  const signedOut = kind === 'sign-in';
  const offerKind = signedOut ? 'sign_in' : 'upgrade';
  const title = signedOut ? t('Sign in for {offer} on select models') : t('{offer} on select models');
  const [before, after] = title.split('{offer}');
  return (
    <section
      data-generation-offer={offerKind}
      className={offerStyles.subscriptionCard}
      data-guide={kind}
      aria-labelledby={headingId}
    >
      <div className={offerStyles.subscriptionHeading}>
        <h2 id={headingId}>
          {before}
          <span className={offerStyles.unlimitedText}>{t('7 days of unlimited use')}</span>
          {after}
        </h2>
        <span className={offerStyles.dealTag}>
          {t('Annual Pro & Max')}
        </span>
      </div>
      <div className={offerStyles.benefits}>
        <p className={offerStyles.modelSummary}>
          {subscriptionImageModels.map(({ id, name }, index) => (
            <span className={offerStyles.modelItem} key={id}>
              <ModelAvatar modelId={id} name={name} />
              {name}
              {index < subscriptionImageModels.length - 1 && (
                <span className={offerStyles.modelSeparator} aria-hidden="true">｜</span>
              )}
            </span>
          ))}
        </p>
        {kind === 'upgrade' && (
          <ul className={offerStyles.dealTags} aria-label={t('Subscription offers')}>
            <li className={offerStyles.dealTag}>
              {t('Go Max annual from')} <strong>{t('$100/mo')}</strong>
            </li>
            <li className={offerStyles.dealTag}>
              Claude / GPT <strong>{t('up to 20% off')}</strong>
            </li>
          </ul>
        )}
      </div>
      <div className={`om-settings-actions ${offerStyles.upgradeAction}`}>
        {children}
      </div>
    </section>
  );
}

/** Plan card and pay-as-you-go credits, laid out like the OpenDesign console dashboard. */
function PlanUsagePanel({
  account,
  upgradable,
  subscriptionLink,
}: {
  account: CloudAccountSummary;
  upgradable: boolean;
  subscriptionLink: SubscriptionLinkBuilder;
}) {
  const { t } = useI18n();
  // Light mode matches the OpenDesign console plan card; dark mode keeps the Studio card.
  const consoleLook = useShownStudioTheme() === 'light';
  // Before the first billing read the summary has no plan yet: show a dash, not Free, and offer no Upgrade.
  const planName = !account.plan
    ? '—'
    : account.plan.toLowerCase() === 'free'
      ? t('Free plan')
      : account.plan.charAt(0).toUpperCase() + account.plan.slice(1);
  const upgrade = upgradable && (
    consoleLook ? (
      <a className="om-plan-usage-upgrade" {...subscriptionLink('openmotion_manage_subscription', 'view_plans')}>
        <RemixIcon name="sparkling-fill" size={14} />
        {t('Upgrade')}
      </a>
    ) : (
      <a className="om-button om-plan-usage-upgrade" data-primary {...subscriptionLink('openmotion_manage_subscription', 'view_plans')}>
        <RemixIcon name="sparkling-line" size={16} />
        {t('Upgrade')}
      </a>
    )
  );
  return (
    <section className="om-card om-plan-usage" data-look={consoleLook ? 'console' : 'studio'}>
      {consoleLook ? (
        <div className="om-plan-usage-head" style={{ '--om-plan-art': `url(${planCardBackground})` } as CSSProperties}>
          <div className="om-plan-usage-identity">
            <h2>{planName}</h2>
          </div>
          <div className="om-plan-usage-actions">
            <a className="om-plan-usage-console" {...subscriptionLink('openmotion_manage_subscription', 'open_console')}>
              {t('Go to console')}
              <RemixIcon name="external-link-line" size={15} />
            </a>
            {upgrade}
          </div>
        </div>
      ) : (
        <div className="om-plan-usage-head">
          <div className="om-plan-usage-identity">
            <h2>{planName}</h2>
          </div>
          <div className="om-settings-actions">
            <a className="om-button om-plan-usage-console" {...subscriptionLink('openmotion_manage_subscription', 'open_console')}>
              {t('Go to console')}
              <RemixIcon name="external-link-line" size={15} />
            </a>
            {upgrade}
          </div>
        </div>
      )}
      <div className="om-plan-usage-quotas">
        <div className="om-plan-usage-quota" data-quota="balance">
          <h3 className="om-subtitle">{t('Available balance')}</h3>
          <div className="om-plan-usage-figure">
            <strong>{formatUsd(account.balance)}</strong>
            {consoleLook ? (
              <a className="om-plan-usage-recharge" {...subscriptionLink('openmotion_manage_subscription', 'recharge')}>
                {t('Top up')}
                <RemixIcon name="external-link-line" size={15} />
              </a>
            ) : (
              <a className="om-button om-plan-usage-recharge" data-primary {...subscriptionLink('openmotion_manage_subscription', 'recharge')}>
                {t('Top up')}
                <RemixIcon name="external-link-line" size={15} />
              </a>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export function AccountSettings({
  subscription = false,
  openProviders,
  openSubscription,
}: {
  subscription?: boolean;
  openProviders?: () => void;
  openSubscription?: () => void;
}) {
  const { t } = useI18n();
  const state = useAccountSummary();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [selfHostedBillingState, setSelfHostedBillingState] = useState<'unknown' | 'available' | 'unavailable'>('unknown');
  const handleSelfHostedBillingAvailability = useCallback((available: boolean) => {
    setSelfHostedBillingState(available ? 'available' : 'unavailable');
  }, []);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const switchInFlight = useRef(false);

  // Connected OAuth applications ("已连接的应用") state
  const [connections, setConnections] = useState<ConnectedApplicationRecord[] | null>(null);
  const [revokingClientId, setRevokingClientId] = useState<string | null>(null);

  const account = state.account;
  const signedIn = account?.state === 'signed-in';
  const isDevMode = account?.authMode === 'dev';
  const activeWorkspace = account?.activeWorkspace;
  const workspaces = account?.workspaces ?? [];
  const canSwitchWorkspace = account?.authMethod === 'session_cookie' && workspaces.length > 1
    && workspaces.some(ws => ws.id === activeWorkspace?.id);

  const loadConnections = useCallback(async () => {
    if (!signedIn || subscription) return;
    try {
      const response = await gatewayRequest<{ connections?: ConnectedApplicationRecord[] }>('connections');
      setConnections(Array.isArray(response.connections) ? response.connections : []);
    } catch {
      setConnections([]);
    }
  }, [signedIn, subscription]);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  function subscriptionLink(source: string, element: SubscriptionLinkElement) {
    const consoleUrl = state.account!.consoleUrl;
    const useUpgradeHandoff = Boolean(
      signedIn &&
      account?.authMode === 'oidc' &&
      account?.upgradeHandoffEnabled !== false &&
      !isDesktopApp(),
    );
    const buildUrl = () =>
      buildSubscriptionUrl(consoleUrl, source, {
        useUpgradeHandoff,
        targetPath: '/dashboard',
        requireAuth: signedIn,
        expectedAppUserId: account?.appUserId ?? null,
      });
    const open = (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.detail === 0 && event.button === 0) event.currentTarget.href = buildUrl();
      // The address this click opens: prepared on pointer down, or just above for keyboard activation. The click reports
      // its od_entry_id so the click joins the Pricing visit and payment.
      const targetUrl = event.currentTarget.href;
      const entryId = subscriptionEntryId(targetUrl);
      tracking.reportSettingsClick('account', element, {
        hook_id: 'settings_subscription',
        ...(entryId ? { entry_id: entryId } : {}),
        ...(element === 'view_plans' && blackFridayActive() ? { campaign_id: BLACK_FRIDAY_CAMPAIGN } : {}),
      });
      if (isDesktopApp() && (event.button === 0 || event.button === 1)) {
        event.preventDefault();
        void openBillingAndRefreshOnFocus(targetUrl, () => {
          void state.refresh(true);
        });
      }
    };
    return {
      href: buildUrl(),
      target: '_blank',
      rel: 'noreferrer',
      onPointerDown: (event: MouseEvent<HTMLAnchorElement>) => { event.currentTarget.href = buildUrl(); },
      onClick: open,
      onAuxClick: (event: MouseEvent<HTMLAnchorElement>) => { if (event.button === 1) open(event); },
    };
  }

  function signInWithOidc() {
    tracking.reportSettingsClick('account', 'sign_in', { hook_id: 'settings_signin' });
    const loginUrl = buildLoginUrl(undefined, { hookId: 'settings_signin' });
    if (isDesktopApp()) {
      void startDesktopBrowserLogin({ loginUrl }).then(result => {
        if (!result.ok) {
          toast.showToast(result.error || t('Could not start sign-in'), 'error', 'feedback');
        }
      });
      return;
    }
    window.location.assign(loginUrl);
  }

  async function signOut() {
    tracking.reportSettingsClick('account', 'sign_out');
    setBusy(true);
    try {
      const response = await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
      if (!response.ok) throw new Error(t('Could not sign out'));
      suppressOneTapAfterConfirmedLogout();
      optOutOfOdSilentSignIn();
      markAuthenticatedSession(false);
      // Publish signed-out before clearing private data so the page switches in one render (no sign-out flash).
      state.setAccount({ state: 'signed-out', consoleUrl: account?.consoleUrl || resolveDefaultConsoleUrl(), authMode: account?.authMode ?? 'oidc' });
      clearPrivateSwrCache();
      resetMotionTrackingIdentity();
      notifyProvidersChanged();
      window.dispatchEvent(new Event('motion:account-changed'));
      toast.showToast(t('Signed out'), 'info');
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not update account'), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function refreshBilling() {
    tracking.reportSettingsClick('account', 'refresh_billing');
    setRefreshing(true);
    try {
      await state.refresh(true);
      notifyProvidersChanged();
    } finally {
      setRefreshing(false);
    }
  }

  async function switchWorkspace(workspaceId: string) {
    if (switchInFlight.current || !canSwitchWorkspace || workspaceId === activeWorkspace?.id
      || !workspaces.some(ws => ws.id === workspaceId)) return;
    switchInFlight.current = true;
    setSwitchingWorkspace(true);
    try {
      await gatewayRequest('account/workspaces/switch', 'POST', { workspaceId });
      clearPrivateSwrCache();
      await state.refresh(true, { notifyAccountChanged: true });
      notifyProvidersChanged();
      toast.showToast(t('Workspace switched'), 'info');
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not switch workspace'), 'error');
    } finally {
      switchInFlight.current = false;
      setSwitchingWorkspace(false);
    }
  }

  async function revokeConnection(clientId: string) {
    setRevokingClientId(clientId);
    try {
      await gatewayRequest(`connections/${encodeURIComponent(clientId)}`, 'DELETE');
      await loadConnections();
      toast.showToast(t('Connection revoked'), 'info');
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not revoke connection'), 'error');
    } finally {
      setRevokingClientId(null);
    }
  }

  const signIn = (
    <Button variant="ghost" className="om-button h-auto" data-primary disabled={busy} onClick={signInWithOidc}>
      <RemixIcon name="login-box-line" size={17} />
      {t('Sign in')}
    </Button>
  );

  const signedOutGuide = !signedIn;
  const campaign = useBlackFridayActive();
  const plan = signedIn && !account?.billingUnavailable ? account?.plan?.trim().toLowerCase() : undefined;
  const freeOrGoPlan = plan === 'free' || plan === 'go';
  const mediaIncluded = signedIn && !account?.billingUnavailable && account?.mediaEntitlement === 'included';
  const noAvailableModels = signedIn && !isDevMode && account?.modelGateway?.availableModelCount === 0;
  const upgradeGuide = freeOrGoPlan || (noAvailableModels && !mediaIncluded);
  const showBlackFridayUpgradeCard = campaign && freeOrGoPlan;
  const desktopBillingHint = isDesktopApp() && selfHostedBillingState === 'unavailable' && (
    <p className="om-muted" data-desktop-billing-hint="true">
      {account?.user?.email
        ? t(
            'Opens in your browser. Verify you are signed in as {account}, then click Refresh when you return.',
            { account: account.user.email },
          )
        : t(
            'Opens in your browser. Verify you are signed into the same account there, then click Refresh when you return.',
          )}
    </p>
  );
  const offer = activeAccountOffer();
  const capabilities = (
    <ul className="om-account-capabilities" aria-label={t('Multimodal')}>
      {MULTIMODAL_CAPABILITIES.map(item => (
        <li key={item.label}><RemixIcon name={item.icon} size={16} />{t(item.label)}</li>
      ))}
    </ul>
  );
  const offerNote = offer && (
    <p className="om-account-offer">
      <RemixIcon name="sparkling-fill" size={15} />
      <strong>{t(offer.title)}</strong>
      {offer.detail && <span>{t(offer.detail)}</span>}
    </p>
  );
  const name = account?.user?.name?.trim();
  const email = account?.user?.email;
  const named = Boolean(name) && name!.toLowerCase() !== email?.toLowerCase();
  const showWorkspaces = workspaces.length > 1;
  const displayPlanName =
    signedIn && !account?.billingUnavailable && isDisplayablePlan(account?.plan)
      ? planLabel(account.plan, t, { suffix: false })
      : null;
  const displayBalance =
    signedIn && !account?.billingUnavailable && account?.balance != null
      ? formatUsd(account.balance)
      : null;

  return (
    <div className="om-settings-page">
      {state.error ? <SettingsError retry={() => void state.refresh(true)} /> : !account ? <SettingsLoading /> : (
        <>
          {subscription ? (
            <AccountCreditsSummary signedIn={signedIn} name={name} email={email} isDevMode={isDevMode} />
          ) : (
            <div className="om-account-identity">
              <span className="om-avatar"><RemixIcon name="user-3-line" size={36} /></span>
              <h1 className="om-title">{named ? name : email || t('Your OpenDesign account')}</h1>
              <p className="om-muted">{(named && email) || t('Your creative workspace, connected.')}</p>
            </div>
          )}

          {isDevMode && !subscription && (
            <section className="om-card om-card-stack" role="status" data-dev-mode="true">
              <div className="om-settings-row">
                <h2 className="om-subtitle">{t('Local Dev Mode')}</h2>
                <span className="om-badge" data-active="true">AUTH_MODE=dev</span>
              </div>
              <p className="om-muted">{t('Authentication is bypassed for local Docker Compose development. A single local owner workspace is active; switch to AUTH_MODE=oidc for multi-user cloud deployments.')}</p>
            </section>
          )}

          {signedOutGuide && (
            campaign ? (
              <SubscriptionGuide kind="sign-in">
                <Button variant="plain" title={t('Sign in')} disabled={busy} onClick={signInWithOidc}>
                  {t('Sign in now')}
                  <RemixIcon name="arrow-right-up-line" size={14} />
                </Button>
              </SubscriptionGuide>
            ) : (
              <section className="om-card om-plan-guide" data-guide="sign-in">
                <div className="om-plan-guide-head">
                  <h2 className="om-title">{t('Sign in to start multimodal generation')}</h2>
                  <span className="om-badge" data-active="true">{t('Plus and above')}</span>
                </div>
                <p className="om-muted">{t('Sign in to access your workspace and personal access tokens.')}</p>
                {capabilities}
                {offerNote}
                <div className="om-settings-actions">{signIn}</div>
              </section>
            )
          )}

          {upgradeGuide && (
            showBlackFridayUpgradeCard ? (
              <SubscriptionGuide kind="upgrade">
                <a {...subscriptionLink('openmotion_manage_subscription', 'view_plans')}>
                  {t('Upgrade to Plus', undefined, 'subscription offer')}
                  <RemixIcon name="arrow-right-up-line" size={14} />
                </a>
              </SubscriptionGuide>
            ) : (
              <section className="om-card om-plan-guide" data-guide="upgrade">
                <div className="om-plan-guide-head">
                  <h2 className={freeOrGoPlan ? 'om-title om-plan-name' : 'om-title'}>
                    {plan === 'free' ? t('Free plan') : plan === 'go' ? 'Go' : t('No media models available yet')}
                  </h2>
                  <span className="om-badge" data-active={!freeOrGoPlan ? 'true' : undefined}>
                    {freeOrGoPlan ? t('Current plan') : t('Plus and above')}
                  </span>
                </div>
                <p className="om-muted">{t('Upgrade to Plus to generate images, video, voiceovers and music. Pro and Max include them too.')}</p>
                {capabilities}
                {offerNote}
                <div className="om-settings-actions">
                  <a className="om-button" data-primary {...subscriptionLink('openmotion_manage_subscription', 'view_plans')}>
                    <RemixIcon name="sparkling-line" size={16} />{t('Upgrade to Plus')}<RemixIcon name="external-link-line" size={15} />
                  </a>
                  <a className="om-button" {...subscriptionLink('openmotion_manage_subscription', 'manage_subscription')}>
                    {t('Manage subscription')}<RemixIcon name="external-link-line" size={15} />
                  </a>
                </div>
                {desktopBillingHint}
              </section>
            )
          )}

          {subscription ? (
            <section className="om-settings-section">
              <div className="om-settings-row">
                <h2 className="om-subtitle">{t('Subscription & usage')}</h2>
                {signedIn && (
                  <Tooltip label={t('Refresh account')} wrap>
                    <IconButton
                      variant="ghost"
                      className="motion-icon-button"
                      aria-label={t('Refresh account')}
                      disabled={refreshing}
                      aria-busy={refreshing}
                      onClick={() => void refreshBilling()}
                      icon={<RemixIcon name={refreshing ? 'loader-4-line' : 'refresh-line'} size={17} className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />}
                    />
                  </Tooltip>
                )}
              </div>
              {signedIn && <SelfHostedBillingPanel onAvailabilityChange={handleSelfHostedBillingAvailability} />}
              {signedIn && !account.billingUnavailable && selfHostedBillingState === 'unavailable' && (
                <PlanUsagePanel
                  account={account}
                  upgradable={!freeOrGoPlan && Boolean(plan) && plan !== 'max'}
                  subscriptionLink={subscriptionLink}
                />
              )}
              {!signedIn && (
                <div className="om-account-metrics">
                  <div className="om-card">
                    <span className="om-muted">{t('Current plan')}</span>
                    <h3 className="om-title">—</h3>
                    <p className="om-muted">{t('Sign in to view your plan')}</p>
                  </div>
                  <div className="om-card">
                    <span className="om-muted">{t('Available balance')}</span>
                    <h3 className="om-title">—</h3>
                    <p className="om-muted">{t('Sign in to view usage')}</p>
                  </div>
                </div>
              )}
              {signedIn && account.billingUnavailable && (
                <div className="om-settings-row">
                  <p className="om-muted">
                    {t(account.billingError?.status === 403
                      ? 'The billing service declined this request. Open Manage subscription to check your plan in OpenDesign.'
                      : noAvailableModels
                        ? "Couldn't load your plan and balance. No media models are currently available for this workspace — check or upgrade your plan in OpenDesign."
                        : "Couldn't load your plan and balance. Account models are unaffected and can be used as usual.")}
                  </p>
                  <Button variant="ghost" className="om-button h-auto" disabled={refreshing} aria-busy={refreshing} onClick={() => void refreshBilling()}>
                    <RemixIcon name={refreshing ? 'loader-4-line' : 'refresh-line'} size={15} className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined} />
                    {t('Refresh')}
                  </Button>
                </div>
              )}
              {signedIn && account.billingUnavailable && !upgradeGuide && (
                <a className="om-button" {...subscriptionLink('openmotion_manage_subscription', 'manage_subscription')}>
                  {t('Manage subscription')}<RemixIcon name="external-link-line" size={15} />
                </a>
              )}
              {signedIn && (!upgradeGuide || showBlackFridayUpgradeCard) && desktopBillingHint}
            </section>
          ) : (
            <>
              {signedIn && (
                <section className="om-card om-account-summary">
                  <div>
                    <h2 className="om-subtitle">{t(isDevMode ? 'Local developer session' : 'Connected to OpenDesign')}</h2>
                    <p className="om-muted">
                      {t(isDevMode
                        ? 'Running in local development mode with the default local workspace.'
                        : 'Signed in via OpenDesign OIDC. Your workspace, personal access tokens and model gateway stay in sync.')}
                    </p>
                    {(displayPlanName || displayBalance || (showWorkspaces && account.activeWorkspace)) && (
                      <div className="om-settings-tags">
                        {displayPlanName && (
                          <span className="om-badge" data-active="true" data-account-plan>{displayPlanName}</span>
                        )}
                        {displayBalance && (
                          <span className="om-badge" data-account-balance>{t('Available balance')} · {displayBalance}</span>
                        )}
                        {showWorkspaces && account.activeWorkspace && (
                          <>
                            <span className="om-badge">{account.activeWorkspace.name}</span>
                            <span className="om-badge">{t(account.activeWorkspace.role)}</span>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  {(openSubscription || !isDevMode) && (
                    <div className="om-settings-actions">
                      {openSubscription && (
                        <Button variant="ghost" className="om-button h-auto" onClick={openSubscription}>
                          {t('Subscription & usage')}<RemixIcon name="arrow-right-line" size={15} />
                        </Button>
                      )}
                      {!isDevMode && (
                        <Button variant="ghost" className="om-button h-auto" onClick={() => void signOut()} disabled={busy}>
                          {t('Sign out')}
                        </Button>
                      )}
                    </div>
                  )}
                </section>
              )}

              <section className="om-card om-settings-row">
                <div>
                  <h2 className="om-subtitle">{t('Unified model gateway')}</h2>
                  <p className="om-muted">{t('All image, video, speech and music generation routes through the OpenDesign platform gateway. No third-party API keys are required.')}</p>
                </div>
                {openProviders && (
                  <Button variant="ghost" className="om-button h-auto" onClick={openProviders}>
                    {t('Model gateway')}<RemixIcon name="arrow-right-line" size={15} />
                  </Button>
                )}
              </section>

              {signedIn && activeWorkspace && showWorkspaces && (
                <section className="om-card min-w-0" aria-label={t('Workspaces')}>
                  <div className="om-preference-row">
                    <h2 className="om-subtitle">{t('Workspaces')}</h2>
                    <div className="om-label w-full min-w-0 sm:w-1/2">
                      {canSwitchWorkspace ? (
                        <Select
                          label={t('Switch workspace')}
                          value={activeWorkspace.id}
                          options={workspaces.map(ws => ({ value: ws.id, label: ws.name, description: `${ws.slug} · ${t(ws.role)}` }))}
                          disabled={switchingWorkspace}
                          onCommit={switchWorkspace}
                        />
                      ) : <strong className="wrap-anywhere">{activeWorkspace.name}</strong>}
                      <span className="om-muted wrap-anywhere" aria-live="polite">
                        {switchingWorkspace ? t('Switching…') : `${activeWorkspace.slug} · ${t(activeWorkspace.role)}`}
                      </span>
                    </div>
                  </div>
                </section>
              )}

              {signedIn && (
                <section id="account-connections" className="om-settings-section" aria-label={t('Connected applications')}>
                  <div className="om-settings-row">
                    <div>
                      <h2 className="om-subtitle">{t('Connected applications')}</h2>
                      <p className="om-muted">{t('External MCP agents (such as Codex or Claude Code) authorized to connect to your OpenDesign Workbench. Revoking an app immediately invalidates all of its access and refresh tokens.')}</p>
                    </div>
                    <Tooltip label={t('Refresh connections')} wrap>
                      <IconButton
                        variant="ghost"
                        className="motion-icon-button"
                        aria-label={t('Refresh connections')}
                        onClick={() => void loadConnections()}
                        icon={<RemixIcon name="refresh-line" size={17} />}
                      />
                    </Tooltip>
                  </div>
                  <div className="om-card om-card-stack">
                    {!connections || connections.length === 0 ? (
                      <p className="om-muted">{t('No connected applications yet.')}</p>
                    ) : (
                      connections.map(conn => (
                        <div className="om-preference-row" key={conn.clientId}>
                          <div>
                            <strong>{conn.clientName}</strong>
                            <p className="om-muted">
                              {conn.redirectHost} · {t('Authorized')}: {formatDate(conn.firstAuthorizedAt)} · {t('Last used')}: {formatDate(conn.lastUsedAt)}
                            </p>
                          </div>
                          <Button
                            variant="ghost"
                            className="om-button h-auto"
                            disabled={revokingClientId === conn.clientId}
                            onClick={() => void revokeConnection(conn.clientId)}
                          >
                            {t(revokingClientId === conn.clientId ? 'Revoking…' : 'Revoke')}
                          </Button>
                        </div>
                      ))
                    )}
                  </div>
                </section>
              )}

              {signedIn && (
                <WorkspaceTokens
                  key={`${account.userId ?? account.user?.email ?? ''}:${activeWorkspace?.id ?? ''}`}
                  switchingWorkspace={switchingWorkspace}
                  showToast={toast.showToast}
                />
              )}
            </>
          )}
        </>
      )}
      <StudioToastViewport {...toast} />
    </div>
  );
}

function WorkspaceTokens({ switchingWorkspace, showToast }: {
  switchingWorkspace: boolean;
  showToast: ReturnType<typeof useToast>['showToast'];
}) {
  const { t } = useI18n();
  const mounted = useRef(true);
  const latestRead = useRef(0);
  const [tokens, setTokens] = useState<PersonalAccessTokenRecord[] | null>(null);
  const [tokensError, setTokensError] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenExpiryDays, setTokenExpiryDays] = useState('90');
  const [creatingToken, setCreatingToken] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [createdToken, setCreatedToken] = useState<{ token: string; name: string } | null>(null);

  async function loadTokens() {
    if (!mounted.current) return;
    const request = ++latestRead.current;
    try {
      const response = await gatewayRequest<{ tokens: PersonalAccessTokenRecord[] }>('tokens');
      if (request !== latestRead.current) return;
      setTokens(Array.isArray(response.tokens) ? response.tokens : []);
      setTokensError(false);
    } catch {
      if (request === latestRead.current) setTokensError(true);
    }
  }

  useMountEffect(() => {
    mounted.current = true;
    void loadTokens();
    return () => {
      mounted.current = false;
      latestRead.current++;
    };
  });

  function notify(message: string, tone: 'info' | 'error') {
    if (mounted.current) showToast(message, tone);
  }

  async function createToken(event: FormEvent) {
    event.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed) {
      notify(t('Enter a name for this token'), 'error');
      return;
    }
    setCreatingToken(true);
    try {
      const expiresInDays = tokenExpiryDays === 'never' ? undefined : Number(tokenExpiryDays);
      // Omit explicit `scopes` so `createPat()` intersects DEFAULT_PAT_SCOPES with the user's live workspace role (incl. viewers).
      const response = await gatewayRequest<{
        id?: string;
        name?: string;
        token: string;
        scopes?: string[];
        record?: PersonalAccessTokenRecord;
      }>('tokens', 'POST', {
        name: trimmed,
        ...(expiresInDays ? { expiresInDays } : {}),
      });
      if (!mounted.current) return;
      setCreatedToken({ token: response.token, name: response.name ?? response.record?.name ?? trimmed });
      setTokenName('');
      await loadTokens();
      notify(t('Personal access token created'), 'info');
    } catch (error) {
      notify(error instanceof Error ? error.message : t('Could not create token'), 'error');
    } finally {
      setCreatingToken(false);
    }
  }

  async function revokeToken(id: string) {
    setRevokingId(id);
    try {
      await gatewayRequest(`tokens/${encodeURIComponent(id)}`, 'DELETE');
      await loadTokens();
      notify(t('Token revoked'), 'info');
    } catch (error) {
      notify(error instanceof Error ? error.message : t('Could not revoke token'), 'error');
    } finally {
      setRevokingId(null);
    }
  }

  async function copyCreatedToken() {
    if (!createdToken) return;
    try {
      await navigator.clipboard.writeText(createdToken.token);
      notify(t('Token copied'), 'info');
    } catch {
      notify(t('Could not copy token'), 'error');
    }
  }

  const activeTokens = (tokens ?? []).filter(item => !item.revokedAt);

  return (
    <section id="account-tokens" className="om-settings-section" aria-label={t('Personal access tokens')} inert={switchingWorkspace}>
      <div className="om-settings-row">
        <div>
          <h2 className="om-subtitle">{t('Personal access tokens')}</h2>
          <p className="om-muted">{t('Use a Bearer token to connect external MCP Agents over Streamable HTTP (/mcp) when OAuth 2.1 is unavailable.')}</p>
        </div>
        <Tooltip label={t('Refresh tokens')} wrap>
          <IconButton
            variant="ghost"
            className="motion-icon-button"
            aria-label={t('Refresh tokens')}
            onClick={() => void loadTokens()}
            icon={<RemixIcon name="refresh-line" size={17} />}
          />
        </Tooltip>
      </div>

      {createdToken && (
        <div className="om-card om-card-stack" role="status" data-pat-created="true">
          <div className="om-settings-row">
            <strong>{t('Copy your new token now')} · {createdToken.name}</strong>
            <div className="om-settings-actions">
              <Button variant="ghost" className="om-button h-auto" data-primary onClick={() => void copyCreatedToken()}>
                <RemixIcon name="file-copy-line" size={15} />{t('Copy token')}
              </Button>
              <IconButton
                variant="ghost"
                className="motion-icon-button"
                aria-label={t('Dismiss')}
                onClick={() => setCreatedToken(null)}
                icon={<RemixIcon name="close-line" size={16} />}
              />
            </div>
          </div>
          <p className="om-muted">{t('For security, this token is shown once and cannot be retrieved later.')}</p>
          <code className="om-inset">{createdToken.token}</code>
        </div>
      )}

      <form className="om-card om-card-stack" onSubmit={event => void createToken(event)}>
        <div className="om-settings-row">
          <label className="om-label" style={{ flex: 1 }}>
            {t('Token name')}
            <span className="om-field">
              <input
                type="text"
                value={tokenName}
                onChange={event => setTokenName(event.target.value)}
                placeholder={t('e.g. Cursor laptop or CI runner')}
                aria-label={t('Token name')}
                maxLength={80}
              />
            </span>
          </label>
          <div className="om-label">
            {t('Expiration')}
            <Select
              label={t('Expiration')}
              value={tokenExpiryDays}
              onCommit={setTokenExpiryDays}
              options={[
                { value: '30', label: t('30 days') },
                { value: '90', label: t('90 days') },
                { value: '365', label: t('1 year') },
                { value: 'never', label: t('No expiration') },
              ]}
            />
          </div>
        </div>
        <div className="om-settings-row">
          <span className="om-muted">{t('Scopes')}: {DEFAULT_PAT_SCOPES.join(', ')}</span>
          <Button variant="ghost" className="om-button h-auto" data-primary type="submit" disabled={creatingToken || !tokenName.trim()}>
            <RemixIcon name="lock-line" size={15} />
            {t(creatingToken ? 'Creating token…' : 'Create token')}
          </Button>
        </div>
      </form>

      <div className="om-card om-card-stack">
        {tokensError ? (
          <p className="om-muted">{t('Could not load personal access tokens.')}</p>
        ) : tokens === null ? (
          <p className="om-muted">{t('Loading tokens…')}</p>
        ) : activeTokens.length === 0 ? (
          <p className="om-muted">{t('No active personal access tokens yet.')}</p>
        ) : (
          activeTokens.map(item => (
            <div className="om-preference-row" key={item.id}>
              <div>
                <strong>{item.name}</strong>
                <p className="om-muted">
                  <code>{item.tokenPrefix}…</code> · {t('Created')} {formatDate(item.createdAt)} · {t('Expires')} {item.expiresAt ? formatDate(item.expiresAt) : t('Never')}
                  {item.lastUsedAt ? ` · ${t('Last used')} ${formatDate(item.lastUsedAt)}` : ''}
                </p>
              </div>
              <Button
                variant="ghost"
                className="om-button h-auto"
                disabled={revokingId === item.id}
                onClick={() => void revokeToken(item.id)}
              >
                {t(revokingId === item.id ? 'Revoking…' : 'Revoke')}
              </Button>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
