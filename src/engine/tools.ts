/**
 * Local media tools: nodes that process files on this machine with ffmpeg
 * instead of calling a provider.
 */

import { invoke } from '@tauri-apps/api/core';
import { expandListInputs, type NodeInputItem, type NodeInputs } from './values';

export const EXTRACT_FRAME_TYPE = 'extract-frame';
export const JOIN_CLIPS_TYPE = 'join-clips';
export const ADD_AUDIO_TYPE = 'add-audio';
export const TRIM_CLIP_TYPE = 'trim-clip';

export type ToolNodeType =
  | typeof EXTRACT_FRAME_TYPE
  | typeof JOIN_CLIPS_TYPE
  | typeof ADD_AUDIO_TYPE
  | typeof TRIM_CLIP_TYPE;

export interface ToolDefinition {
  type: ToolNodeType;
  title: string;
  description: string;
  command: string;
  outputType: 'image' | 'video';
}

export const TOOL_DEFINITIONS: Record<ToolNodeType, ToolDefinition> = {
  [EXTRACT_FRAME_TYPE]: {
    type: EXTRACT_FRAME_TYPE,
    title: 'Extract Frame',
    description: 'Take the first or last frame of a clip as an image, to continue from it.',
    command: 'media_extract_frame',
    outputType: 'image',
  },
  [JOIN_CLIPS_TYPE]: {
    type: JOIN_CLIPS_TYPE,
    title: 'Join Clips',
    description: 'Join clips into one video, in the order they are connected top to bottom.',
    command: 'media_join',
    outputType: 'video',
  },
  [ADD_AUDIO_TYPE]: {
    type: ADD_AUDIO_TYPE,
    title: 'Add Audio',
    description: 'Put a voiceover or music track on a video.',
    command: 'media_add_audio',
    outputType: 'video',
  },
  [TRIM_CLIP_TYPE]: {
    type: TRIM_CLIP_TYPE,
    title: 'Trim Clip',
    description: 'Keep part of a clip.',
    command: 'media_trim',
    outputType: 'video',
  },
};

export const TOOL_NODE_TYPES = new Set<string>(Object.keys(TOOL_DEFINITIONS));

export function isToolNode(node: { type?: string }): boolean {
  return !!node.type && TOOL_NODE_TYPES.has(node.type);
}

export interface ToolJob {
  command: string;
  request: Record<string, unknown>;
}

type ToolNodeData = Record<string, unknown>;
type SourceOrder = (sourceNodeId: string | undefined) => number;

const asString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const isRemoteOrData = (value: string): boolean => /^(https?:|data:)/i.test(value);

/**
 * The form of an input that ffmpeg can open: the file on this machine when
 * there is one, otherwise a URL to download. (A Replicate file URL needs a
 * token, so the local copy always wins.)
 */
export function toLocalReadable(item: NodeInputItem): string {
  const local = asString(item.localValue) || asString(item.metadata?.localPath);
  if (local) return local;
  const portable = asString(item.portableValue);
  if (portable && isRemoteOrData(portable)) return portable;
  return asString(item.value);
}

function itemsOfType(inputs: NodeInputs, type: string, order?: SourceOrder): NodeInputItem[] {
  const items: NodeInputItem[] = [];
  Object.values(inputs).forEach((entry) => {
    (Array.isArray(entry) ? entry : [entry]).forEach((item) => {
      if (item && !item.isChip && item.type === type) items.push(item);
    });
  });
  if (order) {
    // Array.sort is stable, so inputs from the same source keep their order.
    items.sort((a, b) => order(a.sourceNode) - order(b.sourceNode));
  }
  return items;
}

