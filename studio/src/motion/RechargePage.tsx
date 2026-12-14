import { useCallback, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n, useRouteDocumentTitle } from '../i18n/I18n';
import { AccountCreditsSummary } from './AccountCreditsSummary';
import { useAccountSummary } from './AccountSettings';
import { SelfHostedBillingPanel } from './SelfHostedBillingPanel';
import styles from './RechargePage.module.css';

/**
 * Standalone self-hosted top-up surface. It deliberately does not mount the
 * Settings navigation: recharge is a focused checkout, not a settings section.
 */
export function RechargePage({ onBack }: { onBack: () => void }) {
  const { t } = useI18n();
  const { account } = useAccountSummary();
  const [billingAvailability, setBillingAvailability] = useState<'unknown' | 'available' | 'unavailable'>('unknown');
  const handleBillingAvailability = useCallback((available: boolean) => {
    setBillingAvailability(available ? 'available' : 'unavailable');
  }, []);
  const signedIn = account?.state === 'signed-in';
  const name = account?.user?.name?.trim();
  const email = account?.user?.email;
  const isDevMode = account?.authMode === 'dev';
  useRouteDocumentTitle(t('Top up'));

  return (
    <div className={styles.page} data-page="recharge">
      <div className={styles.shell}>
        <div className={styles.topbar}>
          <Button variant="ghost" size="sm" type="button" className={styles.back} onClick={onBack}>
            <RemixIcon name="arrow-left-line" size={16} />
            {t('Go back')}
          </Button>
          <span className="om-badge" data-active="true">
            <RemixIcon name="wechat-fill" size={14} />
            {t('WeChat Pay')}
          </span>
        </div>

        <header className={styles.hero}>
          <div className={styles.heroCopy}>
            <p className={styles.eyebrow}>{t('Subscription plans')}</p>
            <h1 className={styles.title}>{t('Top up')}</h1>
            <p className={styles.subtitle}>
              {t('Choose a plan, pay with WeChat, and credits are added automatically.')}
            </p>
            <div className={styles.assurances}>
              <span><RemixIcon name="shield-check-line" size={15} />{t('One-time payment')}</span>
              <span><RemixIcon name="time-line" size={15} />{t('Activated automatically after payment')}</span>
            </div>
          </div>
          <div className={styles.heroArt} aria-hidden="true">
            <span className={styles.heroArtGlow} />
            <RemixIcon name="bank-card-line" size={34} />
          </div>
        </header>

        {signedIn && (
          <AccountCreditsSummary
            signedIn={signedIn}
            name={name}
            email={email}
            isDevMode={isDevMode}
            headingLevel="h2"
          />
        )}

        {billingAvailability === 'unavailable' && (
          <section className={styles.empty} role="status">
            <span className={styles.emptyIcon}><RemixIcon name="bank-card-line" size={24} /></span>
            <div>
              <h2 className="om-subtitle">{t('Top-ups are not available for this workspace.')}</h2>
              <p className="om-muted">{t('Top-ups are not enabled yet. Contact your workspace administrator to turn them on.')}</p>
            </div>
          </section>
        )}

        {billingAvailability !== 'unavailable' && (
          <SelfHostedBillingPanel onAvailabilityChange={handleBillingAvailability} />
        )}
      </div>
    </div>
  );
}
