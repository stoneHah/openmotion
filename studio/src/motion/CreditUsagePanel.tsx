import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { Tooltip } from '../components/ui/Tooltip';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { gatewayRequest } from './gatewayClient';
import { SettingsError, SettingsLoading } from './settingsPrimitives';
import { useAccountSummary } from './AccountSettings';

type UsageKind = 'image' | 'video' | 'audio' | 'music' | 'text' | 'other';

interface UsageRecord {
  id: number;
  createdAt: number;
  action: string;
  kind: UsageKind;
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

interface UsageHistory {
  records: UsageRecord[];
  total: number;
  page: number;
  pageSize: number;
  totals: {
    quota: number;
    credits: number;
    consumedQuota: number;
    consumedCredits: number;
    refundedQuota: number;
    refundedCredits: number;
    quotaPerCredit: number;
    symbol: string;
  };
}

const PAGE_SIZE = 20;

const kindMeta: Record<UsageKind, { icon: string; label: string }> = {
  image: { icon: 'image-line', label: 'Image' },
  video: { icon: 'film-line', label: 'Video' },
  audio: { icon: 'mic-line', label: 'Speech' },
  music: { icon: 'music-2-line', label: 'Music' },
  text: { icon: 'sparkling-line', label: 'Text' },
  other: { icon: 'flashlight-line', label: 'Other' },
};

function detailNumber(details: UsageRecord['details'], key: string): number | null {
  const value = Number(details[key]);
  return Number.isFinite(value) ? value : null;
}

export function CreditUsagePanel() {
  const { t, locale } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const toast = useToast();
  const { showToast } = toast;
  const [usage, setUsage] = useState<UsageHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  const requestId = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestId.current++;
    };
  }, []);

  const load = useCallback(async (
    page: number,
    mode: 'replace' | 'append',
    background = false,
  ) => {
    const current = ++requestId.current;
    if (mode === 'append') setLoadingMore(true);
    else if (background) setRefreshing(true);
    else setLoading(true);
    try {
      const response = await gatewayRequest<UsageHistory>(
        `billing/usage?page=${page}&pageSize=${PAGE_SIZE}`,
      );
      if (!mounted.current || current !== requestId.current) return;
      setUsage((previous) => mode === 'append' && previous
        ? {
            ...response,
            records: [
              ...previous.records,
              ...response.records.filter((record) => !previous.records.some((item) => item.id === record.id)),
            ],
          }
        : response);
      setFailed(false);
    } catch {
      if (!mounted.current || current !== requestId.current) return;
      if (mode === 'replace' && !background) setFailed(true);
      else showToast(t('Could not load credit usage'), 'error', 'feedback');
    } finally {
      if (!mounted.current || current !== requestId.current) return;
      setLoading(false);
      setLoadingMore(false);
      setRefreshing(false);
    }
  }, [showToast, t]);

  useEffect(() => {
    if (account?.state === 'signed-out') {
      setUsage(null);
      setLoading(false);
      return;
    }
    void load(1, 'replace');
  }, [account?.state, load]);

  useEffect(() => {
    const onBillingChanged = () => void load(1, 'replace', true);
    window.addEventListener('motion:billing-changed', onBillingChanged);
    return () => window.removeEventListener('motion:billing-changed', onBillingChanged);
  }, [load]);

  const formatCount = useMemo(
    () => (value: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value),
    [locale],
  );
  const formatCredits = useMemo(
    () => (value: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value),
    [locale],
  );
  const formatSeconds = useMemo(
    () => (value: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value),
    [locale],
  );
  const formatDateTime = useMemo(
    () => (seconds: number) => seconds > 0
      ? new Date(seconds * 1000).toLocaleString(locale, {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '—',
    [locale],
  );

  const detailFor = useCallback((record: UsageRecord): string => {
    const imageCount = detailNumber(record.details, 'image_count');
    if (record.kind === 'image' && imageCount !== null) return t('Image × {count}', { count: formatCount(imageCount) });
    const seconds = detailNumber(record.details, 'seconds');
    if (record.kind === 'video') {
      const resolution = typeof record.details.resolution === 'string' ? record.details.resolution : '';
      return [
        resolution,
        seconds === null ? null : t('{seconds}s', { seconds: formatSeconds(seconds) }),
      ].filter(Boolean).join(' · ');
    }
    if (record.kind === 'audio') {
      const characters = detailNumber(record.details, 'characters');
      return characters === null ? '' : t('{count} characters', { count: formatCount(characters) });
    }
    if (record.kind === 'music' && seconds !== null) return t('{seconds}s', { seconds: formatSeconds(seconds) });
    return '';
  }, [formatCount, formatSeconds, t]);

  const total = usage?.total ?? 0;
  const totalCredits = usage?.totals.credits ?? 0;
  const refundedCredits = usage?.totals.refundedCredits ?? 0;
  const symbol = usage?.totals.symbol || t('credits');
  const average = total > 0 ? totalCredits / total : 0;
  const hasMore = Boolean(usage && usage.records.length < usage.total);
  const signedOut = account?.state === 'signed-out';

  return (
    <div className="om-settings-page om-credit-usage">
      <header className="om-credit-usage-head">
        <div>
          <p className="om-eyebrow">{t('Account & credits')}</p>
          <h1 className="om-title">{t('Credit usage')}</h1>
          <p className="om-muted">
            {t('See every image, video, speech and music request and the credits it consumed.')}
          </p>
        </div>
        <Tooltip label={t('Refresh usage')} wrap>
          <IconButton
            variant="ghost"
            className="motion-icon-button"
            aria-label={t('Refresh usage')}
            disabled={refreshing || loading}
            aria-busy={refreshing}
            onClick={() => void load(1, 'replace', true)}
            icon={
              <RemixIcon
                name={refreshing ? 'loader-4-line' : 'refresh-line'}
                size={16}
                className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
              />
            }
          />
        </Tooltip>
      </header>

      {signedOut ? (
        <div className="om-empty">
          <RemixIcon name="user-3-line" size={28} />
          <h2 className="om-subtitle">{t('Sign in to view your credit usage')}</h2>
        </div>
      ) : loading && !usage ? (
        <SettingsLoading />
      ) : failed && !usage ? (
        <SettingsError retry={() => void load(1, 'replace')} />
      ) : !usage || usage.records.length === 0 ? (
        <div className="om-empty">
          <RemixIcon name="bar-chart-line" size={30} />
          <h2 className="om-subtitle">{t('No credit usage yet')}</h2>
          <p className="om-muted">{t('Your generation and speech requests will appear here.')}</p>
        </div>
      ) : (
        <>
          <section className="om-credit-usage-overview" aria-label={t('Usage summary')}>
            <div className="om-credit-usage-total">
              <span>{t('Total credits used')}</span>
              <p>
                <strong>{formatCredits(totalCredits)}</strong>
                <span>{symbol}</span>
              </p>
              <small>{t('All-time usage across every model')}</small>
              {refundedCredits > 0 && (
                <small className="om-credit-usage-refund">
                  {t('Refunded credits are excluded: {credits}', {
                    credits: `${formatCredits(refundedCredits)} ${symbol}`,
                  })}
                </small>
              )}
            </div>
            <dl className="om-credit-usage-metrics">
              <div>
                <dt>{t('Requests')}</dt>
                <dd>{formatCount(total)}</dd>
              </div>
              <div>
                <dt>{t('Average per request')}</dt>
                <dd>
                  {formatCredits(average)}
                  <small>{symbol}</small>
                </dd>
              </div>
            </dl>
          </section>

          <section className="om-card om-credit-usage-list" aria-label={t('Usage details')}>
            <div className="om-credit-usage-list-head">
              <div>
                <h2 className="om-subtitle">{t('Usage details')}</h2>
                <p className="om-muted">{t('Most recent first')}</p>
              </div>
              <span className="om-badge">{t('{count} records', { count: formatCount(total) })}</span>
            </div>
            <ul className="om-credit-usage-records">
              {usage.records.map((record) => {
                const meta = kindMeta[record.kind];
                const detail = detailFor(record);
                return (
                  <li className="om-credit-usage-record" key={record.id}>
                    <span className="om-credit-usage-icon" data-kind={record.kind} aria-hidden="true">
                      <RemixIcon name={meta.icon} size={18} />
                    </span>
                    <div className="om-credit-usage-record-copy">
                      <div className="om-credit-usage-record-title">
                        <strong>{t(meta.label)}</strong>
                        {record.model && <span className="om-credit-usage-model">{record.model}</span>}
                      </div>
                      <p className="om-credit-usage-record-detail">
                        {detail || record.action || meta.label}
                      </p>
                      <p
                        className="om-credit-usage-record-meta"
                        title={record.requestId || undefined}
                      >
                        <RemixIcon name="time-line" size={12} />
                        <span>{formatDateTime(record.createdAt)}</span>
                        {record.tokenName && <span>· {record.tokenName}</span>}
                      </p>
                    </div>
                    <div className="om-credit-usage-amount">
                      <strong>−{formatCredits(record.credits)}</strong>
                      <span>{symbol}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
            {hasMore && (
              <div className="om-credit-usage-more">
                <Button
                  variant="ghost"
                  className="om-button h-auto"
                  disabled={loadingMore}
                  onClick={() => void load(usage.page + 1, 'append')}
                >
                  {t(loadingMore ? 'Loading more…' : 'Load more')}
                </Button>
              </div>
            )}
          </section>
        </>
      )}
      <StudioToastViewport toasts={toast.toasts} dismissToast={toast.dismissToast} />
    </div>
  );
}
