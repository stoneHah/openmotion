import { useId, useMemo, useState, type FormEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_LINKED_ASSETS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_CHARS,
  MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryLinkedAsset,
  type MemoryRecord,
  type MemoryScope,
} from '../../../shared/memory';
import { assetMediaUrl, type AssetReference, type LibraryAsset } from '../../../shared/asset-library';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { Select } from '../components/ui/Select';
import { AssetPicker } from './AssetBrowser';
import { SettingsDialog, Toggle } from './settingsPrimitives';

export type MemoryEditorMode = 'create' | 'edit' | 'approve';

export interface MemoryEditorSubmitValues {
  readonly scope: MemoryScope;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly linkedAssetIds: readonly string[];
  readonly pinned: boolean;
  readonly importance: number;
}

export const MEMORY_CATEGORY_LABELS: Readonly<Record<MemoryCategory, string>> = {
  brand: 'Brand guidelines',
  product: 'Product facts',
  preference: 'Personal preference',
  pitfall: 'Pitfall to avoid',
  project_decision: 'Project decision',
};

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed.slice(0, MAX_MEMORY_TAG_CHARS));
    if (out.length >= MAX_MEMORY_TAGS) break;
  }
  return out;
}

function modalityIconName(modality: MemoryLinkedAsset['modality']): string {
  if (modality === 'video') return 'file-video-line';
  if (modality === 'audio') return 'music-2-line';
  return 'image-line';
}

