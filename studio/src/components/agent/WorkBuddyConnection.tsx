import { Button, buttonClasses, buttonSizes } from 'open-design-ui/button';
import { useEffect, useRef, useState } from 'react';
import type { LocalAgentProviderStatus, WorkBuddySignInStatus } from '../../../../shared/local-agent-chat';
import { useToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n/I18n';
import { openExternalUrl } from '../../utils/platformHost';
import { StudioToastViewport } from '../StudioToastViewport';
import { useAgentPanelStore } from './agentPanelStore';
import {
  canPickWorkBuddyLocation,
  cancelWorkBuddySignIn,
  clearWorkBuddyLocation,
  fetchWorkBuddySignIn,
  pickWorkBuddyLocation,
  startWorkBuddySignIn,
} from './localAgentClient';

export function WorkBuddyConnection({ provider }: { readonly provider: LocalAgentProviderStatus }) {
  const { t } = useI18n();
  const toast = useToast();
  const { showToast } = toast;
  const loadStatus = useAgentPanelStore((s) => s.loadStatus);
  const [session, setSession] = useState<WorkBuddySignInStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [canPickLocation, setCanPickLocation] = useState(false);
  const [pickingLocation, setPickingLocation] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const mounted = useRef(true);
  const requestVersion = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let active = true;
    void canPickWorkBuddyLocation()
      .then((supported) => { if (active) setCanPickLocation(supported); })
      .catch(() => { if (active) setCanPickLocation(false); });
    return () => { active = false; };
  }, []);

  // Recover the initiating user's pending sign-in after navigation or reload.
  useEffect(() => {
    if (!provider.installed || provider.setupRequired) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      const version = requestVersion.current;
      try {
        const next = await fetchWorkBuddySignIn();
        if (disposed || version !== requestVersion.current) return;
        setSession(next);
        setPollFailed(false);
        if (next?.status === 'connected' && provider.authorization !== 'connected') {
          const refreshed = await loadStatus(true);
          if (disposed) return;
          if (refreshed?.providers.find((item) => item.id === 'workbuddy')?.authorization === 'connected') {
            showToast(t('WorkBuddy connected'), 'info');
          } else {
            setPollFailed(true);
            showToast(t('Could not refresh WorkBuddy connection. Try again.'));
          }
        } else if (next?.status === 'failed') {
          showToast(t('WorkBuddy authorization failed. Try again.'));
        }
        if (!disposed && next?.status === 'pending') timer = setTimeout(() => void check(), 1500);
      } catch {
        if (disposed || version !== requestVersion.current) return;
        setPollFailed(true);
        showToast(t('Could not check WorkBuddy authorization. Try again.'));
      }
    };
    void check();
    const onFocus = () => { if (!disposed) setRetry((value) => value + 1); };
    window.addEventListener('focus', onFocus);
    return () => { disposed = true; clearTimeout(timer); window.removeEventListener('focus', onFocus); };
  }, [provider.installed, provider.setupRequired, provider.authorization, session?.id, retry, loadStatus, showToast, t]);

  const start = async () => {
    requestVersion.current++;
    setBusy(true);
    try {
      const next = await startWorkBuddySignIn();
      if (!mounted.current) return;
      setSession(next);
      setPollFailed(false);
      if (next?.status === 'pending' && next.url) {
        await openExternalUrl(next.url);
      }
    } catch {
      if (mounted.current) showToast(t('Could not open WorkBuddy sign-in. Try again.'));
    } finally {
      if (mounted.current) { setBusy(false); setRetry((value) => value + 1); }
    }
  };

  const cancel = async () => {
    if (!session) return;
    requestVersion.current++;
    setBusy(true);
    try {
      const next = await cancelWorkBuddySignIn(session.id);
      if (!mounted.current) return;
      setSession(next);
    } catch {
      if (mounted.current) showToast(t('Could not cancel WorkBuddy sign-in. Try again.'));
    } finally {
      if (mounted.current) { setBusy(false); setRetry((value) => value + 1); }
    }
  };

  const pickLocation = async () => {
    setPickingLocation(true);
    try {
      const result = await pickWorkBuddyLocation();
      if (!mounted.current || result.canceled) return;
      await loadStatus(true);
      if (mounted.current) showToast(t('WorkBuddy location updated'), 'info');
    } catch (error) {
      if (!mounted.current) return;
      const message = error instanceof Error && /does not contain a valid WorkBuddy/i.test(error.message)
        ? t('The selected location does not contain a valid WorkBuddy installation.')
        : t('Could not update WorkBuddy location. Try again.');
      showToast(message);
    } finally {
      if (mounted.current) setPickingLocation(false);
    }
  };

  const clearLocation = async () => {
    setPickingLocation(true);
    try {
      await clearWorkBuddyLocation();
      if (!mounted.current) return;
      await loadStatus(true);
      if (mounted.current) showToast(t('WorkBuddy location reset'), 'info');
    } catch {
      if (mounted.current) showToast(t('Could not reset WorkBuddy location. Try again.'));
    } finally {
      if (mounted.current) setPickingLocation(false);
    }
  };

  const pending = session?.status === 'pending';
  const connected = provider.authorization === 'connected';
  let description = t('Authorize OpenMotion once on the WorkBuddy website. Return here when you finish; the connection updates automatically.');
  if (!provider.installed) description = t('Install WorkBuddy on this computer, open it once, then refresh its status.');
  else if (provider.setupRequired) description = t('Open WorkBuddy once to prepare its models, then refresh its status.');
  else if (pollFailed) description = t('WorkBuddy connection status is unavailable. Check again to continue.');
  else if (pending) description = t('Finish authorization in your browser. You can return to this page while we wait.');
  else if (session?.status === 'expired' || provider.authorization === 'expired') description = t('WorkBuddy authorization expired. Connect again to continue.');
  else if (session?.status === 'failed') description = t('WorkBuddy authorization was not completed. You can try again.');
  else if (connected) description = t('WorkBuddy is connected. You can start a conversation in your project.');

  return (
    <div className="om-card-stack" data-testid="workbuddy-connection">
      <h3 className="om-subtitle">{t('WorkBuddy account')}</h3>
      <p className="om-muted" role="status">{description}</p>
      <div className="om-settings-actions">
        {!provider.installed ? (
          <>
            <a className={buttonClasses('primary', buttonSizes.md)} href="https://www.workbuddy.cn/" target="_blank" rel="noopener noreferrer">{t('Get WorkBuddy')}</a>
            {canPickLocation && (
              <Button type="button" variant="secondary" loading={pickingLocation} onClick={() => void pickLocation()}>
                {t('Choose location')}
              </Button>
            )}
          </>
        ) : provider.setupRequired ? (
          <>
            <Button type="button" onClick={() => void loadStatus(true)}>{t('Refresh status')}</Button>
            {canPickLocation && (
              <Button type="button" variant="ghost" loading={pickingLocation} onClick={() => void pickLocation()}>
                {t('Change location')}
              </Button>
            )}
          </>
        ) : pending ? (
          <>
            <Button type="button" variant="secondary" onClick={() => void openExternalUrl(session.url)}>{t('Continue in browser')}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void cancel()}>{t('Cancel')}</Button>
          </>
        ) : (
          <>
            <Button type="button" variant={connected ? 'secondary' : 'primary'} loading={busy} onClick={() => void start()}>
              {connected ? t('Reconnect WorkBuddy') : t('Connect WorkBuddy')}
            </Button>
            {canPickLocation && provider.customLocation && (
              <>
                <Button type="button" variant="ghost" loading={pickingLocation} onClick={() => void pickLocation()}>
                  {t('Change location')}
                </Button>
                <Button type="button" variant="ghost" disabled={pickingLocation} onClick={() => void clearLocation()}>
                  {t('Reset location')}
                </Button>
              </>
            )}
          </>
        )}
        {pollFailed && <Button type="button" variant="ghost" onClick={() => { setPollFailed(false); setRetry((value) => value + 1); }}>{t('Refresh status')}</Button>}
      </div>
      <StudioToastViewport {...toast} />
    </div>
  );
}
