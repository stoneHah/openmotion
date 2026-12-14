import { Button } from 'open-design-ui/button';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { useAccountSummary } from './AccountSettings';
import styles from './RechargeEntry.module.css';

/** A direct top-up entry beside the account controls for self-hosted billing. */
export function RechargeEntry({ active, onOpen }: { active?: boolean; onOpen: () => void }) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  if (account?.state !== 'signed-in') return null;
  return (
    <Button
      variant="plain"
      type="button"
      className={styles.trigger}
      aria-current={active ? 'page' : undefined}
      aria-label={t('Top up')}
      onClick={onOpen}
    >
      <RemixIcon name="bank-card-line" size={15} className={styles.icon} />
      <span className={styles.label}>{t('Top up')}</span>
    </Button>
  );
}
