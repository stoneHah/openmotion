// @vitest-environment jsdom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalAgentToolStep } from '../../../../shared/local-agent-chat';
import { AgentActivityPanel } from './AgentActivityPanel';
import { AgentMarkdown } from './AgentMarkdown';
import { describeToolStep, formatToolPayload } from './agentToolFormat';

let mockLocale = 'zh-CN';

vi.mock('../../i18n/I18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: mockLocale,
  }),
}));

describe('agentToolFormat', () => {
  it('formats friendly tool labels and targets for MCP resources and project tools', () => {
    const resourceStep: LocalAgentToolStep = {
      callId: 'c1',
      name: 'read_mcp_resource',
      status: 'done',
      inputPreview: '{"server":"openmotion","uri":"openmotion://workflow/director/actions"}',
      startedAt: 1000,
      finishedAt: 1450,
    };

    const zhDisplay = describeToolStep(resourceStep, 'zh-CN');
    expect(zhDisplay.label).toBe('读取工作流指南');
    expect(zhDisplay.target).toBe('director/actions');
    expect(zhDisplay.duration).toBe('0.5s');

    const enDisplay = describeToolStep(resourceStep, 'en');
    expect(enDisplay.label).toBe('Read guide');
    expect(enDisplay.target).toBe('director/actions');

    const searchStep: LocalAgentToolStep = {
      callId: 'c2',
      name: 'WebSearch',
      status: 'done',
      inputPreview: '{"query":"九号电动车卖点"}',
    };
    expect(describeToolStep(searchStep, 'zh-CN')).toMatchObject({
      icon: 'search-line',
      label: '联网搜索',
      target: '九号电动车卖点',
    });
    expect(describeToolStep(searchStep, 'en')).toMatchObject({
      icon: 'search-line',
      label: 'Search web',
      target: '九号电动车卖点',
    });

    const fetchStep: LocalAgentToolStep = {
      callId: 'c3',
      name: 'WebFetch',
      status: 'done',
      inputPreview: '{"url":"https://ninebot.com/product"}',
    };
    expect(describeToolStep(fetchStep, 'zh-CN')).toMatchObject({
      icon: 'global-line',
      label: '读取网页',
      target: 'https://ninebot.com/product',
    });
  });

  it('unwraps nested MCP content envelopes and cleans truncated previews', () => {
    const wrapped = JSON.stringify({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            server: 'openmotion',
            uri: 'openmotion://workflow/director/craft',
            contents: [
              {
                uri: 'openmotion://workflow/director/craft',
                mimeType: 'application/json',
                text: JSON.stringify({ workflow: 'director', stage: 'craft' }),
              },
            ],
          }),
        },
      ],
    });

    const pretty = formatToolPayload(wrapped);
    expect(pretty).toContain('"workflow": "director"');
    expect(pretty).toContain('"stage": "craft"');
    expect(pretty).not.toContain('\\"workflow\\"');

    const truncated =
      '{"content":[{"type":"text","text":"{\\"projectId\\":\\"8b8a2c6f\\",\\"title\\":\\"Demo\\"...';
    const cleaned = formatToolPayload(truncated);
    expect(cleaned).toContain('"projectId":"8b8a2c6f"');
    expect(cleaned).not.toContain('\\"projectId\\"');
  });
});

describe('AgentMarkdown', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    mockLocale = 'zh-CN';
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
  });

  it('renders headings, bold, lists, inline code, tables, code blocks, and preserves snake_case identifiers', async () => {
    const md = [
      '## 画面分析',
      '',
      '这是一张 **16:9 横幅** 图片，包含 `openmotion_get_project` 与 openmotion_edit_project 标识。',
      '',
      '- **灯光**：数十只红灯笼与暖黄串灯',
      '- [x] 已完成素材导入',
      '',
      '| 字段 | 值 |',
      '| --- | ---: |',
      '| 分辨率 | 1920x1080 |',
      '',
      '```json',
      '{"fps": 30}',
      '```',
      '',
      '安全链接：[文档](https://example.com/docs) 与危险链接：[点我](javascript:alert(1))',
    ].join('\n');

    await act(async () => {
      root = createRoot(host);
      root.render(<AgentMarkdown content={md} />);
    });

    expect(host.querySelector('h2')?.textContent).toBe('画面分析');
    expect(host.querySelectorAll('strong').length).toBe(2);
    expect(host.querySelector('em')).toBeNull(); // snake_case must not become italic
    expect(host.textContent).toContain('openmotion_edit_project');
    expect(host.querySelector('code.om-agent-md-inline-code')?.textContent).toBe('openmotion_get_project');
    expect(host.querySelectorAll('ul li').length).toBe(2);
    expect(host.querySelector('.om-agent-md-task-box[data-checked="true"]')).not.toBeNull();
    expect(host.querySelector('table tbody td:last-child')?.textContent).toBe('1920x1080');
    expect(host.querySelector('pre code')?.textContent).toBe('{"fps": 30}');

    const links = host.querySelectorAll('a');
    expect(links.length).toBe(1);
    expect(links[0].getAttribute('href')).toBe('https://example.com/docs');
    expect(host.textContent).toContain('点我');
  });

  it('handles unclosed fenced code blocks while streaming without losing content', async () => {
    const partial = '正在生成代码：\n\n```ts\nconst duration = 5;';
    await act(async () => {
      root = createRoot(host);
      root.render(<AgentMarkdown content={partial} />);
    });

    expect(host.querySelector('pre code')?.textContent).toBe('const duration = 5;');
  });
});

