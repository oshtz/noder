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
import { getReusableValues, getStoredValues, isLikelyExpired } from '../engine/cache';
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
import type { GenerationKind } from '../engine/types';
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

export interface NodeCompleteMeta {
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

/** Stored results of a list run, by the request hash of each item. */
function getStoredItems(data: NodeData): Map<string, string> {
  const items = new Map<string, string>();
  const keys = data.outputItemKeys;
  if (data.outputIsList !== true || !Array.isArray(keys)) return items;
  const values = getStoredValues(data);
  if (keys.length !== values.length) return items;
  keys.forEach((key, index) => {
    if (typeof key === 'string') items.set(key, values[index]);
  });
  return items;
}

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
  onNodeDataPatch: (node: WorkflowNode, patch: Record<string, unknown>) => void
): NodeOutputs {
  const data = node.data;
  const connected = firstTextItem(inputs);
  const mode = (typeof data.mode === 'string' ? data.mode : 'auto') as ListSplitMode;

  let items: string[];
  if (connected?.isList && Array.isArray(connected.values)) {
    items = connected.values.map(toInputString).filter(Boolean);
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
  onNodeDataPatch: (node: WorkflowNode, patch: Record<string, unknown>) => void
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
    const { files, uploads } = await publishLocalFiles(ownImages, 'image', needs, cache);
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
  needsPortableValue: boolean
): Promise<NodeOutputs> {
  const data = node.data;
  const mediaType = data.mediaType || 'image';
  const mediaPath = data.mediaPath || '';
  const isLocalFile = shouldUploadFile(mediaPath);
  // An upload only stands in for a local file; a URL is used as it is.
  let replicateUrl = isLocalFile ? data.replicateUrl || null : null;

  if (isLocalFile) {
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
      if (useSettingsStore.getState().replicateApiKey) {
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

  let portableValue: string | undefined;
  if (isHttpOrDataUrl(mediaPath)) {
    portableValue = mediaPath;
  } else if (getMediaPreview(node.id)) {
    portableValue = getMediaPreview(node.id) as string;
  } else if (mediaPath && (!replicateUrl || needsPortableValue)) {
    try {
      portableValue = await invoke<string>('read_file_as_base64', { filePath: mediaPath });
    } catch (error) {
      logger.warn(`[Executor] Could not read media file for node ${node.id}:`, error);
    }
  }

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

async function executeSaveMediaNode(node: WorkflowNode, inputs: NodeInputs): Promise<NodeOutputs> {
  let sources: string[] = [];

  for (const inputData of Object.values(inputs)) {
    const item = (Array.isArray(inputData) ? inputData[0] : inputData) as NodeInputItem | undefined;
    if (item?.value) {
      // A list is saved whole; a file on this machine is copied rather than downloaded.
      sources = readAllLocal(item);
      break;
    }
  }

  if (sources.length === 0 && node.data.url && node.data.url.trim()) {
    sources = [node.data.url.trim()];
  }
  if (sources.length === 0) {
    throw new Error('No file URL to save. Connect a media output or enter a URL.');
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
  isConsumed: (node: WorkflowNode) => boolean
): Promise<NodeOutputs> {
  const data = node.data || {};

  switch (node.type) {
    case 'media':
      // Better to stop here than to let the next node run without its file.
      if (!toInputString(data.mediaPath).trim() && isConsumed(node)) {
        throw new Error('Media: choose a file. The nodes connected to it need one.');
      }
      return executeMediaNode(node, onNodeDataPatch, consumerNeeds(node).portable);

    case 'save-media':
      return executeSaveMediaNode(node, inputs);

    case 'list':
      return executeListNode(node, inputs, onNodeDataPatch);

    case 'element':
      return executeElementNode(node, inputs, consumerNeeds(node), onNodeDataPatch);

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

export async function executeWorkflow(
  options: ExecuteWorkflowOptions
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

    const prepared = await prepareNodeRequest(node as unknown as GenerationNode, inputs);
    const requestKey = hashRequest(prepared);
    const metadata = {
      model: node.data.model || prepared.model,
      provider: prepared.provider,
    };

    if (mayReuse) {
      const reusable = getReusableValues(node.data, requestKey, {
        allowUnkeyed: reuseUnkeyedOutputs,
      });
      if (reusable) {
        return {
          // Downstream nodes get the result the user picked.
          output: buildGenerationOutput(
            node,
            reusable,
            { ...metadata, reused: true },
            { selectedIndex: getSelectedIndex(node.data, reusable.length) }
          ),
          meta: { requestKey },
          reused: true,
        };
      }
      onNodeStart(node);
    }

    const result = await runPreparedRequest(prepared, {
      signal,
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
      meta: { requestKey },
      reused: false,
    };
  };

  /** A list is connected: the node runs once per item and publishes a list. */
  const runGenerationList = async (
    node: WorkflowNode,
    itemInputs: NodeInputs[]
  ): Promise<RunnableResult> => {
    const forced = forceNodeIdSet.has(node.id);
    const total = itemInputs.length;
    const storedValues = getStoredValues(node.data);
    const stored =
      reuseOutputs && !forced && !isLikelyExpired(storedValues, node.data.lastRunAt)
        ? getStoredItems(node.data)
        : new Map<string, string>();
    const salvaged = getSalvagedItems(node.id);
    const mayReuse = stored.size > 0;

    if (!mayReuse) onNodeStart(node);

    // The first item fetches the model's schema; the others then find it cached.
    const generationNode = node as unknown as GenerationNode;
    const firstRequest = await prepareNodeRequest(generationNode, itemInputs[0]);
    const prepared = [
      firstRequest,
      ...(await Promise.all(
        itemInputs.slice(1).map((inputs) => prepareNodeRequest(generationNode, inputs))
      )),
    ];
    const itemKeys = prepared.map((request) => hashRequest(request));
    const requestKey = hashRequest({ list: itemKeys });
    const metadata = {
      model: node.data.model || firstRequest.model,
      provider: firstRequest.provider,
    };

    const results: (string | undefined)[] = itemKeys.map(
      (key) => stored.get(key) ?? salvaged.get(key)
    );
    const missing = results.flatMap((value, index) => (value === undefined ? [index] : []));
    const reusedEverything = missing.length === 0 && itemKeys.every((key) => stored.has(key));

    if (reusedEverything) {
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

    const fresh = new Map<string, string>(salvaged);
    let failure: { index: number; error: unknown } | null = null;

    await runPool(
      missing,
      LIST_CONCURRENCY,
      () => failure === null && !isStopped(),
      async (index) => {
        try {
          const result = await runPreparedRequest(prepared[index], { signal });
          const value = result.values[0];
          if (!value) throw new Error('The model returned no output.');
          results[index] = value;
          fresh.set(itemKeys[index], value);
          completed++;
          onNodeProgress(node, { completed, total });
        } catch (error) {
          if (failure === null) failure = { index, error };
        }
      }
    );

    const failed = failure as { index: number; error: unknown } | null;
    if (failed || isStopped() || results.some((value) => value === undefined)) {
      if (fresh.size > 0) salvagedItems.set(node.id, { at: Date.now(), values: fresh });
      if (!failed || isAbortError(failed.error) || isStopped()) {
        throw failed?.error ?? new DOMException(STOPPED_MESSAGE, 'AbortError');
      }
      throw new Error(`Item ${failed.index + 1} of ${total}: ${getErrorMessage(failed.error)}`);
    }

    salvagedItems.delete(node.id);
    return {
      output: buildGenerationOutput(node, results as string[], metadata, { isList: true }),
      meta: { requestKey, itemKeys, isList: true },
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

    if (!paths) {
      onNodeStart(node);
      paths = [];
      if (isList) onNodeProgress(node, { completed: 0, total: jobs.length });
      // ffmpeg already uses every core; the jobs run one after another.
      for (const [index, job] of jobs.entries()) {
        if (isStopped()) throw new DOMException(STOPPED_MESSAGE, 'AbortError');
        try {
          paths.push(await runToolJob(job));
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
      cache
    );
    if (uploads) onNodeDataPatch(node, { uploads });

    return { output: buildToolOutput(definition.outputType, files, isList), meta, reused };
  };

  const runNode = async (node: WorkflowNode): Promise<NodeRunResult> => {
    if (isStopped()) {
      return { nodeId: node.id, skipped: true, stopped: true };
    }

    if (skipNodeIdSet.has(node.id)) {
      skippedNodes.push(node.id);
      onNodeSkip(node, 'skipped');
      return { nodeId: node.id, skipped: true };
    }

    if (nodeOutputs[node.id]) {
      onNodeSkip(node, 'cached');
      return { nodeId: node.id, skipped: true, cached: true };
    }

    try {
      const inputs = getNodeInputs(node, edges, nodes, nodeOutputs) as NodeInputs;
      logger.debug(`[Executor] Node ${node.id} (${node.type}) inputs:`, inputs);

      let output: NodeOutputs;
      let meta: NodeCompleteMeta = {};
      let reused = false;

      if (isGenerationNode(node)) {
        ({ output, meta, reused } = await runGenerationNode(node, inputs));
      } else if (isToolNode(node)) {
        ({ output, meta, reused } = await runToolNode(node, inputs));
      } else {
        onNodeStart(node);
        output = await executePassiveNode(node, inputs, onNodeDataPatch, consumerNeeds, (source) =>
          edges.some((edge) => edge.source === source.id && nodeById.has(edge.target))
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
        dispatchNodeOutput(node.id, output, edges);
        onNodeComplete(node, output, meta);
      }

      return { nodeId: node.id, success: true };
    } catch (error) {
      if (isAbortError(error) || isStopped()) {
        onNodeSkip(node, 'stopped');
        return { nodeId: node.id, skipped: true, stopped: true };
      }
      const nodeError = normalizeError(error);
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

        const layerResults = await Promise.all(layer.map(runNode));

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
