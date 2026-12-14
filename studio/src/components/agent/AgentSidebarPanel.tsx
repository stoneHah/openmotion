import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import type { AssetReference, LibraryAsset } from '../../../../shared/asset-library';
import {
  type AgentWorkflowMode,
  type LocalAgentChatMessage,
  type LocalAgentEditorContext,
  type LocalAgentProviderStatus,
} from '../../../../shared/local-agent-chat';
import type { MemoryRecord, MemoryScope } from '../../../../shared/memory';
import { StudioToastViewport } from '../StudioToastViewport';
import { useToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n/I18n';
import {
  ArrowClockwise,
  Plus,
  RemixIcon,
  Sparkle,
  Square,
} from '../../icons/RemixIcons';
import { useAccountSummary } from '../../motion/AccountSettings';
import { AssetPicker } from '../../motion/AssetBrowser';
import { createMemory, updateMemory } from '../../motion/memoryClient';
import {
  MemoryEditorModal,
  type MemoryEditorSubmitValues,
} from '../../motion/MemoryEditorModal';
import { liveTime } from '../../player';
import { resolveMediaPreviewUrl } from '../../player/components/thumbnailUtils';
import { useAssetPreviewStore } from '../../utils/assetPreviewStore';
import { Menu, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSubmenu } from '../ui/Menu';
import { Tooltip } from '../ui/Tooltip';
import { WorkBuddyConnection } from './WorkBuddyConnection';
import {
  AGENT_ATTACHMENT_ACCEPT,
  MAX_AGENT_ATTACHMENTS,
  agentAttachmentIcon,
  appendUniqueAttachments,
  collectUniqueLibraryMentions,
  composePromptWithAttachments,
  createLibraryAttachment,
  importLibraryAttachmentsToProject,
  libraryAttachmentKey,
  parseInlineAssetReferences,
  parseMessageAttachments,
  revokeAttachmentPreviews,
  serializeComposerSegments,
  uploadAttachmentsToProject,
  type ComposerSegment,
  type MessageAttachmentRef,
  type PendingAgentAttachment,
  type PendingLocalAttachment,
} from './agentAttachments';
import {
  AgentAttachmentPills,
  AssetMentionPopover,
  useAssetMentionState,
} from './AssetMentionComposerTools';
import {
  InlineMentionEditor,
  attachmentFromAsset,
  type InlineMentionEditorHandle,
} from './InlineMentionEditor';
import { AgentActivityPanel } from './AgentActivityPanel';
import { AgentMarkdown } from './AgentMarkdown';
import { AgentMemoryDrawer } from './AgentMemoryDrawer';
import { AgentMemoryFeedbackPill } from './AgentMemoryFeedbackPill';
import { registerProjectRefreshHandler, useAgentPanelStore } from './agentPanelStore';
import './AgentSidebarPanel.css';

const DEFAULT_MODEL_SENTINEL = '__default__';

export interface AgentSidebarPanelProps {
  readonly projectId: string | null;
  readonly compositionPath?: string | null;
  readonly selectedElementIds?: readonly string[];
  readonly selectedSummary?: string;
  readonly onRefreshProject?: () => void;
  readonly showToast?: (message: string) => void;
}

const MODE_OPTIONS: ReadonlyArray<{ id: AgentWorkflowMode; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'director', label: 'Director' },
  { id: 'edit', label: 'Edit' },
  { id: 'template', label: 'Templates' },
];

const STARTER_PROMPTS: ReadonlyArray<{
  mode: AgentWorkflowMode;
  tag: string;
  text: string;
}> = [
  {
    mode: 'edit',
    tag: 'Edit',
    text: 'Inspect this project and tighten the opening title animation and pacing.',
  },
  {
    mode: 'director',
    tag: 'Director',
    text: 'Plan a 12-second product reveal motion video with a shot-by-shot action script first.',
  },
  {
    mode: 'template',
    tag: 'Templates',
    text: 'Recommend 3 editable templates from the catalog suited for a SaaS product launch.',
  },
];