describe('AgentActivityPanel', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    mockLocale = 'zh-CN';
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
  });

  it('stays expanded while running and collapses into a friendly summary when finished', async () => {
    const steps: LocalAgentToolStep[] = [
      {
        callId: 't1',
        name: 'read_mcp_resource',
        status: 'running',
        inputPreview: '{"server":"openmotion","uri":"openmotion://workflow/director/actions"}',
        startedAt: 1000,
      },
    ];

    await act(async () => {
      root = createRoot(host);
      root.render(
        <AgentActivityPanel
          thinking="先读取导演工作流规范"
          toolSteps={steps}
          isStreaming={true}
          hasAnswerText={false}
        />,
      );
    });

    const outerDetails = host.querySelector<HTMLDetailsElement>('details.om-agent-activity')!;
    expect(outerDetails.open).toBe(true);
    expect(host.querySelector('.om-agent-activity-title')?.textContent).toContain('读取工作流指南');
    expect(host.querySelector('.om-agent-activity-title')?.textContent).toContain('director/actions');

    const completedSteps: LocalAgentToolStep[] = [
      {
        ...steps[0],
        status: 'done',
        summary: '{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}',
        finishedAt: 1600,
      },
    ];

    await act(async () => {
      root!.render(
        <AgentActivityPanel
          thinking="先读取导演工作流规范"
          toolSteps={completedSteps}
          isStreaming={false}
          hasAnswerText={true}
        />,
      );
    });

    expect(outerDetails.open).toBe(false);
    expect(host.querySelector('.om-agent-activity-title')?.textContent).toBe('已思考并执行 1 个步骤');

    // User click expands the activity panel cleanly
    const summary = host.querySelector<HTMLElement>('.om-agent-activity-summary')!;
    await act(async () => {
      summary.click();
    });
    expect(outerDetails.open).toBe(true);
    expect(host.querySelector('.om-agent-step-pre')?.textContent).toContain('"uri": "openmotion://workflow/director/actions"');
  });

  it('keeps outer activity and inner thinking stably expanded across tool gaps and interim answer text while streaming', async () => {
    const runningStep: LocalAgentToolStep = {
      callId: 't1',
      name: 'openmotion_media_use',
      status: 'running',
      inputPreview: '{"action":"inspect"}',
      startedAt: 1000,
    };

    await act(async () => {
      root = createRoot(host);
      root.render(
        <AgentActivityPanel
          thinking="先检查可用媒体模型"
          toolSteps={[runningStep]}
          isStreaming={true}
          hasAnswerText={true}
        />,
      );
    });

    const outerDetails = host.querySelector<HTMLDetailsElement>('details.om-agent-activity')!;
    const thinkingDetails = host.querySelector<HTMLDetailsElement>('details.om-agent-step-thinking')!;
    expect(outerDetails.open).toBe(true);
    expect(thinkingDetails.open).toBe(true);
    expect(outerDetails.dataset.status).toBe('running');

    // Tool finishes while agent continues thinking for the next step — must NOT collapse or flash done
    await act(async () => {
      root!.render(
        <AgentActivityPanel
          thinking="先检查可用媒体模型\n接下来生成汽车首帧锚点图"
          toolSteps={[{ ...runningStep, status: 'done', finishedAt: 1200 }]}
          isStreaming={true}
          hasAnswerText={true}
        />,
      );
    });

    expect(outerDetails.open).toBe(true);
    expect(thinkingDetails.open).toBe(true);
    expect(outerDetails.dataset.status).toBe('running');
    expect(host.querySelector('.om-agent-activity-title')?.textContent).toBe('正在思考…（已完成 1 步）');

    // Turn finishes — collapses once into the completed summary
    await act(async () => {
      root!.render(
        <AgentActivityPanel
          thinking="先检查可用媒体模型\n接下来生成汽车首帧锚点图"
          toolSteps={[{ ...runningStep, status: 'done', finishedAt: 1200 }]}
          isStreaming={false}
          hasAnswerText={true}
        />,
      );
    });

    expect(outerDetails.open).toBe(false);
    expect(thinkingDetails.open).toBe(false);
    expect(outerDetails.dataset.status).toBe('done');
  });
});
