/**
 * Workflow Executor
 *
 * Orchestrates a run over the node graph:
 * 1. Orders nodes into dependency layers and runs each layer in parallel
 * 2. Resolves each node's inputs from the outputs of the nodes feeding it
 * 3. Hands generation nodes to the execution engine (src/engine), which
 *    builds the provider request, reuses an existing output when the request
 *    is unchanged, and otherwise runs it on the right provider
 * 4. Reports progress, partial text, results and errors through callbacks
 *
 * Every way of running a node (Run workflow, Run node, pressing Enter in a
 * node, retry) goes through `executeWorkflow`.
 */

import { invoke } from '@tauri-apps/api/core';
import type { Edge, Node } from '@xyflow/react';
import { buildDependencyGraph, topologicalSort, getNodeInputs } from './workflowRunner';
import { HANDLE_TYPES } from '../constants/handleTypes';
import { isCacheValid, shouldUploadFile, uploadFileToReplicate } from './replicateFiles';
import { emit } from './eventBus';
import { getEffectiveChipId } from './chips';
import { getMediaPreview } from '../stores/useMediaPreviewStore';
import { useSettingsStore } from '../stores/useSettingsStore';
import { getReusableValues, getStoredValues } from '../engine/cache';
import { STOPPED_MESSAGE, getErrorMessage, isAbortError, normalizeError } from '../engine/errors';
import { hashRequest } from '../engine/hash';
import {
  getOutputDataType,
  isGenerationNode,
  prepareNodeRequest,
  resolveNodeProvider,
  type GenerationNode,
  type NodeInputItem,
  type NodeInputs,
} from '../engine/prepare';
import { runPreparedRequest } from '../engine/providers';
import { readPendingJobs, settleJob } from '../engine/providers/remoteJob';
import type { GenerationKind, PreparedRequest, RemoteJob, RunHooks } from '../engine/types';
import { RunPlanner, type RunPreview } from '../engine/runPreview';
import { savedMedia } from '../engine/savedMedia';
import {
  publishLocalFiles,
  type ConsumerNeeds,
  type PublishedFile,
  type UploadCache,
} from '../engine/localMedia';
import {
  TOOL_DEFINITIONS,
  buildToolJobs,
  isToolNode,
  numberFilename,
  readAllLocal,
  runToolJob,
  type ToolNodeType,
} from '../engine/tools';
import {
  clampListItems,
  getListLimit,
  expandListInputs,
  getSelectedIndex,
  parseListText,
  type ElementImage,
  type ListSplitMode,
} from '../engine/values';

import { logger } from './logger';

// =============================================================================
// Types
// =============================================================================

export type NodeOutputs = Record<string, unknown>;

type NodeData = Record<string, unknown> & {
  title?: string;
  model?: string;
  url?: string;
  filename?: string;
  destinationFolder?: string;
  mediaType?: string;
  mediaPath?: string;
  replicateUrl?: string | null;
  replicateFileId?: string | null;
  replicateExpiresAt?: string | null;
  uploadedMediaPath?: string | null;
  content?: string;
  chipId?: string;
};

export type WorkflowNode = Node<NodeData> & { type: string };

export type WorkflowEdge = Edge;

type ExecutionContext = Record<string, unknown>;

export type WorkflowProgress = {
  completed: number;
  total: number;
  percentage: number;
};

/** Why a node did not execute in this run. */
export type NodeSkipReason = 'skipped' | 'cached' | 'reused' | 'stopped';

interface PendingBatch {
  id: string;
  keys: string[];
}

export interface NodeCompleteMeta {
  itemTimes?: number[];
  request?: PreparedRequest;
  /** Hash of the provider request that produced the output. */
  requestKey?: string;
  /** For a list: the request hash of each item, in the order of the output values. */
  itemKeys?: string[];
  isList?: boolean;
}

/** How far a node that runs once per list item has come. */
export type NodeItemProgress = { completed: number; total: number };

export type ExecuteWorkflowOptions = {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  context?: ExecutionContext;
  selection?: { nodeId: string; indices: number[]; retry?: boolean };
  findCopies?: (urls: string[]) => Promise<Record<string, string>>;
  batchStore?: {
    load: (id: string, nodeId: string) => Promise<{ key: string; value: string; time: number }[]>;
    save: (
      node: WorkflowNode,
      request: PreparedRequest,
      value: string,
      batchId: string,
      itemKey: string
    ) => Promise<void>;
  };
  onNodeStart?: (node: WorkflowNode) => void;
  onNodeComplete?: (node: WorkflowNode, output: NodeOutputs, meta: NodeCompleteMeta) => void;
  onNodeError?: (node: WorkflowNode, error: Error) => void;
  onNodeSkip?: (node: WorkflowNode, reason: NodeSkipReason) => void;
  /** Text streamed so far for a text node that is still generating. */
  onNodePartial?: (node: WorkflowNode, text: string) => void;
  /** Data the run needs to store on a node (for example a fresh upload URL). */
  onNodeDataPatch?: (node: WorkflowNode, patch: Record<string, unknown>) => void;
  /** Items finished so far, for a node that runs once per list item. */
  onNodeProgress?: (node: WorkflowNode, progress: NodeItemProgress) => void;
  onProgress?: (progress: WorkflowProgress) => void;
  /** Aborting cancels in-flight provider requests and stops the run. */
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  initialNodeOutputs?: Record<string, NodeOutputs>;
  skipNodeIds?: string[];
  continueOnError?: boolean;
  /** Nodes that must generate again even if their request is unchanged. */
  forceNodeIds?: string[];
  /** Reuse a node's stored output when its request is unchanged (default true). */
  reuseOutputs?: boolean;
  /** Also reuse stored outputs that have no recorded request hash. */
  reuseUnkeyedOutputs?: boolean;
  /**
   * If every generation node turned out to be unchanged, run them all again:
   * someone pressing Run on an unchanged workflow wants new results.
   */
  rerunWhenUnchanged?: boolean;
};

export type ExecuteWorkflowResult = {
  success: boolean;
  workflowId: string;
  duration: number;
  nodeOutputs: Record<string, NodeOutputs>;
  completedCount: number;
  skippedNodes: string[];
  /** Generation nodes whose stored output was reused. */
  reusedNodes: string[];
  /** True when the run ended because it was stopped. */
  stopped?: boolean;
  error?: string;
  errors?: unknown[];
};