function MessageAttachmentCard({
  item,
  projectId,
}: {
  item: MessageAttachmentRef;
  projectId: string | null;
}) {
  const { t } = useI18n();
  const [mediaFailed, setMediaFailed] = useState(false);
  const mediaUrl = projectId ? resolveMediaPreviewUrl(item.path, projectId) : null;
  const previewable = Boolean(projectId && (item.kind === 'image' || item.kind === 'video' || item.kind === 'audio'));

  const handleOpenPreview = () => {
    if (!projectId || !previewable) return;
    useAssetPreviewStore.getState().setPreviewAsset(item.path, projectId);
  };

  if (item.kind === 'image') {
    return (
      <Button
        type="button"
        variant="plain"
        className="om-agent-msg-media-card"
        data-kind="image"
        disabled={!previewable}
        aria-label={`${t('Preview')} ${item.name}`}
        title={item.name}
        onClick={handleOpenPreview}
      >
        {mediaUrl && !mediaFailed ? (
          <img
            className="om-agent-msg-media-img"
            src={mediaUrl}
            alt={item.name}
            loading="lazy"
            draggable={false}
            onError={() => setMediaFailed(true)}
          />
        ) : (
          <span className="om-agent-msg-media-fallback">
            <RemixIcon name="image-line" size={18} aria-hidden />
            <span className="om-agent-msg-media-caption">{item.name}</span>
          </span>
        )}
      </Button>
    );
  }

  if (item.kind === 'video') {
    return (
      <Button
        type="button"
        variant="plain"
        className="om-agent-msg-media-card"
        data-kind="video"
        disabled={!previewable}
        aria-label={`${t('Preview')} ${item.name}`}
        title={item.name}
        onClick={handleOpenPreview}
      >
        {mediaUrl && !mediaFailed ? (
          <video
            className="om-agent-msg-media-video"
            src={mediaUrl}
            muted
            playsInline
            preload="metadata"
            onError={() => setMediaFailed(true)}
          />
        ) : (
          <span className="om-agent-msg-media-fallback">
            <RemixIcon name="film-line" size={18} aria-hidden />
          </span>
        )}
        <span className="om-agent-msg-video-badge" aria-hidden="true">
          <RemixIcon name="play-fill" size={12} />
        </span>
        <span className="om-agent-msg-media-label">{item.name}</span>
      </Button>
    );
  }

  if (item.kind === 'audio') {
    return (
      <Button
        type="button"
        variant="plain"
        className="om-agent-msg-audio-card"
        data-kind="audio"
        disabled={!previewable}
        aria-label={`${t('Preview')} ${item.name}`}
        title={item.name}
        onClick={handleOpenPreview}
      >
        <span className="om-agent-msg-audio-icon" aria-hidden="true">
          <RemixIcon name="music-2-line" size={14} />
        </span>
        <span className="om-agent-msg-audio-name">{item.name}</span>
        <span className="om-agent-msg-audio-play" aria-hidden="true">
          <RemixIcon name="play-fill" size={11} />
        </span>
      </Button>
    );
  }

  return (
    <span className="om-agent-msg-file-chip" title={item.path}>
      <RemixIcon name={agentAttachmentIcon(item.kind)} size={13} aria-hidden />
      <span className="om-agent-msg-file-name">{item.name}</span>
    </span>
  );
}

