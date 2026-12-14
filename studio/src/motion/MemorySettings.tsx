import './MemorySettings.css';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryLinkedAsset,
  type MemoryRecord,
  type MemorySource,
} from '../../../shared/memory';
import { assetMediaUrl } from '../../../shared/asset-library';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { Menu, MenuRadioGroup, MenuRadioItem } from '../components/ui/Menu';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { useAccountSummary } from './AccountSettings';
import { SettingsError, SettingsLoading, Toggle } from './settingsPrimitives';
import {
  createMemory,
  deleteMemory,
  listMemories,
  restoreSupersededMemory,
  reviewMemory,
  updateMemory,
} from './memoryClient';
import {
  MEMORY_CATEGORY_LABELS,
  MemoryEditorModal,
  type MemoryEditorMode,
  type MemoryEditorSubmitValues,
} from './MemoryEditorModal';

type MemoryTab = 'personal' | 'workspace' | 'pending';

function assetModalityIcon(modality: MemoryLinkedAsset['modality']): string {
  if (modality === 'video') return 'file-video-line';
  if (modality === 'audio') return 'music-2-line';
  return 'image-line';
}

function proposalSourceLabel(source: MemorySource, t: (key: string) => string): string {
  if (source === 'auto_extract') return t('Auto-extracted');
  if (source === 'agent_tool') return t('Agent proposal');
  return t('Manual proposal');
}

