import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MemoryRecord, MemoryScope } from '../../../../shared/memory';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useAccountSummary } from '../../motion/AccountSettings';
import {
  listMemories,
  MEMORY_CHANGED_EVENT,
  updateMemory,
} from '../../motion/memoryClient';
import { MEMORY_CATEGORY_LABELS } from '../../motion/MemoryEditorModal';
import { workspacePageHref } from '../../motion/workspacePageRouting';
import { initializeWorkspaceHistory, workspaceHistoryIndex, writeWorkspaceHistory } from '../../utils/workspaceHistory';
import { Popover } from '../ui/Popover';
import { Toggle } from '../ui/Toggle';
import './AgentMemory.css';

export interface AgentMemoryDrawerProps {
  readonly projectId: string | null;
  readonly useMemory: boolean;
  readonly onToggleUseMemory: (next: boolean) => void;
  readonly onCreateMemory?: (initialScope: MemoryScope) => void;
  readonly onEditMemory?: (memory: MemoryRecord) => void;
  readonly onOpenMemorySettings?: () => void;
  readonly showToast?: (message: string) => void;
  readonly disabled?: boolean;
}

const MAX_ITEMS_PER_GROUP = 6;

function navigateToMemorySettings(): void {
  if (typeof window === 'undefined') return;
  const href = workspacePageHref(window.location.href, { settings: 'memory' });
  initializeWorkspaceHistory();
  const index = workspaceHistoryIndex();
  writeWorkspaceHistory(href, false, {
    page: index === null ? null : { href: window.location.href, index },
    settings: null,
  });
}

