import { CloudError } from '../contracts/errors.ts';

const MAX_BILLING_JSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Subscription plan as exposed to Studio. Amounts are in the plan currency. */
export interface BillingPlan {
  id: number;
  title: string;
  subtitle: string;
  totalAmount: number;
  priceAmount: number;
  currency: string;
  durationUnit: string;
  durationValue: number;
  sortOrder: number;
  usageEstimates: BillingUsageEstimate[];
}

export interface BillingUsageVariant {
  resolution: string;
  quantity: number;
  unitPriceUsd: number | null;
}

export interface BillingUsageEstimate {
  type: string;
  model: string;
  unit: string;
  quantity: number | null;
  unitPriceUsd: number | null;
  variants: BillingUsageVariant[];
}

export type BillingOrderStatus = 'pending' | 'success' | 'failed' | 'expired' | (string & {});

export interface BillingOrder {
  tradeNo: string;
  planId: number;
  planTitle: string;
  money: number;
  currency: string;
  status: BillingOrderStatus;
  paymentMethod: string;
  paymentProvider: string;
  createTime: number;
  completeTime: number | null;
}

export interface BillingWechatOrder {
  tradeNo: string;
  codeUrl: string;
  amountFen: number;
}

export interface BillingCredits {
  /** Credits available across the wallet and every active subscription. */
  available: number;
  wallet: number;
  subscription: number;
  used: number;
  /** Display symbol configured by New API, for example `积分`. */
  symbol: string;
  /** Raw quota units that make up one displayed credit. */
  quotaPerCredit: number;
  raw: {
    availableQuota: number;
    walletQuota: number;
    subscriptionQuota: number;
    usedQuota: number;
  };
}

export interface BillingAccountPlan {
  id: number;
  title: string;
  status: string;
  amountTotal: number;
  amountUsed: number;
  remainingCredits: number;
  startTime: number;
  endTime: number;
}

export interface BillingAccountSummary {
  account: {
    id: number;
    username: string;
    displayName: string;
    email: string;
  };
  credits: BillingCredits;
  plan: BillingAccountPlan | null;
}

export type BillingUsageKind = 'image' | 'video' | 'audio' | 'music' | 'text' | 'other';

export interface BillingUsageRecord {
  id: number;
  createdAt: number;
  action: string;
  kind: BillingUsageKind;
  model: string;
  quota: number;
  credits: number;
  requestId: string;
  tokenName: string;
  group: string;
  channel: string;
  useTime: number;
  details: Record<string, string | number | boolean>;
}

export interface BillingUsageHistory {
  records: BillingUsageRecord[];
  total: number;
  page: number;
  pageSize: number;
  totals: {
    /** Net quota spent after refunds and settlement returns. */
    quota: number;
    credits: number;
    /** Gross quota recorded by consumption logs before refunds. */
    consumedQuota: number;
    consumedCredits: number;
    /** Quota returned by failed generations or task settlement adjustments. */
    refundedQuota: number;
    refundedCredits: number;
    quotaPerCredit: number;
    symbol: string;
  };
}

interface RawPlan {
  id?: number;
  title?: string;
  subtitle?: string;
  total_amount?: number;
  price_amount?: number;
  currency?: string;
  duration_unit?: string;
  duration_value?: number;
  enabled?: boolean;
  sort_order?: number;
}

interface RawUsageVariant {
  resolution?: string;
  quantity?: number;
  unit_price_usd?: number;
}

interface RawUsageEstimate {
  type?: string;
  model?: string;
  unit?: string;
  quantity?: number;
  unit_price_usd?: number;
  variants?: RawUsageVariant[];
}

interface RawPlanEntry extends RawPlan {
  plan?: RawPlan;
  usage_estimates?: RawUsageEstimate[];
}

interface RawOrder {
  trade_no?: string;
  plan_id?: number;
  plan_title?: string;
  money?: number;
  currency?: string;
  status?: string;
  payment_method?: string;
  payment_provider?: string;
  create_time?: number;
  complete_time?: number;
}

interface RawUser {
  id?: number;
  username?: string;
  display_name?: string;
  email?: string;
  quota?: number;
  used_quota?: number;
}

interface RawSubscription {
  id?: number;
  user_id?: number;
  plan_id?: number;
  amount_total?: number;
  amount_used?: number;
  status?: string;
  start_time?: number;
  end_time?: number;
}

interface RawSubscriptionEntry {
  subscription?: RawSubscription;
}

interface RawStatus {
  quota_per_unit?: number;
  quota_display_type?: string;
  custom_currency_symbol?: string;
  custom_currency_exchange_rate?: number;
  usd_exchange_rate?: number;
}

