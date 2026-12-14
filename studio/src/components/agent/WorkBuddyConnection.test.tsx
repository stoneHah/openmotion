// @vitest-environment happy-dom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalAgentProviderStatus, WorkBuddySignInStatus } from '../../../../shared/local-agent-chat';
import { I18nProvider } from '../../i18n/I18n';
import * as platformHost from '../../utils/platformHost';
import { useAgentPanelStore } from './agentPanelStore';
import * as client from './localAgentClient';
import { WorkBuddyConnection } from './WorkBuddyConnection';

const provider: LocalAgentProviderStatus = { id: 'workbuddy', label: 'WorkBuddy', bin: 'workbuddy', installed: true, models: [], authorization: 'required' };
const pending: WorkBuddySignInStatus = { id: 'sign-in-1', status: 'pending', url: 'https://www.workbuddy.cn/login?state=synthetic', expiresAt: Date.now() + 300_000 };

describe('WorkBuddy first connection', () => {
  let host: HTMLDivElement;
  let root: Root;
  let current: WorkBuddySignInStatus | null;
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === label)!;
  const render = async (status = provider) => {
    await act(async () => root.render(<I18nProvider initialLocale="en"><WorkBuddyConnection provider={status} /></I18nProvider>));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    current = null;
    vi.spyOn(client, 'fetchWorkBuddySignIn').mockImplementation(async () => current);
    vi.spyOn(client, 'startWorkBuddySignIn').mockImplementation(async () => { current = pending; return current; });
    vi.spyOn(client, 'cancelWorkBuddySignIn').mockImplementation(async () => { current = { ...pending, status: 'cancelled' }; return current; });
    vi.spyOn(client, 'canPickWorkBuddyLocation').mockResolvedValue(false);
    vi.spyOn(client, 'pickWorkBuddyLocation').mockResolvedValue({ canceled: false, path: '/custom/WorkBuddy/cli/bin/codebuddy' });
    vi.spyOn(client, 'clearWorkBuddyLocation').mockResolvedValue({ cleared: true });
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({ enabled: true, defaultProvider: 'workbuddy', providers: [{ ...provider, authorization: 'connected', models: [{ id: 'balanced', label: 'Balanced' }] }] });
    vi.spyOn(platformHost, 'openExternalUrl').mockResolvedValue(undefined);
    useAgentPanelStore.setState({ status: null, loadingStatus: false, statusError: null });
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opens the official page on connect and refreshes models after completion', async () => {
    await render();
    expect(host.textContent).toContain('once on the WorkBuddy website');
    await act(async () => button('Connect WorkBuddy').click());
    expect(platformHost.openExternalUrl).toHaveBeenCalledTimes(1);
    expect(platformHost.openExternalUrl).toHaveBeenCalledWith(pending.url);
    expect(host.textContent).toContain('Finish authorization in your browser');
    current = { ...pending, status: 'connected' };
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(client.fetchLocalAgentStatus).toHaveBeenCalledWith(true);
    expect(useAgentPanelStore.getState().status?.providers[0]?.authorization).toBe('connected');
    await render({ ...provider, authorization: 'connected' });
    expect(host.textContent).toContain('WorkBuddy is connected');
    expect(button('Reconnect WorkBuddy')).toBeTruthy();
  });

  it('recovers a pending login on navigation without auto-opening, allows reopening, cancellation, and a fresh attempt', async () => {
    current = pending;
    await render();
    expect(platformHost.openExternalUrl).not.toHaveBeenCalled();
    expect(button('Continue in browser')).toBeTruthy();
    await act(async () => button('Continue in browser').click());
    expect(platformHost.openExternalUrl).toHaveBeenCalledTimes(1);
    expect(platformHost.openExternalUrl).toHaveBeenCalledWith(pending.url);
    await act(async () => button('Cancel').click());
    expect(client.cancelWorkBuddySignIn).toHaveBeenCalledWith(pending.id);
    expect(button('Connect WorkBuddy')).toBeTruthy();
    await act(async () => button('Connect WorkBuddy').click());
    expect(client.startWorkBuddySignIn).toHaveBeenCalledOnce();
    expect(platformHost.openExternalUrl).toHaveBeenCalledTimes(2);
  });

  it('recovers from a polling error without abandoning the pending browser link', async () => {
    current = pending;
    await render();
    vi.mocked(client.fetchWorkBuddySignIn).mockRejectedValueOnce(new Error('network unavailable'));
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).toContain('connection status is unavailable');
    expect(button('Continue in browser')).toBeTruthy();
    await act(async () => button('Refresh status').click());
    expect(host.textContent).toContain('Finish authorization in your browser');
  });

  it('offers retry after start failure and after the sign-in expires', async () => {
    await render();
    vi.mocked(client.startWorkBuddySignIn).mockRejectedValueOnce(new Error('upstream error'));
    await act(async () => button('Connect WorkBuddy').click());
    expect(platformHost.openExternalUrl).not.toHaveBeenCalled();
    expect(button('Connect WorkBuddy').disabled).toBe(false);
    expect(document.body.textContent).toContain('Could not open WorkBuddy sign-in');
    await act(async () => button('Connect WorkBuddy').click());
    expect(platformHost.openExternalUrl).toHaveBeenCalledWith(pending.url);
    current = { ...pending, status: 'expired' };
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).toContain('authorization expired');
    expect(button('Connect WorkBuddy')).toBeTruthy();
  });

  it('shows install and first-launch guidance without creating an authorization session', async () => {
    await render({ ...provider, installed: false });
    expect(host.querySelector('a')?.href).toBe('https://www.workbuddy.cn/');
    expect(host.textContent).toContain('Install WorkBuddy on this computer');
    await render({ ...provider, setupRequired: true });
    expect(host.textContent).toContain('Open WorkBuddy once');
    expect(client.fetchWorkBuddySignIn).not.toHaveBeenCalled();
    expect(client.startWorkBuddySignIn).not.toHaveBeenCalled();
  });

  it('stops polling after the connection UI is unmounted', async () => {
    current = pending;
    await render();
    const calls = vi.mocked(client.fetchWorkBuddySignIn).mock.calls.length;
    await act(async () => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(client.fetchWorkBuddySignIn).toHaveBeenCalledTimes(calls);
  });

  it('allows picking, reporting invalid selection, and resetting a custom WorkBuddy location on desktop', async () => {
    vi.mocked(client.canPickWorkBuddyLocation).mockResolvedValue(true);
    await render({ ...provider, installed: false });
    expect(button('Choose location')).toBeTruthy();

    vi.mocked(client.pickWorkBuddyLocation).mockRejectedValueOnce(
      new Error('The selected location does not contain a valid WorkBuddy installation.'),
    );
    await act(async () => button('Choose location').click());
    expect(document.body.textContent).toContain('does not contain a valid WorkBuddy installation');
    expect(client.fetchLocalAgentStatus).not.toHaveBeenCalled();

    await act(async () => button('Choose location').click());
    expect(client.pickWorkBuddyLocation).toHaveBeenCalledTimes(2);
    expect(client.fetchLocalAgentStatus).toHaveBeenCalledWith(true);

    await render({ ...provider, installed: true, customLocation: true, authorization: 'connected' });
    expect(button('Change location')).toBeTruthy();
    expect(button('Reset location')).toBeTruthy();
    await act(async () => button('Reset location').click());
    expect(client.clearWorkBuddyLocation).toHaveBeenCalledOnce();
    expect(client.fetchLocalAgentStatus).toHaveBeenCalledTimes(2);
  });
});