function MessageItem({
  message,
  projectId,
  isStreaming,
  onEditMemory,
  onUndoMemoryEvent,
  showToast,
}: {
  message: LocalAgentChatMessage;
  projectId: string | null;
  isStreaming: boolean;
  onEditMemory?: (memory: MemoryRecord) => void;
  onUndoMemoryEvent?: (messageId: string, eventId: string) => Promise<void>;
  showToast?: (message: string) => void;
}) {
  const { locale, t } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');

  const parsedUser = useMemo(
    () => (message.role === 'user' ? parseMessageAttachments(message.content) : null),
    [message.role, message.content],
  );
  const displayText = parsedUser ? parsedUser.text : message.content;
  const userAttachments = parsedUser?.attachments ?? [];
  const hasAnswerText = displayText.trim().length > 0;
  const hasActivity =
    message.role === 'assistant' &&
    (Boolean(message.thinking?.trim()) || Boolean(message.toolSteps && message.toolSteps.length > 0));

  return (
    <div className="om-agent-msg" data-role={message.role}>
      {message.role === 'assistant' && hasActivity && (
        <AgentActivityPanel
          thinking={message.thinking}
          toolSteps={message.toolSteps}
          isStreaming={isStreaming}
          hasAnswerText={hasAnswerText}
        />
      )}

      {userAttachments.length > 0 && (
        <div className="om-agent-msg-attachments" role="list" aria-label={t('Add attachment')}>
          {userAttachments.map((item) => (
            <div key={item.path} role="listitem">
              <MessageAttachmentCard item={item} projectId={projectId} />
            </div>
          ))}
        </div>
      )}

      {message.role === 'user' && displayText && (
        <div className="om-agent-bubble">
          {parseInlineAssetReferences(displayText).map((part, index) =>
            part.type === 'text' ? (
              <span key={index}>{part.text}</span>
            ) : (
              <Button
                key={`${part.path}-${index}`}
                type="button"
                variant="plain"
                className="om-bubble-inline-asset"
                disabled={!projectId}
                title={part.path}
                onClick={() => {
                  if (projectId) {
                    useAssetPreviewStore.getState().setPreviewAsset(part.path, projectId);
                  }
                }}
              >
                <RemixIcon name={agentAttachmentIcon(part.kind)} size={12} aria-hidden />
                <span className="om-bubble-inline-asset-label">@{part.label}</span>
              </Button>
            ),
          )}
        </div>
      )}

      {message.role === 'assistant' && hasAnswerText && (
        <div className="om-agent-bubble">
          <AgentMarkdown content={displayText} />
        </div>
      )}

      {message.role === 'assistant' && !hasAnswerText && isStreaming && !hasActivity && (
        <div className="om-agent-streaming-hint">
          <RemixIcon name="loader-4-line" size={13} className="om-agent-step-spinner" aria-hidden />
          <span>{isZh ? '正在思考…' : t('Thinking…')}</span>
        </div>
      )}

      {message.role === 'assistant' &&
        ((message.recalledMemories && message.recalledMemories.length > 0) ||
          (message.memoryEvents && message.memoryEvents.length > 0)) && (
          <AgentMemoryFeedbackPill
            recalledMemories={message.recalledMemories}
            memoryEvents={message.memoryEvents}
            onEditMemory={onEditMemory}
            onUndoEvent={
              onUndoMemoryEvent
                ? (eventId) => onUndoMemoryEvent(message.id, eventId)
                : undefined
            }
            showToast={showToast}
          />
        )}

      {message.aborted && <div className="om-agent-msg-status">{t('Stopped')}</div>}
      {message.error && <div className="om-agent-msg-error">{message.error}</div>}
    </div>
  );
}

