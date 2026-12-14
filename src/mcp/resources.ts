import { readFile } from 'node:fs/promises';
import { inlineVideoUri, legacyInlineVideoUri } from '../../shared/inline-video.ts';
import { readWorkflowResource, workflowResources } from '../../shared/workflow.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import type { MemoryService } from '../services/memory-service.ts';

export const TEMPLATE_PRESENTATION_TOOL_NAME = 'openmotion_show_template_recommendations';
export const MEMORY_CONTEXT_RESOURCE_URI = 'openmotion://memory/context';

export interface McpTemplatePresentation {
  readonly uri: string;
  readonly resourceVersion: string;
  readonly tool: {
    name: string;
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: { readOnlyHint: boolean; openWorldHint: boolean };
    _meta: Record<string, unknown>;
  };
  readonly descriptor: { uri: string; name: string; mimeType: string };
  readonly content: {
    uri: string;
    mimeType: string;
    text: string;
    _meta: Record<string, unknown>;
  };
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  title?: string;
  mimeType: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType: string;
  text: string;
  _meta?: Record<string, unknown>;
}

export function listCloudMcpResources(options: {
  templatePresentation?: McpTemplatePresentation | null;
} = {}): McpResourceDescriptor[] {
  const base: McpResourceDescriptor[] = [
    ...workflowResources(),
    {
      uri: MEMORY_CONTEXT_RESOURCE_URI,
      name: 'Agent memory context',
      title: 'Workspace, User & Project Memory',
      mimeType: 'text/markdown',
    },
    {
      uri: inlineVideoUri,
      name: 'Final video playback',
      mimeType: 'text/html;profile=mcp-app',
    },
  ];
  if (options.templatePresentation) {
    base.push(options.templatePresentation.descriptor);
  }
  return base;
}

export async function readCloudMcpResource(
  uri: string,
  options: {
    templatePresentation?: McpTemplatePresentation | null;
    publicOrigin?: string;
    auth?: AuthContext;
    boundProjectId?: string;
    memoryService?: Pick<MemoryService, 'buildCoreMemoryContext'>;
  } = {},
): Promise<McpResourceContent> {
  if (typeof uri !== 'string' || !uri.trim()) {
    throw new CloudError('INVALID_ARGUMENT', 'INVALID_RESOURCE_URI', { status: 400 });
  }

  if (uri === MEMORY_CONTEXT_RESOURCE_URI) {
    if (!options.memoryService || !options.auth) {
      return {
        uri: MEMORY_CONTEXT_RESOURCE_URI,
        mimeType: 'text/markdown',
        text: '# Memory Context\n\nNo saved workspace, personal, or project memories are available yet.',
      };
    }
    const core = await options.memoryService.buildCoreMemoryContext(options.auth, {
      projectId: options.boundProjectId,
    });
    return {
      uri: MEMORY_CONTEXT_RESOURCE_URI,
      mimeType: 'text/markdown',
      text: core.promptBlock
        ? `# Workspace, User & Project Memory\n\n${core.promptBlock}`
        : '# Workspace, User & Project Memory\n\nNo saved workspace, personal, or project memories yet.',
    };
  }

  if (uri === inlineVideoUri || uri === legacyInlineVideoUri) {
    try {
      const html = await readFile(new URL('../../web/inline-video.html', import.meta.url), 'utf8');
      const resourceDomains = ['data:', 'blob:'];
      if (options.publicOrigin) {
        try {
          resourceDomains.push(new URL(options.publicOrigin).origin);
        } catch {
          // Ignore invalid origin hint.
        }
      }
      return {
        uri,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: {
          ui: {
            prefersBorder: true,
            csp: { connectDomains: [], resourceDomains },
          },
          'openai/ui': {
            availableDisplayModes: ['inline'],
            preferredDisplayMode: 'inline',
          },
        },
      };
    } catch {
      throw new CloudError(
        'SERVICE_UNAVAILABLE',
        'INLINE_UI_NOT_BUILT: run npm run build:inline',
        { status: 503 },
      );
    }
  }

  if (uri.startsWith('ui://openmotion/template-recommendations/')) {
    if (!options.templatePresentation || uri !== options.templatePresentation.uri) {
      throw new CloudError('NOT_FOUND', 'Unknown or unnegotiated UI resource', { status: 404 });
    }
    return options.templatePresentation.content;
  }

  try {
    return await readWorkflowResource(uri, '');
  } catch (error) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      error instanceof Error ? error.message : 'INVALID_RESOURCE_URI',
      { status: 400 },
    );
  }
}
