import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import type { AssetReference, LibraryAsset } from '../../../shared/asset-library';
import { isVideoStudioOnlyMode } from '../../../shared/product-profile';
import {
  AGENT_ATTACHMENT_ACCEPT,
  MAX_AGENT_ATTACHMENTS,
  appendUniqueAttachments,
  collectUniqueLibraryMentions,
  composePromptWithAttachments,
  createLibraryAttachment,
  importLibraryAttachmentsToProject,
  libraryAttachmentKey,
  revokeAttachmentPreviews,
  serializeComposerSegments,
  uploadAttachmentsToProject,
  type ComposerSegment,
  type PendingAgentAttachment,
  type PendingLocalAttachment,
} from '../components/agent/agentAttachments';
import {
  AgentAttachmentPills,
  AssetMentionPopover,
  useAssetMentionState,
} from '../components/agent/AssetMentionComposerTools';
import {
  InlineMentionEditor,
  attachmentFromAsset,
  type InlineMentionEditorHandle,
} from '../components/agent/InlineMentionEditor';
import { useAgentPanelStore } from '../components/agent/agentPanelStore';
import { AssetPicker } from './AssetBrowser';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { Menu, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSubmenu } from '../components/ui/Menu';
import { useToast } from '../hooks/useToast';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { reportCreativeClick } from './exploreTracking';
import { useWorkspaceChrome } from './WorkspaceChromeContext';
import { HOME_DRAFT_STORAGE_KEY } from './authRecoveryStore';
import './motionPromptHero.css';

const DEFAULT_MODEL_SENTINEL = '__default__';

interface PromptSuggestion {
  readonly id: string;
  readonly icon: string;
  readonly label: string;
  readonly prompt: string;
}

const PROMPT_SUGGESTIONS: readonly PromptSuggestion[] = [
  {
    id: 'launch-video',
    icon: 'clapperboard-line',
    label: 'Make my launch video',
    prompt: 'Create a 15-second product launch motion video with bold kinetic typography and crisp transitions.',
  },
  {
    id: 'animate-logo',
    icon: 'sparkling-line',
    label: 'Animate my logo',
    prompt: 'Create a clean 6-second logo reveal animation with smooth geometric motion and subtle glow.',
  },
  {
    id: 'changelog-video',
    icon: 'film-line',
    label: 'Turn my changelog into a video',
    prompt: 'Turn a product changelog into a fast-paced 20-second feature highlight video with clear feature cards.',
  },
  {
    id: 'animated-chart',
    icon: 'bar-chart-line',
    label: 'Make an animated chart',
    prompt: 'Create an animated data storytelling clip with smooth bar and line chart reveals and key metric callouts.',
  },
];

function deriveProjectTitle(
  segments: readonly ComposerSegment[],
  attachments: readonly PendingAgentAttachment[],
): string {
  const plain = segments
    .map((seg) => (seg.type === 'text' ? seg.text : seg.attachment.name))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain) {
    const firstSentence = plain.split(/[。！？.!?\n]/, 1)[0]?.trim() || plain;
    const maxLen = 48;
    return firstSentence.length > maxLen ? `${firstSentence.slice(0, maxLen).trimEnd()}…` : firstSentence;
  }
  const firstFile = attachments[0]?.name;
  if (!firstFile) return '';
  const stem = firstFile.replace(/\.[^.]+$/, '').trim() || firstFile;
  return stem.length > 48 ? `${stem.slice(0, maxLenSafe(48)).trimEnd()}…` : stem;
}

function maxLenSafe(limit: number): number {
  return limit;
}

export interface MotionPromptHeroProps {
  readonly editorDisabled: boolean;
  readonly onOpenEditor: () => void;
  readonly onStartScenario?: () => void;
}

