import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NewApiBillingService } from '../../src/services/newapi-billing.ts';

type Call = { url: string; init: RequestInit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubFetcher(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetcher, calls };
}

const ensureUser = async () => ({ externalUserId: 4 });

describe('NewApiBillingService', () => {
  it('lists enabled plans sorted by sort order', async () => {
    const { fetcher } = stubFetcher(() =>
      jsonResponse({
        success: true,
        data: [
          {
            plan: {
              id: 7,
              title: 'Large',
              price_amount: 199,
              currency: 'CNY',
              total_amount: 15_000_000,
              enabled: true,
              sort_order: 2,
            },
            usage_estimates: [
              {
                type: 'image',
                model: 'metaso-minimax-h3-image',
                unit: 'image',
                quantity: 1311,
                unit_price_usd: 0.0228748,
              },
              {
                type: 'video',
                model: 'metaso-minimax-h3',
                unit: 'second',
                variants: [
                  { resolution: '768P', quantity: 4615, unit_price_usd: 0.0065 },
                  { resolution: '1080P', quantity: 2958, unit_price_usd: 0.01014 },
                  { resolution: '2K', quantity: 2747, unit_price_usd: 0.01092 },
                ],
              },
            ],
          },
          { plan: { id: 6, title: 'Small', price_amount: 69, currency: 'CNY', enabled: true, sort_order: 1 } },
          { plan: { id: 5, title: 'Hidden', price_amount: 1, currency: 'CNY', enabled: false, sort_order: 0 } },
        ],
      }),
    );
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const plans = await billing.listPlans();
    assert.deepEqual(plans.map((plan) => plan.id), [6, 7]);
    assert.equal(plans[0]?.priceAmount, 69);
    assert.deepEqual(plans[0]?.usageEstimates, []);
    assert.equal(plans[1]?.totalAmount, 15_000_000);
    assert.deepEqual(plans[1]?.usageEstimates, [
      {
        type: 'image',
        model: 'metaso-minimax-h3-image',
        unit: 'image',
        quantity: 1311,
        unitPriceUsd: 0.0228748,
        variants: [],
      },
      {
        type: 'video',
        model: 'metaso-minimax-h3',
        unit: 'second',
        quantity: null,
        unitPriceUsd: null,
        variants: [
          { resolution: '768P', quantity: 4615, unitPriceUsd: 0.0065 },
          { resolution: '1080P', quantity: 2958, unitPriceUsd: 0.01014 },
          { resolution: '2K', quantity: 2747, unitPriceUsd: 0.01092 },
        ],
      },
    ]);
  });

  it('drops malformed usage estimates while preserving valid quantities', async () => {
    const { fetcher } = stubFetcher(() =>
      jsonResponse({
        success: true,
        data: [
          {
            plan: { id: 8, title: 'Usage', price_amount: 599, currency: 'CNY', enabled: true },
            usage_estimates: [
              { type: 'image', unit: 'image', quantity: 4021.9 },
              { type: '', unit: 'image', quantity: 1 },
              { type: 'video', unit: 'second', variants: [{ resolution: '2K', quantity: -1 }] },
              {
                type: 'music',
                model: 'doubao-seed-music',
                unit: 'second',
                quantity: 57_692,
                unit_price_usd: 0.00052,
              },
            ],
          },
        ],
      }),
    );
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const plans = await billing.listPlans();
    assert.deepEqual(plans[0]?.usageEstimates, [
      {
        type: 'image',
        model: '',
        unit: 'image',
        quantity: 4021,
        unitPriceUsd: null,
        variants: [],
      },
      {
        type: 'music',
        model: 'doubao-seed-music',
        unit: 'second',
        quantity: 57_692,
        unitPriceUsd: 0.00052,
        variants: [],
      },
    ]);
  });

  it('creates a WeChat order for the provisioned workspace user', async () => {
    const { fetcher, calls } = stubFetcher((call) => {
      if (call.url.endsWith('/api/subscription/admin/wechat/pay')) {
        return jsonResponse({
          success: true,
          data: { trade_no: 'WXS123', code_url: 'weixin://wxpay/bizpayurl?pr=abc', amount_fen: 6900 },
        });
      }
      return jsonResponse({ success: false, message: 'unexpected' }, 500);
    });
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const order = await billing.createWechatOrder('00000000-0000-4000-8000-000000000001', 6);
    assert.equal(order.tradeNo, 'WXS123');
    assert.equal(order.amountFen, 6900);
    const body = JSON.parse(String(calls[0]?.init.body ?? '{}')) as Record<string, unknown>;
    assert.equal(body.user_id, 4);
    assert.equal(body.plan_id, 6);
    assert.equal(new Headers(calls[0]?.init.headers).get('Authorization'), 'Bearer nap_test');
  });

  it('maps admin order status including completion time', async () => {
    const { fetcher } = stubFetcher(() =>
      jsonResponse({
        success: true,
        data: {
          trade_no: 'WXS123',
          plan_id: 6,
          money: 69,
          status: 'success',
          payment_method: 'wxpay_direct',
          payment_provider: 'wechat',
          create_time: 100,
          complete_time: 200,
        },
      }),
    );
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const order = await billing.getOrder('WXS123');
    assert.equal(order.status, 'success');
    assert.equal(order.completeTime, 200);
  });

  it('filters paid order history through the upstream status query', async () => {
    const { fetcher, calls } = stubFetcher((call) => {
      if (call.url.includes('/api/user/provision')) {
        return jsonResponse({ success: true, data: { id: 4 } });
      }
      return jsonResponse({
        success: true,
        data: {
          page: 1,
          page_size: 20,
          total: 1,
          items: [{ trade_no: 'WXPAID', plan_id: 7, status: 'success', money: 199, currency: 'CNY' }],
        },
      });
    });
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const result = await billing.listOrders('00000000-0000-4000-8000-000000000001', {
      page: 2,
      pageSize: 10,
      status: 'success',
    });
    assert.equal(result.orders[0]?.status, 'success');
    assert.match(
      calls.at(-1)?.url ?? '',
      /\/api\/subscription\/admin\/users\/4\/orders\?p=2&page_size=10&status=success$/,
    );
  });

  it('summarizes account credits from wallet quota and active subscriptions', async () => {
    const { fetcher } = stubFetcher((call) => {
      const path = new URL(call.url).pathname;
      if (path === '/api/user/4') {
        return jsonResponse({
          success: true,
          data: {
            id: 4,
            username: 'om_9373b077adec0117',
            display_name: 'OpenMotion Dev Works',
            quota: 67_247_165,
            used_quota: 1_245_986,
          },
        });
      }
      if (path === '/api/status') {
        return jsonResponse({
          success: true,
          data: {
            quota_per_unit: 500_000,
            quota_display_type: 'CUSTOM',
            custom_currency_symbol: '积分',
            custom_currency_exchange_rate: 50,
          },
        });
      }
      if (path.endsWith('/subscriptions')) {
        return jsonResponse({
          success: true,
          data: [
            {
              subscription: {
                id: 9,
                plan_id: 6,
                amount_total: 5_000_000,
                amount_used: 1_000_000,
                status: 'active',
                start_time: 1_796_800_000,
                end_time: Math.floor(Date.now() / 1000) + 86_400,
              },
            },
          ],
        });
      }
      if (path === '/api/subscription/plans') {
        return jsonResponse({
          success: true,
          data: [{ plan: { id: 6, title: '500 积分', price_amount: 69, currency: 'CNY', enabled: true } }],
        });
      }
      return jsonResponse({ success: false, message: `unexpected ${path}` }, 404);
    });
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const summary = await billing.getAccountSummary('00000000-0000-4000-8000-000000000001');
    assert.equal(summary.credits.quotaPerCredit, 10_000);
    assert.ok(Math.abs(summary.credits.wallet - 6_724.7165) < 1e-9);
    assert.equal(summary.credits.subscription, 400);
    assert.ok(Math.abs(summary.credits.available - 7_124.7165) < 1e-9);
    assert.ok(Math.abs(summary.credits.used - 124.5986) < 1e-9);
    assert.equal(summary.credits.symbol, '积分');
    assert.equal(summary.account.displayName, 'OpenMotion Dev Works');
    assert.equal(summary.plan?.title, '500 积分');
    assert.equal(summary.plan?.remainingCredits, 400);
  });

  it('maps structured usage logs and nets refunds out of the consumption totals', async () => {
    const { fetcher, calls } = stubFetcher((call) => {
      const url = new URL(call.url);
      if (url.pathname === '/api/user/4') {
        return jsonResponse({
          success: true,
          data: { id: 4, username: 'om_9373b077adec0117', used_quota: 1_245_986 },
        });
      }
      if (url.pathname === '/api/status') {
        return jsonResponse({
          success: true,
          data: {
            quota_per_unit: 500_000,
            quota_display_type: 'CUSTOM',
            custom_currency_symbol: '积分',
            custom_currency_exchange_rate: 50,
          },
        });
      }
      if (url.pathname === '/api/log/') {
        return jsonResponse({
          success: true,
          data: {
            page: 2,
            page_size: 10,
            total: 62,
            items: [
              {
                id: 89,
                created_at: 1_796_886_502,
                content: 'Action text_to_video, Billing parameters: seconds: 4, resolution: 768P',
                model_name: 'metaso-minimax-h3',
                quota: 13_000,
                request_id: 'req_video',
                token_name: 'openmotion-default',
                group: 'default',
                channel_name: 'metaso-minimax-h3',
                other: JSON.stringify({
                  content_parts: [{ params: { action: 'text_to_video' } }],
                  usage_facts: {
                    resolution: '768P',
                    seconds: 4,
                    input_images: 0,
                    input_video_seconds: 0,
                  },
                }),
              },
              {
                id: 88,
                created_at: 1_796_886_400,
                content: 'Action text_to_speech, Billing parameters: characters: 118',
                model_name: 'doubao-seed-tts-2.0',
                quota: 11_800,
                other: JSON.stringify({ usage_facts: { characters: 118 } }),
              },
            ],
          },
        });
      }
      if (url.pathname === '/api/log/stat') {
        return jsonResponse({ success: true, data: { quota: 1_409_531, rpm: 0, tpm: 0 } });
      }
      return jsonResponse({ success: false, message: `unexpected ${url.pathname}` }, 404);
    });
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const usage = await billing.getUsageHistory('00000000-0000-4000-8000-000000000001', {
      page: 2,
      pageSize: 10,
    });
    assert.equal(usage.total, 62);
    assert.equal(usage.page, 2);
    assert.equal(usage.totals.quota, 1_245_986);
    assert.equal(usage.totals.consumedQuota, 1_409_531);
    assert.equal(usage.totals.refundedQuota, 163_545);
    assert.equal(usage.totals.quotaPerCredit, 10_000);
    assert.equal(usage.totals.symbol, '积分');
    assert.ok(Math.abs(usage.totals.credits - 124.5986) < 1e-9);
    assert.ok(Math.abs(usage.totals.consumedCredits - 140.9531) < 1e-9);
    assert.ok(Math.abs(usage.totals.refundedCredits - 16.3545) < 1e-9);
    assert.equal(usage.records[0]?.kind, 'video');
    assert.equal(usage.records[0]?.model, 'metaso-minimax-h3');
    assert.equal(usage.records[0]?.credits, 1.3);
    assert.deepEqual(usage.records[0]?.details, {
      resolution: '768P',
      seconds: 4,
      input_images: 0,
      input_video_seconds: 0,
    });
    assert.equal(usage.records[1]?.kind, 'audio');
    assert.equal(usage.records[1]?.action, 'text_to_speech');
    assert.equal(usage.records[1]?.details.characters, 118);
    assert.match(calls.at(-1)?.url ?? '', /\/api\/log\/stat\?username=om_9373b077adec0117&type=2$/);
    assert.ok(calls.some((call) =>
      /\/api\/log\/\?username=om_9373b077adec0117&type=2&p=2&page_size=10$/.test(call.url),
    ));
  });

  it('falls back to consumption log totals when the user has no used quota', async () => {
    const { fetcher } = stubFetcher((call) => {
      const url = new URL(call.url);
      if (url.pathname === '/api/user/4') {
        return jsonResponse({ success: true, data: { id: 4, username: 'om_test' } });
      }
      if (url.pathname === '/api/status') {
        return jsonResponse({ success: true, data: { quota_per_unit: 10_000 } });
      }
      if (url.pathname === '/api/log/') {
        return jsonResponse({
          success: true,
          data: { page: 1, page_size: 20, total: 0, items: [] },
        });
      }
      if (url.pathname === '/api/log/stat') {
        return jsonResponse({ success: true, data: { quota: 1_000 } });
      }
      return jsonResponse({ success: false, message: `unexpected ${url.pathname}` }, 404);
    });
    const billing = new NewApiBillingService({
      baseUrl: 'http://192.168.2.66:3000',
      adminToken: 'nap_test',
      ensureWorkspaceUser: ensureUser,
      fetcher,
    });
    const usage = await billing.getUsageHistory('00000000-0000-4000-8000-000000000001');
    assert.equal(usage.totals.quota, 1_000);
    assert.equal(usage.totals.refundedQuota, 0);
    assert.ok(Math.abs(usage.totals.credits - 0.1) < 1e-9);
  });

  it('refuses calls when billing is not configured', async () => {
    const billing = new NewApiBillingService({
      baseUrl: undefined,
      adminToken: undefined,
      ensureWorkspaceUser: ensureUser,
    });
    assert.equal(billing.available, false);
    await assert.rejects(() => billing.listPlans(), /not configured/);
  });
});