// =============================================================================
// Helpers
// =============================================================================

/** The source handle each node type publishes its result on. */
function getOutputHandleId(nodeType: string): string {
  return nodeType === 'video' ? 'video-out' : 'out';
}

function isHttpOrDataUrl(value: string): boolean {
  return /^(https?:|data:)/i.test(value);
}

function toInputString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

/**
 * `values` holds either the variants of one request (downstream nodes get the
 * selected one) or, for a list, one result per item.
 */
function buildGenerationOutput(
  node: WorkflowNode,
  values: string[],
  metadata: Record<string, unknown>,
  options: { isList?: boolean; selectedIndex?: number } = {}
): NodeOutputs {
  const kind = node.type as GenerationKind;
  const selected = options.isList ? 0 : (options.selectedIndex ?? 0);
  return {
    [getOutputHandleId(node.type)]: {
      type: getOutputDataType(kind),
      value: values[selected] ?? values[0] ?? '',
      values,
      ...(options.isList ? { isList: true } : {}),
      metadata,
    },
  };
}

// Repeated prompts can yield different shots. Match by occurrence within
// each request hash, so unrelated insertions and reorders still reuse work.
function slotKeys(keys: string[]): string[] {
  const seen = new Map<string, number>();
  return keys.map((key) => {
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    return key + ':' + index;
  });
}

const PICKS_UP_EARLIER = 'Continues a request that was already sent';

const STALE_SELECTION =
  'The list or its inputs changed. Run the workflow to refresh the results before selecting shots.';

/**
 * Items that finished in a list run which then failed on another item. They
 * are kept for the next run of that node, so a retry only pays for what is
 * still missing.
 */
const SALVAGE_TTL_MS = 45 * 60 * 1000;
const salvagedItems = new Map<string, { at: number; values: Map<string, string> }>();

export function clearSalvagedItems(): void {
  salvagedItems.clear();
}

function getSalvagedItems(nodeId: string): Map<string, string> {
  const entry = salvagedItems.get(nodeId);
  if (!entry) return new Map();
  if (Date.now() - entry.at > SALVAGE_TTL_MS) {
    salvagedItems.delete(nodeId);
    return new Map();
  }
  return entry.values;
}

/** How many items of a list are sent to a provider at the same time. */
const LIST_CONCURRENCY = 3;

async function runPool(
  indexes: number[],
  limit: number,
  shouldContinue: () => boolean,
  worker: (index: number) => Promise<void>
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, indexes.length) }, async () => {
    while (next < indexes.length && shouldContinue()) {
      const index = indexes[next++];
      await worker(index);
    }
  });
  await Promise.all(lanes);
}

const firstTextItem = (inputs: NodeInputs): NodeInputItem | undefined => {
  for (const entry of Object.values(inputs)) {
    for (const item of Array.isArray(entry) ? entry : [entry]) {
      if (item && !item.isChip && item.type === 'text') return item;
    }
  }
  return undefined;
};

/** List node: turns text (typed in, or written by a text node) into a list. */
function executeListNode(
  node: WorkflowNode,
  inputs: NodeInputs,
  onNodeDataPatch: (node: WorkflowNode, patch: Record<string, unknown>) => void,
  preview?: RunPlanner
): NodeOutputs {
  const data = node.data;
  const connected = firstTextItem(inputs);
  const mode = (typeof data.mode === 'string' ? data.mode : 'auto') as ListSplitMode;

  let items: string[];
  if (connected?.isList && Array.isArray(connected.values)) {
    items = connected.values.map(toInputString).filter(Boolean);
  } else if (preview?.isPending(connected?.value)) {
    const limit = getListLimit(data.maxItems);
    preview.warnings.add(
      `Generated text may produce up to ${limit} list items. Counts assume the full list.`
    );
    items = Array.from({ length: limit }, (_, i) => preview.placeholder(node, i));
  } else {
    const source = connected ? toInputString(connected.value) : toInputString(data.items);
    items = parseListText(source, mode);
  }
  items = clampListItems(items, data.maxItems);

  if (items.length === 0) {
    throw new Error(
      connected
        ? 'List: the connected text has no items. Use one item per line, or a JSON array.'
        : 'List: add items, one per line, or connect a text node.'
    );
  }

  // The items are shown on the node, so it is clear what the list became.
  if (connected) onNodeDataPatch(node, { resolvedItems: items });

  const template = typeof data.template === 'string' ? data.template.trim() : '';
  const values =
    template && template.includes('{item}')
      ? items.map((item, index) =>
          // One pass, so braces inside an item are left as they were written.
          template.replace(/\{(item|index)\}/g, (_, key: string) =>
            key === 'item' ? item : String(index + 1)
          )
        )
      : items;

  return {
    out: { type: HANDLE_TYPES.TEXT.type, value: values[0], values, isList: true },
  };
}

/** Element node: a named character, product or style with reference images. */
async function executeElementNode(
  node: WorkflowNode,
  inputs: NodeInputs,
  needs: ConsumerNeeds,
  onNodeDataPatch: (node: WorkflowNode, patch: Record<string, unknown>) => void,
  preview?: RunPlanner
): Promise<NodeOutputs> {
  const data = node.data;
  const name = toInputString(data.name).trim();
  const description = toInputString(data.description).trim();
  const images: ElementImage[] = [];

  // Images of the element that were generated or loaded elsewhere on the canvas.
  Object.values(inputs).forEach((entry) => {
    (Array.isArray(entry) ? entry : [entry]).forEach((item) => {
      if (!item || item.isChip || item.type !== 'image') return;
      const values = item.isList && Array.isArray(item.values) ? item.values : [item.value];
      const portables = item.isList ? item.portableValues || [] : [item.portableValue];
      values.forEach((value, index) => {
        const url = toInputString(value);
        if (!url) return;
        const portable = toInputString(portables[index]);
        images.push({ value: url, ...(portable ? { portableValue: portable } : {}) });
      });
    });
  });

  const ownImages = (Array.isArray(data.images) ? data.images : []).filter(
    (image): image is string => typeof image === 'string' && image.trim() !== ''
  );
  if (ownImages.length > 0) {
    const cache = (
      data.uploads && typeof data.uploads === 'object' ? data.uploads : {}
    ) as UploadCache;
    const { files, uploads } = await publishLocalFiles(
      ownImages,
      'image',
      needs,
      cache,
      preview?.replicateUpload
    );
    if (preview) {
      files.forEach((file) => {
        if (file.localValue) {
          preview.checkFile(file.localValue);
          preview.remember(file.localValue, file.portableValue);
        }
      });
    }
    if (uploads) onNodeDataPatch(node, { uploads });
    files.forEach((file) => {
      if (!file.value) return;
      images.push({
        value: file.value,
        ...(file.portableValue ? { portableValue: file.portableValue } : {}),
      });
    });
  }

  if (!name && !description && images.length === 0) {
    throw new Error('Element: add a name, a description or a reference image.');
  }

  return {
    out: { type: 'element', value: description || name, name, description, images },
  };
}

