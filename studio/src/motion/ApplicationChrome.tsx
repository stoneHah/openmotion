import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type { ExploreCommunity } from '../../../shared/studio-catalog';
import { BrandLogo } from '../../../packages/design-system/react/BrandLogo';
import { brand } from '../../../packages/design-system/index.js';
import { RemixIcon } from '../icons/RemixIcons';
import { Menu, MenuItem, MenuSeparator, MenuSubmenu, MenuRadioGroup, MenuRadioItem } from '../components/ui/Menu';
import { Tooltip } from '../components/ui/Tooltip';
import { languages, useI18n, type Locale } from '../i18n/I18n';
import { setStudioTheme, useStudioThemePreference } from '../utils/studioTheme';
import { getDesktopHostBridge, isDesktopApp, startDesktopBrowserLogin, useDesktopChrome, useDesktopUpdateState } from '../utils/platformHost';
import { HOST_CAPABILITIES } from '../../../shared/desktop-contract';
import { useWorkspaceChrome } from './WorkspaceFrame';
import { buildLoginUrl, useAccountSummary } from './AccountSettings';
import { resolveDefaultConsoleUrl } from './accountOffer';
import { suppressOneTapAfterConfirmedLogout } from './googleOneTap';
import { clearPrivateSwrCache } from './swrCache';
import { markAuthenticatedSession, saveAuthPendingDraft } from './authRecoveryStore';
import { optOutOfOdSilentSignIn, useOdSilentSignInPending } from './odSilentSignIn';
import { clickMethod, clickOption, trackStudioClick } from './editorTracking';
import { resetMotionTrackingIdentity, syncMotionTrackingIdentity } from './trackingIdentity';
import type { SettingsSection } from './workspacePageRouting';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { setObservabilityContext } from '@openmotion/observability/browser';

import { CreativeNavigation, type CreativeNavigationProps } from './CreativeNavigation';
import type { CreativePage } from './exploreTracking';
import { AccountAvatar, BalanceMenuItem, isDisplayablePlan, planLabel, quotaShare } from './BalanceEntry';
import balanceStyles from './BalanceEntry.module.css';
import { PricingEntry } from './PricingEntry';
import { RechargeEntry } from './RechargeEntry';
import { WorkspaceResourceActions } from './WorkspaceResourceActions';
import { WorkspaceSearch } from './WorkspaceSearch';
import { preloadWorkspacePage } from '../router/lazyPages';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { isVideoStudioOnlyMode } from '../../../shared/product-profile';

const avatarSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const themeLabels = { light: 'Light', dark: 'Dark', system: 'System' } as const;

