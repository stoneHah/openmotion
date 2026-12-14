import type { LocalAgentToolStep } from '../../../../shared/local-agent-chat';

export interface ToolStepDisplay {
  readonly icon: string;
  readonly label: string;
  readonly target?: string;
  readonly duration?: string;
}

interface ToolMeta {
  readonly icon: string;
  readonly en: string;
  readonly zh: string;
}

const TOOL_CATALOG: Readonly<Record<string, ToolMeta>> = {
  read_mcp_resource: { icon: 'book-open-line', en: 'Read guide', zh: '读取工作流指南' },
  list_mcp_resources: { icon: 'book-open-line', en: 'List resources', zh: '查看可用资源' },
  openmotion_get_project: { icon: 'folder-open-line', en: 'Read project', zh: '读取项目信息' },
  openmotion_edit_project: { icon: 'edit-line', en: 'Edit project', zh: '编辑项目文件' },
  openmotion_list_projects: { icon: 'folder-line', en: 'List projects', zh: '查看项目列表' },
  openmotion_create_project: { icon: 'file-add-line', en: 'Create project', zh: '新建项目' },
  openmotion_manage_project: { icon: 'folder-open-line', en: 'Manage project', zh: '管理项目' },
  openmotion_list_versions: { icon: 'history-line', en: 'List versions', zh: '查看版本历史' },
  openmotion_restore_version: { icon: 'history-line', en: 'Restore version', zh: '恢复历史版本' },
  openmotion_open_preview: { icon: 'play-circle-line', en: 'Open preview', zh: '打开预览' },
  openmotion_export_project: { icon: 'download-2-line', en: 'Export video', zh: '导出视频' },
  openmotion_cancel_export: { icon: 'alert-line', en: 'Cancel export', zh: '取消导出' },
  openmotion_import_assets: { icon: 'upload-2-line', en: 'Import assets', zh: '导入素材' },
  openmotion_media_use: { icon: 'sparkling-line', en: 'Inspect media models', zh: '查询媒体模型' },
  openmotion_assets_use: { icon: 'image-line', en: 'Generate or read media', zh: '生成与管理素材' },
  openmotion_get_skill: { icon: 'book-open-line', en: 'Load skill', zh: '加载技能指南' },
  openmotion_project_archive: { icon: 'download-2-line', en: 'Archive project', zh: '打包项目归档' },
  opendesign_catalog: { icon: 'layout-grid-line', en: 'Browse catalog', zh: '浏览模板库' },
  openmotion_catalog: { icon: 'layout-grid-line', en: 'Browse catalog', zh: '浏览模板库' },
  read: { icon: 'file-text-line', en: 'Read file', zh: '读取文件' },
  read_file: { icon: 'file-text-line', en: 'Read file', zh: '读取文件' },
  viewimage: { icon: 'image-line', en: 'Inspect image', zh: '查看图片' },
  websearch: { icon: 'search-line', en: 'Search web', zh: '联网搜索' },
  web_search: { icon: 'search-line', en: 'Search web', zh: '联网搜索' },
  webfetch: { icon: 'global-line', en: 'Fetch web page', zh: '读取网页' },
  web_fetch: { icon: 'global-line', en: 'Fetch web page', zh: '读取网页' },
  bash: { icon: 'terminal-box-line', en: 'Run command', zh: '运行命令' },
  shell: { icon: 'terminal-box-line', en: 'Run command', zh: '运行命令' },
};

function normalizeLookupName(raw: string): string {
  return raw
    .trim()
    .replace(/^mcp__[^_]+__/i, '')
    .toLowerCase();
}

function humanizeToolName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^mcp__[^_]+__/i, '')
    .replace(/^openmotion_/i, '')
    .replace(/^opendesign_/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!cleaned) return raw;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[' && trimmed[0] !== '"')) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function shortResourceLabel(uri: string): string {
  const withoutScheme = uri
    .replace(/^openmotion:\/\/workflow\//i, '')
    .replace(/^opendesign:\/\/workflow\//i, '')
    .replace(/^openmotion:\/\//i, '')
    .replace(/^opendesign:\/\//i, '');
  return withoutScheme.length > 40 ? `…${withoutScheme.slice(-38)}` : withoutScheme;
}

function shortPathLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length <= 2) return normalized;
  return segments.slice(-2).join('/');
}

function extractTargetFromInput(toolName: string, inputPreview?: string): string | undefined {
  if (!inputPreview) return undefined;
  const parsed = tryParseJson(inputPreview);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.uri === 'string' && obj.uri.trim()) {
      return shortResourceLabel(obj.uri.trim());
    }
    for (const key of ['file_path', 'path', 'compositionPath', 'filename']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        return shortPathLabel(obj[key].trim());
      }
    }
    if (typeof obj.skill === 'string' && obj.skill.trim()) return obj.skill.trim();
    if (typeof obj.name === 'string' && obj.name.trim()) return obj.name.trim();
    if (typeof obj.action === 'string' && obj.action.trim()) {
      const target = typeof obj.model === 'string' && obj.model.trim() ? `${obj.action} · ${obj.model}` : obj.action;
      return target.trim();
    }
    if (typeof obj.query === 'string' && obj.query.trim()) return obj.query.trim();
    if (typeof obj.url === 'string' && obj.url.trim()) {
      const rawUrl = obj.url.trim();
      return rawUrl.length > 48 ? `${rawUrl.slice(0, 47)}…` : rawUrl;
    }
    if (typeof obj.target === 'string' && obj.target.trim()) return obj.target.trim();
    if (typeof obj.command === 'string' && obj.command.trim()) {
      const cmd = obj.command.trim();
      return cmd.length > 36 ? `${cmd.slice(0, 35)}…` : cmd;
    }
    if (Array.isArray(obj.edits) && obj.edits.length > 0) {
      return `${obj.edits.length} edits`;
    }
    if (typeof obj.projectId === 'string' && obj.projectId.trim() && toolName !== 'openmotion_get_project') {
      return obj.projectId.trim().slice(0, 8);
    }
  }

  // Fallback regex for truncated JSON inputPreview
  const uriMatch = inputPreview.match(/"uri"\s*:\s*"([^"]+)"/);
  if (uriMatch?.[1]) return shortResourceLabel(uriMatch[1]);
  const pathMatch = inputPreview.match(/"(?:file_path|path|compositionPath)"\s*:\s*"([^"]+)"/);
  if (pathMatch?.[1]) return shortPathLabel(pathMatch[1]);
  const actionMatch = inputPreview.match(/"action"\s*:\s*"([^"]+)"/);
  if (actionMatch?.[1]) return actionMatch[1];

  return undefined;
}