/**
 * Media node: publish the file in a form the consuming provider can read.
 * Replicate reads its own file URLs; every other provider needs an http or
 * data URL.
 */
async function executeMediaNode(
  node: WorkflowNode,
  onNodeDataPatch: (node: WorkflowNode, patch: Record<string, unknown>) => void,
  needs: ConsumerNeeds,
  preview?: RunPlanner
): Promise<NodeOutputs> {
  const data = node.data;
  const mediaType = data.mediaType || 'image';
  const mediaPath = data.mediaPath || '';
  const isLocalFile = shouldUploadFile(mediaPath);
  // An upload only stands in for a local file; a URL is used as it is.
  let replicateUrl = isLocalFile ? data.replicateUrl || null : null;

  if (isLocalFile) {
    preview?.checkFile(mediaPath);
    const cacheValid = await isCacheValid(
      {
        replicateUrl,
        replicateExpiresAt: data.replicateExpiresAt || null,
        uploadedMediaPath: data.uploadedMediaPath || null,
      },
      mediaPath,
      false
    );

    if (!cacheValid) {
      replicateUrl = null;
      if (needs.replicate && useSettingsStore.getState().replicateApiKey) {
        if (preview) replicateUrl = preview.replicateUpload(mediaPath);
        else {
          try {
            const upload = await uploadFileToReplicate(
              mediaPath,
              mediaType as 'image' | 'video' | 'audio'
            );
            replicateUrl = upload.url;
            onNodeDataPatch(node, {
              replicateFileId: upload.id,
              replicateUrl: upload.url,
              replicateExpiresAt: upload.expiresAt,
              uploadedMediaPath: mediaPath,
            });
          } catch (error) {
            logger.warn(`[Executor] Could not upload media for node ${node.id}:`, error);
          }
        }
      }
    }
  }

  let portableValue: string | undefined;
  if (isHttpOrDataUrl(mediaPath)) {
    portableValue = mediaPath;
  } else if (getMediaPreview(node.id)) {
    portableValue = getMediaPreview(node.id) as string;
  } else if (mediaPath && ((!preview && !replicateUrl) || needs.portable)) {
    try {
      portableValue = await invoke<string>('read_file_as_base64', { filePath: mediaPath });
    } catch (error) {
      logger.warn(`[Executor] Could not read media file for node ${node.id}:`, error);
    }
  }

  if (isLocalFile) preview?.remember(mediaPath, portableValue);
  const handleTypeKey = mediaType.toUpperCase() as keyof typeof HANDLE_TYPES;
  const handleType = HANDLE_TYPES[handleTypeKey]?.type || HANDLE_TYPES.IMAGE.type;

  return {
    out: {
      type: handleType,
      value: replicateUrl || mediaPath,
      ...(portableValue ? { portableValue } : {}),
      metadata: {
        isReplicateUrl: !!replicateUrl,
        localPath: mediaPath,
      },
    },
  };
}

async function executeSaveMediaNode(
  node: WorkflowNode,
  inputs: NodeInputs,
  localPath: (url: string) => string,
  preview?: RunPlanner
): Promise<NodeOutputs> {
  let sources: string[] = [];

  for (const inputData of Object.values(inputs)) {
    const item = (Array.isArray(inputData) ? inputData[0] : inputData) as NodeInputItem | undefined;
    if (item?.value) {
      // A list is saved whole; a file on this machine is copied rather than downloaded.
      sources = readAllLocal(item).map(localPath);
      break;
    }
  }

  if (sources.length === 0 && node.data.url && node.data.url.trim()) {
    sources = [node.data.url.trim()];
  }
  if (sources.length === 0) {
    throw new Error('No file URL to save. Connect a media output or enter a URL.');
  }

  if (preview) {
    sources.forEach((source) => preview.checkFile(source));
    preview.record(node, {
      local: sources.length,
      uncertain: sources.some((source) => preview.isPending(source)),
    });
    return { 'success-out': { type: 'text', value: preview.placeholder(node) } };
  }

  const filename = node.data.filename ? node.data.filename.trim() : null;
  const destinationFolder = node.data.destinationFolder ? node.data.destinationFolder.trim() : null;

  try {
    const savedPaths: string[] = [];
    for (const [index, source] of sources.entries()) {
      savedPaths.push(
        await invoke<string>('download_and_save_file', {
          url: source.trim(),
          filename: filename && sources.length > 1 ? numberFilename(filename, index) : filename,
          destinationFolder,
        })
      );
    }

    return {
      'success-out': {
        type: HANDLE_TYPES.TEXT.type,
        value: savedPaths[0],
        ...(savedPaths.length > 1 ? { values: savedPaths } : {}),
        success: true,
        timestamp: new Date().toISOString(),
      },
    };
  } catch (error) {
    logger.error(`[Executor] Error saving file:`, error);
    throw new Error(`Failed to save file: ${getErrorMessage(error)}`);
  }
}

