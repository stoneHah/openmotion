import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  assetMediaUrl,
  type LibraryAsset,
} from '../../../../shared/asset-library';
import { useI18n } from '../../i18n/I18n';
import {
  getCachedVideoFrame,
  subscribeVideoFrame,
} from '../ui/videoFrameThumbnailLoader';
import {
  createLibraryAttachment,
  detectAssetMention,
  renameLibraryAsset,
  type ActiveAssetMention,
  type ComposerSegment,
  type PendingLibraryAttachment,
} from './agentAttachments';
import {
  MentionPreviewCard,
  type CaretAnchorRect,
} from './AssetMentionComposerTools';

export interface InlineMentionEditorHandle {
  focus: () => void;
  clear: () => void;
  setText: (text: string) => void;
  insertMention: (attachment: PendingLibraryAttachment, replaceActiveMention?: boolean) => void;
  renameAsset: (assetId: string, nextName: string) => void;
  getSegments: () => ComposerSegment[];
  getPlainText: () => string;
  getElement: () => HTMLDivElement | null;
}

interface InlineMentionEditorProps {
  id?: string;
  className?: string;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean;
  onSegmentsChange: (segments: ComposerSegment[]) => void;
  onMentionChange: (mention: ActiveAssetMention | null, anchorRect: CaretAnchorRect | null) => void;
  onMentionKeyDown: (event: KeyboardEvent<HTMLElement>) => boolean;
  onSubmit: () => void;
  onPasteFiles?: (files: File[]) => void;
  onAssetRenamed?: (assetId: string, nextName: string) => void;
}

interface ActiveTextMentionNode {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

interface HoveredCapsuleState {
  readonly mentionId: string;
  readonly attachment: PendingLibraryAttachment;
  readonly rect: DOMRect;
}

function buildMentionChipElement(
  mentionId: string,
  attachment: PendingLibraryAttachment,
  onVideoUnsubscribe: (unsub: () => void) => void,
): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.className = 'om-inline-mention';
  chip.contentEditable = 'false';
  chip.dataset.mentionId = mentionId;
  chip.dataset.assetId = attachment.assetId;
  chip.dataset.versionId = attachment.versionId;
  chip.dataset.kind = attachment.kind;
  chip.dataset.name = attachment.name;
  if (attachment.size !== null) {
    chip.dataset.size = String(attachment.size);
  }

  const thumb = document.createElement('span');
  thumb.className = 'om-inline-mention-thumb';
  thumb.setAttribute('aria-hidden', 'true');

  if (attachment.kind === 'image' && attachment.previewUrl) {
    const img = document.createElement('img');
    img.src = attachment.previewUrl;
    img.alt = '';
    img.draggable = false;
    thumb.appendChild(img);
  } else if (attachment.kind === 'video') {
    const mediaUrl = assetMediaUrl(attachment.assetId, attachment.versionId);
    const cached = getCachedVideoFrame(mediaUrl);
    if (cached) {
      const img = document.createElement('img');
      img.src = cached;
      img.alt = '';
      img.draggable = false;
      thumb.appendChild(img);
    } else {
      thumb.textContent = '▶';
      const unsub = subscribeVideoFrame(mediaUrl, 0, {
        onFrame: (dataUrl) => {
          if (!thumb.isConnected) return;
          thumb.textContent = '';
          const img = document.createElement('img');
          img.src = dataUrl;
          img.alt = '';
          img.draggable = false;
          thumb.appendChild(img);
        },
        onError: () => {},
      });
      onVideoUnsubscribe(unsub);
    }
  } else if (attachment.kind === 'audio') {
    thumb.textContent = '♪';
  } else {
    thumb.textContent = '◫';
  }

  const at = document.createElement('span');
  at.className = 'om-inline-mention-at';
  at.setAttribute('aria-hidden', 'true');
  at.textContent = '@';

  const label = document.createElement('span');
  label.className = 'om-inline-mention-label';
  label.textContent = attachment.name;
  label.title = attachment.name;

  const remove = document.createElement('span');
  remove.className = 'om-inline-mention-remove';
  remove.dataset.mentionRemove = 'true';
  remove.setAttribute('role', 'button');
  remove.setAttribute('tabindex', '-1');
  remove.setAttribute('aria-label', 'Remove');
  remove.textContent = '×';

  chip.append(thumb, at, label, remove);
  return chip;
}