interface RawLog {
  id?: number;
  created_at?: number;
  content?: string;
  model_name?: string;
  quota?: number;
  request_id?: string;
  token_name?: string;
  group?: string;
  channel_name?: string;
  use_time?: number;
  other?: string | Record<string, unknown>;
}

interface RawLogPage {
  page?: number;
  page_size?: number;
  total?: number;
  items?: RawLog[];
}

interface RawLogStat {
  quota?: number;
}

interface NewApiEnvelope<T> {
  success?: boolean;
  message?: string;
  data?: T;
}

export interface NewApiBillingOptions {
  baseUrl?: string;
  adminToken?: string;
  /** Provisions (idempotently) the New API user bound to a workspace. */
  ensureWorkspaceUser: (workspaceId: string, signal?: AbortSignal) => Promise<{ externalUserId: number }>;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Server-to-server client for the self-hosted New API subscription module.
 * Uses the admin access token only; workspace users never see gateway admin
 * credentials and never call New API directly.
 */
export class NewApiBillingService {
  private readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly ensureWorkspaceUser: NewApiBillingOptions['ensureWorkspaceUser'];
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: NewApiBillingOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.adminToken = options.adminToken?.trim() ?? '';
    this.ensureWorkspaceUser = options.ensureWorkspaceUser;
    this.fetcher = options.fetcher ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get available(): boolean {
    return Boolean(this.baseUrl && this.adminToken);
  }

  async listPlans(signal?: AbortSignal): Promise<BillingPlan[]> {
    const data = await this.request<RawPlanEntry[]>(
      '/api/subscription/plans',
      { method: 'GET' },
      signal,
    );
    const plans: BillingPlan[] = [];
    for (const entry of Array.isArray(data) ? data : []) {
      const plan = entry.plan ?? entry;
      if (!plan || plan.enabled === false) continue;
      const id = Number(plan.id);
      const priceAmount = Number(plan.price_amount);
      if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(priceAmount)) continue;
      plans.push({
        id,
        title: String(plan.title ?? '').trim() || `Plan ${id}`,
        subtitle: String(plan.subtitle ?? '').trim(),
        totalAmount: nonNegativeNumber(plan.total_amount) ?? 0,
        priceAmount,
        currency: String(plan.currency ?? 'CNY').trim().toUpperCase(),
        durationUnit: String(plan.duration_unit ?? 'month').trim(),
        durationValue: Number(plan.duration_value ?? 1) || 1,
        sortOrder: Number(plan.sort_order ?? 0) || 0,
        usageEstimates: normalizeUsageEstimates(entry.usage_estimates),
      });
    }
    return plans.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  }

  async wechatAvailable(signal?: AbortSignal): Promise<boolean> {
    const data = await this.request<{ wechat_enabled?: boolean }>(
      '/api/subscription/pay-methods',
      { method: 'GET' },
      signal,
    );
    return data?.wechat_enabled === true;
  }

