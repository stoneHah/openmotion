import { Button } from 'open-design-ui/button';
import { useCallback, useMemo, useState } from 'react';
import type {
  MemoryEventRecord,
  MemoryRecord,
  MemoryScope,
  RecalledMemorySummary,
} from '../../../../shared/memory';
import { StudioToastViewport } from '../StudioToastViewport';
import { useToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useAccountSummary } from '../../motion/AccountSettings';
import { getMemory, reviewMemory, undoMemoryEvent } from '../../motion/memoryClient';
import { MEMORY_CATEGORY_LABELS } from '../../motion/MemoryEditorModal';
import './AgentMemory.css';

export interface AgentMemoryFeedbackPillProps {
  readonly recalledMemories?: readonly RecalledMemorySummary[];
  readonly memoryEvents?: readonly MemoryEventRecord[];
  readonly onEditMemory?: (memory: MemoryRecord) => void;
  readonly onUndoEvent?: (eventId: string) => Promise<void>;
  readonly showToast?: (message: string) => void;
}

function scopeBadgeLabel(scope: MemoryScope, t: (key: string) => string): string {
  if (scope === 'project') return t('Project');
  if (scope === 'workspace') return t('Workspace');
  return t('Personal');
}

function eventScope(event: MemoryEventRecord): MemoryScope {
  const raw = event.summary?.scope;
  if (raw === 'project' || raw === 'workspace' || raw === 'user') return raw;
  return 'user';
}

function eventTitle(event: MemoryEventRecord, fallback: string): string {
  const raw = event.summary?.title;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
}