/** Nodes that do not call a provider. */
async function executePassiveNode(
  node: WorkflowNode,
  inputs: NodeInputs,
  onNodeDataPatch: (node: WorkflowNode, patch: Record<string, unknown>) => void,
  consumerNeeds: (node: WorkflowNode) => ConsumerNeeds,
  localPath: (url: string) => string,
  isConsumed: (node: WorkflowNode) => boolean,
  preview?: RunPlanner
): Promise<NodeOutputs> {
  const data = node.data || {};

  switch (node.type) {
    case 'media':
      // Better to stop here than to let the next node run without its file.
      if (!toInputString(data.mediaPath).trim() && isConsumed(node)) {
        throw new Error('Media: choose a file. The nodes connected to it need one.');
      }
      if (preview && !isConsumed(node)) return {};
      return executeMediaNode(node, onNodeDataPatch, consumerNeeds(node), preview);

    case 'save-media':
      return executeSaveMediaNode(node, inputs, localPath, preview);

    case 'list':
      return executeListNode(node, inputs, onNodeDataPatch, preview);

    case 'element':
      return executeElementNode(node, inputs, consumerNeeds(node), onNodeDataPatch, preview);

    case 'display-text':
    case 'markdown':
      // These nodes only receive input.
      return { received: true };

    case 'chip':
      // Chips publish their content with the id used for __CHIP__ placeholders.
      return {
        out: {
          type: HANDLE_TYPES.TEXT.type,
          value: data.content || '',
          chipId: getEffectiveChipId(node.id, data.chipId),
          isChip: true,
        },
      };

    default:
      logger.warn(`[Executor] Unknown node type: ${node.type}`);
      return { passthrough: true };
  }
}

/** A list of texts reads as one numbered text in a display node. */
function describeListForDisplay(payload: NodeInputItem): NodeInputItem {
  if (!payload.isList || payload.type !== 'text' || !Array.isArray(payload.values)) return payload;
  return {
    ...payload,
    value: payload.values
      .map((value, index) => `${index + 1}. ${toInputString(value)}`)
      .join('\n\n'),
  };
}

/**
 * Tell downstream nodes about a new output so they can update live.
 */
function dispatchNodeOutput(nodeId: string, outputs: NodeOutputs, edges: WorkflowEdge[]): void {
  const isPayload = (value: unknown): boolean =>
    !!value && typeof value === 'object' && 'value' in (value as object);
  const payloads = Object.values(outputs).filter(isPayload);

  edges.forEach((edge) => {
    if (edge.source !== nodeId) return;

    // Same lookup as getNodeInputs: the edge's handle, or the node's only
    // output when an older workflow names the handle differently.
    const named = outputs[edge.sourceHandle || 'default'] ?? outputs.default;
    const payload = isPayload(named) ? named : payloads.length === 1 ? payloads[0] : undefined;
    if (payload === undefined) return;
    const content = describeListForDisplay(payload as NodeInputItem);

    emit('nodeContentChanged', {
      sourceId: nodeId,
      targetId: edge.target,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
      content,
    });
  });
}

/** The given nodes and every node that depends on one of them. */
function collectDependentNodeIds(
  roots: WorkflowNode[],
  graph: Record<string, { targetId: string }[]>
): Set<string> {
  const collected = new Set<string>();
  const queue = roots.map((node) => node.id);

  while (queue.length > 0) {
    const nodeId = queue.pop() as string;
    if (collected.has(nodeId)) continue;
    collected.add(nodeId);
    (graph[nodeId] || []).forEach((dependent) => queue.push(dependent.targetId));
  }

  return collected;
}

/** Nodes that write outside the app, and every node that depends on one. */
function collectDeferredNodeIds(
  nodes: WorkflowNode[],
  graph: Record<string, { targetId: string }[]>
): Set<string> {
  return collectDependentNodeIds(
    nodes.filter((node) => node.type === 'save-media'),
    graph
  );
}

/** Nodes whose result is made by a model or a tool, and stored for reuse. */
function producesResults(node: WorkflowNode): boolean {
  return isGenerationNode(node) || isToolNode(node);
}

function buildToolOutput(
  type: 'image' | 'video',
  files: PublishedFile[],
  isList: boolean
): NodeOutputs {
  const first = files[0];
  const hasPortable = files.some((file) => file.portableValue);
  return {
    out: {
      type,
      value: first?.value ?? '',
      ...(first?.portableValue ? { portableValue: first.portableValue } : {}),
      ...(first?.localValue ? { localValue: first.localValue } : {}),
      ...(isList
        ? {
            isList: true,
            values: files.map((file) => file.value),
            localValues: files.map((file) => file.localValue ?? file.value),
            ...(hasPortable
              ? { portableValues: files.map((file) => file.portableValue ?? file.value) }
              : {}),
          }
        : {}),
      metadata: { localPath: first?.localValue ?? first?.value ?? '' },
    },
  };
}

/** True when every stored tool output is still on disk. */
async function filesExist(paths: string[]): Promise<boolean> {
  try {
    const found = await invoke<boolean[]>('media_files_exist', { paths });
    return Array.isArray(found) && found.length === paths.length && found.every(Boolean);
  } catch (error) {
    logger.warn('[Executor] Could not check stored tool outputs:', error);
    return false;
  }
}

type NodeRunResult =
  | { nodeId: string; success: true }
  | { nodeId: string; success: false; error: Error }
  | { nodeId: string; skipped: true; cached?: boolean; stopped?: boolean };

// =============================================================================
// Execute
// =============================================================================

export type PreviewOptions = Pick<
  ExecuteWorkflowOptions,
  | 'nodes'
  | 'edges'
  | 'selection'
  | 'findCopies'
  | 'signal'
  | 'initialNodeOutputs'
  | 'skipNodeIds'
  | 'forceNodeIds'
  | 'reuseOutputs'
  | 'reuseUnkeyedOutputs'
> & { loadBatch?: NonNullable<ExecuteWorkflowOptions['batchStore']>['load'] };

export async function previewWorkflow(
  options: PreviewOptions,
  title = 'Run preview'
): Promise<RunPreview> {
  const media = savedMedia(options.findCopies);
  const preview = new RunPlanner(media.localPath);
  const result = await traverseWorkflow(
    {
      nodes: options.nodes,
      edges: options.edges,
      selection: options.selection,
      signal: options.signal,
      initialNodeOutputs: options.initialNodeOutputs,
      skipNodeIds: options.skipNodeIds,
      forceNodeIds: options.forceNodeIds,
      reuseOutputs: options.reuseOutputs,
      reuseUnkeyedOutputs: options.reuseUnkeyedOutputs,
      batchStore: options.loadBatch
        ? {
            load: options.loadBatch,
            save: async () => {
              throw new Error('Cannot save during preview.');
            },
          }
        : undefined,
      continueOnError: true,
    },
    media,
    preview
  );
  if (result.error && !preview.errors.size) preview.errors.add(result.error);
  return preview.finish(title);
}

export function executeWorkflow(options: ExecuteWorkflowOptions): Promise<ExecuteWorkflowResult> {
  return traverseWorkflow(options, savedMedia(options.findCopies));
}