export function MemoryEditorModal({
  mode,
  initialScope,
  initialMemory,
  allowProjectScope = false,
  canWriteWorkspaceDirect,
  busy = false,
  onClose,
  onSubmit,
}: {
  mode: MemoryEditorMode;
  initialScope: MemoryScope;
  initialMemory?: MemoryRecord | null;
  allowProjectScope?: boolean;
  canWriteWorkspaceDirect: boolean;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (values: MemoryEditorSubmitValues) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const contentId = useId();
  const tagsId = useId();

  const [scope, setScope] = useState<MemoryScope>(
    initialMemory?.scope ?? initialScope,
  );
  const [category, setCategory] = useState<MemoryCategory>(
    initialMemory?.category ??
      (initialScope === 'project'
        ? 'project_decision'
        : initialScope === 'workspace'
          ? 'brand'
          : 'preference'),
  );
  const [title, setTitle] = useState(initialMemory?.title ?? '');
  const [content, setContent] = useState(initialMemory?.content ?? '');
  const [tagsText, setTagsText] = useState((initialMemory?.tags ?? []).join(', '));
  const [importance, setImportance] = useState<number>(initialMemory?.importance ?? 3);
  const [pinned, setPinned] = useState<boolean>(initialMemory?.pinned ?? false);
  const [linkedAssets, setLinkedAssets] = useState<MemoryLinkedAsset[]>(() =>
    initialMemory?.linkedAssets
      ? [...initialMemory.linkedAssets]
      : (initialMemory?.linkedAssetIds ?? []).map((assetId) => ({
          assetId,
          versionId: null,
          name: assetId,
          modality: 'image',
        })),
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const attachedVersionKeys = useMemo(() => {
    const set = new Set<string>();
    for (const item of linkedAssets) {
      if (item.versionId) set.add(`${item.assetId}/${item.versionId}`);
    }
    return set;
  }, [linkedAssets]);

  const remainingAssetSlots = Math.max(0, MAX_MEMORY_LINKED_ASSETS - linkedAssets.length);
  const isProposalCreate = mode === 'create' && scope === 'workspace' && !canWriteWorkspaceDirect;

  const dialogTitle =
    mode === 'approve'
      ? t('Edit and approve proposal')
      : mode === 'edit'
        ? t('Edit memory')
        : isProposalCreate
          ? t('Propose workspace memory')
          : t('New memory');

  const submitLabel =
    mode === 'approve'
      ? t('Approve & save')
      : mode === 'edit'
        ? t('Save changes')
        : isProposalCreate
          ? t('Submit proposal')
          : t('Save memory');

  const handlePickAssets = (items: { reference: AssetReference; asset: LibraryAsset }[]) => {
    setLinkedAssets((prev) => {
      const next = [...prev];
      const existing = new Set(next.map((item) => item.assetId));
      for (const picked of items) {
        if (next.length >= MAX_MEMORY_LINKED_ASSETS) break;
        if (existing.has(picked.asset.id)) continue;
        existing.add(picked.asset.id);
        next.push({
          assetId: picked.asset.id,
          versionId: picked.reference.versionId ?? picked.asset.currentVersionId ?? null,
          name: picked.asset.name,
          modality: picked.asset.modality,
        });
      }
      return next;
    });
    setPickerOpen(false);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const cleanTitle = title.trim();
    const cleanContent = content.trim();
    if (!cleanTitle) {
      setValidationError(t('Title is required.'));
      return;
    }
    if (cleanTitle.length > MAX_MEMORY_TITLE_CHARS) {
      setValidationError(t('Title exceeds {count} characters.', { count: MAX_MEMORY_TITLE_CHARS }));
      return;
    }
    if (!cleanContent) {
      setValidationError(t('Content is required.'));
      return;
    }
    if (cleanContent.length > MAX_MEMORY_CONTENT_CHARS) {
      setValidationError(t('Content exceeds {count} characters.', { count: MAX_MEMORY_CONTENT_CHARS }));
      return;
    }
    setValidationError(null);
    await onSubmit({
      scope,
      category,
      title: cleanTitle,
      content: cleanContent,
      tags: parseTagsInput(tagsText),
      linkedAssetIds: linkedAssets.filter((item) => !item.missing).map((item) => item.assetId),
      pinned,
      importance,
    });
  };

  return (
    <>
      <SettingsDialog title={dialogTitle} onClose={onClose} className="om-memory-modal">
        <form className="om-memory-form" onSubmit={(event) => void handleSubmit(event)}>
          {mode === 'create' && (
            <div className="om-memory-form-row">
              <div className="om-label">
                <span>{t('Memory scope')}</span>
                <Select
                  label={t('Memory scope')}
                  value={scope}
                  onCommit={(value) => {
                    const nextScope: MemoryScope =
                      value === 'project' && allowProjectScope
                        ? 'project'
                        : value === 'workspace'
                          ? 'workspace'
                          : 'user';
                    setScope(nextScope);
                    if (nextScope === 'project') {
                      setCategory('project_decision');
                    } else if (nextScope === 'workspace' && (category === 'preference' || category === 'project_decision')) {
                      setCategory('brand');
                    } else if (nextScope === 'user' && (category === 'brand' || category === 'project_decision')) {
                      setCategory('preference');
                    }
                  }}
                  options={[
                    ...(allowProjectScope ? [{ value: 'project', label: t('This project') }] : []),
                    { value: 'user', label: t('Personal preferences') },
                    { value: 'workspace', label: t('Workspace shared') },
                  ]}
                />
              </div>
              <div className="om-label">
                <span>{t('Category')}</span>
                <Select
                  label={t('Category')}
                  value={category}
                  onCommit={(value) => setCategory(value as MemoryCategory)}
                  options={MEMORY_CATEGORIES.map((item) => ({
                    value: item,
                    label: t(MEMORY_CATEGORY_LABELS[item]),
                  }))}
                />
              </div>
            </div>
          )}

          {mode !== 'create' && (
            <div className="om-memory-form-row">
              <div className="om-label">
                <span>{t('Category')}</span>
                <Select
                  label={t('Category')}
                  value={category}
                  onCommit={(value) => setCategory(value as MemoryCategory)}
                  options={MEMORY_CATEGORIES.map((item) => ({
                    value: item,
                    label: t(MEMORY_CATEGORY_LABELS[item]),
                  }))}
                />
              </div>
              <div className="om-label">
                <span>{t('Importance')}</span>
                <Select
                  label={t('Importance')}
                  value={String(importance)}
                  onCommit={(value) => setImportance(Number.parseInt(value, 10) || 3)}
                  options={[
                    { value: '5', label: t('5 · Critical') },
                    { value: '4', label: t('4 · High') },
                    { value: '3', label: t('3 · Normal') },
                    { value: '2', label: t('2 · Low') },
                    { value: '1', label: t('1 · Reference') },
                  ]}
                />
              </div>
            </div>
          )}

          {isProposalCreate && (
            <p className="om-muted">
              {t('As an editor, workspace memory submissions enter the pending review queue for workspace owners or admins to approve.')}
            </p>
          )}

          <label className="om-label" htmlFor={titleId}>
            <span>{t('Memory title')}</span>
            <span className="om-field">
              <input
                id={titleId}
                type="text"
                value={title}
                maxLength={MAX_MEMORY_TITLE_CHARS}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={t('e.g. Fast 1.5s cuts & no centered captions')}
                aria-invalid={Boolean(validationError && !title.trim())}
              />
            </span>
          </label>

          <label className="om-label" htmlFor={contentId}>
            <span>{t('Memory details')}</span>
            <span className="om-field">
              <textarea
                id={contentId}
                className="om-memory-textarea"
                value={content}
                maxLength={MAX_MEMORY_CONTENT_CHARS}
                onChange={(event) => setContent(event.target.value)}
                placeholder={t('Describe the rule, preference, brand tone, or reusable asset guidance clearly for your Agent…')}
                aria-invalid={Boolean(validationError && !content.trim())}
              />
            </span>
          </label>

          <div className="om-memory-form-row">
            <label className="om-label" htmlFor={tagsId}>
              <span>{t('Tags (comma-separated)')}</span>
              <span className="om-field">
                <input
                  id={tagsId}
                  type="text"
                  value={tagsText}
                  onChange={(event) => setTagsText(event.target.value)}
                  placeholder={t('e.g. pacing, captions, brand-tone')}
                />
              </span>
            </label>
            {mode === 'create' && (
              <div className="om-label">
                <span>{t('Importance')}</span>
                <Select
                  label={t('Importance')}
                  value={String(importance)}
                  onCommit={(value) => setImportance(Number.parseInt(value, 10) || 3)}
                  options={[
                    { value: '5', label: t('5 · Critical') },
                    { value: '4', label: t('4 · High') },
                    { value: '3', label: t('3 · Normal') },
                    { value: '2', label: t('2 · Low') },
                    { value: '1', label: t('1 · Reference') },
                  ]}
                />
              </div>
            )}
          </div>

          <div className="om-memory-pin-row">
            <div>
              <strong className="om-subtitle">{t('Pin to first-turn core memory')}</strong>
              <p className="om-muted">{t('Pinned memories are prioritized whenever an Agent starts a conversation.')}</p>
            </div>
            <Toggle
              label={t('Pin to first-turn core memory')}
              checked={pinned}
              disabled={busy}
              onChange={setPinned}
            />
          </div>

          <div className="om-label">
            <div className="om-settings-row">
              <span>{t('Linked workspace assets ({count}/{max})', { count: linkedAssets.length, max: MAX_MEMORY_LINKED_ASSETS })}</span>
              <Button
                type="button"
                variant="ghost"
                className="om-button h-auto"
                disabled={busy || remainingAssetSlots <= 0}
                onClick={() => setPickerOpen(true)}
              >
                <RemixIcon name="add-line" size={14} />
                {t('Attach assets')}
              </Button>
            </div>
            {linkedAssets.length > 0 ? (
              <div className="om-memory-assets">
                {linkedAssets.map((asset) => (
                  <span key={asset.assetId} className="om-memory-asset-chip">
                    {asset.modality === 'image' && asset.versionId && !asset.missing ? (
                      <img
                        className="om-memory-asset-thumb"
                        src={assetMediaUrl(asset.assetId, asset.versionId)}
                        alt={asset.name}
                      />
                    ) : (
                      <span className="om-memory-asset-icon" aria-hidden="true">
                        <RemixIcon name={modalityIconName(asset.modality)} size={14} />
                      </span>
                    )}
                    <span className="om-memory-asset-name" title={asset.name}>
                      {asset.missing ? t('Missing asset') : asset.name}
                    </span>
                    <IconButton
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={t('Remove linked asset {name}', { name: asset.name })}
                      icon={<RemixIcon name="close-line" size={14} />}
                      onClick={() =>
                        setLinkedAssets((prev) => prev.filter((item) => item.assetId !== asset.assetId))
                      }
                    />
                  </span>
                ))}
              </div>
            ) : (
              <p className="om-muted">{t('Optional: link logos, outros, or reference visuals from the workspace asset library.')}</p>
            )}
          </div>

          {validationError && (
            <p className="om-field-error" role="alert">
              {validationError}
            </p>
          )}

          <div className="om-memory-modal-footer">
            <Button type="button" variant="ghost" className="om-button h-auto" disabled={busy} onClick={onClose}>
              {t('Cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="om-button h-auto"
              data-primary
              disabled={busy}
            >
              {busy ? t('Saving…') : submitLabel}
            </Button>
          </div>
        </form>
      </SettingsDialog>

      {pickerOpen && (
        <AssetPicker
          multiple
          maxSelect={remainingAssetSlots}
          attachedVersionKeys={attachedVersionKeys}
          title={t('Attach workspace assets')}
          multiConfirmLabel={t('Attach ({count})')}
          onClose={() => setPickerOpen(false)}
          onPick={(reference, asset) => handlePickAssets([{ reference, asset }])}
          onPickMany={handlePickAssets}
        />
      )}
    </>
  );
}