  async createWechatOrder(
    workspaceId: string,
    planId: number,
    signal?: AbortSignal,
  ): Promise<BillingWechatOrder> {
    const user = await this.ensureWorkspaceUser(workspaceId, signal);
    const data = await this.request<{
      trade_no?: string;
      code_url?: string;
      amount_fen?: number;
    }>(
      '/api/subscription/admin/wechat/pay',
      {
        method: 'POST',
        body: JSON.stringify({ user_id: user.externalUserId, plan_id: planId }),
      },
      signal,
    );
    const tradeNo = typeof data?.trade_no === 'string' ? data.trade_no.trim() : '';
    const codeUrl = typeof data?.code_url === 'string' ? data.code_url.trim() : '';
    if (!tradeNo || !codeUrl) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'WeChat Pay did not return a payment code', { status: 502 });
    }
    return {
      tradeNo,
      codeUrl,
      amountFen: Number(data?.amount_fen ?? 0) || 0,
    };
  }

  async getOrder(tradeNo: string, signal?: AbortSignal): Promise<BillingOrder> {
    const data = await this.request<RawOrder>(
      `/api/subscription/admin/orders/${encodeURIComponent(tradeNo)}`,
      { method: 'GET' },
      signal,
    );
    return mapOrder(data, tradeNo);
  }

  async listOrders(
    workspaceId: string,
    input: { page?: number; pageSize?: number; status?: string; signal?: AbortSignal } = {},
  ): Promise<{ orders: BillingOrder[]; total: number; page: number; pageSize: number }> {
    const user = await this.ensureWorkspaceUser(workspaceId, input.signal);
    const page = Math.max(1, Math.floor(input.page ?? 1));
    const pageSize = Math.min(50, Math.max(1, Math.floor(input.pageSize ?? 20)));
    const status = input.status?.trim();
    const data = await this.request<{
      page?: number;
      page_size?: number;
      total?: number;
      items?: RawOrder[];
    }>(
      `/api/subscription/admin/users/${user.externalUserId}/orders?p=${page}&page_size=${pageSize}${
        status ? `&status=${encodeURIComponent(status)}` : ''
      }`,
      { method: 'GET' },
      input.signal,
    );
    return {
      orders: Array.isArray(data?.items) ? data.items.map((item) => mapOrder(item)) : [],
      total: Number(data?.total ?? 0) || 0,
      page,
      pageSize,
    };
  }

  /**
   * Reads the caller's New API user and subscription data, then normalizes it
   * into the credit units this deployment displays. Raw quota values are kept
   * alongside the formatted numbers so callers can inspect the source data.
   */
  async getAccountSummary(workspaceId: string, signal?: AbortSignal): Promise<BillingAccountSummary> {
    const user = await this.ensureWorkspaceUser(workspaceId, signal);
    const [rawUser, rawStatus, rawSubscriptions, plans] = await Promise.all([
      this.request<RawUser>(`/api/user/${user.externalUserId}`, { method: 'GET' }, signal),
      this.request<RawStatus>('/api/status', { method: 'GET' }, signal).catch(() => null),
      this.request<RawSubscriptionEntry[]>(
        `/api/subscription/admin/users/${user.externalUserId}/subscriptions`,
        { method: 'GET' },
        signal,
      ).catch(() => []),
      this.listPlans(signal).catch((): BillingPlan[] => []),
    ]);
    const planTitles = new Map<number, string>(plans.map((plan) => [plan.id, plan.title] as const));
    const quotaPerCredit = resolveQuotaPerCredit(rawStatus);
    const walletQuota = nonNegativeNumber(rawUser?.quota) ?? 0;
    const usedQuota = nonNegativeNumber(rawUser?.used_quota) ?? 0;
    const now = Date.now() / 1000;
    const activeSubscriptions = (Array.isArray(rawSubscriptions) ? rawSubscriptions : [])
      .map((entry) => entry?.subscription)
      .filter((subscription): subscription is RawSubscription => {
        if (!subscription || subscription.status !== 'active') return false;
        const endTime = Number(subscription.end_time ?? 0);
        return !Number.isFinite(endTime) || endTime <= 0 || endTime > now;
      });
    const subscriptionQuota = activeSubscriptions.reduce(
      (total, subscription) =>
        total + Math.max(0, (Number(subscription.amount_total ?? 0) || 0) - (Number(subscription.amount_used ?? 0) || 0)),
      0,
    );
    const activePlan = activeSubscriptions
      .slice()
      .sort((a, b) => (Number(b.end_time ?? 0) || 0) - (Number(a.end_time ?? 0) || 0))[0];
    const amountTotal = Number(activePlan?.amount_total ?? 0) || 0;
    const amountUsed = Number(activePlan?.amount_used ?? 0) || 0;

    return {
      account: {
        id: Number(rawUser?.id ?? user.externalUserId) || user.externalUserId,
        username: String(rawUser?.username ?? '').trim(),
        displayName: String(rawUser?.display_name ?? '').trim(),
        email: String(rawUser?.email ?? '').trim(),
      },
      credits: {
        available: (walletQuota + subscriptionQuota) / quotaPerCredit,
        wallet: walletQuota / quotaPerCredit,
        subscription: subscriptionQuota / quotaPerCredit,
        used: usedQuota / quotaPerCredit,
        symbol: resolveCreditSymbol(rawStatus),
        quotaPerCredit,
        raw: {
          availableQuota: walletQuota + subscriptionQuota,
          walletQuota,
          subscriptionQuota,
          usedQuota,
        },
      },
      plan: activePlan
        ? {
            id: Number(activePlan.id ?? 0) || 0,
            title: planTitles.get(Number(activePlan.plan_id ?? 0)) ?? '',
            status: String(activePlan.status ?? 'active'),
            amountTotal,
            amountUsed,
            remainingCredits: Math.max(0, amountTotal - amountUsed) / quotaPerCredit,
            startTime: Number(activePlan.start_time ?? 0) || 0,
            endTime: Number(activePlan.end_time ?? 0) || 0,
          }
        : null,
    };
  }

  /**
   * Reads the caller's New API consumption logs. The upstream `type=2` query
   * returns one row per billed generation, including task metadata that is not
   * present in the human-readable `content` string.
   */
  async getUsageHistory(
    workspaceId: string,
    input: { page?: number; pageSize?: number; signal?: AbortSignal } = {},
  ): Promise<BillingUsageHistory> {
    const user = await this.ensureWorkspaceUser(workspaceId, input.signal);
    const page = Math.max(1, Math.floor(input.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 20)));
    const [rawUser, rawStatus] = await Promise.all([
      this.request<RawUser>(`/api/user/${user.externalUserId}`, { method: 'GET' }, input.signal),
      this.request<RawStatus>('/api/status', { method: 'GET' }, input.signal).catch(() => null),
    ]);
    const username = String(rawUser?.username ?? '').trim();
    if (!username) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'New API did not return a usage account', { status: 502 });
    }
    const query = new URLSearchParams({
      username,
      type: '2',
      p: String(page),
      page_size: String(pageSize),
    });
    const statQuery = new URLSearchParams({ username, type: '2' });
    const [data, stat] = await Promise.all([
      this.request<RawLogPage>(`/api/log/?${query.toString()}`, { method: 'GET' }, input.signal),
      this.request<RawLogStat>(`/api/log/stat?${statQuery.toString()}`, { method: 'GET' }, input.signal)
        .catch(() => null),
    ]);
    const quotaPerCredit = resolveQuotaPerCredit(rawStatus);
    const records = Array.isArray(data?.items)
      ? data.items.map((item) => mapUsageRecord(item, quotaPerCredit))
      : [];
    const consumedQuota = nonNegativeNumber(stat?.quota) ?? 0;
    const netQuota = nonNegativeNumber(rawUser?.used_quota) ?? consumedQuota;
    const refundedQuota = Math.max(0, consumedQuota - netQuota);
    return {
      records,
      total: Math.max(0, Number(data?.total ?? records.length) || 0),
      page: Math.max(1, Number(data?.page ?? page) || page),
      pageSize: Math.max(1, Number(data?.page_size ?? pageSize) || pageSize),
      totals: {
        quota: netQuota,
        credits: netQuota / quotaPerCredit,
        consumedQuota,
        consumedCredits: consumedQuota / quotaPerCredit,
        refundedQuota,
        refundedCredits: refundedQuota / quotaPerCredit,
        quotaPerCredit,
        symbol: resolveCreditSymbol(rawStatus),
      },
    };
  }

  private async request<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: string },
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.available) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Subscription billing is not configured', { status: 503 });
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${this.adminToken}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch((error) => {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Subscription service is unreachable', {
        status: 502,
        cause: error,
      });
    });
    const body = await readCapped(response);
    let parsed: NewApiEnvelope<T> = {};
    try {
      parsed = body ? (JSON.parse(body) as NewApiEnvelope<T>) : {};
    } catch {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Subscription service returned invalid data', { status: 502 });
    }
    if (!response.ok || parsed.success === false) {
      const message = typeof parsed.message === 'string' && parsed.message.trim()
        ? parsed.message.trim()
        : `Subscription service returned HTTP ${response.status}`;
      throw new CloudError('SERVICE_UNAVAILABLE', message, { status: response.status >= 500 ? 502 : 400 });
    }
    return parsed.data as T;
  }
}

