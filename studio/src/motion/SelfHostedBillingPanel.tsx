import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from 'open-design-ui/button';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { useToast } from '../hooks/useToast';
import { gatewayRequest } from './gatewayClient';
import { SettingsDialog } from './settingsPrimitives';

interface BillingPlan {
  id: number;
  title: string;
  subtitle: string;
  totalAmount?: number;
  priceAmount: number;
  currency: string;
  durationUnit: string;
  durationValue: number;
  sortOrder: number;
  usageEstimates?: BillingUsageEstimate[];
}

interface BillingUsageVariant {
  resolution: string;
  quantity: number;
  unitPriceUsd: number | null;
}

interface BillingUsageEstimate {
  type: string;
  model: string;
  unit: string;
  quantity: number | null;
  unitPriceUsd: number | null;
  variants: BillingUsageVariant[];
}

interface BillingOrder {
  tradeNo: string;
  planId: number;
  planTitle: string;
  money: number;
  currency: string;
  status: string;
  paymentMethod: string;
  createTime: number;
  completeTime: number | null;
}

interface CheckoutState {
  tradeNo: string;
  codeUrl: string;
  amountFen: number;
  planTitle: string;
  plan: BillingPlan;
  status: 'pending' | 'success' | 'failed' | 'expired';
}

const POLL_INTERVAL_MS = 2500;

interface PlanUsageRow {
  id: string;
  label: string;
  icon: string;
}