export function MemorySettings() {
  const { t } = useI18n();
  const toast = useToast();
  const { account } = useAccountSummary();
  const role = account?.activeWorkspace?.role ?? 'editor';
  const canManageWorkspace = role === 'owner' || role === 'admin';
  const canProposeWorkspace = role === 'owner' || role === 'admin' || role === 'editor';

  const [tab, setTab] = useState<MemoryTab>('personal');
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<MemoryCategory | 'all'>('all');
  const [items, setItems] = useState<readonly MemoryRecord[]>([]);
  const [supersededItems, setSupersededItems] = useState<readonly MemoryRecord[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [editorState, setEditorState] = useState<{
    mode: MemoryEditorMode;
    scope: 'user' | 'workspace';
    memory?: MemoryRecord;
  } | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);

  const loadList = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const scope = tab === 'personal' ? 'user' : 'workspace';
      const status = tab === 'pending' ? 'pending' : 'all';
      const response = await listMemories({
        scope,
        status,
        ...(categoryFilter !== 'all' ? { category: categoryFilter } : {}),
        ...(search.trim() ? { query: search.trim() } : {}),
        limit: 100,
      });
      const visibleItems =
        tab === 'pending'
          ? response.items
          : response.items.filter((item) => item.status === 'active' || item.status === 'disabled');
      const archivedItems =
        tab === 'pending'
          ? []
          : response.items.filter((item) => item.status === 'superseded');
      setItems(visibleItems);
      setSupersededItems(archivedItems);
      setPendingCount(response.pendingCount);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('Could not load memories.'));
    } finally {
      setLoading(false);
    }
  }, [tab, categoryFilter, search, t]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const canCreateInTab = tab === 'personal' || canProposeWorkspace;
  const createButtonLabel =
    tab === 'workspace' && !canManageWorkspace
      ? t('Propose memory')
      : t('Add memory');

  const categoryButtonLabel = useMemo(
    () =>
      categoryFilter === 'all'
        ? t('All memory categories')
        : t(MEMORY_CATEGORY_LABELS[categoryFilter]),
    [categoryFilter, t],
  );

  const handleEditorSubmit = async (values: MemoryEditorSubmitValues) => {
    if (!editorState) return;
    setEditorBusy(true);
    try {
      if (editorState.mode === 'create') {
        const created = await createMemory({
          scope: values.scope,
          category: values.category,
          title: values.title,
          content: values.content,
          tags: values.tags,
          linkedAssetIds: values.linkedAssetIds,
          pinned: values.pinned,
          importance: values.importance,
        });
        toast.showToast(
          created.status === 'pending'
            ? t('Workspace memory proposal submitted for admin review.')
            : t('Memory saved.'),
          'info',
        );
      } else if (editorState.mode === 'edit' && editorState.memory) {
        await updateMemory(editorState.memory.id, {
          category: values.category,
          title: values.title,
          content: values.content,
          tags: values.tags,
          linkedAssetIds: values.linkedAssetIds,
          pinned: values.pinned,
          importance: values.importance,
        });
        toast.showToast(t('Memory updated.'), 'info');
      } else if (editorState.mode === 'approve' && editorState.memory) {
        await reviewMemory(editorState.memory.id, {
          decision: 'approve',
          category: values.category,
          title: values.title,
          content: values.content,
          tags: values.tags,
          linkedAssetIds: values.linkedAssetIds,
          pinned: values.pinned,
          importance: values.importance,
        });
        toast.showToast(t('Proposal approved and activated.'), 'info');
      }
      setEditorState(null);
      await loadList();
    } catch (error) {
      toast.showToast(
        error instanceof Error ? error.message : t('Could not save memory.'),
        'error',
      );
    } finally {
      setEditorBusy(false);
    }
  };

  const handleTogglePin = async (record: MemoryRecord) => {
    setBusyId(record.id);
    try {
      await updateMemory(record.id, { pinned: !record.pinned });
      toast.showToast(record.pinned ? t('Memory unpinned.') : t('Memory pinned to core context.'), 'info');
      await loadList();
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not update memory.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleEnabled = async (record: MemoryRecord, enabled: boolean) => {
    setBusyId(record.id);
    try {
      await updateMemory(record.id, { status: enabled ? 'active' : 'disabled' });
      toast.showToast(enabled ? t('Memory enabled.') : t('Memory disabled.'), 'info');
      await loadList();
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not update memory.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (record: MemoryRecord) => {
    setBusyId(record.id);
    try {
      await deleteMemory(record.id);
      toast.showToast(t('Memory deleted.'), 'info');
      await loadList();
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not delete memory.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleReview = async (record: MemoryRecord, decision: 'approve' | 'reject') => {
    setBusyId(record.id);
    try {
      await reviewMemory(record.id, { decision });
      toast.showToast(
        decision === 'approve'
          ? t('Proposal approved and activated.')
          : t('Proposal rejected.'),
        'info',
      );
      await loadList();
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not review proposal.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleRestore = async (record: MemoryRecord) => {
    setBusyId(record.id);
    try {
      await restoreSupersededMemory(record.id);
      toast.showToast(t('Previous memory version restored.'), 'info');
      await loadList();
    } catch (error) {
      toast.showToast(error instanceof Error ? error.message : t('Could not restore memory.'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="om-settings-page" data-memory-settings="true">
      <div className="om-memory-header">
        <div className="om-memory-header-copy">
          <h1 className="om-title">{t('Memory')}</h1>
          <p className="om-muted">
            {t('Save personal preferences and shared workspace brand guidelines so Agents remember your style and linked assets across projects.')}
          </p>
        </div>
        {canCreateInTab && (
          <Button
            type="button"
            variant="primary"
            className="om-button h-auto"
            data-primary
            onClick={() =>
              setEditorState({
                mode: 'create',
                scope: tab === 'personal' ? 'user' : 'workspace',
              })
            }
          >
            <RemixIcon name="add-line" size={16} />
            {createButtonLabel}
          </Button>
        )}
      </div>

      <div className="om-memory-tabs" role="tablist" aria-label={t('Memory scopes')}>
        <Button
          type="button"
          variant="plain"
          role="tab"
          aria-selected={tab === 'personal'}
          className="om-nav-item"
          onClick={() => setTab('personal')}
        >
          <RemixIcon name="user-3-line" size={16} />
          <span>{t('Personal preferences')}</span>
        </Button>
        <Button
          type="button"
          variant="plain"
          role="tab"
          aria-selected={tab === 'workspace'}
          className="om-nav-item"
          onClick={() => setTab('workspace')}
        >
          <RemixIcon name="group-line" size={16} />
          <span>{t('Workspace shared')}</span>
        </Button>
        <Button
          type="button"
          variant="plain"
          role="tab"
          aria-selected={tab === 'pending'}
          className="om-nav-item"
          onClick={() => setTab('pending')}
        >
          <RemixIcon name="time-line" size={16} />
          <span>{t('Pending review')}</span>
          {pendingCount > 0 && (
            <span className="om-badge" data-active="true" data-pending-count={pendingCount}>
              {pendingCount}
            </span>
          )}
        </Button>
      </div>

      <div className="om-memory-toolbar">
        <label className="om-field om-memory-search">
          <RemixIcon name="search-line" size={16} />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('Search memories…')}
            aria-label={t('Search memories')}
          />
        </label>
        <Menu
          aria-label={t('Filter by category')}
          trigger={
            <Button type="button" variant="ghost" className="om-button h-auto">
              <RemixIcon name="filter-3-line" size={15} />
              <span>{categoryButtonLabel}</span>
            </Button>
          }
        >
          <MenuRadioGroup
            value={categoryFilter}
            onValueChange={(value) => setCategoryFilter(value as MemoryCategory | 'all')}
          >
            <MenuRadioItem value="all">
              {t('All memory categories')}
            </MenuRadioItem>
            {MEMORY_CATEGORIES.map((category) => (
              <MenuRadioItem key={category} value={category}>
                {t(MEMORY_CATEGORY_LABELS[category])}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </Menu>
      </div>

      {loadError ? (
        <SettingsError retry={() => void loadList()} />
      ) : loading ? (
        <SettingsLoading />
      ) : items.length === 0 ? (
        <div className="om-card om-empty" data-memory-empty="true">
          <RemixIcon name="bookmark-line" size={28} />
          <h2 className="om-subtitle">
            {tab === 'pending'
              ? t('No pending proposals')
              : tab === 'workspace'
                ? t('No workspace memories yet')
                : t('No personal memories yet')}
          </h2>
          <p className="om-muted">
            {tab === 'pending'
              ? t('Proposals submitted by workspace editors will appear here for owner or admin approval.')
              : tab === 'workspace'
                ? t('Add shared brand voice, product facts, or reusable logo and outro assets for your whole team.')
                : t('Record your editing pace, caption preferences, or pitfalls to avoid so every Agent remembers them.')}
          </p>
          {tab !== 'pending' && canCreateInTab && (
            <Button
              type="button"
              variant="ghost"
              className="om-button h-auto"
              onClick={() =>
                setEditorState({
                  mode: 'create',
                  scope: tab === 'personal' ? 'user' : 'workspace',
                })
              }
            >
              {createButtonLabel}
            </Button>
          )}
        </div>
      ) : (
        <div className="om-memory-list">
          {items.map((record) => {
            const isWritable = record.scope === 'user' || canManageWorkspace;
            const isBusy = busyId === record.id;
            return (
              <article
                key={record.id}
                className="om-card om-memory-card"
                data-memory-id={record.id}
                data-disabled={record.status === 'disabled' ? 'true' : undefined}
              >
                <div className="om-memory-card-head">
                  <div className="om-memory-card-title-group">
                    <h2 className="om-subtitle">{record.title}</h2>
                    <div className="om-memory-card-badges">
                      <span className="om-badge">{t(MEMORY_CATEGORY_LABELS[record.category])}</span>
                      {record.pinned && (
                        <span className="om-badge" data-active="true">
                          <RemixIcon name="bookmark-fill" size={12} />
                          {t('Pinned')}
                        </span>
                      )}
                      {record.status === 'disabled' && (
                        <span className="om-badge">{t('Disabled')}</span>
                      )}
                      {record.status === 'pending' && (
                        <span className="om-badge" data-active="true">
                          {t('Pending review')}
                        </span>
                      )}
                      {record.status === 'pending' && (
                        <span className="om-badge" data-proposal-source-badge={record.source}>
                          {proposalSourceLabel(record.source, t)}
                        </span>
                      )}
                      {record.status === 'pending' && typeof record.confidence === 'number' && (
                        <span className="om-badge">
                          {t('Confidence {percent}%', { percent: Math.round(record.confidence * 100) })}
                        </span>
                      )}
                      <span className="om-badge">
                        {t('Priority {level}/5', { level: record.importance })}
                      </span>
                    </div>
                  </div>

                  <div className="om-memory-card-actions">
                    {tab === 'pending' ? (
                      canManageWorkspace ? (
                        <>
                          <Button
                            type="button"
                            variant="primary"
                            className="om-button h-auto"
                            data-primary
                            disabled={isBusy}
                            onClick={() => void handleReview(record, 'approve')}
                          >
                            <RemixIcon name="check-line" size={14} />
                            {t('Approve')}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            className="om-button h-auto"
                            disabled={isBusy}
                            onClick={() =>
                              setEditorState({
                                mode: 'approve',
                                scope: 'workspace',
                                memory: record,
                              })
                            }
                          >
                            {t('Edit & approve')}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            className="om-button h-auto"
                            disabled={isBusy}
                            onClick={() => void handleReview(record, 'reject')}
                          >
                            {t('Reject')}
                          </Button>
                        </>
                      ) : (
                        <span className="om-muted">{t('Awaiting admin approval')}</span>
                      )
                    ) : (
                      isWritable && (
                        <>
                          <Toggle
                            label={t('Enable memory {title}', { title: record.title })}
                            checked={record.status === 'active'}
                            disabled={isBusy}
                            onChange={(checked) => void handleToggleEnabled(record, checked)}
                          />
                          <IconButton
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            aria-label={record.pinned ? t('Unpin memory') : t('Pin memory')}
                            icon={
                              <RemixIcon
                                name={record.pinned ? 'bookmark-fill' : 'bookmark-line'}
                                size={15}
                              />
                            }
                            onClick={() => void handleTogglePin(record)}
                          />
                          <IconButton
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            aria-label={t('Edit memory')}
                            icon={<RemixIcon name="edit-line" size={15} />}
                            onClick={() =>
                              setEditorState({
                                mode: 'edit',
                                scope: record.scope === 'workspace' ? 'workspace' : 'user',
                                memory: record,
                              })
                            }
                          />
                          <IconButton
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            aria-label={t('Delete memory')}
                            icon={<RemixIcon name="delete-bin-line" size={15} />}
                            onClick={() => void handleDelete(record)}
                          />
                        </>
                      )
                    )}
                  </div>
                </div>

                {tab === 'pending' &&
                  (record.createdByName ||
                    record.proposalMeta?.sourceProjectTitle ||
                    record.proposalMeta?.reason) && (
                    <div className="om-memory-proposal-meta" data-proposal-source="true">
                      {record.createdByName && (
                        <span className="om-memory-proposal-meta-item">
                          <RemixIcon name="user-3-line" size={13} aria-hidden />
                          <span>{t('Proposed by {name}', { name: record.createdByName })}</span>
                        </span>
                      )}
                      {record.proposalMeta?.sourceProjectTitle && (
                        <span className="om-memory-proposal-meta-item">
                          <RemixIcon name="film-line" size={13} aria-hidden />
                          <span>
                            {t('From project: {title}', {
                              title: record.proposalMeta.sourceProjectTitle,
                            })}
                          </span>
                        </span>
                      )}
                      {record.proposalMeta?.reason && (
                        <span className="om-memory-proposal-meta-item">
                          <RemixIcon name="information-line" size={13} aria-hidden />
                          <span>{record.proposalMeta.reason}</span>
                        </span>
                      )}
                    </div>
                  )}

                {tab === 'pending' && record.proposalMeta?.replacesMemory ? (
                  <div className="om-memory-diff" data-proposal-diff="true">
                    <div className="om-memory-diff-col" data-diff-role="previous">
                      <span className="om-memory-diff-label">
                        {t('Current active memory (will be archived)')}
                      </span>
                      <strong className="om-memory-diff-title">
                        {record.proposalMeta.replacesMemory.title}
                      </strong>
                      <p className="om-memory-content">
                        {record.proposalMeta.replacesMemory.content}
                      </p>
                    </div>
                    <div className="om-memory-diff-col" data-diff-role="proposed">
                      <span className="om-memory-diff-label">{t('Proposed update')}</span>
                      <strong className="om-memory-diff-title">{record.title}</strong>
                      <p className="om-memory-content">{record.content}</p>
                    </div>
                  </div>
                ) : (
                  <p className="om-memory-content">{record.content}</p>
                )}

                {record.tags.length > 0 && (
                  <div className="om-memory-tags">
                    {record.tags.map((tag) => (
                      <span key={tag} className="om-badge">
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}

                {record.linkedAssets && record.linkedAssets.length > 0 && (
                  <div className="om-memory-assets">
                    {record.linkedAssets.map((asset) => (
                      <span key={asset.assetId} className="om-memory-asset-chip">
                        {asset.modality === 'image' && asset.versionId && !asset.missing ? (
                          <img
                            className="om-memory-asset-thumb"
                            src={assetMediaUrl(asset.assetId, asset.versionId)}
                            alt={asset.name}
                          />
                        ) : (
                          <span className="om-memory-asset-icon" aria-hidden="true">
                            <RemixIcon name={assetModalityIcon(asset.modality)} size={14} />
                          </span>
                        )}
                        <span className="om-memory-asset-name" title={asset.name}>
                          {asset.missing ? t('Missing asset') : asset.name}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {!loadError && !loading && tab !== 'pending' && supersededItems.length > 0 && (
        <section className="om-memory-history" data-memory-history="true">
          <Button
            type="button"
            variant="plain"
            className="om-memory-history-toggle"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((prev) => !prev)}
          >
            <RemixIcon name="history-line" size={15} aria-hidden />
            <span>{t('History & replaced ({count})', { count: supersededItems.length })}</span>
            <RemixIcon
              name={historyOpen ? 'arrow-up-s-line' : 'arrow-down-s-line'}
              size={15}
              aria-hidden
            />
          </Button>

          {historyOpen && (
            <div className="om-memory-list">
              {supersededItems.map((record) => {
                const isWritable = record.scope === 'user' || canManageWorkspace;
                const isBusy = busyId === record.id;
                return (
                  <article
                    key={record.id}
                    className="om-card om-memory-card om-memory-card-archived"
                    data-superseded-memory-id={record.id}
                  >
                    <div className="om-memory-card-head">
                      <div className="om-memory-card-title-group">
                        <h3 className="om-subtitle">{record.title}</h3>
                        <div className="om-memory-card-badges">
                          <span className="om-badge">{t(MEMORY_CATEGORY_LABELS[record.category])}</span>
                          <span className="om-badge">{t('Replaced')}</span>
                          {record.supersededByTitle && (
                            <span className="om-badge">
                              {t('Replaced by {title}', { title: record.supersededByTitle })}
                            </span>
                          )}
                        </div>
                      </div>
                      {isWritable && (
                        <div className="om-memory-card-actions">
                          <Button
                            type="button"
                            variant="ghost"
                            className="om-button h-auto"
                            disabled={isBusy}
                            onClick={() => void handleRestore(record)}
                          >
                            <RemixIcon name="arrow-go-back-line" size={14} aria-hidden />
                            {t('Restore')}
                          </Button>
                        </div>
                      )}
                    </div>
                    <p className="om-memory-content">{record.content}</p>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {editorState && (
        <MemoryEditorModal
          mode={editorState.mode}
          initialScope={editorState.scope}
          initialMemory={editorState.memory}
          canWriteWorkspaceDirect={canManageWorkspace}
          busy={editorBusy}
          onClose={() => {
            if (!editorBusy) setEditorState(null);
          }}
          onSubmit={handleEditorSubmit}
        />
      )}

      <StudioToastViewport toasts={toast.toasts} dismissToast={toast.dismissToast} />
    </div>
  );
}
