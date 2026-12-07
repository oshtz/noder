/**
 * The values that travel along edges.
 *
 * A node publishes one payload per output handle. A payload carries a single
 * `value`, and optionally more:
 *
 * - `values` without `isList`: alternative results of one request (variants).
 *   Downstream nodes get the one the user picked.
 * - `values` with `isList`: a list. Downstream nodes run once per item and
 *   publish a list themselves, so one shot list becomes N frames, N clips...
 * - `element`: a named reference (character, product, style) with a
 *   description and reference images.
 */

import type { OutputDataType } from './types';

export type PayloadType = OutputDataType | 'element';

export interface ElementImage {
  value: string;
  /** A form any provider can fetch, when `value` is provider-specific or local. */
  portableValue?: string;
}

export interface NodeInputItem {
  type?: string;
  value?: unknown;
  /** A value any provider can fetch (http or data URL), when `value` is provider-specific. */
  portableValue?: unknown;
  /** Every item of a list, or every variant of a multi-result run. */
  values?: unknown[];
  portableValues?: unknown[];
  /** True when `values` is a list that downstream nodes iterate over. */
  isList?: boolean;
  /** Path on this machine, when the value is (also) a local file. */
  localValue?: unknown;
  localValues?: unknown[];
  /** Node that produced the value. */
  sourceNode?: string;
  metadata?: Record<string, unknown>;
  isChip?: boolean;
  chipId?: string;
  /** Element payloads. */
  name?: string;
  description?: string;
  images?: ElementImage[];
}

export type NodeInputs = Record<string, NodeInputItem | NodeInputItem[]>;

/** Hard ceiling on how many times one list can make a node run. */
export const MAX_LIST_ITEMS = 24;

const toItems = (entry: NodeInputItem | NodeInputItem[] | undefined): NodeInputItem[] =>
  Array.isArray(entry) ? entry.filter(Boolean) : entry ? [entry] : [];

function isListItem(item: NodeInputItem): boolean {
  return item.isList === true && Array.isArray(item.values);
}

/** Number of runs the connected lists ask for, or 0 when no list is connected. */
export function getListLength(inputs: NodeInputs): number {
  let length = 0;
  Object.values(inputs).forEach((entry) => {
    toItems(entry).forEach((item) => {
      if (isListItem(item)) length = Math.max(length, (item.values as unknown[]).length);
    });
  });
  return length;
}

/**
 * Split inputs that contain lists into one set of inputs per item.
 *
 * Lists are matched by position; a shorter list repeats its last item, and
 * plain values are used for every run. Returns null when no list is connected.
 */
export function expandListInputs(inputs: NodeInputs): NodeInputs[] | null {
  const length = getListLength(inputs);
  if (length === 0) return null;

  const pick = (item: NodeInputItem, index: number): NodeInputItem => {
    if (!isListItem(item)) return item;
    const values = item.values as unknown[];
    const at = Math.min(index, values.length - 1);
    const portable = Array.isArray(item.portableValues) ? item.portableValues[at] : undefined;
    const local = Array.isArray(item.localValues) ? item.localValues[at] : undefined;
    const {
      values: _values,
      portableValues: _portableValues,
      localValues: _localValues,
      isList: _isList,
      portableValue: _portableValue,
      localValue: _localValue,
      ...rest
    } = item;
    return {
      ...rest,
      value: values[at],
      ...(portable !== undefined && portable !== null ? { portableValue: portable } : {}),
      ...(local !== undefined && local !== null ? { localValue: local } : {}),
    };
  };

  return Array.from({ length }, (_, index) => {
    const expanded: NodeInputs = {};
    Object.entries(inputs).forEach(([handleId, entry]) => {
      expanded[handleId] = Array.isArray(entry)
        ? entry.filter(Boolean).map((item) => pick(item, index))
        : pick(entry, index);
    });
    return expanded;
  });
}

/** Every value an input carries: all items of a list, or its single value. */
export function getAllValues(item: NodeInputItem, options: { portable?: boolean } = {}): string[] {
  const asString = (value: unknown): string =>
    typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);

  if (isListItem(item)) {
    const values = item.values as unknown[];
    return values
      .map((value, index) => {
        const portable =
          options.portable && Array.isArray(item.portableValues)
            ? item.portableValues[index]
            : undefined;
        return asString(portable ?? value);
      })
      .filter(Boolean);
  }
  const single = options.portable && item.portableValue ? item.portableValue : item.value;
  const text = asString(single);
  return text ? [text] : [];
}

// =============================================================================
// Text -> list
// =============================================================================

export type ListSplitMode = 'auto' | 'lines' | 'paragraphs' | 'json';

const ITEM_TEXT_KEYS = ['prompt', 'description', 'text', 'content', 'shot', 'scene', 'value'];

