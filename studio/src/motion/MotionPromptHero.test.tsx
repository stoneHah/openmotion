// @vitest-environment jsdom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setVideoStudioOnlyOverride } from '../../../shared/product-profile';
import { useAgentPanelStore } from '../components/agent/agentPanelStore';
import * as localAgentClient from '../components/agent/localAgentClient';
import * as assetClient from './assetClient';
import { useDockLayoutStore } from '../components/dock/dockLayoutStore';
import { I18nProvider } from '../i18n/I18n';
import * as studioApiFetchModule from '../utils/studioApiFetch';
import { MotionPromptHero } from './MotionPromptHero';
import { HOME_DRAFT_STORAGE_KEY, restoreHomeDraftIfMissing, saveAuthPendingDraft } from './authRecoveryStore';
import { WorkspaceChromeContext, type WorkspaceChrome } from './WorkspaceChromeContext';

function makeChrome(overrides: {
  guestMode?: boolean;
  startGuestSignIn?: ReturnType<typeof vi.fn>;
  create?: ReturnType<typeof vi.fn>;
  switchingDisabled?: boolean;
} = {}): WorkspaceChrome {
  return {
    workspace: {
      projects: [],
      activeProjectId: null,
      trashedProjects: [],
      sessions: [],
      session: undefined,
      status: { projectId: 'p0', projectTitle: 'Sample', revision: 'r1', exportJob: null },
      authRequired: false,
      catalogLoaded: true,
      busy: false,
      actingRef: { current: false },
      navigationError: null,
      connectionError: '',
      error: '',
      errorSource: 'connection',
      checkingConnection: false,
      retryConnection: vi.fn(),
      open: vi.fn(),
      followActiveProject: vi.fn(),
      create: overrides.create ?? vi.fn().mockResolvedValue(true),
      home: vi.fn(),
      rename: vi.fn(),
      startSession: vi.fn(),
      openSession: vi.fn(),
      createArtifact: vi.fn(),
      renameSession: vi.fn(),
      clearError: vi.fn(),
    },
    switchingDisabled: overrides.switchingDisabled ?? false,
    guestMode: overrides.guestMode ?? false,
    startGuestSignIn: overrides.startGuestSignIn,
    saveState: '',
    openLibrary: vi.fn(),
    openConnections: vi.fn(),
    openModelSettings: vi.fn(),
    openHome: vi.fn(),
    openAssets: vi.fn(),
    assetsOpen: false,
    openSkills: vi.fn(),
    skillsOpen: false,
    toggleSidebar: vi.fn(),
    sidebarOpen: false,
    navigationCollapsed: true,
    registerEditor: vi.fn(),
    beforeViewChange: async () => {},
  } as unknown as WorkspaceChrome;
}