export function formatStepDuration(startedAt?: number, finishedAt?: number): string | undefined {
  if (typeof startedAt !== 'number' || typeof finishedAt !== 'number') return undefined;
  const elapsedMs = finishedAt - startedAt;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined;
  if (elapsedMs < 60_000) {
    const tenths = Math.max(1, Math.round(elapsedMs / 100));
    return `${(tenths / 10).toFixed(1)}s`;
  }
  const totalSec = Math.round(elapsedMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${mins}m ${rem}s`;
}

export function describeToolStep(step: LocalAgentToolStep, locale: string): ToolStepDisplay {
  const isZh = locale.toLowerCase().startsWith('zh');
  const lookup = normalizeLookupName(step.name);
  const meta = TOOL_CATALOG[lookup];
  const label = meta ? (isZh ? meta.zh : meta.en) : humanizeToolName(step.name);
  const icon = meta?.icon ?? 'plug-line';
  const target = extractTargetFromInput(lookup, step.inputPreview);
  const duration = formatStepDuration(step.startedAt, step.finishedAt);
  return {
    icon,
    label,
    ...(target ? { target } : {}),
    ...(duration ? { duration } : {}),
  };
}

function unwrapMcpPayload(value: unknown, depth = 0): unknown {
  if (depth > 4 || value == null) return value;

  if (typeof value === 'string') {
    const parsed = tryParseJson(value);
    return parsed !== undefined ? unwrapMcpPayload(parsed, depth + 1) : value;
  }

  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;

    // Unwrap MCP tool result envelope: { content: [{ type: 'text', text: '...' }] }
    if (Array.isArray(obj.content) && obj.content.length > 0) {
      const textParts = obj.content
        .map((item) => {
          if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
            return (item as { text: string }).text;
          }
          return null;
        })
        .filter((item): item is string => item !== null);
      if (textParts.length === obj.content.length) {
        const joined = textParts.join('\n');
        const parsed = tryParseJson(joined);
        return parsed !== undefined ? unwrapMcpPayload(parsed, depth + 1) : joined;
      }
    }

    // Unwrap MCP resource envelope: { server, uri, contents: [{ uri, mimeType, text }] }
    if (Array.isArray(obj.contents) && obj.contents.length > 0) {
      const first = obj.contents[0];
      if (first && typeof first === 'object' && typeof (first as { text?: unknown }).text === 'string') {
        const text = (first as { text: string }).text;
        const parsed = tryParseJson(text);
        return parsed !== undefined ? unwrapMcpPayload(parsed, depth + 1) : text;
      }
    }
  }

  return value;
}

function cleanTruncatedEnvelope(raw: string): string {
  // Handle backend-truncated MCP JSON envelopes like:
  // {"content":[{"type":"text","text":"{\"projectId\":\"...
  const contentTextPrefix = raw.match(/^\{"content":\[\{"type":"text","text":"([\s\S]*)$/);
  let text = contentTextPrefix ? contentTextPrefix[1] : raw;

  // Strip nested resource envelope prefix if present
  const nestedTextMatch = text.match(/"text":\\*"([\s\S]*)$/);
  if (contentTextPrefix && nestedTextMatch && text.includes('"contents":')) {
    text = nestedTextMatch[1];
  }

  // Unescape multi-encoded quotes & newlines so truncated previews stay human-readable
  text = text
    .replace(/\\{1,3}n/g, '\n')
    .replace(/\\{1,3}t/g, '  ')
    .replace(/\\{1,3}"/g, '"')
    .replace(/\\\\/g, '\\');

  return text.trim();
}

export function formatToolPayload(raw?: string): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const parsed = tryParseJson(trimmed);
  if (parsed !== undefined) {
    const unwrapped = unwrapMcpPayload(parsed);
    if (typeof unwrapped === 'string') {
      return unwrapped.trim();
    }
    try {
      return JSON.stringify(unwrapped, null, 2);
    } catch {
      return trimmed;
    }
  }
  return cleanTruncatedEnvelope(trimmed);
}