/** Every file a list or single input stands for, in ffmpeg-readable form. */
export function readAllLocal(item: NodeInputItem): string[] {
  if (item.isList && Array.isArray(item.values)) {
    const locals = Array.isArray(item.localValues) ? item.localValues : [];
    const portables = Array.isArray(item.portableValues) ? item.portableValues : [];
    return item.values
      .map((value, index) =>
        toLocalReadable({ value, localValue: locals[index], portableValue: portables[index] })
      )
      .filter(Boolean);
  }
  const single = toLocalReadable(item);
  return single ? [single] : [];
}

const outputOptions = (data: ToolNodeData): Record<string, unknown> => ({
  outputFolder: asString(data.destinationFolder) || null,
  filename: asString(data.filename) || null,
});

const positiveNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function buildSingleJob(type: ToolNodeType, data: ToolNodeData, inputs: NodeInputs): ToolJob {
  const definition = TOOL_DEFINITIONS[type];
  const video = itemsOfType(inputs, 'video').map(toLocalReadable).find(Boolean) || '';

  if (type === EXTRACT_FRAME_TYPE) {
    if (!video) throw new Error('Extract Frame: connect a video.');
    const position = data.position === 'first' ? 'first' : 'last';
    const time = data.position === 'time' ? positiveNumber(data.timeSeconds) : null;
    return {
      command: definition.command,
      request: { input: video, position, timeSeconds: time, ...outputOptions(data) },
    };
  }

  if (type === ADD_AUDIO_TYPE) {
    const audio = itemsOfType(inputs, 'audio').map(toLocalReadable).find(Boolean) || '';
    if (!video) throw new Error('Add Audio: connect a video.');
    if (!audio) throw new Error('Add Audio: connect an audio track.');
    return {
      command: definition.command,
      request: {
        video,
        audio,
        mode: data.mode === 'mix' ? 'mix' : 'replace',
        ...outputOptions(data),
      },
    };
  }

  // Trim
  if (!video) throw new Error('Trim Clip: connect a video.');
  const duration = positiveNumber(data.durationSeconds);
  return {
    command: definition.command,
    request: {
      input: video,
      startSeconds: positiveNumber(data.startSeconds) ?? 0,
      durationSeconds: duration && duration > 0 ? duration : null,
      ...outputOptions(data),
    },
  };
}

/**
 * The ffmpeg jobs a tool node stands for.
 *
 * Join Clips is one job over every connected clip (lists included). The other
 * tools run once per item when a list is connected.
 */
export function buildToolJobs(
  node: { type: string; data?: ToolNodeData },
  inputs: NodeInputs,
  order?: SourceOrder
): { jobs: ToolJob[]; isList: boolean } {
  const type = node.type as ToolNodeType;
  const data = node.data || {};

  if (type === JOIN_CLIPS_TYPE) {
    const clips = itemsOfType(inputs, 'video', order).flatMap(readAllLocal);
    if (clips.length < 2) throw new Error('Join Clips: connect at least two clips.');
    return {
      jobs: [
        {
          command: TOOL_DEFINITIONS[type].command,
          request: { inputs: clips, ...outputOptions(data) },
        },
      ],
      isList: false,
    };
  }

  const expanded = expandListInputs(inputs);
  if (!expanded) return { jobs: [buildSingleJob(type, data, inputs)], isList: false };
  return {
    jobs: expanded.map((itemInputs, index) =>
      // One file name cannot serve a whole list: number the outputs.
      buildSingleJob(type, { ...data, filename: numberFilename(data.filename, index) }, itemInputs)
    ),
    isList: true,
  };
}

/** `clip.mp4` -> `clip-2.mp4` for the second item of a list. */
export function numberFilename(filename: unknown, index: number): string {
  const name = asString(filename);
  if (!name) return '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}-${index + 1}${name.slice(dot)}` : `${name}-${index + 1}`;
}

/** Run one ffmpeg job on the desktop side; resolves to the path of the file it wrote. */
export async function runToolJob(job: ToolJob): Promise<string> {
  const result = await invoke<{ path: string }>(job.command, { request: job.request });
  if (!result?.path) throw new Error('The tool did not produce a file.');
  return result.path;
}