function readDomSegments(
  root: HTMLElement,
  registry: ReadonlyMap<string, PendingLibraryAttachment>,
): ComposerSegment[] {
  const segments: ComposerSegment[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === 'text') {
      segments[segments.length - 1] = { type: 'text', text: prev.text + text };
    } else {
      segments.push({ type: 'text', text });
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      pushText((node as Text).data);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const mentionId = el.dataset.mentionId;
    if (mentionId) {
      const registered = registry.get(mentionId);
      const attachment: PendingLibraryAttachment = registered ?? {
        source: 'library',
        id: `lib-${el.dataset.assetId ?? ''}/${el.dataset.versionId ?? ''}`,
        assetId: el.dataset.assetId ?? '',
        versionId: el.dataset.versionId ?? '',
        name: el.dataset.name ?? '',
        size: el.dataset.size ? Number(el.dataset.size) : null,
        previewUrl:
          el.dataset.kind === 'image' && el.dataset.assetId && el.dataset.versionId
            ? assetMediaUrl(el.dataset.assetId, el.dataset.versionId)
            : null,
        kind: (el.dataset.kind as PendingLibraryAttachment['kind']) || 'file',
        viaMention: true,
      };
      segments.push({ type: 'mention', id: mentionId, attachment });
      return;
    }
    if (el.tagName === 'BR') {
      pushText('\n');
      return;
    }
    const isBlock = el.tagName === 'DIV' || el.tagName === 'P';
    if (isBlock && segments.length > 0) {
      pushText('\n');
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };

  for (const child of Array.from(root.childNodes)) {
    walk(child);
  }

  // Strip a single trailing empty newline browsers insert in empty contenteditable blocks.
  if (segments.length === 1 && segments[0]?.type === 'text' && segments[0].text === '\n') {
    return [];
  }
  return segments;
}

function measureTextOffsetRect(node: Text, offset: number, fallbackEl: HTMLElement): CaretAnchorRect | null {
  if (typeof document === 'undefined') return null;
  try {
    const range = document.createRange();
    const safeStart = Math.max(0, Math.min(offset, node.data.length));
    const safeEnd = Math.min(safeStart + 1, node.data.length);
    range.setStart(node, safeStart);
    range.setEnd(node, safeEnd);
    const rect = range.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.left > 0) {
      return { left: rect.left, top: rect.top, bottom: rect.bottom || rect.top + 20 };
    }
  } catch {
    // fallback below
  }
  const hostRect = fallbackEl.getBoundingClientRect();
  if (hostRect.width === 0 && hostRect.height === 0 && hostRect.top === 0 && hostRect.left === 0) {
    return null;
  }
  return { left: hostRect.left, top: hostRect.top, bottom: hostRect.top + 22 };
}

export function attachmentFromAsset(asset: LibraryAsset, viaMention = true): PendingLibraryAttachment {
  return createLibraryAttachment(asset, asset.currentVersionId, viaMention);
}

