// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanupMounted, mountHost } from '../components/ui/mountHost.testHelpers';
import { I18nProvider } from '../i18n/I18n';
import { RechargePage } from './RechargePage';

const gatewayRequest = vi.hoisted(() => vi.fn());

vi.mock('./gatewayClient', () => ({ gatewayRequest }));
vi.mock('./AccountSettings', () => ({
  useAccountSummary: () => ({
    account: {
      state: 'signed-in',
      authMode: 'oidc',
      user: { name: 'Ada', email: 'ada@example.test' },
    },
  }),
}));

beforeEach(() => {
  gatewayRequest.mockImplementation(async (path: string) => {
    if (path === 'billing/account') {
      return {
        credits: {
          available: 120,
          wallet: 120,
          subscription: 0,
          used: 30,
          symbol: 'credits',
          quotaPerCredit: 1,
          raw: { availableQuota: 120, walletQuota: 120, subscriptionQuota: 0, usedQuota: 30 },
        },
        plan: null,
      };
    }
    if (path === 'billing/plans') {
      return {
        available: true,
        wechat: { enabled: true },
        plans: [{
          id: 1,
          title: 'Starter',
          subtitle: '',
          priceAmount: 29,
          currency: 'CNY',
          durationUnit: 'month',
          durationValue: 1,
          sortOrder: 1,
          usageEstimates: [],
        }],
      };
    }
    if (path.startsWith('billing/orders')) return { orders: [] };
    throw new Error(`Unexpected request: ${path}`);
  });
});

afterEach(() => {
  cleanupMounted();
  gatewayRequest.mockReset();
});

it('renders the recharge checkout without mounting the Settings navigation', async () => {
  const onBack = vi.fn();
  const host = mountHost(
    <I18nProvider initialLocale="en">
      <RechargePage onBack={onBack} />
    </I18nProvider>,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(host.querySelector('[data-page="recharge"]')).not.toBeNull();
  expect(host.querySelector('.om-settings-center')).toBeNull();
  expect(host.querySelector('.om-settings-navigation')).toBeNull();
  expect(host.textContent).toContain('Starter');
  expect(host.textContent).toContain('Pay with WeChat');

  const back = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Go back'));
  expect(back).not.toBeUndefined();
  act(() => back!.click());
  expect(onBack).toHaveBeenCalledTimes(1);
});