export function AgentSidebarPanel({
  projectId,
  compositionPath,
  selectedElementIds,
  selectedSummary,
  onRefreshProject,
  showToast,
}: AgentSidebarPanelProps) {
  const { t, locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const localToast = useToast();
  const emitToast = useCallback(
    (message: string) => {
      if (showToast) {
        showToast(message);
      } else {
        localToast.showToast(message, 'info');
      }
    },
    [showToast, localToast],
  );
  const [segments, setSegments] = useState<ComposerSegment[]>([]);
  const [attachments, setAttachments] = useState<PendingAgentAttachment[]>([]);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [memoryEditorState, setMemoryEditorState] = useState<{
    readonly mode: 'create' | 'edit';
    readonly scope: MemoryScope;
    readonly memory?: MemoryRecord;
  } | null>(null);
  const [memoryEditorBusy, setMemoryEditorBusy] = useState(false);
  const { account } = useAccountSummary({ eager: Boolean(memoryEditorState) });
  const canWriteWorkspaceDirect =
    account?.activeWorkspace?.role === 'owner' || account?.activeWorkspace?.role === 'admin';
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inputBoxRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<InlineMentionEditorHandle | null>(null);
  const autoScrollRef = useRef(true);
  const attachmentsRef = useRef<PendingAgentAttachment[]>([]);
  attachmentsRef.current = attachments;
  const mountedProjectRef = useRef<string | null>(projectId);
  mountedProjectRef.current = projectId;

  useEffect(() => {
    mountedProjectRef.current = projectId;
    if (!projectId || !onRefreshProject) {
      return () => {
        mountedProjectRef.current = null;
      };
    }
    const unregister = registerProjectRefreshHandler(projectId, onRefreshProject);
    return () => {
      mountedProjectRef.current = null;
      unregister();
    };
  }, [projectId, onRefreshProject]);

  const status = useAgentPanelStore((s) => s.status);
  const loadingStatus = useAgentPanelStore((s) => s.loadingStatus);
  const statusError = useAgentPanelStore((s) => s.statusError);
  const provider = useAgentPanelStore((s) => s.provider);
  const modelByProvider = useAgentPanelStore((s) => s.modelByProvider);
  const mode = useAgentPanelStore((s) => s.mode);
  const includeContext = useAgentPanelStore((s) => s.includeContext);
  const pendingPrompt = useAgentPanelStore((s) => s.pendingPrompt);
  const projectState = useAgentPanelStore((s) => (projectId ? s.byProject[projectId] : undefined));

  const loadStatus = useAgentPanelStore((s) => s.loadStatus);
  const loadProjectHistory = useAgentPanelStore((s) => s.loadProjectHistory);
  const setProvider = useAgentPanelStore((s) => s.setProvider);
  const setModel = useAgentPanelStore((s) => s.setModel);
  const setMode = useAgentPanelStore((s) => s.setMode);
  const setIncludeContext = useAgentPanelStore((s) => s.setIncludeContext);
  const setProjectUseMemory = useAgentPanelStore((s) => s.setProjectUseMemory);
  const undoMessageMemoryEvent = useAgentPanelStore((s) => s.undoMessageMemoryEvent);
  const consumePendingPrompt = useAgentPanelStore((s) => s.consumePendingPrompt);
  const sendMessage = useAgentPanelStore((s) => s.sendMessage);
  const abortProjectRun = useAgentPanelStore((s) => s.abortProjectRun);
  const resetThread = useAgentPanelStore((s) => s.resetThread);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (projectId && status?.enabled) {
      void loadProjectHistory(projectId);
    }
  }, [projectId, status?.enabled, loadProjectHistory]);

  useEffect(() => {
    return () => revokeAttachmentPreviews(attachmentsRef.current);
  }, []);

  const messages = projectState?.messages ?? [];
  const running = Boolean(projectState?.running);
  const useMemory = projectState?.useMemory ?? true;
  const activeThreadId = projectState?.threads?.[provider];
  const busy = running || uploading;

  const handleToggleUseMemory = useCallback(
    (next: boolean) => {
      if (!projectId) return;
      setProjectUseMemory(projectId, next);
    },
    [projectId, setProjectUseMemory],
  );

  const handleSaveMemoryEditor = useCallback(
    async (values: MemoryEditorSubmitValues) => {
      if (!memoryEditorState || memoryEditorBusy) return;
      setMemoryEditorBusy(true);
      try {
        if (memoryEditorState.mode === 'create') {
          const created = await createMemory({
            scope: values.scope,
            ...(values.scope === 'project' && projectId ? { projectId } : {}),
            category: values.category,
            title: values.title,
            content: values.content,
            tags: values.tags,
            linkedAssetIds: values.linkedAssetIds,
            pinned: values.pinned,
            importance: values.importance,
          });
          emitToast(
            created.status === 'pending'
              ? t('Workspace memory proposal submitted for admin review.')
              : t('Memory saved.'),
          );
        } else if (memoryEditorState.memory) {
          await updateMemory(memoryEditorState.memory.id, {
            category: values.category,
            title: values.title,
            content: values.content,
            tags: values.tags,
            linkedAssetIds: values.linkedAssetIds,
            pinned: values.pinned,
            importance: values.importance,
          });
          emitToast(t('Memory updated.'));
        }
        setMemoryEditorState(null);
      } catch (error) {
        emitToast(error instanceof Error ? error.message : t('Could not save memory.'));
      } finally {
        setMemoryEditorBusy(false);
      }
    },
    [memoryEditorState, memoryEditorBusy, projectId, emitToast, t],
  );

  const handleUndoMemoryEvent = useCallback(
    async (messageId: string, eventId: string) => {
      if (!projectId) return;
      await undoMessageMemoryEvent(projectId, messageId, eventId);
    },
    [projectId, undoMessageMemoryEvent],
  );

  const providerList: readonly LocalAgentProviderStatus[] = useMemo(
    () =>
      status?.providers.length
        ? status.providers
        : [
            { id: 'claude', label: 'Claude Code', bin: 'claude', installed: false, models: [] },
            { id: 'codex', label: 'Codex CLI', bin: 'codex', installed: false, models: [] },
          ],
    [status],
  );

  const activeProviderStatus = useMemo(
    () => providerList.find((item) => item.id === provider) ?? providerList[0] ?? null,
    [providerList, provider],
  );
  const needsWorkBuddyConnection = activeProviderStatus?.id === 'workbuddy'
    && (!activeProviderStatus.installed || activeProviderStatus.setupRequired || activeProviderStatus.authorization !== 'connected');

  const activeModelBadge = useMemo(() => {
    if (!activeProviderStatus) return '';
    const selectedId = modelByProvider[activeProviderStatus.id]?.trim();
    if (!selectedId) return '';
    return activeProviderStatus.models.find((m) => m.id === selectedId)?.label ?? selectedId;
  }, [activeProviderStatus, modelByProvider]);

  const handleScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    autoScrollRef.current = distanceFromBottom < 48;
  }, []);

  useEffect(() => {
    if (!autoScrollRef.current) return;
    const el = listRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, running]);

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
        showToast?.(t('Up to {count} attachments per prompt.', { count: MAX_AGENT_ATTACHMENTS }));
      }
    },
    [showToast, t],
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
        showToast?.(t('Up to {count} attachments per prompt.', { count: MAX_AGENT_ATTACHMENTS }));
      }
    },
    [totalAttachmentCount, showToast, t],
  );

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

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      addFiles(dropped);
    }
  };

  const buildEditorContext = useCallback((): LocalAgentEditorContext => {
    const tSec = liveTime.latest();
    return {
      ...(compositionPath ? { compositionPath } : {}),
      ...(Number.isFinite(tSec) ? { currentTime: Number(tSec.toFixed(2)) } : {}),
      ...(selectedElementIds && selectedElementIds.length > 0 ? { selectedElementIds } : {}),
      ...(selectedSummary ? { selectedSummary } : {}),
    };
  }, [compositionPath, selectedElementIds, selectedSummary]);

  const handleSend = useCallback(
    async (
      overridePrompt?: string,
      overrideMode?: AgentWorkflowMode,
      overrideAttachmentPaths?: readonly string[],
    ) => {
      if (!projectId || running || uploading) return;
      const currentSegments = overridePrompt ? [] : (editorRef.current?.getSegments() ?? segments);
      const pendingItems = overridePrompt ? [] : [...attachmentsRef.current];
      const libraryItems = overridePrompt ? [] : collectUniqueLibraryMentions(currentSegments);
      const localFiles = pendingItems
        .filter((item): item is PendingLocalAttachment => item.source === 'local')
        .map((item) => item.file);
      const hasInlineContent = overridePrompt
        ? overridePrompt.trim().length > 0
        : currentSegments.some((seg) => seg.type === 'mention' || seg.text.trim().length > 0);
      if (!hasInlineContent && localFiles.length === 0) return;

      let finalPrompt = overridePrompt ? overridePrompt.trim() : '';
      let uploadedPaths: readonly string[] = overrideAttachmentPaths ?? [];
      if (!overridePrompt) {
        let pathByAssetKey: Record<string, string> = {};
        if (localFiles.length > 0 || libraryItems.length > 0) {
          setUploading(true);
          try {
            const paths: string[] = [];
            let failedCount = 0;
            if (localFiles.length > 0) {
              const localRes = await uploadAttachmentsToProject(projectId, localFiles);
              paths.push(...localRes.uploadedPaths);
              failedCount += localRes.failedCount;
            }
            if (libraryItems.length > 0) {
              const libRes = await importLibraryAttachmentsToProject(projectId, libraryItems);
              paths.push(...libRes.importedPaths);
              pathByAssetKey = libRes.pathByAssetKey;
              failedCount += libRes.failedCount;
            }
            if (failedCount > 0) {
              showToast?.(t('Some attachments could not be uploaded.'));
            }
            if (paths.length > 0 && mountedProjectRef.current === projectId) {
              onRefreshProject?.();
            }
            const inlineText = serializeComposerSegments(currentSegments, pathByAssetKey);
            if (!inlineText && paths.length === 0) {
              return;
            }
            uploadedPaths = paths;
            finalPrompt = composePromptWithAttachments(
              inlineText,
              paths,
              t('Create a motion video using the attached files.'),
            );
          } finally {
            setUploading(false);
          }
        } else {
          finalPrompt = serializeComposerSegments(currentSegments, {});
        }
      }

      if (overrideMode) setMode(overrideMode);
      if (!overridePrompt) {
        editorRef.current?.clear();
        clearAttachments();
      }
      autoScrollRef.current = true;
      await sendMessage({
        projectId,
        prompt: finalPrompt,
        editorContext: buildEditorContext(),
        ...(uploadedPaths.length > 0 ? { attachmentPaths: uploadedPaths } : {}),
      });
    },
    [
      projectId,
      running,
      uploading,
      segments,
      setMode,
      sendMessage,
      buildEditorContext,
      onRefreshProject,
      showToast,
      t,
      clearAttachments,
    ],
  );

  useEffect(() => {
    if (!projectId || running || uploading) return;
    if (!status && !statusError) return;
    const queued = consumePendingPrompt(projectId);
    if (!queued) return;
    if (queued.mode) setMode(queued.mode);
    if (status?.enabled && activeProviderStatus?.installed && !needsWorkBuddyConnection) {
      void handleSend(queued.prompt, queued.mode, queued.attachmentPaths);
    } else {
      editorRef.current?.setText(queued.prompt);
    }
  }, [
    projectId,
    running,
    uploading,
    status,
    statusError,
    pendingPrompt,
    activeProviderStatus?.installed,
    needsWorkBuddyConnection,
    consumePendingPrompt,
    setMode,
    handleSend,
  ]);

  const handleResetThread = useCallback(async () => {
    if (!projectId || busy) return;
    try {
      await resetThread(projectId);
      showToast?.(t('Started a new CLI context for the next message'));
    } catch (error) {
      showToast?.(error instanceof Error ? error.message : t('Failed to reset conversation context'));
    }
  }, [projectId, busy, resetThread, showToast, t]);

  const handleRefreshStatus = useCallback(async () => {
    const next = await loadStatus(true);
    if (next) {
      showToast?.(t('Refreshed local Agent status'));
    }
  }, [loadStatus, showToast, t]);

  const inputDisabled = !projectId || !status?.enabled || !activeProviderStatus?.installed || needsWorkBuddyConnection || busy;
  const hasComposerContent = useMemo(
    () =>
      attachments.length > 0
      || segments.some((seg) => seg.type === 'mention' || seg.text.trim().length > 0),
    [attachments.length, segments],
  );
  const canSend = !inputDisabled && hasComposerContent;

  const mentionState = useAssetMentionState({
    anchorElRef: inputBoxRef,
    disabled: inputDisabled,
    onSelectAsset: (asset) => {
      const key = libraryAttachmentKey(asset.id, asset.currentVersionId);
      if (!attachedVersionKeys.has(key) && totalAttachmentCount >= MAX_AGENT_ATTACHMENTS) {
        showToast?.(t('Up to {count} attachments per prompt.', { count: MAX_AGENT_ATTACHMENTS }));
        return;
      }
      editorRef.current?.insertMention(attachmentFromAsset(asset, true), true);
    },
    onAssetRenamed: (assetId, nextName) => {
      editorRef.current?.renameAsset(assetId, nextName);
    },
  });

  const contextLabel = useMemo(() => {
    const parts: string[] = [];
    if (compositionPath) parts.push(compositionPath);
    if (selectedElementIds && selectedElementIds.length > 0) {
      parts.push(
        selectedElementIds.length === 1
          ? `1 ${t('selected')}`
          : `${selectedElementIds.length} ${t('selected')}`,
      );
    }
    return parts.length > 0 ? parts.join(' · ') : t('Attach editor context');
  }, [compositionPath, selectedElementIds, t]);

  return (
    <div className="om-agent-panel" data-testid="agent-sidebar-panel">
      <div className="om-agent-topbar">
        <div className="om-agent-mode-bar" role="group" aria-label={t('Workflow mode')}>
          {MODE_OPTIONS.map((opt) => (
            <Button
              key={opt.id}
              type="button"
              variant="plain"
              className="om-agent-mode-chip"
              data-active={mode === opt.id}
              disabled={busy}
              onClick={() => setMode(opt.id)}
            >
              {t(opt.label)}
            </Button>
          ))}
        </div>

        <div className="om-agent-toolbar-actions">
          {status?.enabled && activeProviderStatus?.installed && (
            <span className="om-agent-thread-pill" title={activeThreadId || undefined}>
              {activeThreadId ? t('Linked') : t('New')}
            </span>
          )}
          <AgentMemoryDrawer
            projectId={projectId}
            useMemory={useMemory}
            disabled={!projectId}
            onToggleUseMemory={handleToggleUseMemory}
            onCreateMemory={(scope) => setMemoryEditorState({ mode: 'create', scope })}
            onEditMemory={(memory) => setMemoryEditorState({ mode: 'edit', scope: memory.scope, memory })}
            showToast={emitToast}
          />
          <Tooltip label={t('Refresh local Agent status')}>
            <IconButton
              type="button"
              size="sm"
              variant="ghost"
              aria-label={t('Refresh local Agent status')}
              disabled={loadingStatus}
              icon={<ArrowClockwise size={14} aria-hidden />}
              onClick={() => void handleRefreshStatus()}
            />
          </Tooltip>
          <Tooltip label={t('New CLI thread')}>
            <IconButton
              type="button"
              size="sm"
              variant="ghost"
              aria-label={t('New CLI thread')}
              disabled={!projectId || busy || !activeThreadId}
              icon={<Plus size={14} aria-hidden />}
              onClick={() => void handleResetThread()}
            />
          </Tooltip>
        </div>
      </div>

      <div ref={listRef} className="om-agent-messages" onScroll={handleScroll}>
        {statusError ? (
          <div className="om-agent-empty">
            <h3 className="om-agent-empty-title">{t('Could not reach local Agent bridge')}</h3>
            <p className="om-agent-empty-desc">{statusError}</p>
          </div>
        ) : status && !status.enabled ? (
          <div className="om-agent-empty">
            <h3 className="om-agent-empty-title">
              <Sparkle size={15} aria-hidden />
              <span>{t('Local Agent bridge is off')}</span>
            </h3>
            <p className="om-agent-empty-desc">
              {status.reason ||
                t('Enable LOCAL_AGENT_BRIDGE_ENABLED=true on the local backend to chat with Claude Code or Codex directly inside Studio.')}
            </p>
            <code className="om-agent-empty-code">LOCAL_AGENT_BRIDGE_ENABLED=true npm start</code>
          </div>
        ) : needsWorkBuddyConnection && activeProviderStatus ? (
          <div className="om-agent-empty"><WorkBuddyConnection provider={activeProviderStatus} /></div>
        ) : status?.enabled && activeProviderStatus && !activeProviderStatus.installed ? (
          <div className="om-agent-empty">
            <h3 className="om-agent-empty-title">
              <span>{t('{value0} is not installed', { value0: activeProviderStatus.label })}</span>
            </h3>
            <p className="om-agent-empty-desc">
              {t('Install and sign in to `{value0}` in your terminal, or switch to another installed local Agent above.', {
                value0: activeProviderStatus.bin,
              })}
            </p>
          </div>
        ) : messages.length === 0 ? (
          <div className="om-agent-empty">
            <h3 className="om-agent-empty-title">
              <Sparkle size={15} aria-hidden />
              <span>{t('Create & edit with your local Agent')}</span>
            </h3>
            <p className="om-agent-empty-desc">
              {t('Uses your local CLI login and edits this project live through OpenMotion MCP.')}
            </p>
            <div className="om-agent-starters">
              {STARTER_PROMPTS.map((starter) => {
                const localizedText = t(starter.text);
                return (
                  <Button
                    key={starter.tag}
                    type="button"
                    variant="plain"
                    className="om-agent-starter-btn"
                    disabled={inputDisabled}
                    onClick={() => void handleSend(localizedText, starter.mode)}
                  >
                    <span className="om-agent-starter-tag">{t(starter.tag)}</span>
                    <span>{localizedText}</span>
                  </Button>
                );
              })}
            </div>
          </div>
        ) : (
          messages.map((message, index) => (
            <MessageItem
              key={message.id}
              message={message}
              projectId={projectId}
              isStreaming={running && index === messages.length - 1 && message.role === 'assistant'}
              onEditMemory={(memory) =>
                setMemoryEditorState({ mode: 'edit', scope: memory.scope, memory })
              }
              onUndoMemoryEvent={handleUndoMemoryEvent}
              showToast={emitToast}
            />
          ))
        )}
      </div>

      <div className="om-agent-composer">
        <div className="om-agent-context-row">
          <Button
            type="button"
            variant="plain"
            className="om-agent-context-toggle"
            data-active={includeContext}
            onClick={() => setIncludeContext(!includeContext)}
          >
            <span>{includeContext ? '●' : '○'}</span>
            <span>{contextLabel}</span>
          </Button>
          {!useMemory && (
            <Button
              type="button"
              variant="plain"
              className="om-agent-memory-incognito-chip"
              data-testid="agent-memory-paused-chip"
              onClick={() => {
                handleToggleUseMemory(true);
                emitToast(t('Memory enabled for this chat.'));
              }}
            >
              <RemixIcon name="eye-off-line" size={12} aria-hidden />
              <span>{t('Memory paused')}</span>
            </Button>
          )}
        </div>

        <div
          ref={inputBoxRef}
          className="om-agent-input-box om-mention-anchor"
          data-drag-active={dragActive || undefined}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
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

          <AssetMentionPopover
            state={mentionState}
            placement="above"
            attachedVersionKeys={attachedVersionKeys}
            onBrowseAll={() => setLibraryPickerOpen(true)}
          />

          <AgentAttachmentPills
            attachments={attachments}
            disabled={busy}
            listClassName="om-agent-attachment-list"
            itemClassName="om-agent-attachment-item"
            nameClassName="om-agent-attachment-name"
            onRemove={removeAttachment}
          />

          <InlineMentionEditor
            ref={editorRef}
            className="om-agent-textarea"
            ariaLabel={t('Ask your local Agent to plan, edit, or remix this video…')}
            disabled={inputDisabled}
            placeholder={
              dragActive
                ? t('Drop files to attach')
                : status?.enabled
                  ? isZh
                    ? '向本地 Agent 提问或规划剪辑，输入 @ 可在句中引用素材库…'
                    : t('Ask your local Agent to plan, edit, or remix this video…')
                  : t('Enable LOCAL_AGENT_BRIDGE_ENABLED=true on the local backend…')
            }
            onSegmentsChange={setSegments}
            onMentionChange={mentionState.setMentionContext}
            onMentionKeyDown={mentionState.handleKeyDown}
            onSubmit={() => {
              if (canSend) void handleSend();
            }}
            onPasteFiles={addFiles}
            onAssetRenamed={(assetId, nextName) => mentionState.applyRenamedAsset(assetId, nextName)}
          />

          <div className="om-agent-composer-actions">
            <div className="om-agent-composer-tools">
              <Menu
                tooltip={t('Add attachment')}
                aria-label={t('Add attachment')}
                className="om-selection-panel om-menu-panel"
                align="start"
                side="top"
                trigger={
                  <IconButton
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="om-agent-attach-btn"
                    aria-label={t('Add attachment')}
                    disabled={inputDisabled || totalAttachmentCount >= MAX_AGENT_ATTACHMENTS}
                    icon={<RemixIcon name="add-line" size={15} />}
                  />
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

              {activeProviderStatus && (
                <Menu
                  aria-label={t('Local Agent')}
                  className="om-selection-panel om-menu-panel om-agent-selector-menu"
                  align="start"
                  side="top"
                  trigger={
                    <Button
                      type="button"
                      variant="plain"
                      className="om-agent-selector-pill"
                      disabled={busy}
                      aria-label={t('Select local Agent and model')}
                    >
                      <span
                        className="om-agent-status-dot"
                        data-ready={activeProviderStatus.installed}
                        aria-hidden="true"
                      />
                      <span className="om-agent-selector-name">{activeProviderStatus.label}</span>
                      {activeModelBadge && (
                        <span className="om-agent-selector-model" title={activeModelBadge}>
                          {activeModelBadge}
                        </span>
                      )}
                      <RemixIcon name="arrow-down-s-line" size={13} />
                    </Button>
                  }
                >
                  {providerList.map((item) => {
                    if (!item.installed) {
                      return (
                        <MenuItem key={item.id} disabled>
                          <span className="om-menu-label">
                            <span className="om-agent-status-dot" data-ready={false} aria-hidden="true" />
                            <span>{item.label}</span>
                          </span>
                          <span className="om-menu-detail">{t('Not installed')}</span>
                        </MenuItem>
                      );
                    }
                    const isCurrentAgent = item.id === activeProviderStatus.id;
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
                        className="om-selection-panel om-menu-panel om-agent-model-submenu"
                        label={
                          <span className="om-menu-label">
                            <span className="om-agent-status-dot" data-ready={true} aria-hidden="true" />
                            <span>{item.label}</span>
                          </span>
                        }
                        detail={detailLabel}
                      >
                        <MenuRadioGroup
                          value={isCurrentAgent ? selectedModel : ''}
                          onValueChange={(nextValue) => {
                            setProvider(item.id);
                            setModel(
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
            </div>

            {running ? (
              <Button
                type="button"
                size="sm"
                variant="danger"
                icon={<Square size={12} aria-hidden />}
                onClick={() => projectId && void abortProjectRun(projectId)}
              >
                {t('Stop')}
              </Button>
            ) : (
              <IconButton
                type="button"
                variant="plain"
                className="om-agent-send-btn"
                disabled={!canSend}
                aria-busy={uploading || undefined}
                aria-label={uploading ? t('Uploading attachments…') : t('Send')}
                title={uploading ? t('Uploading attachments…') : t('Send')}
                icon={<RemixIcon name={uploading ? 'loader-4-line' : 'arrow-up-line'} size={15} />}
                onClick={() => void handleSend()}
              />
            )}
          </div>
        </div>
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
      {memoryEditorState && (
        <MemoryEditorModal
          mode={memoryEditorState.mode}
          initialScope={memoryEditorState.scope}
          initialMemory={memoryEditorState.memory}
          allowProjectScope={Boolean(projectId)}
          canWriteWorkspaceDirect={canWriteWorkspaceDirect}
          busy={memoryEditorBusy}
          onClose={() => setMemoryEditorState(null)}
          onSubmit={handleSaveMemoryEditor}
        />
      )}

      {!showToast && (
        <StudioToastViewport toasts={localToast.toasts} dismissToast={localToast.dismissToast} />
      )}
    </div>
  );
}