export function MotionPromptHero({
  editorDisabled,
  onOpenEditor,
  onStartScenario,
}: MotionPromptHeroProps) {
  const { t, locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const { workspace, switchingDisabled, guestMode, startGuestSignIn } = useWorkspaceChrome();
  const toast = useToast();
  const videoStudioOnly = isVideoStudioOnlyMode();
  const [segments, setSegments] = useState<ComposerSegment[]>([]);
  const [attachments, setAttachments] = useState<PendingAgentAttachment[]>([]);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitPhase, setSubmitPhase] = useState<'idle' | 'creating' | 'uploading'>('idle');
  const inputId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const editorRef = useRef<InlineMentionEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<PendingAgentAttachment[]>([]);
  attachmentsRef.current = attachments;

  useEffect(() => {
    try {
      const saved = localStorage.getItem(HOME_DRAFT_STORAGE_KEY);
      if (saved) editorRef.current?.setText(saved);
    } catch {
      // Drafts remain usable when browser storage is unavailable.
    }
  }, []);

  const updateSegments = useCallback((next: ComposerSegment[]) => {
    setSegments(next);
    const text = next.map(segment => segment.type === 'text' ? segment.text : `@${segment.attachment.name}`).join('');
    try {
      localStorage.setItem(HOME_DRAFT_STORAGE_KEY, text);
    } catch {
      // Keep editing available if browser storage is full or disabled.
    }
  }, []);

  const agentStatus = useAgentPanelStore((s) => s.status);
  const agentStatusError = useAgentPanelStore((s) => s.statusError);
  const agentProvider = useAgentPanelStore((s) => s.provider);
  const modelByProvider = useAgentPanelStore((s) => s.modelByProvider);
  const loadAgentStatus = useAgentPanelStore((s) => s.loadStatus);
  const setAgentProvider = useAgentPanelStore((s) => s.setProvider);
  const setAgentModel = useAgentPanelStore((s) => s.setModel);

  useEffect(() => {
    if (guestMode || agentStatus !== null || agentStatusError !== null) return;
    void loadAgentStatus().catch(() => {});
  }, [guestMode, agentStatus, agentStatusError, loadAgentStatus]);

  useEffect(() => {
    return () => revokeAttachmentPreviews(attachmentsRef.current);
  }, []);

  const providerList = useMemo(
    () => (agentStatus?.enabled ? agentStatus.providers : []),
    [agentStatus],
  );
  const installedProviders = useMemo(
    () => providerList.filter((item) => item.installed),
    [providerList],
  );
  const activeProvider = useMemo(
    () =>
      installedProviders.find((item) => item.id === agentProvider) ??
      installedProviders[0] ??
      providerList[0] ??
      null,
    [installedProviders, providerList, agentProvider],
  );

  const activeModelBadge = useMemo(() => {
    if (!activeProvider) return '';
    const selectedId = modelByProvider[activeProvider.id]?.trim();
    if (!selectedId) return '';
    return activeProvider.models.find((m) => m.id === selectedId)?.label ?? selectedId;
  }, [activeProvider, modelByProvider]);

  const addFiles = useCallback(
    (incoming: readonly File[]) => {
      if (incoming.length === 0) return;
      let hitLimit = false;
      setAttachments((previous) => {
        const result = appendUniqueAttachments(previous, incoming);
        hitLimit = result.hitLimit;
        return result.next;
      });
      if (hitLimit) {
        toast.showToast(t('Up to {count} attachments per prompt.', { count: MAX_AGENT_ATTACHMENTS }), 'info', 'feedback');
      }
    },
    [t, toast],
  );

  const inlineLibraryMentions = useMemo(() => collectUniqueLibraryMentions(segments), [segments]);
  const totalAttachmentCount = attachments.length + inlineLibraryMentions.length;

  const attachedVersionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const item of inlineLibraryMentions) {
      keys.add(libraryAttachmentKey(item.assetId, item.versionId));
    }
    return keys;
  }, [inlineLibraryMentions]);

  const insertPickedLibraryAssets = useCallback(
    (incoming: readonly { reference: AssetReference; asset: LibraryAsset }[]) => {
      if (incoming.length === 0) return;
      const remaining = Math.max(0, MAX_AGENT_ATTACHMENTS - totalAttachmentCount);
      const allowed = incoming.slice(0, remaining);
      for (const entry of allowed) {
        editorRef.current?.insertMention(
          createLibraryAttachment(entry.asset, entry.reference.versionId, false),
          false,
        );
      }
      if (incoming.length > remaining) {
        toast.showToast(t('Up to {count} attachments per prompt.', { count: MAX_AGENT_ATTACHMENTS }), 'info', 'feedback');
      }
    },
    [totalAttachmentCount, t, toast],
  );

  const mentionState = useAssetMentionState({
    anchorElRef: formRef,
    disabled: Boolean(submitting || guestMode),
    onSelectAsset: (asset) => {
      const key = libraryAttachmentKey(asset.id, asset.currentVersionId);
      if (!attachedVersionKeys.has(key) && totalAttachmentCount >= MAX_AGENT_ATTACHMENTS) {
        toast.showToast(t('Up to {count} attachments per prompt.', { count: MAX_AGENT_ATTACHMENTS }), 'info', 'feedback');
        return;
      }
      editorRef.current?.insertMention(attachmentFromAsset(asset, true), true);
    },
    onAssetRenamed: (assetId, nextName) => {
      editorRef.current?.renameAsset(assetId, nextName);
    },
  });

  const removeAttachment = useCallback((id: string) => {
    setAttachments((previous) => {
      const target = previous.find((item) => item.id === id);
      if (target) revokeAttachmentPreviews([target]);
      return previous.filter((item) => item.id !== id);
    });
  }, []);

  const clearAttachments = useCallback(() => {
    setAttachments((previous) => {
      revokeAttachmentPreviews(previous);
      return [];
    });
  }, []);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files ? Array.from(event.target.files) : [];
    addFiles(picked);
    event.target.value = '';
  };

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDragActive(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      addFiles(dropped);
    }
  };

  const hasContent = useMemo(
    () =>
      attachments.length > 0
      || segments.some((seg) => seg.type === 'mention' || seg.text.trim().length > 0),
    [attachments.length, segments],
  );
  const createDisabled = submitting || (!guestMode && (switchingDisabled || workspace.busy));
  const canSubmit = hasContent && !createDisabled;

  const handleSelectSuggestion = (suggestion: PromptSuggestion) => {
    const localized = t(suggestion.prompt);
    editorRef.current?.setText(localized);
    reportCreativeClick('creative_studio', 'studio_bar', 'try_prompt', {
      studio: 'motion',
      template: suggestion.id,
    });
    requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
  };

  const handleSubmit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!canSubmit) return;
    const currentSegments = editorRef.current?.getSegments() ?? segments;
    const currentAttachments = [...attachments];
    const libraryItems = collectUniqueLibraryMentions(currentSegments);
    const fallbackPrompt = t('Create a motion video using the attached files.');
    const initialInstruction =
      serializeComposerSegments(currentSegments, {}) || fallbackPrompt;
    if (guestMode && startGuestSignIn) {
      startGuestSignIn({ action: 'create_project', instruction: initialInstruction });
      return;
    }

    setSubmitting(true);
    setSubmitPhase('creating');
    reportCreativeClick('creative_studio', 'studio_bar', 'new_creation', { studio: 'motion' });
    try {
      const created = await workspace.create(undefined, undefined, {
        title: deriveProjectTitle(currentSegments, currentAttachments),
        onCreated: async (createdProjectId) => {
          const uploadedPaths: string[] = [];
          let pathByAssetKey: Record<string, string> = {};
          let failedCount = 0;
          const localFiles = currentAttachments
            .filter((item): item is PendingLocalAttachment => item.source === 'local')
            .map((item) => item.file);
          if (localFiles.length > 0 || libraryItems.length > 0) {
            setSubmitPhase('uploading');
            if (localFiles.length > 0) {
              const localRes = await uploadAttachmentsToProject(createdProjectId, localFiles);
              uploadedPaths.push(...localRes.uploadedPaths);
              failedCount += localRes.failedCount;
            }
            if (libraryItems.length > 0) {
              const libRes = await importLibraryAttachmentsToProject(createdProjectId, libraryItems);
              uploadedPaths.push(...libRes.importedPaths);
              pathByAssetKey = libRes.pathByAssetKey;
              failedCount += libRes.failedCount;
            }
            if (failedCount > 0) {
              toast.showToast(t('Some attachments could not be uploaded.'), 'error', 'feedback');
            }
          }
          const inlinePrompt = serializeComposerSegments(currentSegments, pathByAssetKey);
          const finalPrompt = composePromptWithAttachments(inlinePrompt, uploadedPaths, fallbackPrompt);
          useAgentPanelStore.getState().queuePendingPrompt({
            projectId: createdProjectId,
            prompt: finalPrompt,
            mode: 'auto',
            ...(uploadedPaths.length > 0 ? { attachmentPaths: uploadedPaths } : {}),
          });
          useAgentPanelStore.getState().setColumnOpen(true);
        },
      });
      if (created) {
        editorRef.current?.clear();
        clearAttachments();
      }
    } finally {
      setSubmitting(false);
      setSubmitPhase('idle');
    }
  };

  const submitLabel =
    submitPhase === 'uploading'
      ? t('Uploading attachments…')
      : submitting
        ? t('Preparing project…')
        : t('Create video');

  return (
    <header
      className="om-motion-prompt-hero"
      data-testid="motion-prompt-hero"
      data-zh={isZh || undefined}
    >
      <div className="om-motion-prompt-heading">
        <div className="om-motion-prompt-eyebrow">
          <span className="om-motion-keyframe-mark" aria-hidden="true" />
          <span>{isZh ? 'AI 动态影像工作台' : 'AI Motion Studio'}</span>
        </div>

        <h1 className="om-motion-prompt-title">
          <span className="om-motion-title-mask">
            <span className="om-motion-title-line">{t('Make videos with your AI agent.')}</span>
          </span>
        </h1>

        <p className="om-motion-prompt-subtitle">
          <span className="om-motion-title-mask">
            <span className="om-motion-subtitle-line">
              {t('Describe an idea, refine on the timeline.')}
            </span>
          </span>
        </p>
      </div>

      <form
        ref={formRef}
        className="om-motion-composer-card om-mention-anchor"
        data-drag-active={dragActive || undefined}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onSubmit={(event) => void handleSubmit(event)}
      >
        <input
          ref={fileInputRef}
          type="file"
          className="sr-only"
          multiple
          accept={AGENT_ATTACHMENT_ACCEPT}
          aria-label={t('Add attachment')}
          onChange={handleFileChange}
        />

        <AgentAttachmentPills
          attachments={attachments}
          disabled={submitting}
          listClassName="om-motion-attachment-list"
          itemClassName="om-motion-attachment-item"
          nameClassName="om-motion-attachment-name"
          onRemove={removeAttachment}
        />

        <InlineMentionEditor
          ref={editorRef}
          id={inputId}
          className="om-motion-composer-textarea"
          ariaLabel={t('Describe the video you want to create')}
          disabled={submitting}
          placeholder={
            dragActive
              ? t('Drop files to attach')
              : isZh
                ? '描述你想制作的视频，输入 @ 可在句中引用素材库…'
                : t('Describe the video you want to create…')
          }
          onSegmentsChange={updateSegments}
          onMentionChange={mentionState.setMentionContext}
          onMentionKeyDown={mentionState.handleKeyDown}
          onSubmit={() => {
            if (canSubmit) formRef.current?.requestSubmit();
          }}
          onPasteFiles={addFiles}
          onAssetRenamed={(assetId, nextName) => mentionState.applyRenamedAsset(assetId, nextName)}
        />

        <AssetMentionPopover
          state={mentionState}
          placement="below"
          attachedVersionKeys={attachedVersionKeys}
          onBrowseAll={() => setLibraryPickerOpen(true)}
        />

        <div className="om-motion-composer-footer">
          <div className="om-motion-composer-tools">
            <Menu
              aria-label={t('Add attachment')}
              className="om-selection-panel om-menu-panel"
              align="start"
              side="bottom"
              trigger={
                <Button
                  type="button"
                  variant="plain"
                  className="om-motion-composer-pill"
                  disabled={submitting || totalAttachmentCount >= MAX_AGENT_ATTACHMENTS}
                >
                  <RemixIcon name="add-line" size={14} />
                  <span>{t('Add attachment')}</span>
                </Button>
              }
            >
              <MenuItem onClick={() => fileInputRef.current?.click()}>
                <span className="om-menu-label">
                  <RemixIcon name="upload-2-line" size={15} />
                  <span>{t('Upload from computer')}</span>
                </span>
              </MenuItem>
              <MenuItem onClick={() => setLibraryPickerOpen(true)}>
                <span className="om-menu-label">
                  <RemixIcon name="folder-open-line" size={15} />
                  <span>{isZh ? '从素材库选择' : t('Import from asset library')}</span>
                </span>
              </MenuItem>
            </Menu>

            {activeProvider && providerList.length > 0 && (
              <Menu
                aria-label={t('Local Agent')}
                className="om-selection-panel om-menu-panel om-motion-agent-menu"
                align="start"
                side="bottom"
                trigger={
                  <Button
                    type="button"
                    variant="plain"
                    className="om-motion-composer-pill om-motion-agent-trigger"
                    disabled={submitting}
                    aria-label={t('Select local Agent and model')}
                  >
                    <span
                      className="om-motion-agent-dot"
                      data-ready={activeProvider.installed}
                      aria-hidden="true"
                    />
                    <span>{activeProvider.label}</span>
                    {activeModelBadge && (
                      <span className="om-motion-agent-model-tag">{activeModelBadge}</span>
                    )}
                    <RemixIcon name="arrow-down-s-line" size={14} />
                  </Button>
                }
              >
                {providerList.map((item) => {
                  if (!item.installed) {
                    return (
                      <MenuItem key={item.id} disabled>
                        <span className="om-menu-label">
                          <span className="om-motion-agent-dot" data-ready={false} aria-hidden="true" />
                          <span>{item.label}</span>
                        </span>
                        <span className="om-menu-detail">{t('Not installed')}</span>
                      </MenuItem>
                    );
                  }
                  const isCurrentAgent = item.id === activeProvider.id;
                  const selectedModel = modelByProvider[item.id]?.trim() || DEFAULT_MODEL_SENTINEL;
                  const detailLabel = isCurrentAgent
                    ? (item.models.find((m) => m.id === selectedModel)?.label ??
                      (selectedModel === DEFAULT_MODEL_SENTINEL
                        ? (item.defaultModel ?? t('Default'))
                        : selectedModel))
                    : undefined;
                  return (
                    <MenuSubmenu
                      key={item.id}
                      aria-label={item.label}
                      className="om-selection-panel om-menu-panel om-motion-model-submenu"
                      label={
                        <span className="om-menu-label">
                          <span className="om-motion-agent-dot" data-ready={true} aria-hidden="true" />
                          <span>{item.label}</span>
                        </span>
                      }
                      detail={detailLabel}
                    >
                      <MenuRadioGroup
                        value={isCurrentAgent ? selectedModel : ''}
                        onValueChange={(nextValue) => {
                          setAgentProvider(item.id);
                          setAgentModel(
                            item.id,
                            nextValue === DEFAULT_MODEL_SENTINEL ? '' : String(nextValue),
                          );
                        }}
                      >
                        <MenuRadioItem value={DEFAULT_MODEL_SENTINEL} closeOnClick>
                          {item.defaultModel
                            ? `${t('Default')} (${item.defaultModel})`
                            : t('Default model')}
                        </MenuRadioItem>
                        {item.models.map((model) => (
                          <MenuRadioItem key={model.id} value={model.id} closeOnClick>
                            {model.label}
                          </MenuRadioItem>
                        ))}
                        {selectedModel !== DEFAULT_MODEL_SENTINEL &&
                          !item.models.some((model) => model.id === selectedModel) && (
                            <MenuRadioItem value={selectedModel} closeOnClick>
                              {selectedModel}
                            </MenuRadioItem>
                          )}
                      </MenuRadioGroup>
                    </MenuSubmenu>
                  );
                })}
              </Menu>
            )}

            {!videoStudioOnly && (
              <Button
                type="button"
                variant="plain"
                className="om-motion-composer-pill"
                disabled={editorDisabled}
                onClick={() => {
                  reportCreativeClick('creative_studio', 'studio_bar', 'open_editor', { studio: 'motion' });
                  onOpenEditor();
                }}
              >
                <span>{t('Open Motion Editor')}</span>
                <RemixIcon name="arrow-right-line" size={14} />
              </Button>
            )}

            {onStartScenario && (
              <Button
                type="button"
                variant="plain"
                className="om-motion-composer-pill"
                onClick={() => {
                  reportCreativeClick('creative_studio', 'studio_bar', 'select_scene', {
                    studio: 'motion',
                    navTarget: 'workflows',
                  });
                  onStartScenario();
                }}
              >
                <span>{t('Start workflow')}</span>
                <RemixIcon name="arrow-right-line" size={14} />
              </Button>
            )}
          </div>

          <IconButton
            type="submit"
            variant="plain"
            className="om-motion-prompt-submit"
            disabled={!canSubmit}
            aria-busy={submitting || undefined}
            aria-label={submitLabel}
            title={submitLabel}
            icon={<RemixIcon name={submitting ? 'loader-4-line' : 'arrow-up-line'} size={18} />}
          />
        </div>
      </form>

      <div className="om-motion-prompt-chips" role="group" aria-label={t('Example prompts')}>
        {PROMPT_SUGGESTIONS.map((item) => (
          <Button
            key={item.id}
            type="button"
            variant="plain"
            className="om-motion-prompt-chip"
            disabled={submitting}
            onClick={() => handleSelectSuggestion(item)}
          >
            <RemixIcon name={item.icon} size={14} className="om-motion-prompt-chip-icon" />
            <span>{t(item.label)}</span>
          </Button>
        ))}
      </div>

      {libraryPickerOpen && (
        <AssetPicker
          multiple
          maxSelect={Math.max(1, MAX_AGENT_ATTACHMENTS - totalAttachmentCount)}
          attachedVersionKeys={attachedVersionKeys}
          title={isZh ? '从素材库选择' : 'Choose from asset library'}
          multiConfirmLabel={isZh ? '添加 ({count})' : 'Attach ({count})'}
          onClose={() => setLibraryPickerOpen(false)}
          onPickMany={(items) => {
            insertPickedLibraryAssets(items);
            setLibraryPickerOpen(false);
          }}
        />
      )}

      <StudioToastViewport {...toast} />
    </header>
  );
}