function planHighlights(subtitle: string) {
  const parts = subtitle
    .split(/\s*·\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts : [];
}

function planHighlightIcon(value: string) {
  if (value.includes('音乐')) return 'music-2-line';
  if (value.includes('TTS')) return 'mic-line';
  if (value.includes('图片')) return 'image-line';
  if (value.includes('分钟') || value.includes('P')) return 'film-line';
  return 'check-line';
}

function planUsageRows(
  estimates: BillingUsageEstimate[] | undefined,
  t: (key: string, values?: Record<string, string | number>) => string,
  formatCount: (value: number) => string,
  formatMinutes: (seconds: number) => string,
): PlanUsageRow[] {
  if (!Array.isArray(estimates)) return [];
  const rows: PlanUsageRow[] = [];
  for (const estimate of estimates) {
    if (estimate.type === 'image' && estimate.quantity !== null) {
      rows.push({
        id: `${estimate.type}-${estimate.model}`,
        label: t('About {count} images', { count: formatCount(estimate.quantity) }),
        icon: 'image-line',
      });
      continue;
    }
    if (estimate.type === 'video' && estimate.variants.length > 0) {
      rows.push({
        id: `${estimate.type}-${estimate.model}`,
        label: t('About {details}', {
          details: estimate.variants
            .map((variant) =>
              t('{minutes} min · {resolution}', {
                minutes: formatMinutes(variant.quantity),
                resolution: variant.resolution,
              }),
            )
            .join(' / '),
        }),
        icon: 'film-line',
      });
      continue;
    }
    if (estimate.type === 'tts' && estimate.quantity !== null) {
      rows.push({
        id: `${estimate.type}-${estimate.model}`,
        label: t('About {count} TTS characters', { count: formatCount(estimate.quantity) }),
        icon: 'mic-line',
      });
      continue;
    }
    if (estimate.type === 'music' && estimate.quantity !== null) {
      rows.push({
        id: `${estimate.type}-${estimate.model}`,
        label: t('About {minutes} min of music', { minutes: formatMinutes(estimate.quantity) }),
        icon: 'music-2-line',
      });
    }
  }
  return rows;
}

/**
 * Subscription plans and WeChat Pay checkout for the self-hosted New API
 * gateway. Renders nothing when the deployment does not expose billing.
 */
export function SelfHostedBillingPanel({
  onAvailabilityChange,
}: {
  onAvailabilityChange?: (available: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const [plans, setPlans] = useState<BillingPlan[] | null>(null);
  const [orders, setOrders] = useState<BillingOrder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creatingPlanId, setCreatingPlanId] = useState<number | null>(null);
  const [checkout, setCheckout] = useState<CheckoutState | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const successNotified = useRef(false);

  const formatMoney = useMemo(
    () =>
      (amount: number, currency: string) =>
        new Intl.NumberFormat(locale, { style: 'currency', currency: currency || 'CNY' }).format(amount),
    [locale],
  );
  const formatMoneyParts = useMemo(
    () => (amount: number, currency: string) => {
      const parts = new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: currency || 'CNY',
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      }).formatToParts(amount);
      const currencyIndex = parts.findIndex((part) => part.type === 'currency');
      const numberIndex = parts.findIndex((part) =>
        ['integer', 'decimal', 'fraction', 'group'].includes(part.type),
      );
      return {
        currency: parts.find((part) => part.type === 'currency')?.value ?? '',
        currencyFirst: currencyIndex >= 0 && (numberIndex < 0 || currencyIndex < numberIndex),
        amount: parts
          .filter((part) => part.type !== 'currency' && part.type !== 'literal')
          .map((part) => part.value)
          .join(''),
      };
    },
    [locale],
  );
  const formatDuration = useMemo(
    () => (value: number, unit: string) => {
      const normalized = unit === 'year' || unit === 'month' || unit === 'day' ? unit : null;
      if (!normalized) return '';
      try {
        return new Intl.NumberFormat(locale, {
          style: 'unit',
          unit: normalized,
          unitDisplay: 'long',
        }).format(value);
      } catch {
        return `${value} ${normalized}`;
      }
    },
    [locale],
  );
  const formatTime = useMemo(
    () => (seconds: number) => (seconds > 0 ? new Date(seconds * 1000).toLocaleString(locale) : '—'),
    [locale],
  );
  const formatCount = useMemo(
    () => (value: number) =>
      new Intl.NumberFormat(locale, {
        maximumFractionDigits: 0,
      }).format(value),
    [locale],
  );
  const formatMinutes = useMemo(
    () => (seconds: number) =>
      new Intl.NumberFormat(locale, {
        maximumFractionDigits: 1,
      }).format(seconds / 60),
    [locale],
  );

  const loadOrders = useCallback(async () => {
    try {
      const response = await gatewayRequest<{ orders?: BillingOrder[] }>(
        'billing/orders?page=1&pageSize=20&status=success',
      );
      setOrders(
        Array.isArray(response.orders)
          ? response.orders.filter((order) => order.status.toLowerCase() === 'success')
          : [],
      );
    } catch {
      setOrders([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await gatewayRequest<{
          available?: boolean;
          plans?: BillingPlan[];
          wechat?: { enabled?: boolean };
        }>('billing/plans');
        if (cancelled) return;
        if (!response.available || !response.wechat?.enabled) {
          onAvailabilityChange?.(false);
          setPlans([]);
          return;
        }
        const nextPlans = Array.isArray(response.plans) ? response.plans : [];
        onAvailabilityChange?.(nextPlans.length > 0);
        setPlans(nextPlans);
        void loadOrders();
      } catch (loadError) {
        if (cancelled) return;
        onAvailabilityChange?.(false);
        setError(loadError instanceof Error ? loadError.message : t('Could not load subscription plans'));
        setPlans([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadOrders, onAvailabilityChange, t]);

  const applyOrderStatus = useCallback(
    (tradeNo: string, status: string) => {
      if (status === 'success') {
        setCheckout((current) =>
          current && current.tradeNo === tradeNo ? { ...current, status: 'success' } : current,
        );
        if (!successNotified.current) {
          successNotified.current = true;
          toast.showToast(t('Payment confirmed'), 'info', 'feedback');
          void loadOrders();
          window.dispatchEvent(new Event('motion:billing-changed'));
        }
      } else if (status === 'failed' || status === 'expired') {
        setCheckout((current) =>
          current && current.tradeNo === tradeNo
            ? { ...current, status: status as 'failed' | 'expired' }
            : current,
        );
      }
    },
    [loadOrders, t, toast],
  );

  const checkOrderStatus = useCallback(
    async (tradeNo: string) => {
      const response = await gatewayRequest<{ order?: BillingOrder }>(
        `billing/orders/${encodeURIComponent(tradeNo)}`,
      );
      if (response.order) applyOrderStatus(tradeNo, response.order.status);
      return response.order?.status;
    },
    [applyOrderStatus],
  );

  useEffect(() => {
    if (!checkout || checkout.status !== 'pending') return;
    const tradeNo = checkout.tradeNo;
    const timer = window.setInterval(() => {
      // Keep polling; transient status failures must not close the dialog.
      void checkOrderStatus(tradeNo).catch(() => {});
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [checkout?.status, checkout?.tradeNo, checkOrderStatus]);

  async function startCheckout(plan: BillingPlan) {
    setCreatingPlanId(plan.id);
    try {
      const response = await gatewayRequest<{
        order?: { tradeNo: string; codeUrl: string; amountFen: number };
      }>('billing/orders', 'POST', { planId: plan.id });
      if (!response.order?.codeUrl) throw new Error(t('Could not start the payment'));
      successNotified.current = false;
      setCheckout({
        tradeNo: response.order.tradeNo,
        codeUrl: response.order.codeUrl,
        amountFen: response.order.amountFen,
        planTitle: plan.title,
        plan,
        status: 'pending',
      });
    } catch (checkoutError) {
      toast.showToast(
        checkoutError instanceof Error ? checkoutError.message : t('Could not start the payment'),
        'error',
        'feedback',
      );
    } finally {
      setCreatingPlanId(null);
    }
  }

  if (plans === null) {
    return (
      <section className="om-settings-section" data-billing="self-hosted">
        <div className="om-settings-row">
          <div className="om-skeleton om-skeleton-line" aria-hidden="true" />
        </div>
      </section>
    );
  }
  if (plans.length === 0) return null;

  return (
    <section className="om-settings-section" data-billing="self-hosted">
      <div className="om-settings-row">
        <h2 className="om-subtitle">{t('Subscription plans')}</h2>
        <span className="om-badge" data-active="true">
          <RemixIcon name="wechat-fill" size={14} />
          {t('WeChat Pay')}
        </span>
      </div>
      {error && <p className="om-muted" role="status">{error}</p>}
      <div className="om-billing-plan-grid">
        {plans.map((plan) => {
          const price = formatMoneyParts(plan.priceAmount, plan.currency);
          const duration = formatDuration(plan.durationValue, plan.durationUnit);
          const highlights = planHighlights(plan.subtitle);
          const usageRows = planUsageRows(plan.usageEstimates, t, formatCount, formatMinutes);
          const benefitRows: PlanUsageRow[] =
            usageRows.length > 0
              ? usageRows
              : highlights.length > 0
                ? highlights.map((label, index) => ({
                    id: `subtitle-${index}`,
                    label,
                    icon: planHighlightIcon(label),
                  }))
                : [
                    {
                      id: 'validity',
                      label: `${t('Validity')} · ${duration}`,
                      icon: 'calendar-line',
                    },
                    {
                      id: 'wechat',
                      label: t('WeChat Pay'),
                      icon: 'wechat-fill',
                    },
                    {
                      id: 'activation',
                      label: t('Activated automatically after payment'),
                      icon: 'checkbox-circle-line',
                    },
                  ];
          return (
            <article className="om-billing-plan-card" key={plan.id} data-plan-id={plan.id}>
              <div className="om-billing-plan-card-body">
                <div className="om-billing-plan-card-heading">
                  <h3>{plan.title}</h3>
                  {plan.subtitle && usageRows.length === 0 && highlights.length === 0 && <p>{plan.subtitle}</p>}
                </div>
                <p className="om-billing-plan-price" data-billing-price="true">
                  {price.currency && price.currencyFirst && (
                    <span className="om-billing-plan-price-currency">{price.currency}</span>
                  )}
                  <strong className="om-billing-plan-price-amount">{price.amount}</strong>
                  {price.currency && !price.currencyFirst && (
                    <span className="om-billing-plan-price-currency om-billing-plan-price-currency-after">
                      {price.currency}
                    </span>
                  )}
                  <span className="om-billing-plan-price-period">{duration}</span>
                </p>
                <div className="om-billing-plan-highlight">
                  <RemixIcon name="shield-check-line" size={18} />
                  <span>
                    <strong>{t('One-time payment')}</strong>
                    <span>{t('Does not renew automatically')}</span>
                  </span>
                </div>
                <Button
                  variant="primary"
                  className="om-billing-plan-cta"
                  disabled={creatingPlanId !== null}
                  aria-busy={creatingPlanId === plan.id}
                  onClick={() => void startCheckout(plan)}
                >
                  <RemixIcon name="wechat-fill" size={16} />
                  {t('Pay with WeChat')}
                </Button>
              </div>
              <ul className="om-billing-plan-benefits">
                {benefitRows.map((row) => (
                  <li key={row.id}>
                    <RemixIcon name={row.icon} size={16} />
                    <span>{row.label}</span>
                  </li>
                ))}
              </ul>
            </article>
          );
        })}
      </div>

      <div className="om-settings-row">
        <h2 className="om-subtitle">{t('Order history')}</h2>
      </div>
      {orders.length === 0 ? (
        <p className="om-muted">{t('No paid orders yet')}</p>
      ) : (
        <div className="om-card om-card-stack">
          {orders.map((order) => (
            <div className="om-settings-row" key={order.tradeNo}>
              <div>
                <div>{order.planTitle || `#${order.planId}`}</div>
                <div className="om-muted">{formatTime(order.createTime)} · {order.tradeNo}</div>
              </div>
              <div className="om-settings-tags">
                <span>{formatMoney(order.money, order.currency)}</span>
                <span className="om-badge" data-active={order.status === 'success' ? 'true' : undefined}>
                  {orderStatusLabel(order.status, t)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {checkout && (
        <SettingsDialog
          title={t('Pay with WeChat')}
          className="om-billing-dialog"
          onClose={() => {
            setCheckout(null);
            void loadOrders();
          }}
        >
          <div className="om-billing-checkout" data-status={checkout.status}>
            <div className="om-billing-checkout-grid">
              <div className="om-billing-qr-panel">
                <div
                  className="om-billing-qr"
                  data-state={checkout.status}
                  role="img"
                  aria-label={
                    checkout.status === 'pending'
                      ? t('WeChat Pay QR code')
                      : checkoutStatusLabel(checkout.status, t)
                  }
                >
                  {checkout.status === 'pending' ? (
                    <QRCodeSVG
                      value={checkout.codeUrl}
                      size={200}
                      marginSize={2}
                      level="M"
                      bgColor="#ffffff"
                      fgColor="#000000"
                    />
                  ) : (
                    <span className="om-billing-qr-result">
                      <RemixIcon
                        name={checkout.status === 'success' ? 'checkbox-circle-fill' : 'error-warning-line'}
                        size={44}
                      />
                    </span>
                  )}
                </div>
                {checkout.status === 'pending' && (
                  <p className="om-billing-scan-hint">{t('Scan the QR code with WeChat')}</p>
                )}
              </div>
              <div className="om-billing-summary">
                <div className="om-billing-plan">
                  <span className="om-billing-plan-name">{checkout.planTitle}</span>
                  <span className="om-muted">
                    {formatDuration(checkout.plan.durationValue, checkout.plan.durationUnit)}
                  </span>
                </div>
                <div className="om-billing-amount">
                  <span className="om-muted">{t('Amount due')}</span>
                  <strong>{formatMoney(checkout.amountFen / 100, 'CNY')}</strong>
                </div>
                <div
                  className="om-billing-status"
                  data-tone={
                    checkout.status === 'success'
                      ? 'success'
                      : checkout.status === 'pending'
                        ? 'pending'
                        : 'error'
                  }
                  role="status"
                  aria-live="polite"
                >
                  <span className="om-billing-status-dot" aria-hidden="true" />
                  <span className="om-billing-status-copy">
                    <strong>{checkoutStatusLabel(checkout.status, t)}</strong>
                    <span>
                      {checkout.status === 'pending'
                        ? t('Payment will be confirmed automatically')
                        : checkout.status === 'success'
                          ? t('You can close this window safely')
                          : t('Retry payment')}
                    </span>
                  </span>
                </div>
              </div>
            </div>
            <div className="om-settings-row om-billing-meta">
              <span className="om-muted">{t('Order number')}</span>
              <code>{checkout.tradeNo}</code>
            </div>
            <div className="om-settings-actions om-billing-actions">
              {checkout.status === 'pending' && (
                <Button
                  variant="secondary"
                  disabled={refreshing}
                  aria-busy={refreshing}
                  onClick={() => {
                    setRefreshing(true);
                    void checkOrderStatus(checkout.tradeNo).finally(() => setRefreshing(false));
                  }}
                >
                  <RemixIcon
                    name="refresh-line"
                    size={16}
                    className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
                  />
                  {t('Refresh status')}
                </Button>
              )}
              {(checkout.status === 'failed' || checkout.status === 'expired') && (
                <Button variant="primary" onClick={() => void startCheckout(checkout.plan)}>
                  <RemixIcon name="wechat-fill" size={16} />
                  {t('Retry payment')}
                </Button>
              )}
              <Button
                variant={checkout.status === 'success' ? 'primary' : 'secondary'}
                onClick={() => {
                  setCheckout(null);
                  void loadOrders();
                }}
              >
                {t('Close')}
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </section>
  );
}

function orderStatusLabel(status: string, t: (key: string) => string): string {
  switch (status) {
    case 'success':
      return t('Paid');
    case 'pending':
      return t('Unpaid');
    case 'expired':
      return t('Expired');
    default:
      return status || t('Unpaid');
  }
}

function checkoutStatusLabel(status: CheckoutState['status'], t: (key: string) => string): string {
  switch (status) {
    case 'success':
      return t('Payment confirmed');
    case 'pending':
      return t('Waiting for payment');
    case 'expired':
      return t('Expired');
    default:
      return t('Order not paid yet');
  }
}
