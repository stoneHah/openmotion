// @vitest-environment jsdom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAssetPreviewStore } from '../../utils/assetPreviewStore';
import { AgentSidebarPanel } from './AgentSidebarPanel';
import { useAgentPanelStore } from './agentPanelStore';
import * as agentAttachments from './agentAttachments';
import * as assetClient from '../../motion/assetClient';
import * as client from './localAgentClient';

vi.mock('../../i18n/I18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      if (!params) return key;
      return key.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''));
    },
    locale: 'en',
  }),
}));

describe('AgentSidebarPanel', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    sessionStorage.clear();
    useAgentPanelStore.setState({
      status: null,
      loadingStatus: false,
      statusError: null,
      provider: 'claude',
      modelByProvider: {},
      mode: 'auto',
      includeContext: true,
      pendingPrompt: null,
      byProject: {},
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
  });

  it('shows disabled bridge guidance when LOCAL_AGENT_BRIDGE_ENABLED=false', async () => {
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: false,
      defaultProvider: 'claude',
      providers: [],
      reason: 'Bridge disabled.',
    });

    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p1" />);
    });

    expect(host.textContent).toContain('Local Agent bridge is off');
    expect(host.textContent).toContain('LOCAL_AGENT_BRIDGE_ENABLED=true npm start');
  });

  it('streams assistant text and MCP tool steps when bridge is enabled', async () => {
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'claude',
      providers: [
        {
          id: 'claude',
          label: 'Claude Code',
          bin: 'claude',
          installed: true,
          version: '2.1.303',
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
          version: '0.153.3',
          defaultModel: 'gpt-6.1-sol',
          models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }],
        },
      ],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: 'p1',
      sessionId: 's1',
      messages: [],
      threads: {},
      activeRun: null,
    });
    const streamSpy = vi
      .spyOn(client, 'streamLocalAgentTurn')
      .mockImplementation(async (_projectId, _req, onEvent) => {
        onEvent({ type: 'run_started', runId: 'r1', sessionId: 's1', provider: 'claude' });
        onEvent({
          type: 'tool_call',
          runId: 'r1',
          callId: 'tc1',
          name: 'openmotion_get_project',
          inputPreview: '{"projectId":"p1"}',
        });
        onEvent({
          type: 'tool_result',
          runId: 'r1',
          callId: 'tc1',
          name: 'openmotion_get_project',
          ok: true,
          summary: 'Loaded project',
        });
        onEvent({ type: 'text_delta', runId: 'r1', delta: 'Updated intro title.' });
        onEvent({
          type: 'run_completed',
          runId: 'r1',
          cliSessionId: 'cli-1',
          messageId: 'm-1',
          text: 'Updated intro title.',
        });
      });

    const onRefreshProject = vi.fn();
    useAgentPanelStore.getState().setModel('claude', 'opus');

    await act(async () => {
      root = createRoot(host);
      root.render(
        <AgentSidebarPanel
          projectId="p1"
          compositionPath="index.html"
          onRefreshProject={onRefreshProject}
        />,
      );
    });

    const selectorTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="Select local Agent and model"]');
    expect(selectorTrigger).not.toBeNull();
    expect(selectorTrigger!.textContent).toContain('Claude Code');
    expect(selectorTrigger!.textContent).toContain('Opus');
    expect(host.querySelector('.om-agent-composer')?.contains(selectorTrigger!)).toBe(true);

    const starterBtn = host.querySelector<HTMLButtonElement>('.om-agent-starter-btn');
    expect(starterBtn).not.toBeNull();

    await act(async () => {
      starterBtn!.click();
    });

    expect(streamSpy).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ provider: 'claude', model: 'opus' }),
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(host.textContent).toContain('openmotion_get_project');
    expect(host.textContent).toContain('Updated intro title.');
    expect(onRefreshProject).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Linked');
  });

  it('auto-sends a queued pending prompt only when mounted for the matching projectId', async () => {
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'claude',
      providers: [
        { id: 'claude', label: 'Claude Code', bin: 'claude', installed: true, models: [] },
      ],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: 'p-new',
      sessionId: 's-new',
      messages: [],
      threads: {},
      activeRun: null,
    });
    const streamSpy = vi
      .spyOn(client, 'streamLocalAgentTurn')
      .mockImplementation(async (_projectId, _req, onEvent) => {
        onEvent({ type: 'run_started', runId: 'r2', sessionId: 's-new', provider: 'claude' });
        onEvent({ type: 'run_completed', runId: 'r2', messageId: 'm2', text: 'Done.' });
      });

    useAgentPanelStore.getState().queuePendingPrompt({
      projectId: 'p-new',
      prompt: 'Build a launch film',
      mode: 'director',
    });

    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p-other" />);
    });
    expect(streamSpy).not.toHaveBeenCalled();

    await act(async () => {
      root!.render(<AgentSidebarPanel projectId="p-new" />);
    });

    expect(streamSpy).toHaveBeenCalledWith(
      'p-new',
      expect.objectContaining({
        provider: 'claude',
        mode: 'director',
        prompt: 'Build a launch film',
      }),
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(useAgentPanelStore.getState().pendingPrompt).toBeNull();
  });

  it('uploads attached files from the composer and appends their project paths to the prompt', async () => {
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'claude',
      providers: [
        { id: 'claude', label: 'Claude Code', bin: 'claude', installed: true, models: [] },
      ],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: 'p1',
      sessionId: 's1',
      messages: [],
      threads: {},
      activeRun: null,
    });
    const uploadSpy = vi
      .spyOn(agentAttachments, 'uploadAttachmentsToProject')
      .mockResolvedValue({ uploadedPaths: ['assets/hero.png'], failedCount: 0 });
    const streamSpy = vi
      .spyOn(client, 'streamLocalAgentTurn')
      .mockImplementation(async (_projectId, _req, onEvent) => {
        onEvent({ type: 'run_started', runId: 'r3', sessionId: 's1', provider: 'claude' });
        onEvent({ type: 'run_completed', runId: 'r3', messageId: 'm3', text: 'Used hero.png.' });
      });

    const onRefreshProject = vi.fn();
    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p1" onRefreshProject={onRefreshProject} />);
    });

    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['png-bytes'], 'hero.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(host.querySelector('.om-agent-attachment-item')?.textContent).toContain('hero.png');

    const sendBtn = host.querySelector<HTMLButtonElement>('.om-agent-send-btn')!;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
    });

    expect(uploadSpy).toHaveBeenCalledWith('p1', [file]);
    expect(onRefreshProject).toHaveBeenCalled();
    expect(streamSpy).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        prompt: expect.stringContaining('- assets/hero.png'),
        attachmentPaths: ['assets/hero.png'],
      }),
      expect.any(Function),
      expect.any(AbortSignal),
    );
  });

  it('renders visual image, video, and audio previews instead of raw attachment paths and opens AssetPreviewOverlay on click', async () => {
    useAssetPreviewStore.getState().clearPreviewAsset();
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'codex',
      providers: [
        { id: 'codex', label: 'Codex CLI', bin: 'codex', installed: true, models: [] },
      ],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: 'p1',
      sessionId: 's1',
      messages: [
        {
          id: 'u-media',
          role: 'user',
          createdAt: '2026-12-07T06:00:00.000Z',
          content:
            '分析这些素材\n\nAttached project files (already uploaded to this project):\n- assets/photo.jpeg\n- assets/clip.mp4\n- assets/bgm.mp3',
        },
      ],
      threads: {},
      activeRun: null,
    });

    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p1" />);
    });

    const bubble = host.querySelector('.om-agent-msg[data-role="user"] .om-agent-bubble')!;
    expect(bubble.textContent).toBe('分析这些素材');
    expect(bubble.textContent).not.toContain('Attached project files');

    const imgCard = host.querySelector<HTMLButtonElement>('.om-agent-msg-media-card[data-kind="image"]')!;
    const videoCard = host.querySelector<HTMLButtonElement>('.om-agent-msg-media-card[data-kind="video"]')!;
    const audioCard = host.querySelector<HTMLButtonElement>('.om-agent-msg-audio-card[data-kind="audio"]')!;
    expect(imgCard.querySelector('img')?.getAttribute('src')).toContain('assets/photo.jpeg');
    expect(videoCard.querySelector('video')?.getAttribute('src')).toContain('assets/clip.mp4');
    expect(audioCard.textContent).toContain('bgm.mp3');

    await act(async () => imgCard.click());
    expect(useAssetPreviewStore.getState().previewAsset).toBe('assets/photo.jpeg');
    expect(useAssetPreviewStore.getState().previewProjectId).toBe('p1');

    await act(async () => videoCard.click());
    expect(useAssetPreviewStore.getState().previewAsset).toBe('assets/clip.mp4');

    await act(async () => audioCard.click());
    expect(useAssetPreviewStore.getState().previewAsset).toBe('assets/bgm.mp3');
  });

  it('collapses completed reasoning and tool calls into a compact timeline and renders assistant Markdown', async () => {
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'codex',
      providers: [
        { id: 'codex', label: 'Codex CLI', bin: 'codex', installed: true, models: [] },
      ],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: 'p1',
      sessionId: 's1',
      messages: [
        {
          id: 'a-md',
          role: 'assistant',
          createdAt: '2026-12-07T06:10:00.000Z',
          thinking: 'Checking **director workflow** before editing.',
          toolSteps: [
            {
              callId: 't1',
              name: 'read_mcp_resource',
              status: 'done',
              inputPreview: '{"server":"openmotion","uri":"openmotion://workflow/director/actions"}',
              summary: '{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}',
              startedAt: 1000,
              finishedAt: 1500,
            },
            {
              callId: 't2',
              name: 'openmotion_get_project',
              status: 'done',
              inputPreview: '{"projectId":"p1"}',
              summary: '{"content":[{"type":"text","text":"{\\"id\\":\\"p1\\"}"}]}',
              startedAt: 1500,
              finishedAt: 2200,
            },
          ],
          content: '**Summary**\n\n- Loaded `index.html`\n- Ready to edit',
        },
      ],
      threads: {},
      activeRun: null,
    });

    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p1" />);
    });

    const activity = host.querySelector<HTMLDetailsElement>('.om-agent-activity')!;
    expect(activity).not.toBeNull();
    expect(activity.open).toBe(false);
    expect(activity.querySelector('.om-agent-activity-title')?.textContent).toContain('2 steps');

    // Expand activity group on user click
    const summary = activity.querySelector<HTMLElement>('.om-agent-activity-summary')!;
    await act(async () => summary.click());
    expect(activity.open).toBe(true);
    expect(activity.textContent).toContain('Read guide');
    expect(activity.textContent).toContain('director/actions');
    expect(activity.textContent).toContain('Read project');
    // Nested tool details stay collapsed by default until expanded
    const toolDetails = Array.from(activity.querySelectorAll<HTMLDetailsElement>('.om-agent-step:not(.om-agent-step-thinking)'));
    expect(toolDetails.length).toBe(2);
    expect(toolDetails.every((el) => !el.open)).toBe(true);

    // Assistant reply is rendered as Markdown
    const assistantBubble = host.querySelector('.om-agent-msg[data-role="assistant"] .om-agent-bubble')!;
    expect(assistantBubble.querySelector('strong')?.textContent).toBe('Summary');
    expect(assistantBubble.querySelectorAll('ul > li').length).toBe(2);
    expect(assistantBubble.querySelector('.om-agent-md-inline-code')?.textContent).toBe('index.html');
  });

  it('inserts inline @ mention capsules inside text, imports zero-copy on send, and renders inline capsules in chat bubbles', async () => {
    const libraryAsset = {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'bg-music.mp3',
      modality: 'audio' as const,
      createdAt: 1,
      updatedAt: 1,
      currentVersionId: '44444444-4444-4444-8444-444444444444',
      versions: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          createdAt: 1,
          source: 'upload' as const,
          filename: 'bg-music.mp3',
          mimeType: 'audio/mpeg',
          bytes: 4096,
          sha256: 'def',
          references: [],
        },
      ],
    };
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'claude',
      providers: [{ id: 'claude', label: 'Claude Code', bin: 'claude', installed: true, models: [] }],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: 'p1',
      sessionId: 's1',
      messages: [],
      threads: {},
      activeRun: null,
    });
    vi.spyOn(assetClient, 'assetRequest').mockResolvedValue({
      assets: [libraryAsset],
      total: 1,
      nextOffset: null,
    });
    const importSpy = vi
      .spyOn(agentAttachments, 'importLibraryAttachmentsToProject')
      .mockResolvedValue({
        importedPaths: ['assets/bg-music.mp3'],
        pathByAssetKey: {
          [`${libraryAsset.id}/${libraryAsset.currentVersionId}`]: 'assets/bg-music.mp3',
        },
        failedCount: 0,
      });
    const streamSpy = vi
      .spyOn(client, 'streamLocalAgentTurn')
      .mockImplementation(async (_projectId, _req, onEvent) => {
        onEvent({ type: 'run_started', runId: 'r4', sessionId: 's1', provider: 'claude' });
        onEvent({ type: 'run_completed', runId: 'r4', messageId: 'm4', text: 'Added bg-music.mp3.' });
      });

    const onRefreshProject = vi.fn();
    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p1" onRefreshProject={onRefreshProject} />);
    });

    const editor = host.querySelector<HTMLDivElement>('.om-agent-textarea')!;
    const textNode = document.createTextNode('Add @');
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
    expect(popover!.textContent).toContain('bg-music.mp3');

    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });

    const inlineChip = editor.querySelector<HTMLElement>('.om-inline-mention');
    expect(inlineChip).not.toBeNull();
    expect(inlineChip!.textContent).toContain('bg-music.mp3');

    const sendBtn = host.querySelector<HTMLButtonElement>('.om-agent-send-btn')!;
    await act(async () => {
      sendBtn.click();
    });

    expect(importSpy).toHaveBeenCalledWith(
      'p1',
      [expect.objectContaining({ assetId: libraryAsset.id, versionId: libraryAsset.currentVersionId })],
    );
    expect(onRefreshProject).toHaveBeenCalled();
    expect(streamSpy).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        prompt: expect.stringContaining('Add [@bg-music.mp3](assets/bg-music.mp3)'),
        attachmentPaths: ['assets/bg-music.mp3'],
      }),
      expect.any(Function),
      expect.any(AbortSignal),
    );

    const inlineBubbleChip = host.querySelector<HTMLButtonElement>('.om-agent-msg[data-role="user"] .om-bubble-inline-asset');
    expect(inlineBubbleChip).not.toBeNull();
    expect(inlineBubbleChip!.textContent).toContain('@bg-music.mp3');
  });

  it('restores in-flight activeRun progress and re-attaches live events after reload', async () => {
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'workbuddy',
      providers: [
        {
          id: 'workbuddy',
          label: 'WorkBuddy',
          bin: 'codebuddy',
          installed: true,
          authorization: 'connected',
          models: [],
        },
      ],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockResolvedValue({
      projectId: 'p1',
      sessionId: 's1',
      messages: [
        { id: 'u1', role: 'user', content: 'Make SU7 promo', createdAt: '2026-12-10T08:00:00.000Z' },
      ],
      threads: {},
      activeRun: {
        runId: 'run-live-1',
        provider: 'workbuddy',
        startedAt: '2026-12-10T08:00:01.000Z',
        text: 'Editing timeline',
        thinking: 'Checking active project',
        toolSteps: [
          { callId: 'c1', name: 'openmotion_get_project', status: 'done', startedAt: 1, finishedAt: 2 },
        ],
      },
    });

    let emitEvent: ((ev: import('../../../../shared/local-agent-chat').AgentStreamEvent) => void) | null = null;
    let resolveAttach!: (status: 'completed' | 'already_finished' | 'unsupported') => void;
    vi.spyOn(client, 'attachDesktopLocalAgentRun').mockImplementation((_params, onEvent) => {
      emitEvent = onEvent;
      return new Promise((resolve) => {
        resolveAttach = resolve;
      });
    });

    const onRefreshProject = vi.fn();
    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p1" onRefreshProject={onRefreshProject} />);
    });

    // Restored snapshot is visible immediately while running
    expect(host.textContent).toContain('Editing timeline');
    expect(host.textContent).toContain('Stop');
    expect(host.querySelector('.om-agent-send-btn')).toBeNull();

    // Live events stream into the re-attached draft and trigger project refresh on completion
    await act(async () => {
      emitEvent?.({ type: 'text_delta', runId: 'run-live-1', delta: ' — v16 saved.' });
      emitEvent?.({
        type: 'run_completed',
        runId: 'run-live-1',
        messageId: 'm-live-1',
        text: 'Editing timeline — v16 saved.',
      });
      resolveAttach('completed');
    });

    expect(host.textContent).toContain('Editing timeline — v16 saved.');
    expect(host.querySelector('.om-agent-send-btn')).not.toBeNull();
    expect(onRefreshProject).toHaveBeenCalledTimes(1);
  });

  it('does not refresh another project when a background turn finishes after switching projects', async () => {
    vi.spyOn(client, 'fetchLocalAgentStatus').mockResolvedValue({
      enabled: true,
      defaultProvider: 'claude',
      providers: [
        { id: 'claude', label: 'Claude Code', bin: 'claude', installed: true, models: [] },
      ],
    });
    vi.spyOn(client, 'fetchLocalAgentHistory').mockImplementation(async (pid) => ({
      projectId: pid,
      sessionId: `sess-${pid}`,
      messages: [],
      threads: {},
      activeRun: null,
    }));

    let emitP1Event: ((ev: import('../../../../shared/local-agent-chat').AgentStreamEvent) => void) | null = null;
    let finishP1Turn!: () => void;
    vi.spyOn(client, 'streamLocalAgentTurn').mockImplementation(async (_pid, _req, onEvent) => {
      emitP1Event = onEvent;
      onEvent({ type: 'run_started', runId: 'run-p1', sessionId: 'sess-p1', provider: 'claude' });
      onEvent({ type: 'tool_call', runId: 'run-p1', callId: 'c1', name: 'openmotion_edit_project' });
      await new Promise<void>((resolve) => {
        finishP1Turn = resolve;
      });
    });

    const refreshP1 = vi.fn();
    const refreshP2 = vi.fn();

    await act(async () => {
      root = createRoot(host);
      root.render(<AgentSidebarPanel projectId="p1" onRefreshProject={refreshP1} />);
    });

    const editor = host.querySelector<HTMLDivElement>('.om-agent-textarea')!;
    await act(async () => {
      editor.textContent = 'Edit project 1';
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.om-agent-send-btn')!.click();
    });

    // Switch to project p2 while p1 is still running
    await act(async () => {
      root!.render(<AgentSidebarPanel projectId="p2" onRefreshProject={refreshP2} />);
    });

    // Complete p1 in the background
    await act(async () => {
      emitP1Event?.({ type: 'tool_result', runId: 'run-p1', callId: 'c1', name: 'openmotion_edit_project', ok: true });
      emitP1Event?.({ type: 'run_completed', runId: 'run-p1', messageId: 'm-p1', text: 'Done p1' });
      finishP1Turn();
    });

    expect(refreshP1).not.toHaveBeenCalled();
    expect(refreshP2).not.toHaveBeenCalled();
  });
});