export function ApplicationHeader({ settings, atExploreHome, onSkill, openAsset, onCommunity, openSettings, openMotion, openProjects, projectsActive, openTemplates, templatesOpen, rechargeActive, openRecharge, ...navigation }: CreativeNavigationProps & {
  onSkill: (id: string) => void;
  atExploreHome: boolean;
  settings: SettingsSection | null;
  openSettings: (section: SettingsSection) => void;
  openMotion?: () => void;
  openProjects?: () => void;
  projectsActive?: boolean;
  openTemplates?: (trigger?: HTMLElement) => void;
  templatesOpen?: boolean;
  rechargeActive?: boolean;
  openRecharge?: () => void;
  openAsset: (assetId: string, version: string) => void;
  onCommunity: (community: ExploreCommunity) => void;
}) {
  const { t } = useI18n();
  const videoStudioOnly = isVideoStudioOnlyMode();
  const brandKitEnabled = useCloudFeatureEnabled('brandKit');
  const { openAssets, openHome, assetsOpen } = useWorkspaceChrome();
  const homeHint = atExploreHome ? undefined : t(videoStudioOnly ? 'Home' : 'Back to Explore');
  const videoHomeActive = Boolean(navigation.motionActive && !projectsActive && !assetsOpen && !templatesOpen && !settings);
  const videoProjectsActive = Boolean(projectsActive && !assetsOpen && !templatesOpen && !settings);
  const header = useRef<HTMLElement>(null);
  const desktopChrome = useDesktopChrome();
  const desktopBridge = getDesktopHostBridge();
  const [compactActions, setCompactActions] = useState(false);
  const desktopInsetTotal = desktopChrome ? desktopChrome.insetLeft + desktopChrome.insetRight : 0;
  const compactActionThreshold = desktopInsetTotal > 0 ? 640 : 560;
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setCompactActions(entry.contentRect.width <= compactActionThreshold));
    observer.observe(header.current!);
    return () => observer.disconnect();
  }, [compactActionThreshold]);

  function workspaceActions(closeMenu?: () => void) {
    return <>
      <WorkspaceSearch onChoose={closeMenu} onSkill={onSkill} destination={navigation.destination} onLibrary={openAssets} onAccount={() => openSettings('account')} onAsset={openAsset} onScene={navigation.onNavigate} onStudio={navigation.onChooseStudio} onCommunity={onCommunity} />
      <WorkspaceResourceActions onBrandKit={brandKitEnabled ? () => openSettings('brand-kit') : undefined} brandKitOpen={brandKitEnabled && settings === 'brand-kit'} closeMenu={closeMenu} />
    </>;
  }

  return <header ref={header} className="om-app-header">
    <Tooltip label={homeHint} side="bottom"><Button variant="plain" type="button" className="om-nav-item om-app-brand" onPointerEnter={() => preloadWorkspacePage(videoStudioOnly ? 'motion' : 'explore')} onFocus={() => preloadWorkspacePage(videoStudioOnly ? 'motion' : 'explore')} onClick={openHome} aria-label={homeHint ? `${brand.editorName} · ${homeHint}` : brand.editorName}><BrandLogo variant="editor" compact /></Button></Tooltip>
    {videoStudioOnly ? (
      <nav className="om-creative-navigation" aria-label={t('Primary navigation')}>
        <div className="om-creative-strip">
          <Button
            variant="plain"
            type="button"
            className="om-nav-item"
            aria-current={videoHomeActive ? 'page' : undefined}
            onPointerEnter={() => preloadWorkspacePage('motion')}
            onFocus={() => preloadWorkspacePage('motion')}
            onClick={() => (openMotion ? openMotion() : openHome())}
          >
            {t('Home')}
          </Button>
          <Button
            variant="plain"
            type="button"
            className="om-nav-item"
            aria-current={videoProjectsActive ? 'page' : undefined}
            onClick={() => openProjects?.()}
          >
            {t('Projects')}
          </Button>
          <Button
            variant="plain"
            type="button"
            className="om-nav-item"
            aria-current={templatesOpen ? 'page' : undefined}
            onClick={(event) => openTemplates?.(event.currentTarget)}
          >
            {t('Templates')}
          </Button>
          <Button
            variant="plain"
            type="button"
            className="om-nav-item"
            aria-current={assetsOpen ? 'page' : undefined}
            onPointerEnter={() => preloadWorkspacePage('assets')}
            onFocus={() => preloadWorkspacePage('assets')}
            onClick={openAssets}
          >
            {t('Assets')}
          </Button>
        </div>
      </nav>
    ) : (
      <CreativeNavigation {...navigation} overflowActions={compactActions ? workspaceActions : undefined} />
    )}
    <div className="om-app-header-actions">
      {!videoStudioOnly && (
        <>
          {!compactActions && workspaceActions()}
          <PricingEntry trackingPage={navigation.trackingPage} />
        </>
      )}
      {openRecharge && <RechargeEntry active={rechargeActive} onOpen={openRecharge} />}
      <ApplicationPreferencesMenu />
      <ApplicationAccountMenu settings={settings} openSettings={openSettings} openRecharge={openRecharge} onSignOut={openHome} trackingPage={navigation.trackingPage} />
      {desktopChrome?.customWindowControls && desktopBridge && (
        <div className="om-desktop-window-controls" role="group" aria-label={t('Window controls')}>
          <IconButton
            variant="plain"
            type="button"
            className="om-nav-item"
            aria-label={t('Minimize window')}
            onClick={() => void desktopBridge.invoke(HOST_CAPABILITIES.WINDOW, 'minimize')}
            icon={<RemixIcon name="subtract-line" size={14} />}
          />
          <IconButton
            variant="plain"
            type="button"
            className="om-nav-item"
            aria-label={t(desktopChrome.maximized ? 'Restore window' : 'Maximize window')}
            onClick={() => void desktopBridge.invoke(HOST_CAPABILITIES.WINDOW, 'toggleMaximize')}
            icon={<RemixIcon name={desktopChrome.maximized ? 'checkbox-multiple-blank-line' : 'checkbox-blank-line'} size={13} />}
          />
          <IconButton
            variant="plain"
            type="button"
            className="om-nav-item om-desktop-window-close"
            aria-label={t('Close window')}
            onClick={() => void desktopBridge.invoke(HOST_CAPABILITIES.WINDOW, 'close')}
            icon={<RemixIcon name="close-line" size={14} />}
          />
        </div>
      )}
    </div>
  </header>;
}

