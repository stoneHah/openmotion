import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IconButton } from 'open-design-ui/icon-button';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { Tooltip } from '../components/ui/Tooltip';
import { gatewayRequest } from './gatewayClient';

interface AccountCreditsResponse {
  account?: {
    id: number;
    username: string;
    displayName: string;
    email: string;
  };
  credits?: {
    available: number;
    wallet: number;
    subscription: number;
    used: number;
    symbol: string;
    quotaPerCredit: number;
    raw: {
      availableQuota: number;
      walletQuota: number;
      subscriptionQuota: number;
      usedQuota: number;
    };
  };
  plan?: {
    id: number;
    title: string;
    status: string;
    amountTotal: number;
    amountUsed: number;
    remainingCredits: number;
    startTime: number;
    endTime: number;
  } | null;
}

/**
 * Account identity and live credit balance for the self-hosted New API
 * gateway. Replaces the generic identity header on the subscription page.
 */
export function AccountCreditsSummary({
  signedIn,
  name,
  email,
  isDevMode,
  headingLevel = 'h1',
}: {
  signedIn: boolean;
  name?: string | null;
  email?: string | null;
  isDevMode: boolean;
  headingLevel?: 'h1' | 'h2';
}) {
  const { t, locale } = useI18n();
  const [summary, setSummary] = useState<AccountCreditsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async (background = false) => {
    if (!signedIn) {
      setSummary(null);
      setLoading(false);
      setFailed(false);
      return;
    }
    if (background) setRefreshing(true);
    else setLoading(true);
    try {
      const response = await gatewayRequest<AccountCreditsResponse>('billing/account');
      if (!mounted.current) return;
      setSummary(response);
      setFailed(false);
    } catch {
      if (!mounted.current) return;
      setFailed(true);
    } finally {
      if (!mounted.current) return;
      setLoading(false);
      setRefreshing(false);
    }
  }, [signedIn]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!signedIn) return;
    const onBillingChanged = () => void load(true);
    window.addEventListener('motion:billing-changed', onBillingChanged);
    return () => window.removeEventListener('motion:billing-changed', onBillingChanged);
  }, [load, signedIn]);

  const formatCredits = useMemo(
    () => (value: number) =>
      new Intl.NumberFormat(locale, {
        maximumFractionDigits: 2,
      }).format(value),
    [locale],
  );
  const formatDate = useMemo(
    () => (seconds: number) =>
      new Date(seconds * 1000).toLocaleDateString(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }),
    [locale],
  );

  const displayName = name?.trim() || email?.trim() || t('Your OpenDesign account');
  const hasDistinctEmail = Boolean(name?.trim() && email?.trim() && name!.trim().toLowerCase() !== email!.trim().toLowerCase());
  const secondary = [hasDistinctEmail ? email : null, isDevMode ? t('Local development workspace') : null]
    .filter(Boolean)
    .join(' · ');
  const credits = summary?.credits;
  const plan = summary?.plan;
  const symbol = credits?.symbol || t('credits');
  const availableText = credits ? formatCredits(credits.available) : '—';
  const usedText = credits ? formatCredits(credits.used) : '—';
  const planText = plan
    ? plan.title || `${t('Plan')} #${plan.id}`
    : summary
      ? t('No active plan')
      : '—';
  const validityText = plan?.endTime ? formatDate(plan.endTime) : '—';
  const valueHint = !signedIn
    ? t('Sign in to view your credits')
    : failed
      ? t('Credits are temporarily unavailable')
      : null;
  const Heading = headingLevel;

  return (
    <section className="om-account-credits" data-dev-mode={isDevMode || undefined} aria-label={t('Account & credits')}>
      <div className="om-account-credits-head">
        <div className="om-account-credits-identity">
          <span className="om-avatar"><RemixIcon name="user-3-line" size={24} /></span>
          <div className="om-account-credits-copy">
            <p className="om-eyebrow">{t('Account & credits')}</p>
            <Heading className="om-title">{displayName}</Heading>
            <p className="om-muted">{secondary || t('Your creative workspace, connected.')}</p>
          </div>
        </div>
        <div className="om-account-credits-actions">
          {isDevMode && <span className="om-badge" data-active="true">AUTH_MODE=dev</span>}
          {signedIn && (
            <Tooltip label={t('Refresh credits')} wrap>
              <IconButton
                variant="ghost"
                className="motion-icon-button"
                aria-label={t('Refresh credits')}
                disabled={refreshing}
                aria-busy={refreshing}
                onClick={() => void load(true)}
                icon={
                  <RemixIcon
                    name={refreshing ? 'loader-4-line' : 'refresh-line'}
                    size={16}
                    className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
                  />
                }
              />
            </Tooltip>
          )}
        </div>
      </div>

      <div className="om-account-credits-body">
        <div className="om-account-credits-balance">
          <span className="om-account-credits-label">{t('Available credits')}</span>
          {loading ? (
            <span className="om-account-credits-skeleton om-skeleton" aria-hidden="true" />
          ) : (
            <p className="om-account-credits-figure">
              <strong>{availableText}</strong>
              <span>{symbol}</span>
            </p>
          )}
          {valueHint && <span className="om-account-credits-hint">{valueHint}</span>}
        </div>
        <dl className="om-account-credits-stats">
          <div className="om-account-credits-stat">
            <dt>{t('Credits used')}</dt>
            <dd>{usedText}</dd>
          </div>
          <div className="om-account-credits-stat">
            <dt>{t('Current plan')}</dt>
            <dd>{planText}</dd>
          </div>
          <div className="om-account-credits-stat">
            <dt>{t('Plan validity')}</dt>
            <dd>{validityText}</dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