function normalizeBaseUrl(raw?: string): string {
  const value = raw?.trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function mapOrder(raw: RawOrder | undefined, fallbackTradeNo = ''): BillingOrder {
  return {
    tradeNo: String(raw?.trade_no ?? fallbackTradeNo),
    planId: Number(raw?.plan_id ?? 0) || 0,
    planTitle: String(raw?.plan_title ?? ''),
    money: Number(raw?.money ?? 0) || 0,
    currency: String(raw?.currency ?? 'CNY').toUpperCase(),
    status: String(raw?.status ?? 'pending'),
    paymentMethod: String(raw?.payment_method ?? ''),
    paymentProvider: String(raw?.payment_provider ?? ''),
    createTime: Number(raw?.create_time ?? 0) || 0,
    completeTime: typeof raw?.complete_time === 'number' && raw.complete_time > 0 ? raw.complete_time : null,
  };
}

function normalizeUsageEstimates(raw: unknown): BillingUsageEstimate[] {
  if (!Array.isArray(raw)) return [];
  const estimates: BillingUsageEstimate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as RawUsageEstimate;
    const type = String(entry.type ?? '').trim();
    const unit = String(entry.unit ?? '').trim();
    if (!type || !unit) continue;
    const quantity = nonNegativeNumber(entry.quantity);
    const variants = Array.isArray(entry.variants)
      ? entry.variants.flatMap((rawVariant): BillingUsageVariant[] => {
          if (!rawVariant || typeof rawVariant !== 'object') return [];
          const resolution = String(rawVariant.resolution ?? '').trim();
          const variantQuantity = nonNegativeNumber(rawVariant.quantity);
          if (!resolution || variantQuantity === null) return [];
          return [{
            resolution,
            quantity: Math.floor(variantQuantity),
            unitPriceUsd: nonNegativeNumber(rawVariant.unit_price_usd),
          }];
        })
      : [];
    if (quantity === null && variants.length === 0) continue;
    estimates.push({
      type,
      model: String(entry.model ?? '').trim(),
      unit,
      quantity: quantity === null ? null : Math.floor(quantity),
      unitPriceUsd: nonNegativeNumber(entry.unit_price_usd),
      variants,
    });
  }
  return estimates;
}

function nonNegativeNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function resolveQuotaPerCredit(status: RawStatus | null | undefined): number {
  const quotaPerUnit = positiveNumber(status?.quota_per_unit) ?? 500_000;
  switch (status?.quota_display_type) {
    case 'TOKENS':
      return 1;
    case 'CUSTOM': {
      const rate = positiveNumber(status.custom_currency_exchange_rate) ?? 1;
      return quotaPerUnit / rate;
    }
    case 'CNY': {
      const rate = positiveNumber(status.usd_exchange_rate) ?? 1;
      return quotaPerUnit / rate;
    }
    case 'USD':
    default:
      return quotaPerUnit;
  }
}

function resolveCreditSymbol(status: RawStatus | null | undefined): string {
  switch (status?.quota_display_type) {
    case 'CUSTOM':
      return status.custom_currency_symbol?.trim() || 'Credit';
    case 'CNY':
      return '¥';
    case 'TOKENS':
      return 'Tokens';
    case 'USD':
    default:
      return '$';
  }
}

function mapUsageRecord(raw: RawLog, quotaPerCredit: number): BillingUsageRecord {
  const metadata = parseUsageMetadata(raw.other);
  const contentAction = typeof raw.content === 'string'
    ? /Action\s+([a-z0-9_]+)/i.exec(raw.content)?.[1]
    : undefined;
  const action = String(metadata.action ?? contentAction ?? '').trim();
  const quota = nonNegativeNumber(raw.quota) ?? 0;
  return {
    id: Number(raw.id ?? 0) || 0,
    createdAt: Number(raw.created_at ?? 0) || 0,
    action,
    kind: usageKind(action),
    model: String(raw.model_name ?? '').trim(),
    quota,
    credits: quota / quotaPerCredit,
    requestId: String(raw.request_id ?? '').trim(),
    tokenName: String(raw.token_name ?? '').trim(),
    group: String(raw.group ?? '').trim(),
    channel: String(raw.channel_name ?? '').trim(),
    useTime: Number(raw.use_time ?? 0) || 0,
    details: normalizeUsageFacts(metadata.facts),
  };
}

function parseUsageMetadata(raw: RawLog['other']): {
  action: string | null;
  facts: Record<string, unknown>;
} {
  let parsed: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object') {
    parsed = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const value = JSON.parse(raw) as unknown;
      parsed = value && typeof value === 'object' ? value as Record<string, unknown> : null;
    } catch {
      parsed = null;
    }
  }
  if (!parsed) return { action: null, facts: {} };
  const parts = Array.isArray(parsed.content_parts) ? parsed.content_parts : [];
  let action: string | null = null;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const params = (part as { params?: unknown }).params;
    if (!params || typeof params !== 'object') continue;
    const value = (params as Record<string, unknown>).action;
    if (typeof value === 'string' && value.trim()) {
      action = value.trim();
      break;
    }
  }
  const facts = parsed.usage_facts && typeof parsed.usage_facts === 'object'
    ? parsed.usage_facts as Record<string, unknown>
    : {};
  return { action, facts };
}

function normalizeUsageFacts(raw: Record<string, unknown>): Record<string, string | number | boolean> {
  const facts: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' || typeof value === 'boolean') {
      facts[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      facts[key] = value;
    }
  }
  return facts;
}

function usageKind(action: string): BillingUsageKind {
  if (/image/i.test(action)) return 'image';
  if (/video/i.test(action)) return 'video';
  if (/(speech|tts|audio|voice)/i.test(action)) return 'audio';
  if (/music/i.test(action)) return 'music';
  if (/(text|chat|completion)/i.test(action)) return 'text';
  return 'other';
}

function positiveNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

async function readCapped(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > MAX_BILLING_JSON_BYTES) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Subscription service response is too large', { status: 502 });
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}
