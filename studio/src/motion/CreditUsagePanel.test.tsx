// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { CreditUsagePanel } from './CreditUsagePanel';

const hooks = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./AccountSettings', () => ({
  useAccountSummary: () => ({ account: { state: 'signed-in' } }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

it('renders structured usage details and loads the next page', async () => {
  hooks.request.mockImplementation(async (path: string) => {
    if (path.includes('page=2')) {
      return {
        records: [{
          id: 87,
          createdAt: 1_796_886_300,
          action: 'text_to_music',
          kind: 'music',
          model: 'doubao-seed-music',
          quota: 8_000,
          credits: 0.8,
          requestId: 'req_music',
          tokenName: 'openmotion-default',
          group: 'default',
          channel: 'doubao-seed-music',
          useTime: 0,
          details: { seconds: 30 },
        }],
        total: 62,
        page: 2,
        pageSize: 20,
        totals: {
          quota: 1_245_986,
          credits: 124.5986,
          consumedQuota: 1_409_531,
          consumedCredits: 140.9531,
          refundedQuota: 163_545,
          refundedCredits: 16.3545,
          quotaPerCredit: 10_000,
          symbol: '积分',
        },
      };
    }
    return {
      records: [
        {
          id: 89,
          createdAt: 1_796_886_502,
          action: 'text_to_video',
          kind: 'video',
          model: 'metaso-minimax-h3',
          quota: 13_000,
          credits: 1.3,
          requestId: 'req_video',
          tokenName: 'openmotion-default',
          group: 'default',
          channel: 'metaso-minimax-h3',
          useTime: 0,
          details: { resolution: '768P', seconds: 4 },
        },
        {
          id: 88,
          createdAt: 1_796_886_400,
          action: 'text_to_speech',
          kind: 'audio',
          model: 'doubao-seed-tts-2.0',
          quota: 11_800,
          credits: 1.18,
          requestId: 'req_speech',
          tokenName: 'openmotion-default',
          group: 'default',
          channel: 'doubao-seed-tts-2.0',
          useTime: 0,
          details: { characters: 118 },
        },
      ],
      total: 62,
      page: 1,
      pageSize: 20,
      totals: {
        quota: 1_245_986,
        credits: 124.5986,
        consumedQuota: 1_409_531,
        consumedCredits: 140.9531,
        refundedQuota: 163_545,
        refundedCredits: 16.3545,
        quotaPerCredit: 10_000,
        symbol: '积分',
      },
    };
  });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <I18nProvider initialLocale="en"><CreditUsagePanel /></I18nProvider>,
  ));

  expect(host.querySelector('.om-credit-usage-total')?.textContent).toContain('124.6');
  expect(host.querySelector('.om-credit-usage-refund')?.textContent).toContain('16.35');
  expect(host.querySelector('.om-credit-usage-metrics')?.textContent).toContain('62');
  expect(host.textContent).toContain('metaso-minimax-h3');
  expect(host.textContent).toContain('768P · 4s');
  expect(host.textContent).toContain('118 characters');
  expect(host.querySelectorAll('.om-credit-usage-record')).toHaveLength(2);

  const loadMore = [...host.querySelectorAll<HTMLButtonElement>('button')]
    .find((button) => button.textContent?.trim() === 'Load more');
  await act(async () => loadMore!.click());

  expect(hooks.request).toHaveBeenLastCalledWith('billing/usage?page=2&pageSize=20');
  expect(host.querySelectorAll('.om-credit-usage-record')).toHaveLength(3);
  expect(host.textContent).toContain('doubao-seed-music');
});