export function WorkspaceUtilityActions({ openSettings }: { openSettings: (section: SettingsSection) => void }) {
  const { t } = useI18n();
  const item = (label: string, icon: string, action: () => void) => (
    <Tooltip label={t(label)} side="top">
      <IconButton variant="ghost" className="motion-icon-button" aria-label={t(label)} onPointerEnter={() => preloadWorkspacePage('settings')} onFocus={() => preloadWorkspacePage('settings')} onClick={action} icon={<RemixIcon name={icon} size={18} />} />
    </Tooltip>
  );
  return <nav className="motion-sidebar-utilities" aria-label={t('Application navigation')}>
    {item('Settings', 'settings-3-line', () => openSettings('general'))}
    {item('Model gateway', 'brain-line', () => openSettings('providers'))}
    {item('Help', 'question-line', () => openSettings('help'))}
  </nav>;
}

export function ApplicationPreferencesMenu() {
  const { t, locale, setLocale } = useI18n();
  const theme = useStudioThemePreference();
  return (
    <Menu
      tooltip={t('Interface preferences')}
      modal={false}
      side="bottom"
      align="end"
      aria-label={t('Interface preferences')}
      className="om-selection-panel om-menu-panel"
      trigger={<IconButton variant="plain" type="button" className="om-nav-item" aria-label={t('Interface preferences')} icon={<RemixIcon name="settings-3-line" size={16} />} />}
    >
      <MenuSubmenu aria-label={t('Appearance')} className="om-selection-panel om-menu-panel" label={<span className="om-menu-label"><RemixIcon name="sun-line" size={16} />{t('Appearance')}</span>} detail={t(themeLabels[theme])}>
        <MenuRadioGroup value={theme}>
          {(['light', 'dark', 'system'] as const).map(value => (
            <MenuRadioItem key={value} value={value} closeOnClick onClick={event => {
              if (theme === value) return;
              trackStudioClick('settings', 'theme_toggle', undefined, clickMethod(event), clickOption(value));
              setStudioTheme(value);
            }}>
              {t(themeLabels[value])}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubmenu>
      <MenuSubmenu
        aria-label={t('Language')}
        className="om-selection-panel om-menu-panel"
        label={<span className="om-menu-label"><RemixIcon name="global-line" size={16} />{t('Language')}</span>}
        detail={languages.find(language => language.locale === locale)?.label}
      >
        <MenuRadioGroup value={locale} onValueChange={value => setLocale(value as Locale)}>
          {languages.map(language => <MenuRadioItem key={language.locale} value={language.locale} closeOnClick>{language.label}</MenuRadioItem>)}
        </MenuRadioGroup>
      </MenuSubmenu>
    </Menu>
  );
}

export function ApplicationAccountMenu({ settings, openSettings, openRecharge, onSignOut, trackingPage }: {
  settings: SettingsSection | null;
  openSettings: (section: SettingsSection) => void;
  openRecharge?: () => void;
  onSignOut?: () => void;
  trackingPage?: CreativePage;
}) {
  const { t } = useI18n();
  const { account, error, refresh, setAccount } = useAccountSummary();
  const silentSignInPending = useOdSilentSignInPending();
  useEffect(() => {
    if (!account) return;
    setObservabilityContext({
      userId: account.state === 'signed-in' ? (account.userId ?? null) : null,
      workspaceId: account.activeWorkspace?.id ?? null,
      workspaceRole: account.activeWorkspace?.role ?? null,
      authMode: account.authMode ?? null,
    });
    syncMotionTrackingIdentity({
      signedIn: account.state === 'signed-in',
      userId: account.state === 'signed-in' ? (account.appUserId ?? account.userId ?? null) : null,
      workspaceId: account.activeWorkspace?.externalWorkspaceId ?? account.activeWorkspace?.id ?? null,
      workspaceRole: account.activeWorkspace?.role ?? null,
      planTier: account.state === 'signed-in' && !account.billingUnavailable ? (account.plan ?? null) : null,
    });
  }, [account]);
  const signedIn = account?.state === 'signed-in';
  // Top-ups and upgrades happen in the console: refresh plan, quota and balance when returning to Studio.
  useEffect(() => {
    if (!signedIn || !refresh) return;
    const onReturn = () => {
      if (document.visibilityState === 'visible') void refresh(true);
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [signedIn, refresh]);
  const desktopApp = isDesktopApp();
  const updater = useDesktopUpdateState();
  const updateState = desktopApp ? updater.state : null;
  const hasPendingDesktopUpdate = Boolean(
    updateState &&
    (updateState.mandatory ||
      updateState.status === 'downloaded' ||
      updateState.status === 'available'),
  );
  const updateMenuVersion = updateState?.availableVersion
    ? (/^v/i.test(updateState.availableVersion) ? updateState.availableVersion : `v${updateState.availableVersion}`)
    : '';
  const userName = account?.user?.name?.trim() || account?.user?.email?.trim() || t('Account');
  const isDevMode = account?.authMode === 'dev';
  const avatarInitial = avatarSegmenter.segment(userName)[Symbol.iterator]().next().value?.segment;
  const planText =
    signedIn && !account?.billingUnavailable && isDisplayablePlan(account?.plan)
      ? planLabel(account.plan, t)
      : null;
  const balance = signedIn && !account?.billingUnavailable && account?.balance != null ? account.balance : null;
  const quota = signedIn && !account?.billingUnavailable ? account?.quota : undefined;
  const share = quotaShare(quota);
  async function signOut() {
    try {
      const response = await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
      if (!response.ok) throw new Error('Could not sign out');
      suppressOneTapAfterConfirmedLogout();
      optOutOfOdSilentSignIn();
      markAuthenticatedSession(false);
      // Publish the signed-out account before clearing private data so every surface switches in one render
      // instead of briefly showing emptied signed-in pages (the sign-out flash).
      setAccount({ state: 'signed-out', consoleUrl: account?.consoleUrl || resolveDefaultConsoleUrl(), authMode: account?.authMode ?? 'oidc' });
      onSignOut?.();
      clearPrivateSwrCache();
      resetMotionTrackingIdentity();
      window.dispatchEvent(new Event('motion:account-changed'));
    } catch {
      openSettings('account');
    }
  }

  if (!signedIn) {
    const pending = silentSignInPending || (!account && !error);
    return <>
      <Tooltip label={t('Help')} side="bottom">
        <IconButton variant="plain" type="button" className="om-nav-item" aria-label={t('Help')} onClick={() => openSettings('help')} icon={<RemixIcon name="question-line" size={16} />} />
      </Tooltip>
      <Button variant="secondary" size="sm" type="button" disabled={pending} aria-busy={pending || undefined} onClick={() => {
        saveAuthPendingDraft({ action: 'generic' });
        const loginUrl = buildLoginUrl(undefined, { hookId: 'header_signin' });
        if (isDesktopApp()) void startDesktopBrowserLogin({ loginUrl });
        else window.location.assign(loginUrl);
      }}>{t('Sign in')}</Button>
    </>;
  }

  const showSubscription = !account.billingUnavailable && (planText !== null || balance !== null || share !== null || account.upgradeHandoffEnabled === true);
  return (
    <Menu
      tooltip={t('Account menu')}
      modal={false}
      side="bottom"
      align="end"
      aria-label={t('Account menu')}
      className="om-account-menu om-selection-panel om-menu-panel"
      trigger={
        <Button
          variant="plain"
          type="button"
          className="om-nav-item om-account-trigger"
          aria-current={settings === 'account' || settings === 'subscription' ? 'page' : undefined}
          aria-label={t('Account menu')}
          onPointerEnter={() => preloadWorkspacePage('settings')}
          onFocus={() => preloadWorkspacePage('settings')}
        >
          <span className="om-avatar" aria-hidden="true" data-round>
            <AccountAvatar initial={avatarInitial} share={share} />
            {hasPendingDesktopUpdate && <span className="om-desktop-update-dot" />}
          </span>
          {isDevMode && <span className="om-badge" data-active="true">{t('Dev')}</span>}
        </Button>
      }
    >
      <MenuItem onClick={() => openSettings('account')}>
        <span className="om-menu-label">
          <RemixIcon name="user-3-line" size={16} />
          <span className={balanceStyles.identity}>
            <strong>{userName}</strong>
            {planText && <span className={balanceStyles.plan}>{planText}</span>}
          </span>
        </span>
      </MenuItem>
      {(balance !== null || share !== null) && (
        <BalanceMenuItem balance={balance} quota={quota} trackingPage={trackingPage} openUsage={() => openSettings('subscription')} />
      )}
      {openRecharge && (
        <MenuItem onClick={openRecharge}>
          <span className="om-menu-label"><RemixIcon name="bank-card-line" size={16} />{t('Top up')}</span>
        </MenuItem>
      )}
      {hasPendingDesktopUpdate && updateState && (
        <>
          <MenuSeparator />
          <MenuItem
            onClick={() => {
              if (updateState.status === 'downloaded') {
                void updater.installUpdateNow();
              } else {
                openSettings('about');
              }
            }}
          >
            <span className="om-menu-label">
              <span className="om-desktop-update-menu-dot" aria-hidden="true" />
              {updateState.status === 'downloaded'
                ? updateMenuVersion
                  ? t('Restart to update ({version})', { version: updateMenuVersion })
                  : t('Restart and install update')
                : updateMenuVersion
                  ? t('Update available: {version}', { version: updateMenuVersion })
                  : t('Update available')}
            </span>
          </MenuItem>
        </>
      )}
      {showSubscription && <>
        <MenuSeparator />
        <MenuItem onClick={() => openSettings('subscription')}>
          <span className="om-menu-label"><RemixIcon name="bank-card-line" size={16} />{t('Subscription & usage')}</span>
        </MenuItem>
      </>}
      <MenuSeparator />
      <MenuItem shortcut="⌘ ," onClick={() => openSettings('general')}>
        <span className="om-menu-label"><RemixIcon name="settings-3-line" size={16} />{t('Settings')}</span>
      </MenuItem>
      <MenuSeparator />
      <MenuItem onClick={() => openSettings('help')}>
        <span className="om-menu-label"><RemixIcon name="question-line" size={16} />{t('Help')}</span>
      </MenuItem>
      {!isDevMode && (
        <>
          <MenuSeparator />
          <MenuItem onClick={() => void signOut()}>
            <span className="om-menu-label"><RemixIcon name="login-box-line" mirrored size={16} />{t('Sign out')}</span>
          </MenuItem>
        </>
      )}
    </Menu>
  );
}