export function AgentMemoryFeedbackPill({
  recalledMemories = [],
  memoryEvents = [],
  onEditMemory,
  onUndoEvent,
  showToast,
}: AgentMemoryFeedbackPillProps) {
  const { t } = useI18n();
  const localToast = useToast();
  const emitToast = useCallback(
    (message: string, tone: 'info' | 'error' = 'info') => {
      if (showToast) {
        showToast(message);
      } else {
        localToast.showToast(message, tone);
      }
    },
    [showToast, localToast],
  );
  const [expanded, setExpanded] = useState(false);
  const { account } = useAccountSummary({ eager: expanded });
  const role = account?.activeWorkspace?.role ?? 'editor';
  const canManageWorkspace = role === 'owner' || role === 'admin';
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [approvedIds, setApprovedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [undoneEventIds, setUndoneEventIds] = useState<ReadonlySet<string>>(() => new Set());

  const writeEvents = useMemo(
    () =>
      memoryEvents.filter(
        (ev) =>
          !undoneEventIds.has(ev.id) &&
          (ev.eventType === 'created' ||
            ev.eventType === 'proposed' ||
            ev.eventType === 'superseded'),
      ),
    [memoryEvents, undoneEventIds],
  );

  const createdCount = useMemo(
    () => writeEvents.filter((ev) => ev.eventType !== 'proposed').length,
    [writeEvents],
  );
  const proposedCount = useMemo(
    () => writeEvents.filter((ev) => ev.eventType === 'proposed' && !approvedIds.has(ev.memoryId ?? '')).length,
    [writeEvents, approvedIds],
  );

  if (recalledMemories.length === 0 && writeEvents.length === 0) {
    if (!showToast && localToast.toasts.length > 0) {
      return (
        <StudioToastViewport
          toasts={localToast.toasts}
          dismissToast={localToast.dismissToast}
        />
      );
    }
    return null;
  }

  const summaryParts: string[] = [];
  if (recalledMemories.length > 0) {
    summaryParts.push(
      recalledMemories.length === 1
        ? t('Referenced 1 memory')
        : t('Referenced {count} memories', { count: recalledMemories.length }),
    );
  }
  if (createdCount > 0) {
    summaryParts.push(
      createdCount === 1
        ? t('Saved 1 new memory')
        : t('Saved {count} new memories', { count: createdCount }),
    );
  }
  if (proposedCount > 0) {
    summaryParts.push(
      proposedCount === 1
        ? t('Submitted 1 workspace proposal')
        : t('Submitted {count} workspace proposals', { count: proposedCount }),
    );
  }

  const handleOpenEditById = async (memoryId: string | null) => {
    if (!memoryId || !onEditMemory || busyKey) return;
    setBusyKey(`edit:${memoryId}`);
    try {
      const record = await getMemory(memoryId);
      onEditMemory(record);
    } catch (error) {
      emitToast(error instanceof Error ? error.message : t('Could not load memories.'), 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUndo = async (event: MemoryEventRecord) => {
    if (busyKey) return;
    setBusyKey(`undo:${event.id}`);
    try {
      if (onUndoEvent) {
        await onUndoEvent(event.id);
      } else {
        await undoMemoryEvent(event.id);
      }
      setUndoneEventIds((prev) => new Set([...prev, event.id]));
      emitToast(
        event.eventType === 'superseded'
          ? t('Previous memory version restored.')
          : t('Memory change undone.'),
        'info',
      );
    } catch (error) {
      emitToast(
        error instanceof Error ? error.message : t('Could not undo memory change.'),
        'error',
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleApproveProposal = async (memoryId: string | null) => {
    if (!memoryId || !canManageWorkspace || busyKey) return;
    setBusyKey(`approve:${memoryId}`);
    try {
      await reviewMemory(memoryId, { decision: 'approve' });
      setApprovedIds((prev) => new Set([...prev, memoryId]));
      emitToast(t('Proposal approved and activated.'), 'info');
    } catch (error) {
      emitToast(error instanceof Error ? error.message : t('Could not review proposal.'), 'error');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="om-memory-pill-wrap" data-testid="agent-memory-feedback-pill">
      <Button
        type="button"
        variant="plain"
        className="om-memory-pill-trigger"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <RemixIcon name="bookmark-line" size={12} aria-hidden />
        <span>{summaryParts.join(' · ')}</span>
        <RemixIcon name={expanded ? 'arrow-up-s-line' : 'arrow-down-s-line'} size={12} aria-hidden />
      </Button>

      {expanded && (
        <div className="om-memory-pill-panel" data-testid="agent-memory-feedback-details">
          {recalledMemories.length > 0 && (
            <div className="om-memory-pill-section">
              <span className="om-memory-pill-section-title">{t('Referenced memories')}</span>
              <div className="om-memory-pill-list">
                {recalledMemories.map((item) => (
                  <div key={item.id} className="om-memory-pill-row">
                    <div className="om-memory-pill-row-main">
                      <span className="om-agent-memory-badge">{scopeBadgeLabel(item.scope, t)}</span>
                      <span className="om-agent-memory-badge">
                        {t(MEMORY_CATEGORY_LABELS[item.category])}
                      </span>
                      <span className="om-memory-pill-row-title" title={item.title}>
                        {item.title}
                      </span>
                    </div>
                    {onEditMemory && (
                      <div className="om-memory-pill-row-actions">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busyKey === `edit:${item.id}`}
                          onClick={() => void handleOpenEditById(item.id)}
                        >
                          {t('Edit')}
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {writeEvents.length > 0 && (
            <div className="om-memory-pill-section">
              <span className="om-memory-pill-section-title">{t('Memory updates')}</span>
              <div className="om-memory-pill-list">
                {writeEvents.map((ev) => {
                  const scope = eventScope(ev);
                  const title = eventTitle(ev, t('Memory'));
                  const isPendingProposal =
                    ev.eventType === 'proposed' && !approvedIds.has(ev.memoryId ?? '');
                  const isAutoExtracted = ev.summary?.source === 'auto_extract';
                  const isSuperseded = ev.eventType === 'superseded';
                  return (
                    <div key={ev.id} className="om-memory-pill-row">
                      <div className="om-memory-pill-row-main">
                        <span className="om-agent-memory-badge">{scopeBadgeLabel(scope, t)}</span>
                        {isAutoExtracted && (
                          <span className="om-agent-memory-badge" data-tone="accent">
                            {t('Auto-extracted')}
                          </span>
                        )}
                        {isSuperseded && (
                          <span className="om-agent-memory-badge">{t('Updated')}</span>
                        )}
                        {isPendingProposal && (
                          <span className="om-agent-memory-badge" data-tone="warning">
                            {t('Pending review')}
                          </span>
                        )}
                        <span className="om-memory-pill-row-title" title={title}>
                          {title}
                        </span>
                      </div>

                      <div className="om-memory-pill-row-actions">
                        {isPendingProposal && canManageWorkspace && ev.memoryId && (
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            disabled={busyKey === `approve:${ev.memoryId}`}
                            onClick={() => void handleApproveProposal(ev.memoryId)}
                          >
                            {t('Approve now')}
                          </Button>
                        )}
                        {onEditMemory && ev.memoryId && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busyKey === `edit:${ev.memoryId}`}
                            onClick={() => void handleOpenEditById(ev.memoryId)}
                          >
                            {t('Edit')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busyKey === `undo:${ev.id}`}
                          onClick={() => void handleUndo(ev)}
                        >
                          {t('Undo')}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
      {!showToast && (
        <StudioToastViewport toasts={localToast.toasts} dismissToast={localToast.dismissToast} />
      )}
    </div>
  );
}
