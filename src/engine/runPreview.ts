import { invoke } from '@tauri-apps/api/core';
import type { WorkflowNode } from '../utils/workflowExecutor';
import { shouldUploadFile } from '../utils/replicateFiles';
import { getProviderAvailability } from './providers/availability';
import { PROVIDER_LABELS } from './providers/resolve';
import { estimateRun } from './runEstimates';
import type { NodeInputItem } from './values';
import type { PreparedRequest, ProviderId } from './types';

export interface RunPreview {
  title: string;
  rows: {
    id: string;
    name: string;
    model?: string;
    provider?: string;
    cached: number;
    generate: number;
    local: number;
    uncertain?: boolean;
    detail?: string;
  }[];
  errors: string[];
  warnings: string[];
  uploads: { path: string; provider: string }[];
  costUsd: number | null;
  durationMs: number | null;
}

export function emptyPreview(title: string): RunPreview {
  return {
    title,
    rows: [],
    errors: [],
    warnings: [],
    uploads: [],
    costUsd: null,
    durationMs: null,
  };
}

function nameOf(node: WorkflowNode) {
  return String(node.data.customTitle || node.data.title || node.id);
}

// The executor makes every cache decision. Collect only display data, never
// expose request bodies, prompts or base64 payloads to the dialog.
export class RunPlanner {
  constructor(private localPath: (url: string) => string) {}
  private rows = new Map<string, RunPreview['rows'][number]>();
  private layers: WorkflowNode[][] = [];
  private estimates: Parameters<typeof estimateRun>[0] = [];
  private files = new Set<string>();
  private sources = new Map<string, string>();
  private uploads = new Map<string, RunPreview['uploads'][number]>();

  private needsTools = false;
  readonly errors = new Set<string>();
  readonly warnings = new Set<string>();

  beginLayer(nodes: WorkflowNode[]) {
    this.layers.push(nodes);
    this.estimates.push([]);
  }

  placeholder(node: WorkflowNode, i = 0) {
    return `https://pending.invalid/result/${encodeURIComponent(node.id)}/${i}`;
  }

  isPending(value: unknown) {
    return typeof value === 'string' && value.includes('https://pending.invalid/result/');
  }

  checkFile(path: string) {
    if (shouldUploadFile(path)) this.files.add(path);
  }

  remember(path: string, value?: string) {
    if (value) this.sources.set(value, path);
  }

  // A retry can use the previous executor's payload without republishing it.
  resumedFiles(node: WorkflowNode, payload?: NodeInputItem) {
    if (!payload) return;
    const paths = payload.localValues ?? [payload.localValue ?? payload.metadata?.localPath];
    const values = payload.portableValues ?? [payload.portableValue];
    paths.forEach((path, i) => {
      const value = values[i];
      if (typeof path === 'string' && shouldUploadFile(path) && typeof value === 'string') {
        this.remember(path, value);
      }
    });
    if (node.type === 'element' && Array.isArray(node.data.images)) {
      const ownImages = node.data.images.filter(Boolean);
      const images = payload.images ?? [];
      ownImages.forEach((path, i) => {
        if (typeof path === 'string' && shouldUploadFile(path)) {
          this.remember(path, images[images.length - ownImages.length + i]?.portableValue);
        }
      });
    }
  }

  private upload(path: string, id: ProviderId) {
    this.uploads.set(JSON.stringify([path, id]), { path, provider: PROVIDER_LABELS[id] });
  }

  replicateUpload = (path: string) => {
    this.upload(path, 'replicate');
    return `https://pending.invalid/upload/${encodeURIComponent(path)}`;
  };

  record(
    node: WorkflowNode,
    {
      cached = 0,
      local = 0,
      requests = [],
      detail,
      modelRequest = requests[0],
      uncertain = false,
    }: {
      cached?: number;
      local?: number;
      requests?: PreparedRequest[];
      detail?: string;
      modelRequest?: PreparedRequest;
      uncertain?: boolean;
    }
  ) {
    const provider = modelRequest && PROVIDER_LABELS[modelRequest.provider];
    for (const request of requests) {
      if (request.mode === 'comfyui') {
        if (this.isPending(request.prompt)) uncertain = true;
        if (request.server) {
          this.warnings.add(
            `ComfyUI will receive the full workflow at ${request.server}. Only run trusted graphs. Other output nodes can also execute.`
          );
        }
        continue;
      }
      const visit = (value: unknown): void => {
        if (typeof value === 'string') {
          if (this.isPending(value)) uncertain = true;
          const saved = this.localPath(value);
          const source = this.sources.get(value);
          if (saved !== value) this.upload(saved, request.provider);
          else if (source) this.upload(source, request.provider);
          if (
            (node.type === 'upscaler' || node.type === 'video') &&
            (value === node.data.imageUrl || value === node.data.videoUrl)
          ) {
            this.checkFile(value);
          }
        } else if (value && typeof value === 'object') Object.values(value).forEach(visit);
      };
      visit(request);
    }
    this.rows.set(node.id, {
      id: node.id,
      name: nameOf(node),
      model: modelRequest?.model ?? node.data.model,
      provider,
      cached,
      generate: requests.length,
      local,
      detail,
      uncertain,
    });
    this.estimates[this.estimates.length - 1].push({
      requests,
      local,
      uncertain,
      lastRunDurationMs: Number(node.data.lastRunDurationMs),
    });
    if (local && node.type !== 'save-media') this.needsTools = true;
    if (!requests.length) return;
    const id = requests[0].provider;
    if (!getProviderAvailability()[id]) {
      const setting =
        id === 'ollama' || id === 'lmstudio' || id === 'comfyui' ? 'server URL' : 'API key';
      this.errors.add(`Add the ${provider} ${setting} in Settings.`);
    }
  }

  error(node: WorkflowNode, error: Error) {
    this.errors.add(`${nameOf(node)} — ${error.message}`);
  }

  async finish(title: string): Promise<RunPreview> {
    if (this.files.size) {
      const paths = [...this.files];
      const flags = await invoke<boolean[]>('media_files_exist', { paths });
      paths.forEach((path, i) => {
        if (!flags[i]) this.errors.add(`Missing file — ${path}`);
      });
    }
    if (this.needsTools) {
      const status = await invoke<{ available: boolean }>('media_tools_status');
      if (!status.available) this.errors.add('Install FFmpeg to run local media tools.');
    }
    return {
      title,
      rows: this.layers.flat().flatMap((node) => this.rows.get(node.id) ?? []),
      uploads: [...this.uploads.values()],
      errors: [...this.errors],
      warnings: [...this.warnings],
      ...(this.errors.size ? { costUsd: null, durationMs: null } : estimateRun(this.estimates)),
    };
  }
}