export function AgentMemoryDrawer({
  projectId,
  useMemory,
  onToggleUseMemory,
  onCreateMemory,
  onEditMemory,
  onOpenMemorySettings,
  showToast,
  disabled = false,
}: AgentMemoryDrawerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { account } = useAccountSummary({ eager: open });
  const role = account?.activeWorkspace?.role ?? 'editor';
  const canManageWorkspace = role === 'owner' || role === 'admin';
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [items, setItems] = useState<readonly MemoryRecord[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await listMemories({
        scope: 'all',
        status: 'all',
        ...(projectId ? { projectId } : {}),
        limit: 60,
      });
      setItems(
        response.items.filter((item) => item.status === 'active' || item.status === 'disabled'),
      );
      setPendingCount(response.pendingCount);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('Could not load memories.'));
    } finally {
      setLoading(false);
    }
  }, [projectId, t]);

  useEffect(() => {
    if (!open) return;
    void loadMemories();
  }, [open, loadMemories]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onChanged = () => {
      void loadMemories();
    };
    window.addEventListener(MEMORY_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(MEMORY_CHANGED_EVENT, onChanged);
  }, [open, loadMemories]);

  const grouped = useMemo(() => {
    const projectItems = items
      .filter((item) => item.scope === 'project')
      .slice(0, MAX_ITEMS_PER_GROUP);
    const personalItems = items
      .filter((item) => item.scope === 'user')
      .slice(0, MAX_ITEMS_PER_GROUP);
    const workspaceItems = items
      .filter((item) => item.scope === 'workspace')
      .slice(0, MAX_ITEMS_PER_GROUP);
    return { projectItems, personalItems, workspaceItems };
  }, [items]);

  const canEditItem = useCallback(
    (record: MemoryRecord): boolean => {
      if (record.scope === 'workspace') return canManageWorkspace;
      if (record.scope === 'project') return role !== 'viewer';
      return true;
    },
    [canManageWorkspace, role],
  );

  const handleTogglePin = async (record: MemoryRecord) => {
    if (busyId || !canEditItem(record)) return;
    setBusyId(record.id);
    try {
      const updated = await updateMemory(record.id, { pinned: !record.pinned });
      setItems((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      showToast?.(updated.pinned ? t('Memory pinned to core context.') : t('Memory unpinned.'));
    } catch (error) {
      showToast?.(error instanceof Error ? error.message : t('Could not update memory.'));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleActive = async (record: MemoryRecord) => {
    if (busyId || !canEditItem(record)) return;
    setBusyId(record.id);
    const nextStatus = record.status === 'active' ? 'disabled' : 'active';
    try {
      const updated = await updateMemory(record.id, { status: nextStatus });
      setItems((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      showToast?.(nextStatus === 'active' ? t('Memory enabled.') : t('Memory disabled.'));
    } catch (error) {
      showToast?.(error instanceof Error ? error.message : t('Could not update memory.'));
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenSettings = () => {
    setOpen(false);
    if (onOpenMemorySettings) {
      onOpenMemorySettings();
    } else {
      navigateToMemorySettings();
    }
  };

  const handleQuickAdd = (scope: MemoryScope) => {
    setOpen(false);
    onCreateMemory?.(scope);
  };

  const renderGroup = (
    key: MemoryScope,
    title: string,
    groupItems: readonly MemoryRecord[],
    allowQuickAdd: boolean,
  ) => (
    <section className="om-agent-memory-group" data-memory-group={key}>
      <div className="om-agent-memory-group-head">
        <h4 className="om-agent-memory-group-title">{title}</h4>
        <div className="om-agent-memory-header-actions">
          <span className="om-agent-memory-group-count">{groupItems.length}</span>
          {allowQuickAdd && onCreateMemory && (
            <IconButton
              type="button"
              size="sm"
              variant="ghost"
              aria-label={t('Add memory to {scope}', { scope: title })}
              icon={<RemixIcon name="add-line" size={13} aria-hidden />}
              onClick={() => handleQuickAdd(key)}
            />
          )}
        </div>
      </div>

      {groupItems.length === 0 ? (
        <div className="om-agent-memory-empty">{t('No memories in this group yet.')}</div>
      ) : (
        <div className="om-agent-memory-items">
          {groupItems.map((record) => {
            const editable = canEditItem(record);
            const itemBusy = busyId === record.id;
            return (
              <div
                key={record.id}
                className="om-agent-memory-item"
                data-disabled={record.status === 'disabled' ? 'true' : undefined}
                data-memory-id={record.id}
              >
                <div className="om-agent-memory-item-main">
                  <div className="om-agent-memory-item-title-row">
                    <span className="om-agent-memory-item-title" title={record.title}>
                      {record.title}
                    </span>
                    <span className="om-agent-memory-badge">
                      {t(MEMORY_CATEGORY_LABELS[record.category])}
                    </span>
                    {record.pinned && (
                      <span className="om-agent-memory-badge" data-tone="accent">
                        <RemixIcon name="bookmark-fill" size={10} aria-hidden />
                        <span>{t('Pinned')}</span>
                      </span>
                    )}
                  </div>
                  <p className="om-agent-memory-item-snippet">{record.content}</p>
                </div>

                {editable && (
                  <div className="om-agent-memory-item-actions">
                    <IconButton
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={itemBusy}
                      aria-label={record.pinned ? t('Unpin memory') : t('Pin memory')}
                      icon={
                        <RemixIcon
                          name={record.pinned ? 'bookmark-fill' : 'bookmark-line'}
                          size={13}
                          aria-hidden
                        />
                      }
                      onClick={() => void handleTogglePin(record)}
                    />
                    <Toggle
                      label={t('Enable memory {title}', { title: record.title })}
                      checked={record.status === 'active'}
                      disabled={itemBusy}
                      onCommit={() => void handleToggleActive(record)}
                    />
                    {onEditMemory && (
                      <IconButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={itemBusy}
                        aria-label={t('Edit memory')}
                        icon={<RemixIcon name="edit-line" size={13} aria-hidden />}
                        onClick={() => {
                          setOpen(false);
                          onEditMemory(record);
                        }}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      tooltip={t('Agent memory')}
      aria-label={t('Agent memory')}
      className="om-agent-memory-popover"
      trigger={
        <IconButton
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled}
          className="om-agent-memory-trigger"
          data-testid="agent-memory-drawer-trigger"
          data-memory-off={!useMemory ? 'true' : undefined}
          aria-label={t('Agent memory')}
          icon={
            <span className="om-agent-memory-trigger">
              <RemixIcon name={useMemory ? 'bookmark-line' : 'eye-off-line'} size={14} aria-hidden />
              {!useMemory && <span className="om-agent-memory-trigger-dot" aria-hidden="true" />}
            </span>
          }
        />
      }
    >
      <div className="om-agent-memory-header" data-testid="agent-memory-drawer">
        <div className="om-agent-memory-title-group">
          <RemixIcon name="bookmark-line" size={15} aria-hidden />
          <h3 className="om-agent-memory-title">{t('Memory')}</h3>
          {pendingCount > 0 && (
            <span className="om-agent-memory-badge" data-tone="warning">
              {t('{count} pending', { count: pendingCount })}
            </span>
          )}
        </div>
        <div className="om-agent-memory-header-actions">
          {onCreateMemory && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => handleQuickAdd(projectId ? 'project' : 'user')}
            >
              {t('Add memory')}
            </Button>
          )}
        </div>
      </div>

      <div className="om-agent-memory-toggle-card">
        <div className="om-agent-memory-toggle-copy">
          <span className="om-agent-memory-toggle-label">{t('Use memory in this chat')}</span>
          <span className="om-agent-memory-toggle-hint">
            {useMemory
              ? t('Injects relevant project, personal, and workspace rules automatically.')
              : t('Paused for this chat until re-enabled.')}
          </span>
        </div>
        <Toggle
          label={t('Use memory in this chat')}
          checked={useMemory}
          onCommit={(next) => {
            onToggleUseMemory(next);
            showToast?.(
              next
                ? t('Memory enabled for this chat.')
                : t('Memory paused for this chat (incognito mode).'),
            );
          }}
        />
      </div>

      {!useMemory && (
        <div className="om-agent-memory-incognito-note" data-testid="memory-incognito-notice">
          <RemixIcon name="eye-off-line" size={14} aria-hidden />
          <span>
            {t('Incognito mode is on: memories will not be injected or recorded in this chat.')}
          </span>
        </div>
      )}

      {loadError && (
        <div className="om-agent-memory-error" role="alert">
          <span>{loadError}</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => void loadMemories()}>
            {t('Retry')}
          </Button>
        </div>
      )}

      <div className="om-agent-memory-body">
        {loading && items.length === 0 ? (
          <div className="om-agent-memory-empty">{t('Loading memories…')}</div>
        ) : (
          <>
            {projectId && renderGroup('project', t('This project'), grouped.projectItems, role !== 'viewer')}
            {renderGroup('user', t('Personal core memory'), grouped.personalItems, true)}
            {renderGroup('workspace', t('Workspace core memory'), grouped.workspaceItems, false)}
          </>
        )}
      </div>

      <div className="om-agent-memory-footer">
        <Button type="button" size="sm" variant="ghost" onClick={handleOpenSettings}>
          {t('Manage all memories')}
        </Button>
        <IconButton
          type="button"
          size="sm"
          variant="ghost"
          aria-label={t('Refresh memories')}
          disabled={loading}
          icon={<RemixIcon name="refresh-line" size={13} aria-hidden />}
          onClick={() => void loadMemories()}
        />
      </div>
    </Popover>
  );
}