describe('MotionPromptHero', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    sessionStorage.clear();
    localStorage.removeItem(HOME_DRAFT_STORAGE_KEY);
    setVideoStudioOnlyOverride(null);
    useAgentPanelStore.setState({
      status: {
        enabled: true,
        defaultProvider: 'claude',
        providers: [
          {
            id: 'claude',
            label: 'Claude Code',
            bin: 'claude',
            installed: true,
            defaultModel: 'sonnet[1m]',
            models: [
              { id: 'sonnet', label: 'Sonnet' },
              { id: 'opus', label: 'Opus' },
            ],
          },
          {
            id: 'codex',
            label: 'Codex CLI',
            bin: 'codex',
            installed: true,
            defaultModel: 'gpt-6.1-sol',
            models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }],
          },
        ],
      },
      loadingStatus: false,
      statusError: null,
      provider: 'claude',
      modelByProvider: {},
      mode: 'auto',
      includeContext: true,
      pendingPrompt: null,
      columnOpen: false,
      byProject: {},
    });
    useDockLayoutStore.setState({
      controller: null,
      pendingActivation: null,
    });
    vi.spyOn(localAgentClient, 'fetchLocalAgentStatus').mockResolvedValue(
      useAgentPanelStore.getState().status!,
    );
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    sessionStorage.clear();
    localStorage.removeItem(HOME_DRAFT_STORAGE_KEY);
    setVideoStudioOnlyOverride(null);
    vi.restoreAllMocks();
  });

  it('fills the prompt from a suggestion chip, creates a project, queues pending prompt, and activates agent dock', async () => {
    const create = vi.fn(async (_instruction?: string, _requestId?: string, extra?: { title?: string; onCreated?: (id: string) => void | Promise<void> }) => {
      await extra?.onCreated?.('proj-new');
      return true;
    });
    const onOpenEditor = vi.fn();

    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <WorkspaceChromeContext.Provider value={makeChrome({ create })}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={onOpenEditor} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const chip = Array.from(host.querySelectorAll<HTMLButtonElement>('.om-motion-prompt-chip')).find(
      (btn) => btn.textContent?.includes('制作产品发布宣传片'),
    );
    expect(chip).toBeDefined();

    await act(async () => {
      chip!.click();
    });

    const editor = host.querySelector<HTMLDivElement>('.om-motion-composer-textarea')!;
    expect(editor.textContent).toContain('15 秒');

    const submit = host.querySelector<HTMLButtonElement>('.om-motion-prompt-submit')!;
    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toBeUndefined();
    expect(create.mock.calls[0]?.[2]?.title).toContain('15 秒');
    expect(useAgentPanelStore.getState().pendingPrompt).toEqual(
      expect.objectContaining({
        projectId: 'proj-new',
        mode: 'auto',
      }),
    );
    expect(useAgentPanelStore.getState().columnOpen).toBe(true);
  });

  it('hides Open Motion Editor in video-studio-only mode', async () => {
    setVideoStudioOnlyOverride(true);

    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <WorkspaceChromeContext.Provider value={makeChrome()}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button')).map((btn) => btn.textContent?.trim() ?? '');
    expect(buttons.some((label) => label.includes('打开 Motion 编辑器'))).toBe(false);
    expect(buttons.some((label) => label.includes('添加附件'))).toBe(true);
    expect(buttons.some((label) => label.includes('Claude Code'))).toBe(true);
  });

  it('switches Agent and selects a model via cascading dropdown menu', async () => {
    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <WorkspaceChromeContext.Provider value={makeChrome()}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const trigger = host.querySelector<HTMLButtonElement>('.om-motion-agent-trigger')!;
    expect(trigger.textContent).toContain('Claude Code');

    await act(async () => {
      trigger.click();
    });

    const codexSubmenuTrigger = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.includes('Codex CLI'),
    );
    expect(codexSubmenuTrigger).toBeDefined();

    await act(async () => {
      codexSubmenuTrigger!.click();
    });

    const modelOption = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
      (item) => item.textContent?.includes('GPT-6.2-Sol'),
    );
    expect(modelOption).toBeDefined();

    await act(async () => {
      modelOption!.click();
    });

    expect(useAgentPanelStore.getState().provider).toBe('codex');
    expect(useAgentPanelStore.getState().modelByProvider.codex).toBe('gpt-6.2-sol');
    expect(trigger.textContent).toContain('Codex CLI');
    expect(trigger.textContent).toContain('GPT-6.2-Sol');
  });

  it('uploads attached files to the newly created project and includes their paths in the queued Agent prompt', async () => {
    const uploadSpy = vi
      .spyOn(studioApiFetchModule, 'studioApiFetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ files: ['assets/brand-logo.svg'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const create = vi.fn(async (_instruction?: string, _requestId?: string, extra?: { title?: string; onCreated?: (id: string) => void | Promise<void> }) => {
      await extra?.onCreated?.('proj-attach');
      return true;
    });

    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <WorkspaceChromeContext.Provider value={makeChrome({ create })}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const logoFile = new File(['<svg></svg>'], 'brand-logo.svg', { type: 'image/svg+xml' });
    Object.defineProperty(fileInput, 'files', { value: [logoFile], configurable: true });

    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(host.querySelector('.om-motion-attachment-name')?.textContent).toBe('brand-logo.svg');

    const submit = host.querySelector<HTMLButtonElement>('.om-motion-prompt-submit')!;
    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
    });

    expect(uploadSpy).toHaveBeenCalledWith(
      '/api/projects/proj-attach/upload?dir=assets',
      expect.objectContaining({ method: 'POST', body: expect.any(FormData) }),
    );
    expect(useAgentPanelStore.getState().pendingPrompt).toEqual(
      expect.objectContaining({
        projectId: 'proj-attach',
        prompt: expect.stringContaining('assets/brand-logo.svg'),
      }),
    );
  });

  it('does not submit on Enter while IME composition is active (isComposing or keyCode 229)', async () => {
    const create = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <WorkspaceChromeContext.Provider value={makeChrome({ create })}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const chip = host.querySelector<HTMLButtonElement>('.om-motion-prompt-chip')!;
    await act(async () => {
      chip.click();
    });

    const editor = host.querySelector<HTMLDivElement>('.om-motion-composer-textarea')!;

    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(create).not.toHaveBeenCalled();

    const safariImeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(safariImeEvent, 'keyCode', { value: 229 });
    await act(async () => {
      editor.dispatchEvent(safariImeEvent);
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('restores typed text across a login reload without submitting a project', async () => {
    const create = vi.fn();
    const startGuestSignIn = vi.fn();
    const render = () => <I18nProvider initialLocale="en"><WorkspaceChromeContext.Provider value={makeChrome({ guestMode: true, create, startGuestSignIn })}><MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} /></WorkspaceChromeContext.Provider></I18nProvider>;
    await act(async () => { root = createRoot(host); root.render(render()); });
    const editor = host.querySelector<HTMLElement>('[contenteditable="true"]')!;
    await act(async () => {
      editor.textContent = 'A quiet product reveal, with no automatic generation.';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(localStorage.getItem(HOME_DRAFT_STORAGE_KEY)).toBe(editor.textContent);
    const loginDraft = saveAuthPendingDraft({ action: 'generic' });
    await act(async () => root?.unmount());
    await act(async () => { root = createRoot(host); root.render(render()); });
    expect(host.querySelector('[contenteditable="true"]')?.textContent).toBe('A quiet product reveal, with no automatic generation.');
    await act(async () => {
      const restoredEditor = host.querySelector<HTMLElement>('[contenteditable="true"]')!;
      restoredEditor.textContent = '';
      restoredEditor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => root?.unmount());
    restoreHomeDraftIfMissing(loginDraft);
    await act(async () => { root = createRoot(host); root.render(render()); });
    expect(host.querySelector('[contenteditable="true"]')?.textContent).toBe('');
    expect(create).not.toHaveBeenCalled();
    expect(startGuestSignIn).not.toHaveBeenCalled();
  });

  it('routes guest prompt submission to startGuestSignIn with instruction', async () => {
    const startGuestSignIn = vi.fn();

    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="en">
          <WorkspaceChromeContext.Provider value={makeChrome({ guestMode: true, startGuestSignIn })}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const chip = host.querySelector<HTMLButtonElement>('.om-motion-prompt-chip')!;
    await act(async () => {
      chip.click();
    });

    const submit = host.querySelector<HTMLButtonElement>('.om-motion-prompt-submit')!;
    await act(async () => {
      submit.click();
    });

    expect(startGuestSignIn).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'create_project',
        instruction: expect.stringContaining('15-second'),
      }),
    );
  });

  it('inserts an inline @ mention capsule inside text, supports in-place rename, and serializes exact project path for Agent', async () => {
    const libraryAsset = {
      id: '11111111-1111-4111-8111-111111111111',
      name: '029f3c24.png',
      modality: 'image' as const,
      createdAt: 1,
      updatedAt: 1,
      currentVersionId: '22222222-2222-4222-8222-222222222222',
      versions: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          createdAt: 1,
          source: 'upload' as const,
          filename: 'logo.png',
          mimeType: 'image/png',
          bytes: 2048,
          sha256: 'abc',
          references: [],
        },
      ],
    };
    const assetSpy = vi.spyOn(assetClient, 'assetRequest').mockImplementation(async (args) => {
      if (args.action === 'list') {
        return { assets: [libraryAsset], total: 1, nextOffset: null };
      }
      if (args.action === 'rename') {
        return { asset: { ...libraryAsset, name: String(args.name) } };
      }
      if (args.action === 'import_to_project') {
        return {
          projectId: args.projectId,
          status: 'completed',
          items: [
            {
              itemId: `library-${libraryAsset.id}-${libraryAsset.currentVersionId}`,
              assetId: libraryAsset.id,
              versionId: libraryAsset.currentVersionId,
              status: 'imported',
              path: 'assets/logo.png',
            },
          ],
        };
      }
      return {};
    });
    const create = vi.fn(async (_instruction?: string, _requestId?: string, extra?: { title?: string; onCreated?: (id: string) => void | Promise<void> }) => {
      await extra?.onCreated?.('proj-lib');
      return true;
    });

    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <WorkspaceChromeContext.Provider value={makeChrome({ create })}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const editor = host.querySelector<HTMLDivElement>('.om-motion-composer-textarea')!;
    const textNode = document.createTextNode('片头展示 @');
    editor.appendChild(textNode);
    const range = document.createRange();
    range.setStart(textNode, textNode.data.length);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    await act(async () => {
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const popover = document.querySelector('[data-testid="asset-mention-popover"]');
    expect(popover).not.toBeNull();
    const row = popover!.querySelector<HTMLElement>('.om-mention-row')!;
    expect(row.textContent).toContain('029f3c24.png');

    await act(async () => {
      row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const preview = document.querySelector('[data-testid="asset-mention-preview"]');
    expect(preview).not.toBeNull();
    expect(preview!.querySelector('img')?.getAttribute('src')).toContain(libraryAsset.id);

    // In-place rename right inside the @ popover list
    const renameBtn = row.querySelector<HTMLButtonElement>('.om-mention-rename-btn')!;
    await act(async () => {
      renameBtn.click();
    });
    const renameInput = popover!.querySelector<HTMLInputElement>('.om-mention-rename-input')!;
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      inputSetter.call(renameInput, '品牌Logo');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(assetSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'rename',
        assetId: libraryAsset.id,
        name: '品牌Logo',
      }),
    );

    const renamedOption = popover!.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(renamedOption.textContent).toContain('品牌Logo');

    await act(async () => {
      renamedOption.click();
    });

    // Capsule is rendered inline inside the editor text flow
    const inlineChip = editor.querySelector<HTMLElement>('.om-inline-mention');
    expect(inlineChip).not.toBeNull();
    expect(inlineChip!.textContent).toContain('品牌Logo');
    expect(editor.textContent).toContain('片头展示');

    const submit = host.querySelector<HTMLButtonElement>('.om-motion-prompt-submit')!;
    await act(async () => {
      submit.click();
    });

    expect(assetSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'import_to_project',
        projectId: 'proj-lib',
        assetId: libraryAsset.id,
        versionId: libraryAsset.currentVersionId,
      }),
    );
    expect(useAgentPanelStore.getState().pendingPrompt).toEqual(
      expect.objectContaining({
        projectId: 'proj-lib',
        prompt: expect.stringContaining('片头展示 [@品牌Logo](assets/logo.png)'),
        attachmentPaths: ['assets/logo.png'],
      }),
    );
  });

  it('clears lingering <br> and keeps caret at offset 0 after deleting @ mention trigger', async () => {
    vi.spyOn(assetClient, 'assetRequest').mockResolvedValue({
      assets: [],
      total: 0,
      nextOffset: null,
    });

    await act(async () => {
      root = createRoot(host);
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <WorkspaceChromeContext.Provider value={makeChrome()}>
            <MotionPromptHero editorDisabled={false} onOpenEditor={vi.fn()} />
          </WorkspaceChromeContext.Provider>
        </I18nProvider>,
      );
    });

    const editor = host.querySelector<HTMLDivElement>('.om-motion-composer-textarea')!;
    editor.focus();

    await act(async () => {
      editor.textContent = '@';
      const sel = window.getSelection();
      if (sel && editor.firstChild) {
        const range = document.createRange();
        range.setStart(editor.firstChild, 1);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(editor.getAttribute('data-empty')).toBeNull();

    // Simulate Chromium leaving a trailing <br> after deleting the final "@" character.
    await act(async () => {
      editor.innerHTML = '<br>';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(editor.getAttribute('data-empty')).toBe('true');
    expect(editor.childNodes.length).toBe(0);
    const sel = window.getSelection();
    expect(sel?.rangeCount).toBeGreaterThan(0);
    expect(sel?.getRangeAt(0).startContainer).toBe(editor);
    expect(sel?.getRangeAt(0).startOffset).toBe(0);
  });
});