export const InlineMentionEditor = forwardRef<InlineMentionEditorHandle, InlineMentionEditorProps>(
  function InlineMentionEditor(
    {
      id,
      className = '',
      placeholder,
      ariaLabel,
      disabled = false,
      onSegmentsChange,
      onMentionChange,
      onMentionKeyDown,
      onSubmit,
      onPasteFiles,
      onAssetRenamed,
    },
    ref,
  ) {
    const { locale } = useI18n();
    const isZh = locale.toLowerCase().startsWith('zh');
    const editorRef = useRef<HTMLDivElement | null>(null);
    const mentionsRegistryRef = useRef(new Map<string, PendingLibraryAttachment>());
    const activeMentionNodeRef = useRef<ActiveTextMentionNode | null>(null);
    const savedRangeRef = useRef<Range | null>(null);
    const composingRef = useRef(false);
    const unsubscribesRef = useRef<(() => void)[]>([]);
    const hoverCloseTimerRef = useRef<number | null>(null);
    const hoverEditingRef = useRef(false);

    const [isEmpty, setIsEmpty] = useState(true);
    const [hoveredCapsule, setHoveredCapsule] = useState<HoveredCapsuleState | null>(null);

    const cancelHoverClose = useCallback(() => {
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
    }, []);

    const scheduleHoverClose = useCallback(() => {
      if (hoverEditingRef.current) return;
      cancelHoverClose();
      hoverCloseTimerRef.current = window.setTimeout(() => {
        if (!hoverEditingRef.current) setHoveredCapsule(null);
      }, 140);
    }, [cancelHoverClose]);

    useEffect(() => {
      return () => {
        cancelHoverClose();
        for (const unsub of unsubscribesRef.current) {
          try {
            unsub();
          } catch {
            // ignore
          }
        }
        unsubscribesRef.current = [];
      };
    }, [cancelHoverClose]);

    const emitChange = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      const segments = readDomSegments(el, mentionsRegistryRef.current);
      const hasAny = segments.some((seg) => seg.type === 'mention' || seg.text.length > 0);
      if (!hasAny && !composingRef.current && el.childNodes.length > 0) {
        // Strip lingering browser <br> or empty text nodes so the caret stays at offset 0.
        el.innerHTML = '';
        if (typeof document !== 'undefined' && document.activeElement === el) {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.setStart(el, 0);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            savedRangeRef.current = range.cloneRange();
          }
        }
      }
      setIsEmpty(!hasAny);
      // Prune registry entries no longer present in DOM.
      const aliveIds = new Set(segments.filter((s) => s.type === 'mention').map((s) => s.id));
      for (const key of Array.from(mentionsRegistryRef.current.keys())) {
        if (!aliveIds.has(key)) mentionsRegistryRef.current.delete(key);
      }
      onSegmentsChange(segments);
    }, [onSegmentsChange]);

    const syncMentionFromSelection = useCallback(() => {
      const el = editorRef.current;
      if (!el || disabled || composingRef.current) {
        activeMentionNodeRef.current = null;
        onMentionChange(null, null);
        return;
      }
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) {
        return;
      }
      const range = selection.getRangeAt(0);
      if (!el.contains(range.startContainer)) {
        return;
      }
      savedRangeRef.current = range.cloneRange();
      if (!range.collapsed || range.startContainer.nodeType !== Node.TEXT_NODE) {
        activeMentionNodeRef.current = null;
        onMentionChange(null, null);
        return;
      }
      const textNode = range.startContainer as Text;
      const detected = detectAssetMention(textNode.data, range.startOffset);
      if (!detected) {
        activeMentionNodeRef.current = null;
        onMentionChange(null, null);
        return;
      }
      activeMentionNodeRef.current = { node: textNode, start: detected.start, end: detected.end };
      const rect = measureTextOffsetRect(textNode, detected.start, el);
      onMentionChange(detected, rect);
    }, [disabled, onMentionChange]);

    const insertMentionInternal = useCallback(
      (attachment: PendingLibraryAttachment, replaceActiveMention = false) => {
        const el = editorRef.current;
        if (!el) return;
        const mentionId = `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        mentionsRegistryRef.current.set(mentionId, attachment);
        const chip = buildMentionChipElement(mentionId, attachment, (unsub) => {
          unsubscribesRef.current.push(unsub);
        });
        const spacer = document.createTextNode(' ');

        const active = replaceActiveMention ? activeMentionNodeRef.current : null;
        let inserted = false;

        if (active && active.node.isConnected && el.contains(active.node)) {
          const textNode = active.node;
          const beforeText = textNode.data.slice(0, active.start);
          const afterText = textNode.data.slice(active.end);
          const parent = textNode.parentNode!;
          const beforeNode = beforeText ? document.createTextNode(beforeText) : null;
          const afterNode = document.createTextNode(afterText.startsWith(' ') ? afterText : ` ${afterText}`);
          if (beforeNode) parent.insertBefore(beforeNode, textNode);
          parent.insertBefore(chip, textNode);
          parent.insertBefore(afterNode, textNode);
          parent.removeChild(textNode);

          const sel = window.getSelection();
          if (sel) {
            const nextRange = document.createRange();
            nextRange.setStart(afterNode, 1);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);
            savedRangeRef.current = nextRange.cloneRange();
          }
          activeMentionNodeRef.current = null;
          inserted = true;
        }

        if (!inserted) {
          const sel = window.getSelection();
          const candidateRange =
            sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer)
              ? sel.getRangeAt(0)
              : savedRangeRef.current && el.contains(savedRangeRef.current.startContainer)
                ? savedRangeRef.current
                : null;

          if (candidateRange) {
            candidateRange.deleteContents();
            candidateRange.insertNode(spacer);
            candidateRange.insertNode(chip);
            const nextRange = document.createRange();
            nextRange.setStart(spacer, spacer.data.length);
            nextRange.collapse(true);
            if (sel) {
              sel.removeAllRanges();
              sel.addRange(nextRange);
            }
            savedRangeRef.current = nextRange.cloneRange();
          } else {
            el.appendChild(chip);
            el.appendChild(spacer);
            const nextRange = document.createRange();
            nextRange.setStart(spacer, spacer.data.length);
            nextRange.collapse(true);
            if (sel) {
              sel.removeAllRanges();
              sel.addRange(nextRange);
            }
            savedRangeRef.current = nextRange.cloneRange();
          }
        }

        onMentionChange(null, null);
        emitChange();
        el.focus();
      },
      [emitChange, onMentionChange],
    );

    const removeMentionElement = useCallback(
      (chip: HTMLElement) => {
        const mentionId = chip.dataset.mentionId;
        if (mentionId) mentionsRegistryRef.current.delete(mentionId);
        if (hoveredCapsule?.mentionId === mentionId) {
          setHoveredCapsule(null);
        }
        chip.remove();
        emitChange();
        editorRef.current?.focus();
      },
      [emitChange, hoveredCapsule],
    );

    const renameAssetInDom = useCallback(
      (assetId: string, nextName: string) => {
        const el = editorRef.current;
        if (!el) return;
        for (const [idKey, entry] of mentionsRegistryRef.current.entries()) {
          if (entry.assetId === assetId) {
            mentionsRegistryRef.current.set(idKey, { ...entry, name: nextName });
          }
        }
        const chips = Array.from(el.querySelectorAll<HTMLElement>('.om-inline-mention')).filter(
          (chip) => chip.dataset.assetId === assetId,
        );
        for (const chip of Array.from(chips)) {
          chip.dataset.name = nextName;
          const label = chip.querySelector<HTMLElement>('.om-inline-mention-label');
          if (label) {
            label.textContent = nextName;
            label.title = nextName;
          }
        }
        setHoveredCapsule((prev) =>
          prev && prev.attachment.assetId === assetId
            ? { ...prev, attachment: { ...prev.attachment, name: nextName } }
            : prev,
        );
        emitChange();
      },
      [emitChange],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => editorRef.current?.focus(),
        clear: () => {
          const el = editorRef.current;
          if (!el) return;
          el.textContent = '';
          mentionsRegistryRef.current.clear();
          activeMentionNodeRef.current = null;
          savedRangeRef.current = null;
          setHoveredCapsule(null);
          onMentionChange(null, null);
          emitChange();
        },
        setText: (text: string) => {
          const el = editorRef.current;
          if (!el) return;
          el.textContent = text;
          mentionsRegistryRef.current.clear();
          activeMentionNodeRef.current = null;
          setHoveredCapsule(null);
          onMentionChange(null, null);
          emitChange();
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
            savedRangeRef.current = range.cloneRange();
          }
        },
        insertMention: (attachment, replaceActiveMention) => {
          insertMentionInternal(attachment, replaceActiveMention);
        },
        renameAsset: (assetId, nextName) => {
          renameAssetInDom(assetId, nextName);
        },
        getSegments: () => {
          if (!editorRef.current) return [];
          return readDomSegments(editorRef.current, mentionsRegistryRef.current);
        },
        getPlainText: () => {
          if (!editorRef.current) return '';
          return readDomSegments(editorRef.current, mentionsRegistryRef.current)
            .map((seg) => (seg.type === 'text' ? seg.text : `@${seg.attachment.name}`))
            .join('')
            .replace(/\u00A0/g, ' ');
        },
        getElement: () => editorRef.current,
      }),
      [emitChange, insertMentionInternal, onMentionChange, renameAssetInDom],
    );

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (onMentionKeyDown(event)) return;

      if (event.key === 'Backspace') {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
          const range = sel.getRangeAt(0);
          let targetChip: HTMLElement | null = null;
          if (range.startContainer.nodeType === Node.TEXT_NODE && range.startOffset === 0) {
            const prev = range.startContainer.previousSibling;
            if (prev instanceof HTMLElement && prev.classList.contains('om-inline-mention')) {
              targetChip = prev;
            }
          } else if (range.startContainer.nodeType === Node.ELEMENT_NODE && range.startOffset > 0) {
            const prev = range.startContainer.childNodes[range.startOffset - 1];
            if (prev instanceof HTMLElement && prev.classList.contains('om-inline-mention')) {
              targetChip = prev;
            }
          }
          if (targetChip) {
            event.preventDefault();
            removeMentionElement(targetChip);
            return;
          }
        }
      }

      if (event.key === 'Enter') {
        if (event.shiftKey) {
          event.preventDefault();
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.getRangeAt(0).startContainer)) {
            const range = sel.getRangeAt(0);
            range.deleteContents();
            const nl = document.createTextNode('\n');
            range.insertNode(nl);
            range.setStartAfter(nl);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            emitChange();
          }
          return;
        }
        event.preventDefault();
        if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
          return;
        }
        onSubmit();
      }
    };

    const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length > 0 && onPasteFiles) {
        event.preventDefault();
        onPasteFiles(files);
        return;
      }
      const plain = event.clipboardData?.getData('text/plain');
      if (plain !== undefined) {
        event.preventDefault();
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.getRangeAt(0).startContainer)) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const textNode = document.createTextNode(plain);
          range.insertNode(textNode);
          range.setStartAfter(textNode);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          emitChange();
          syncMentionFromSelection();
        }
      }
    };

    const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const removeEl = target?.closest<HTMLElement>('[data-mention-remove="true"]');
      if (removeEl) {
        event.preventDefault();
        event.stopPropagation();
        const chip = removeEl.closest<HTMLElement>('.om-inline-mention');
        if (chip) removeMentionElement(chip);
        return;
      }
      syncMentionFromSelection();
    };

    const handleMouseOver = (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const chip = target?.closest<HTMLElement>('.om-inline-mention');
      if (!chip) return;
      const mentionId = chip.dataset.mentionId;
      if (!mentionId) return;
      const attachment = mentionsRegistryRef.current.get(mentionId);
      if (!attachment) return;
      cancelHoverClose();
      setHoveredCapsule({
        mentionId,
        attachment,
        rect: chip.getBoundingClientRect(),
      });
    };

    const handleMouseOut = (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const chip = target?.closest<HTMLElement>('.om-inline-mention');
      if (!chip) return;
      const related = event.relatedTarget as Node | null;
      if (related && chip.contains(related)) return;
      scheduleHoverClose();
    };

    const renderHoverCard = () => {
      if (!hoveredCapsule || typeof document === 'undefined') return null;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const cardWidth = 268;
      const left = Math.max(8, Math.min(hoveredCapsule.rect.left, vw - cardWidth - 8));
      const spaceAbove = hoveredCapsule.rect.top - 8;
      const placeAbove = spaceAbove >= 230;
      const style: CSSProperties = placeAbove
        ? { left, bottom: Math.max(8, vh - hoveredCapsule.rect.top + 8) }
        : { left, top: Math.min(vh - 220, hoveredCapsule.rect.bottom + 8) };

      return createPortal(
        <div
          className="om-mention-preview-portal"
          style={style}
          onMouseEnter={cancelHoverClose}
          onMouseLeave={scheduleHoverClose}
        >
          <MentionPreviewCard
            assetId={hoveredCapsule.attachment.assetId}
            versionId={hoveredCapsule.attachment.versionId}
            name={hoveredCapsule.attachment.name}
            kind={hoveredCapsule.attachment.kind}
            bytes={hoveredCapsule.attachment.size}
            isZh={isZh}
            onEditingChange={(editing) => {
              hoverEditingRef.current = editing;
              if (editing) cancelHoverClose();
            }}
            onRename={async (nextName) => {
              const updated = await renameLibraryAsset(hoveredCapsule.attachment.assetId, nextName);
              const finalName = updated?.name || nextName;
              renameAssetInDom(hoveredCapsule.attachment.assetId, finalName);
              onAssetRenamed?.(hoveredCapsule.attachment.assetId, finalName);
            }}
            onRemove={() => {
              const chip = Array.from(editorRef.current?.querySelectorAll<HTMLElement>('.om-inline-mention') ?? []).find(
                (node) => node.dataset.mentionId === hoveredCapsule.mentionId,
              );
              if (chip) removeMentionElement(chip);
              setHoveredCapsule(null);
            }}
          />
        </div>,
        document.body,
      );
    };

    return (
      <div className="om-inline-editor-wrap">
        <div
          ref={editorRef}
          id={id}
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          contentEditable={!disabled}
          suppressContentEditableWarning
          data-placeholder={placeholder}
          data-empty={isEmpty || undefined}
          data-disabled={disabled || undefined}
          className={`om-inline-editor${className ? ` ${className}` : ''}`}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            emitChange();
            syncMentionFromSelection();
          }}
          onInput={() => {
            emitChange();
            syncMentionFromSelection();
          }}
          onKeyUp={() => {
            syncMentionFromSelection();
          }}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onMouseOver={handleMouseOver}
          onMouseOut={handleMouseOut}
        />
        {renderHoverCard()}
      </div>
    );
  },
);
