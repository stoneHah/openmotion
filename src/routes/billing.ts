import { Hono } from 'hono';
import type { AuthEnv } from '../auth/middleware.ts';
import { getAuthContext } from '../auth/middleware.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { NewApiBillingService } from '../services/newapi-billing.ts';

export interface BillingRoutesDeps {
  billing: NewApiBillingService;
}

export function createBillingRoutes({ billing }: BillingRoutesDeps) {
  const app = new Hono<AuthEnv>();

  app.get('/plans', async (c) => {
    try {
      if (!billing.available) {
        return c.json({ available: false, wechat: { enabled: false }, plans: [] });
      }
      const signal = c.req.raw.signal;
      const [plans, wechatEnabled] = await Promise.all([
        billing.listPlans(signal),
        billing.wechatAvailable(signal).catch(() => false),
      ]);
      return c.json({
        available: true,
        wechat: { enabled: wechatEnabled, label: '微信支付' },
        plans,
      });
    } catch (error) {
      return handleBillingError(c, error);
    }
  });

  app.get('/orders', async (c) => {
    try {
      const auth = getAuthContext(c);
      const page = Number(c.req.query('page') ?? '1');
      const pageSize = Number(c.req.query('pageSize') ?? '20');
      const result = await billing.listOrders(auth.workspaceId, {
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : 20,
        status: c.req.query('status'),
        signal: c.req.raw.signal,
      });
      return c.json(result);
    } catch (error) {
      return handleBillingError(c, error);
    }
  });

  app.get('/account', async (c) => {
    try {
      const auth = getAuthContext(c);
      const summary = await billing.getAccountSummary(auth.workspaceId, c.req.raw.signal);
      return c.json(summary);
    } catch (error) {
      return handleBillingError(c, error);
    }
  });

  app.get('/usage', async (c) => {
    try {
      const auth = getAuthContext(c);
      const page = Number(c.req.query('page') ?? '1');
      const pageSize = Number(c.req.query('pageSize') ?? '20');
      const usage = await billing.getUsageHistory(auth.workspaceId, {
        page: Number.isFinite(page) ? page : 1,
        pageSize: Number.isFinite(pageSize) ? pageSize : 20,
        signal: c.req.raw.signal,
      });
      return c.json(usage);
    } catch (error) {
      return handleBillingError(c, error);
    }
  });

  app.post('/orders', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const planId = Number(body.planId ?? body.plan_id ?? 0);
      if (!Number.isFinite(planId) || planId <= 0) {
        throw new CloudError('INVALID_ARGUMENT', 'planId must be a positive integer', { status: 400 });
      }
      const plans = await billing.listPlans(c.req.raw.signal);
      if (!plans.some((plan) => plan.id === planId)) {
        throw new CloudError('NOT_FOUND', 'Subscription plan not found', { status: 404 });
      }
      const order = await billing.createWechatOrder(auth.workspaceId, planId, c.req.raw.signal);
      return c.json({ order }, 201);
    } catch (error) {
      return handleBillingError(c, error);
    }
  });

  app.get('/orders/:tradeNo', async (c) => {
    try {
      const tradeNo = c.req.param('tradeNo').trim();
      if (!tradeNo) {
        throw new CloudError('INVALID_ARGUMENT', 'tradeNo is required', { status: 400 });
      }
      const order = await billing.getOrder(tradeNo, c.req.raw.signal);
      return c.json({ order });
    } catch (error) {
      return handleBillingError(c, error);
    }
  });

  return app;
}

type BillingErrorContext = {
  json: (
    body: unknown,
    status?: 400 | 401 | 402 | 403 | 404 | 409 | 429 | 500 | 501 | 502 | 503,
  ) => Response;
};

function handleBillingError(c: BillingErrorContext, error: unknown): Response {
  if (isCloudError(error)) {
    return c.json(
      error.toJSON(),
      error.status as 400 | 401 | 403 | 404 | 409 | 429 | 500 | 502 | 503,
    );
  }
  return c.json(
    {
      error: 'Subscription request failed',
      code: 'SERVICE_UNAVAILABLE',
    },
    502,
  );
}