async function traverseWorkflow(
  options: ExecuteWorkflowOptions,
  media: ReturnType<typeof savedMedia>,
  preview?: RunPlanner
): Promise<ExecuteWorkflowResult> {
  const {
    nodes,
    edges,
    onNodeStart = () => {},
    onNodeComplete = () => {},
    onNodeError = () => {},
    onNodeSkip = () => {},
    onNodePartial,
    onNodeDataPatch = () => {},
    onNodeProgress = () => {},
    onProgress = () => {},
    signal,
    shouldStop = () => false,
    initialNodeOutputs = {},
    skipNodeIds = [],
    continueOnError = false,
    forceNodeIds = [],
    reuseOutputs = true,
    reuseUnkeyedOutputs = false,
    rerunWhenUnchanged = false,
  } = options;

  const { selection, batchStore } = options;
  const onMissingSchema = preview
    ? (model: string) => {
        preview.warnings.add(`Could not verify every input for ${model}. Using default fields.`);
      }
    : undefined;
  const startTime = Date.now();
  const workflowId = `workflow-${startTime}`;
  const nodeOutputs: Record<string, NodeOutputs> = { ...(initialNodeOutputs || {}) };
  const nodeIdSet = new Set(nodes.map((node) => node.id));
  const skipNodeIdSet = new Set(skipNodeIds || []);
  const forceNodeIdSet = new Set(forceNodeIds || []);
  let completedCount = Object.keys(nodeOutputs).filter((nodeId) => nodeIdSet.has(nodeId)).length;
  const errors: Error[] = [];
  const skippedNodes: string[] = [];
  const reusedNodes: string[] = [];
  let executedGenerationCount = 0;

  const isStopped = (): boolean => !!signal?.aborted || shouldStop();

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  /**
   * Which providers read a node's output: Replicate reads its own file URLs,
   * every other provider needs an http or data URL. An element passes its
   * images on, so its consumers count too.
   */
  const consumerNeeds = (node: WorkflowNode, seen = new Set<string>()): ConsumerNeeds => {
    const needs: ConsumerNeeds = { replicate: false, portable: false };
    if (seen.has(node.id)) return needs;
    seen.add(node.id);
    edges.forEach((edge) => {
      if (edge.source !== node.id) return;
      const target = nodeById.get(edge.target);
      if (!target) return;
      if (isGenerationNode(target)) {
        const { provider } = resolveNodeProvider(target as unknown as GenerationNode);
        if (provider === 'replicate') needs.replicate = true;
        else needs.portable = true;
      } else if (target.type === 'element') {
        const nested = consumerNeeds(target, seen);
        needs.replicate = needs.replicate || nested.replicate;
        needs.portable = needs.portable || nested.portable;
      }
    });
    return needs;
  };

  const reportProgress = (): void => {
    onProgress({
      completed: completedCount,
      total: nodes.length,
      percentage: nodes.length ? Math.round((completedCount / nodes.length) * 100) : 100,
    });
  };

  if (completedCount > 0) reportProgress();

  /**
   * Keeps a node's submitted requests on the node until they are over. When the
   * app closes or loses its connection in between, the next run of the same
   * request waits for that one instead of paying for another.
   */
  const trackJobs = (
    node: WorkflowNode
  ): ((slot: string) => Pick<RunHooks, 'resume' | 'onJob'>) => {
    // Items of a list run side by side, so they share one record.
    let jobs = readPendingJobs(node.data.pendingJobs);
    return (slot) => {
      let current: RemoteJob | undefined = jobs[slot];
      return {
        resume: current,
        onJob: (job) => {
          if (!job && current) settleJob(current);
          current = job ?? undefined;
          const { [slot]: _previous, ...others } = jobs;
          jobs = job ? { ...others, [slot]: job } : others;
          onNodeDataPatch(node, {
            pendingJobs: Object.keys(jobs).length > 0 ? jobs : undefined,
          });
        },
      };
    };
  };

  type RunnableResult = { output: NodeOutputs; meta: NodeCompleteMeta; reused: boolean };

  const runGenerationSingle = async (
    node: WorkflowNode,
    inputs: NodeInputs
  ): Promise<RunnableResult> => {
    const forced = forceNodeIdSet.has(node.id);
    const mayReuse = reuseOutputs && !forced && getStoredValues(node.data).length > 0;

    // A node that will certainly generate shows as running straight away; one
    // that may be reused is only marked once we know it has to run.
    if (!mayReuse) onNodeStart(node);

    const prepared = await prepareNodeRequest(
      node as unknown as GenerationNode,
      inputs,
      onMissingSchema
    );
    const requestKey = hashRequest(prepared);
    const metadata = {
      model: node.data.model || prepared.model,
      provider: prepared.provider,
    };

    if (mayReuse) {
      const reusable = getReusableValues(node.data, requestKey, {
        allowUnkeyed: reuseUnkeyedOutputs && prepared.mode !== 'comfyui',
        checkExpiry: false,
      });
      const selectedIndex = getSelectedIndex(node.data, reusable?.length ?? 0);
      const missing =
        reusable &&
        (await media.missing(
          prepared.outputType,
          [reusable[selectedIndex]],
          [node.data.lastRunAt],
          prepared.mode === 'comfyui'
        ));
      if (missing?.size) {
        preview?.warnings.add(
          prepared.mode === 'comfyui'
            ? 'A missing ComfyUI image will be regenerated.'
            : 'An expired result has no saved copy and will be regenerated.'
        );
      }
      if (reusable && !missing.size) {
        preview?.record(node, { cached: 1, modelRequest: prepared });
        return {
          // Downstream nodes get the result the user picked.
          output: buildGenerationOutput(
            node,
            reusable,
            { ...metadata, reused: true },
            { selectedIndex }
          ),
          meta: { requestKey },
          reused: true,
        };
      }
      onNodeStart(node);
    }

    if (selection) throw new Error(STALE_SELECTION);
    const slot = slotKeys([requestKey])[0];
    if (preview) {
      preview.record(node, {
        requests: [prepared],
        detail: readPendingJobs(node.data.pendingJobs)[slot] ? PICKS_UP_EARLIER : undefined,
      });
      return {
        output: buildGenerationOutput(node, [preview.placeholder(node)], metadata),
        meta: {},
        reused: false,
      };
    }
    const result = await runPreparedRequest(await media.resolve(prepared), {
      signal,
      ...trackJobs(node)(slot),
      onPartialText:
        onNodePartial && prepared.outputType === 'text'
          ? (text: string) => onNodePartial(node, text)
          : undefined,
    });

    return {
      output: buildGenerationOutput(node, result.values, {
        ...metadata,
        ...(result.id ? { predictionId: result.id } : {}),
      }),
      meta: batchStore ? { requestKey, request: prepared } : { requestKey },
      reused: false,
    };
  };

  /** A list is connected: the node runs once per item and publishes a list. */
  const runGenerationList = async (
    node: WorkflowNode,
    itemInputs: NodeInputs[]
  ): Promise<RunnableResult> => {
    const selected = selection?.nodeId === node.id ? selection.indices : undefined;
    const total = itemInputs.length;
    const pending = node.data.pendingBatch as PendingBatch | undefined;
    const previous =
      reuseOutputs && batchStore && typeof pending?.id === 'string' && Array.isArray(pending.keys)
        ? pending
        : undefined;
    const forced = forceNodeIdSet.has(node.id) && !selected && !previous;
    const storedValues = getStoredValues(node.data);
    const storedKeys = node.data.outputItemKeys;
    const stored = new Map<string, { value: string; time: number }>();
    if (
      reuseOutputs &&
      !forced &&
      node.data.outputIsList &&
      Array.isArray(storedKeys) &&
      storedKeys.length === storedValues.length
    ) {
      const times = node.data.outputTimes;
      slotKeys(storedKeys).forEach((key, i) => {
        stored.set(key, {
          value: storedValues[i],
          time: Number(Array.isArray(times) ? times[i] : node.data.lastRunAt) || 0,
        });
      });
    }
    const mayReuse = stored.size > 0;
    if (!mayReuse) onNodeStart(node);

    // The first item fetches the model's schema; the others then find it cached.
    const generationNode = node as unknown as GenerationNode;
    const firstRequest = await prepareNodeRequest(generationNode, itemInputs[0], onMissingSchema);
    const prepared = [
      firstRequest,
      ...(await Promise.all(
        itemInputs
          .slice(1)
          .map((inputs) => prepareNodeRequest(generationNode, inputs, onMissingSchema))
      )),
    ];
    const itemKeys = prepared.map((request) => hashRequest(request));
    const requestKey = hashRequest({ list: itemKeys });
    const metadata = {
      model: node.data.model || firstRequest.model,
      provider: firstRequest.provider,
    };

    const slots = slotKeys(itemKeys);
    if (
      selected &&
      (!selected.length ||
        selected.some((i) => !Number.isInteger(i) || i < 0 || i >= total) ||
        !Array.isArray(storedKeys) ||
        storedKeys.length !== total ||
        itemKeys.some((key, i) => key !== storedKeys[i]))
    ) {
      throw new Error(STALE_SELECTION);
    }

    // A failed forced run may still have the old results on the canvas.
    // Only the slots it intended to replace should be missing on retry.
    if (previous && batchStore) {
      previous.keys.forEach((key) => stored.delete(key));
      for (const item of await batchStore.load(previous.id, node.id)) stored.set(item.key, item);
    }
    const batchId = batchStore ? (previous?.id ?? crypto.randomUUID()) : node.id;
    const salvaged = reuseOutputs ? getSalvagedItems(batchId) : new Map<string, string>();
    const regenerate = selection?.retry && previous ? undefined : selected;
    const results = slots.map((key, i) =>
      regenerate?.includes(i) ? undefined : (stored.get(key)?.value ?? salvaged.get(key))
    );
    const times = slots.map((key) => stored.get(key)?.time ?? Date.now());
    const unavailable = await media.missing(
      firstRequest.outputType,
      results.map((value) => value ?? ''),
      times,
      firstRequest.mode === 'comfyui'
    );
    const missing = results.flatMap((value, index) =>
      !value || unavailable.has(value) ? [index] : []
    );
    if (selection && missing.some((i) => !selected?.includes(i))) {
      throw new Error(
        'Some unselected results are missing or have changed. Run the workflow to refresh them first.'
      );
    }
    const reusedEverything =
      missing.length === 0 && !previous && slots.every((key) => stored.has(key));

    if (preview) {
      if (unavailable.size) {
        preview.warnings.add(
          firstRequest.mode === 'comfyui'
            ? 'Missing ComfyUI images will be regenerated.'
            : 'Expired results without saved copies will be regenerated.'
        );
      }
      const earlier = readPendingJobs(node.data.pendingJobs);
      const details = [
        missing.length && missing.length < total
          ? 'Generate items ' + missing.map((i) => i + 1).join(', ')
          : '',
        missing.some((i) => earlier[slots[i]]) ? PICKS_UP_EARLIER : '',
      ].filter(Boolean);
      preview.record(node, {
        cached: total - missing.length,
        requests: missing.map((i) => prepared[i]),
        detail: details.join('. ') || undefined,
        modelRequest: firstRequest,
      });
      missing.forEach((i) => {
        results[i] = preview.placeholder(node, i);
      });
      return {
        output: buildGenerationOutput(node, results as string[], metadata, { isList: true }),
        meta: {},
        reused: reusedEverything,
      };
    }

    if (reusedEverything) {
      if (node.data.outputKey !== requestKey) {
        onNodeDataPatch(node, {
          output: results[0],
          outputs: total > 1 ? results : undefined,
          outputKey: requestKey,
          outputItemKeys: itemKeys,
          outputTimes: times,
        });
      }
      return {
        output: buildGenerationOutput(
          node,
          results as string[],
          { ...metadata, reused: true },
          { isList: true }
        ),
        meta: { requestKey, itemKeys, isList: true },
        reused: true,
      };
    }
    if (mayReuse) onNodeStart(node);

    let completed = total - missing.length;
    onNodeProgress(node, { completed, total });

    if (batchStore && missing.length) {
      const keys = [...new Set([...(previous?.keys ?? []), ...missing.map((i) => slots[i])])];
      onNodeDataPatch(node, { pendingBatch: { id: batchId, keys } });
    }
    const fresh = new Map<string, string>(salvaged);
    let failure: { index: number; error: unknown } | null = null;
    const jobHooks = trackJobs(node);

    await runPool(
      missing,
      LIST_CONCURRENCY,
      () => failure === null && !isStopped(),
      async (index) => {
        try {
          const result = await runPreparedRequest(await media.resolve(prepared[index]), {
            signal,
            ...jobHooks(slots[index]),
          });
          const value = result.values[0];
          if (!value) throw new Error('The model returned no output.');
          results[index] = value;
          times[index] = Date.now();
          fresh.set(slots[index], value);
          await batchStore?.save(node, prepared[index], value, batchId, slots[index]);
          completed++;
          onNodeProgress(node, { completed, total });
        } catch (error) {
          if (failure === null) failure = { index, error };
        }
      }
    );

    const failed = failure as { index: number; error: unknown } | null;
    if (failed || isStopped() || results.some((value) => value === undefined)) {
      if (fresh.size > 0) salvagedItems.set(batchId, { at: Date.now(), values: fresh });
      if (!failed || isAbortError(failed.error) || isStopped()) {
        throw failed?.error ?? new DOMException(STOPPED_MESSAGE, 'AbortError');
      }
      throw new Error(`Item ${failed.index + 1} of ${total}: ${getErrorMessage(failed.error)}`);
    }

    salvagedItems.delete(batchId);
    return {
      output: buildGenerationOutput(node, results as string[], metadata, { isList: true }),
      meta: { requestKey, itemKeys, isList: true, ...(batchStore ? { itemTimes: times } : {}) },
      reused: false,
    };
  };

  const runGenerationNode = (node: WorkflowNode, inputs: NodeInputs): Promise<RunnableResult> => {
    const itemInputs = expandListInputs(inputs);
    return itemInputs ? runGenerationList(node, itemInputs) : runGenerationSingle(node, inputs);
  };

  /** Where a node sits on the canvas: clips are joined top to bottom. */
  const canvasOrder = (sourceNodeId: string | undefined): number => {
    const source = sourceNodeId ? nodeById.get(sourceNodeId) : undefined;
    return source ? source.position.y * 100000 + source.position.x : 0;
  };

  /** Local media tools (ffmpeg): no provider, but the same reuse rules. */
  const runToolNode = async (node: WorkflowNode, inputs: NodeInputs): Promise<RunnableResult> => {
    const definition = TOOL_DEFINITIONS[node.type as ToolNodeType];
    const forced = forceNodeIdSet.has(node.id);
    const { jobs, isList } = buildToolJobs(node, inputs, canvasOrder);
    const itemKeys = jobs.map((job) => hashRequest(job));
    const requestKey = isList ? hashRequest({ list: itemKeys }) : itemKeys[0];
    const meta: NodeCompleteMeta = isList ? { requestKey, itemKeys, isList } : { requestKey };

    let paths: string[] | null = null;
    if (reuseOutputs && !forced) {
      const reusable = getReusableValues(node.data, requestKey);
      if (reusable && reusable.length === jobs.length && (await filesExist(reusable))) {
        paths = reusable;
      }
    }
    const reused = paths !== null;
    if (preview) {
      preview.record(
        node,
        reused
          ? { cached: jobs.length }
          : {
              local: jobs.length,
              uncertain: jobs.some((job) =>
                Object.values(job.request)
                  .flat()
                  .some((value) => preview.isPending(value))
              ),
            }
      );
      if (!paths) {
        const files = jobs.map((_, i) => {
          const value = preview.placeholder(node, i);
          preview.remember(
            `Output of ${node.data.customTitle || node.data.title || node.id}${isList ? ' #' + (i + 1) : ''}`,
            value
          );
          return { value, localValue: value };
        });
        return { output: buildToolOutput(definition.outputType, files, isList), meta, reused };
      }
    }

    if (!paths) {
      onNodeStart(node);
      paths = [];
      if (isList) onNodeProgress(node, { completed: 0, total: jobs.length });
      // ffmpeg already uses every core; the jobs run one after another.
      for (const [index, job] of jobs.entries()) {
        if (isStopped()) throw new DOMException(STOPPED_MESSAGE, 'AbortError');
        try {
          paths.push(await runToolJob(await media.resolve(job)));
        } catch (error) {
          const message = getErrorMessage(error);
          throw new Error(isList ? `Item ${index + 1} of ${jobs.length}: ${message}` : message);
        }
        if (isList) onNodeProgress(node, { completed: index + 1, total: jobs.length });
      }
    }

    const cache = (
      node.data.uploads && typeof node.data.uploads === 'object' ? node.data.uploads : {}
    ) as UploadCache;
    const { files, uploads } = await publishLocalFiles(
      paths,
      definition.outputType,
      consumerNeeds(node),
      cache,
      preview?.replicateUpload
    );
    if (preview) {
      files.forEach((file) => {
        if (file.localValue) preview.remember(file.localValue, file.portableValue);
      });
    }
    if (uploads) onNodeDataPatch(node, { uploads });

    return { output: buildToolOutput(definition.outputType, files, isList), meta, reused };
  };

  // Hash downstream requests against the stable image path. Only publish the
  // selected image (or list items) if an uncached provider needs the bytes.
  function registerComfyImages(node: WorkflowNode, payload: NodeInputItem) {
    if (node.type !== 'comfyui') return;
    for (const path of payload.isList ? (payload.values ?? []) : [payload.value]) {
      if (typeof path !== 'string') continue;
      if (preview) {
        preview.remember(
          preview.isPending(path) ? 'New image from ' + (node.data.customTitle || node.id) : path,
          path
        );
      } else media.registerImage(path);
    }
  }

  const runNode = async (node: WorkflowNode): Promise<NodeRunResult> => {
    if (isStopped()) {
      return { nodeId: node.id, skipped: true, stopped: true };
    }

    if (skipNodeIdSet.has(node.id)) {
      skippedNodes.push(node.id);
      onNodeSkip(node, 'skipped');
      return { nodeId: node.id, skipped: true };
    }

    try {
      if (nodeOutputs[node.id]) {
        // Retry starts a new executor with the last run's upstream payloads.
        // Rebuild their local URL mappings before sending any new requests.
        const payload = nodeOutputs[node.id][getOutputHandleId(node.type)] as NodeInputItem;
        if (isGenerationNode(node) && typeof payload?.value === 'string') {
          const values = payload.isList ? (payload.values as string[]) : [payload.value];
          const times = Array.isArray(node.data.outputTimes)
            ? node.data.outputTimes
            : values.map(() => node.data.lastRunAt);
          const missing = await media.missing(
            getOutputDataType(node.type as GenerationKind),
            values,
            times,
            node.type === 'comfyui'
          );
          if (missing.size) {
            throw new Error('A saved input is missing. Refresh the workflow before retrying.');
          }
        }
        if (payload) registerComfyImages(node, payload);
        preview?.resumedFiles(node, payload);
        if (preview && producesResults(node)) {
          preview.record(node, { cached: payload?.isList ? (payload.values?.length ?? 1) : 1 });
        }
        onNodeSkip(node, 'cached');
        return { nodeId: node.id, skipped: true, cached: true };
      }

      const inputs = getNodeInputs(node, edges, nodes, nodeOutputs) as NodeInputs;
      logger.debug(`[Executor] Node ${node.id} (${node.type}) inputs:`, inputs);

      let output: NodeOutputs;
      let meta: NodeCompleteMeta = {};
      let reused = false;

      if (isGenerationNode(node)) {
        ({ output, meta, reused } = await runGenerationNode(node, inputs));
        registerComfyImages(node, output.out as NodeInputItem);
      } else if (isToolNode(node)) {
        ({ output, meta, reused } = await runToolNode(node, inputs));
      } else {
        onNodeStart(node);
        output = await executePassiveNode(
          node,
          inputs,
          onNodeDataPatch,
          consumerNeeds,
          media.localPath,
          (source) => edges.some((edge) => edge.source === source.id && nodeById.has(edge.target)),
          preview
        );
      }

      if (isStopped()) {
        onNodeSkip(node, 'stopped');
        return { nodeId: node.id, skipped: true, stopped: true };
      }

      nodeOutputs[node.id] = output;
      completedCount++;
      reportProgress();

      if (reused) {
        reusedNodes.push(node.id);
        onNodeSkip(node, 'reused');
      } else {
        if (producesResults(node)) executedGenerationCount++;
        if (!preview) dispatchNodeOutput(node.id, output, edges);
        onNodeComplete(node, output, meta);
      }

      return { nodeId: node.id, success: true };
    } catch (error) {
      if (isAbortError(error) || isStopped()) {
        onNodeSkip(node, 'stopped');
        return { nodeId: node.id, skipped: true, stopped: true };
      }
      const nodeError = normalizeError(error);
      preview?.error(node, nodeError);
      onNodeError(node, nodeError);
      return { nodeId: node.id, success: false, error: nodeError };
    }
  };

  const finish = (result: {
    success: boolean;
    error?: string;
    stopped?: boolean;
  }): ExecuteWorkflowResult => ({
    workflowId,
    duration: Date.now() - startTime,
    nodeOutputs,
    completedCount,
    skippedNodes,
    reusedNodes,
    ...result,
    ...(result.success ? {} : { errors }),
  });

  try {
    const { graph, inDegree } = buildDependencyGraph(nodes, edges);
    const layers = topologicalSort(nodes, graph, inDegree) as WorkflowNode[][];

    logger.debug(`[Executor] Executing ${nodes.length} nodes in ${layers.length} layers`);

    // While it is still open whether the workflow will be generated again,
    // nodes that write outside the app wait: saving a file twice, once with the
    // old output and once with the new, is not what a single Run should do.
    const deferredIds = rerunWhenUnchanged
      ? collectDeferredNodeIds(nodes, graph)
      : new Set<string>();

    /** Runs the selected nodes layer by layer; returns a result if the run ends early. */
    const runLayers = async (
      include: (node: WorkflowNode) => boolean
    ): Promise<ExecuteWorkflowResult | null> => {
      for (const fullLayer of layers) {
        const layer = fullLayer.filter(include);
        if (layer.length === 0) continue;

        if (isStopped()) {
          return finish({ success: false, stopped: true, error: STOPPED_MESSAGE });
        }

        preview?.beginLayer(layer);
        const layerResults = await Promise.all(layer.map(runNode));
        if (preview) {
          const failed = layer.filter((_, i) => 'error' in layerResults[i]);
          collectDependentNodeIds(failed, graph).forEach((id) => skipNodeIdSet.add(id));
        }

        const layerErrors = layerResults
          .filter((r): r is { nodeId: string; success: false; error: Error } => 'error' in r)
          .map((r) => r.error);

        if (layerErrors.length > 0) {
          errors.push(...layerErrors);
          if (!continueOnError) {
            return finish({ success: false, error: getErrorMessage(layerErrors[0]) });
          }
        }

        if (layerResults.some((r) => 'stopped' in r && r.stopped) || isStopped()) {
          return finish({ success: false, stopped: true, error: STOPPED_MESSAGE });
        }
      }
      return null;
    };

    const endedEarly = await runLayers((node) => !deferredIds.has(node.id));
    if (endedEarly) return endedEarly;

    if (
      rerunWhenUnchanged &&
      errors.length === 0 &&
      executedGenerationCount === 0 &&
      reusedNodes.length > 0
    ) {
      logger.debug('[Executor] Nothing changed since the last run; generating again');
      // Chips, media and other nodes that do not depend on anything generated
      // keep their results instead of running (and uploading) twice.
      const settledOutputs: Record<string, NodeOutputs> = { ...(initialNodeOutputs || {}) };
      const dependsOnResults = collectDependentNodeIds(nodes.filter(producesResults), graph);
      nodes.forEach((node) => {
        if (!dependsOnResults.has(node.id) && nodeOutputs[node.id]) {
          settledOutputs[node.id] = nodeOutputs[node.id];
        }
      });
      return executeWorkflow({
        ...options,
        initialNodeOutputs: settledOutputs,
        reuseOutputs: false,
        rerunWhenUnchanged: false,
      });
    }

    if (deferredIds.size > 0) {
      const deferredEndedEarly = await runLayers((node) => deferredIds.has(node.id));
      if (deferredEndedEarly) return deferredEndedEarly;
    }

    logger.debug(`[Executor] Workflow completed in ${Date.now() - startTime}ms`);

    return finish({
      success: errors.length === 0,
      error: errors.length > 0 ? getErrorMessage(errors[0]) : undefined,
    });
  } catch (error) {
    const workflowError = normalizeError(error);
    logger.error(`[Executor] Workflow failed:`, workflowError);
    errors.push(workflowError);
    return finish({ success: false, error: workflowError.message });
  }
}