function stripCodeFence(text: string): string {
  const match = text.trim().match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```$/);
  return match ? match[1] : text;
}

function itemToText(item: unknown): string {
  if (typeof item === 'string') return item.trim();
  if (typeof item === 'number' || typeof item === 'boolean') return String(item);
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    for (const key of ITEM_TEXT_KEYS) {
      if (typeof record[key] === 'string' && (record[key] as string).trim()) {
        return (record[key] as string).trim();
      }
    }
    return JSON.stringify(item);
  }
  return '';
}

function parseJsonList(text: string): string[] | null {
  const body = stripCodeFence(text).trim();
  // A model often wraps the array in a sentence; take the outermost brackets.
  const start = body.search(/[[{]/);
  if (start === -1) return null;
  const end = Math.max(body.lastIndexOf(']'), body.lastIndexOf('}'));
  if (end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }

  let array: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    array = parsed;
  } else if (parsed && typeof parsed === 'object') {
    // { "shots": [...] }: use the object's only (or first) array.
    array =
      (Object.values(parsed as Record<string, unknown>).find((value) => Array.isArray(value)) as
        | unknown[]
        | undefined) || null;
  }
  if (!array) return null;
  return array.map(itemToText).filter(Boolean);
}

const LIST_MARKER = /^\s*(?:[-*•]|\d+[.):]|\(\d+\))\s+/;

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(LIST_MARKER, '').trim())
    .filter(Boolean);
}

function splitParagraphs(text: string): string[] {
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .map((line, index) => (index === 0 ? line.replace(LIST_MARKER, '') : line).trim())
        .filter(Boolean)
        .join(' ')
    )
    .filter(Boolean);
}

/**
 * Bulleted or numbered lines, one item each. Blank lines between them do not
 * matter, a line without a marker continues the item above it, and an
 * introduction or closing remark is left out. Returns null when the text is
 * not written as such a list.
 */
function splitMarkedLines(text: string): string[] | null {
  const lines = text.split(/\r?\n/);
  const written = lines.filter((line) => line.trim() !== '');
  const marked = written.filter((line) => LIST_MARKER.test(line));
  if (marked.length < 2 || marked.length * 2 < written.length) return null;

  const items: string[] = [];
  let open = false;
  lines.forEach((line) => {
    if (line.trim() === '') {
      open = false;
    } else if (LIST_MARKER.test(line)) {
      items.push(line.replace(LIST_MARKER, '').trim());
      open = true;
    } else if (open) {
      items[items.length - 1] = `${items[items.length - 1]} ${line.trim()}`.trim();
    }
  });
  return items.filter(Boolean);
}

/**
 * Turn text into list items.
 *
 * `auto` accepts what language models usually write: a JSON array (bare, in a
 * code fence, or under one key), blocks separated by blank lines, or one item
 * per line with or without bullets and numbers.
 */
export function parseListText(text: string, mode: ListSplitMode = 'auto'): string[] {
  const source = typeof text === 'string' ? text : '';
  if (!source.trim()) return [];

  if (mode === 'json') return parseJsonList(source) || [];
  if (mode === 'lines') return splitLines(stripCodeFence(source));
  if (mode === 'paragraphs') return splitParagraphs(stripCodeFence(source));

  const fromJson = parseJsonList(source);
  if (fromJson && fromJson.length > 0) return fromJson;

  const body = stripCodeFence(source);
  const marked = splitMarkedLines(body);
  if (marked && marked.length > 0) return marked;

  const paragraphs = splitParagraphs(body);
  const lines = splitLines(body);
  // Blank lines separate items only when they group several lines together.
  return paragraphs.length > 1 && paragraphs.length < lines.length ? paragraphs : lines;
}

export function clampListItems(items: string[], maxItems: unknown): string[] {
  return items.slice(0, getListLimit(maxItems));
}

/** The number of items a list keeps: the node's setting, within what is allowed. */
export function getListLimit(maxItems: unknown): number {
  const requested = typeof maxItems === 'number' && maxItems >= 1 ? Math.floor(maxItems) : 8;
  return Math.min(requested, MAX_LIST_ITEMS);
}

// =============================================================================
// Variants
// =============================================================================

/** Index of the result the user picked among a node's variants. */
export function getSelectedIndex(data: Record<string, unknown> | undefined, count: number): number {
  const index = data?.selectedOutputIndex;
  if (typeof index !== 'number' || !Number.isInteger(index)) return 0;
  return index >= 0 && index < count ? index : 0;
}

// =============================================================================
// Elements
// =============================================================================

export interface ElementReference {
  name: string;
  description: string;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Work connected elements into a prompt. `@Name` is replaced by the element's
 * name and description; elements the prompt does not mention are described
 * after it, so the model always knows what the reference images show.
 */
export function applyElementsToPrompt(prompt: string, elements: ElementReference[]): string {
  let result = prompt;
  const unmentioned: ElementReference[] = [];

  elements.forEach((element) => {
    const name = element.name.trim();
    const description = element.description.trim();
    if (!name && !description) return;

    if (name) {
      const mention = new RegExp(`@${escapeRegExp(name)}(?![\\w-])`, 'gi');
      if (mention.test(result)) {
        result = result.replace(mention, () => (description ? `${name} (${description})` : name));
        return;
      }
    }
    unmentioned.push({ name, description });
  });

  const notes = unmentioned
    .filter((element) => element.description)
    .map((element) =>
      element.name ? `${element.name}: ${element.description}` : element.description
    );
  if (notes.length === 0) return result;
  return result.trim() ? `${result.trim()}\n\n${notes.join('\n')}` : notes.join('\n');
}
