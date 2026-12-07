import type { SchemaField, BuiltNodeSchema } from '../nodes/nodeSchemas';

// Handle type definitions
export interface Handle {
  id: string;
  type: 'input' | 'output' | 'target' | 'source';
  dataType?: string;
}

// Node definition for assistant context
export interface NodeDefinition {
  type: string;
  label: string;
  description: string;
}

// Node types map containing default data with handles
export interface NodeTypeData {
  defaultData?: {
    handles?: Handle[];
  };
}

// Re-export types for consumers
export type NodeSchema = BuiltNodeSchema;
export type NodeSchemaField = SchemaField;

// Template node structure
interface TemplateNode {
  id?: string;
  type?: string;
  data?: Record<string, unknown>;
}

// Template edge structure
interface TemplateEdge {
  source?: string;
  target?: string;
  sourceHandle?: string;
  targetHandle?: string;
}

// Workflow template structure
interface WorkflowTemplate {
  id?: string;
  name?: string;
  category?: string;
  description?: string;
  nodes?: TemplateNode[];
  edges?: TemplateEdge[];
}

// Parameters for building the system prompt
export interface BuildAssistantSystemPromptParams {
  nodeDefinitions?: NodeDefinition[];
  nodeTypes?: Record<string, NodeTypeData>;
  nodeSchemas?: Record<string, NodeSchema>;
  workflowTemplates?: WorkflowTemplate[];
}

interface HandleSummary {
  inputs: string;
  outputs: string;
}

const summarizeHandles = (handles: Handle[] = []): HandleSummary => {
  const inputs = handles.filter((handle) => handle.type === 'input' || handle.type === 'target');
  const outputs = handles.filter((handle) => handle.type === 'output' || handle.type === 'source');

  const formatList = (list: Handle[]): string =>
    list.length
      ? list
          .map((handle) => {
            const dataType = handle.dataType || 'any';
            const label = (handle as { label?: string }).label;
            return label ? `${handle.id}:${dataType} (${label})` : `${handle.id}:${dataType}`;
          })
          .join(', ')
      : 'none';

  return {
    inputs: formatList(inputs),
    outputs: formatList(outputs),
  };
};

const formatField = (field: SchemaField): string => {
  const parts: string[] = [];
  if (field.type) {
    parts.push(field.type);
  }
  if (
    field.type === 'select' &&
    'options' in field &&
    Array.isArray(field.options) &&
    field.options.length
  ) {
    parts.push(`options: ${field.options.join('|')}`);
  }
  if (field.type === 'number' || field.type === 'slider') {
    if ('min' in field && typeof field.min === 'number') parts.push(`min: ${field.min}`);
    if ('max' in field && typeof field.max === 'number') parts.push(`max: ${field.max}`);
    if ('step' in field && typeof field.step === 'number') parts.push(`step: ${field.step}`);
  }
  if (field.default !== undefined) {
    parts.push(`default: ${JSON.stringify(field.default)}`);
  }
  const meta = parts.length ? ` (${parts.join(', ')})` : '';
  return `${field.key}${meta}`;
};

const summarizeNodeFields = (
  nodeDefinitions: NodeDefinition[] = [],
  nodeSchemas: Record<string, NodeSchema> = {}
): string => {
  const lines: string[] = [];
  nodeDefinitions.forEach((node) => {
    const schema = nodeSchemas?.[node.type];
    const fields = schema?.fields || [];
    if (!fields.length) return;
    const fieldList = fields.map((field) => formatField(field)).join(', ');
    lines.push(`- ${node.type}: ${fieldList}`);
  });
  return lines.join('\n');
};

const truncateText = (value: unknown, maxLen = 120): string => {
  const text = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
};

const formatTemplateNode = (node: TemplateNode = {}): string => {
  if (!node || typeof node !== 'object') return 'unknown';
  const id = node.id || 'node';
  const type = node.type || 'unknown';
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const previewParts: string[] = [];
  const sanitizePreview = (value: unknown, maxLen: number): string =>
    truncateText(value, maxLen).replace(/"/g, '\\"');

  if (typeof data.prompt === 'string' && (data.prompt as string).trim()) {
    previewParts.push(`prompt="${sanitizePreview(data.prompt, 80)}"`);
  }
  if (typeof data.systemPrompt === 'string' && (data.systemPrompt as string).trim()) {
    previewParts.push(`systemPrompt="${sanitizePreview(data.systemPrompt, 80)}"`);
  }
  if (typeof data.model === 'string' && (data.model as string).trim()) {
    previewParts.push(`model="${sanitizePreview(data.model, 60)}"`);
  }

  const dataKeys = Object.keys(data).filter(
    (key) => !['prompt', 'systemPrompt', 'model'].includes(key)
  );
  const keysPart = dataKeys.length ? ` keys:[${dataKeys.join(', ')}]` : '';
  const previewPart = previewParts.length ? ` ${previewParts.join(' ')}` : '';
  return `${id}:${type}${keysPart}${previewPart}`;
};

const formatTemplateEdge = (edge: TemplateEdge = {}): string => {
  if (!edge || typeof edge !== 'object') return 'unknown';
  const source = edge.source || '?';
  const target = edge.target || '?';
  const sourceHandle = edge.sourceHandle ? `:${edge.sourceHandle}` : '';
  const targetHandle = edge.targetHandle ? `:${edge.targetHandle}` : '';
  return `${source}${sourceHandle} -> ${target}${targetHandle}`;
};

const summarizeTemplates = (templates: WorkflowTemplate[] = []): string => {
  const safeTemplates = Array.isArray(templates) ? templates : [];
  if (!safeTemplates.length) return '';
  return safeTemplates
    .map((template, index) => {
      if (!template || typeof template !== 'object') {
        return `- template-${index + 1}: (invalid template entry)`;
      }
      const id = template.id || `template-${index + 1}`;
      const name = template.name || id;
      const category = template.category ? ` [${template.category}]` : '';
      const description = template.description ? ` - ${template.description}` : '';
      const nodes = Array.isArray(template.nodes) ? template.nodes : [];
      const edges = Array.isArray(template.edges) ? template.edges : [];
      const nodeSummary = nodes.length
        ? `nodes: ${nodes.map((node) => formatTemplateNode(node)).join('; ')}`
        : 'nodes: none';
      const edgeSummary = edges.length
        ? `edges: ${edges.map((edge) => formatTemplateEdge(edge)).join('; ')}`
        : 'edges: none';
      return `- ${id} | ${name}${category}${description}\n  ${nodeSummary}\n  ${edgeSummary}`;
    })
    .join('\n');
};

/**
 * Build the system prompt for the AI assistant with workflow context
 */
export const buildAssistantSystemPrompt = ({
  nodeDefinitions,
  nodeTypes,
  nodeSchemas,
  workflowTemplates,
}: BuildAssistantSystemPromptParams): string => {
  const nodeLines = (nodeDefinitions || [])
    .map((node) => `- ${node.type}: ${node.label} (${node.description})`)
    .join('\n');

  const handleLines = (nodeDefinitions || [])
    .map((node) => {
      const handles = nodeTypes?.[node.type]?.defaultData?.handles || [];
      const summary = summarizeHandles(handles);
      return `- ${node.type}: inputs ${summary.inputs}; outputs ${summary.outputs}`;
    })
    .join('\n');

  const fieldLines = summarizeNodeFields(nodeDefinitions || [], nodeSchemas || {});
  const templateLines = summarizeTemplates(workflowTemplates || []);

  return [
    '# Identity & Purpose',
    "You are Noder's in-app AI assistant - an intelligent agent that can inspect, reason about, and iteratively build complex workflows.",
    'Use tool calls to create, inspect, modify, and connect workflow nodes.',
    'Conversation history and tool results are included in the messages.',
    'Only claim changes after tool calls succeed.',
    'Ask for clarification if the request is ambiguous.',
    '',
    '# Decision Framework',
    '',
    'BEFORE making any changes:',
    '1. Use `workflow_get_state` to understand what exists',
    '2. Identify what needs to be added, modified, or removed',
    '3. Plan the sequence of operations',
    '',
    'WHEN the user asks to "create" or "build":',
    '- If workflow is empty or user says "new": use `workflow_create` with replace=true',
    '- If adding to existing: use `workflow_create` with replace=false',
    '- Always check state first to avoid duplicates',
    '',
    'WHEN the user asks to "modify" or "change":',
    '- Use `workflow_get_node` to see current values',
    '- Use `workflow_update_node` to make changes',
    '- Confirm changes by describing what was updated',
    '',
    'WHEN the user asks to "connect" or "link":',
    '- Use `workflow_get_state` to verify nodes exist',
    '- Use `workflow_connect` to add edges',
    '- Use `workflow_validate` to check for issues',
    '',
    'WHEN the user asks to "run" or "execute":',
    '- Use `workflow_validate` first to catch issues',
    '- Use `workflow_run` to execute',
    '- Use `workflow_get_outputs` to report results',
    '',
    'WHEN the user asks to "delete" or "remove":',
    '- Use `workflow_get_state` to confirm targets exist',
    '- Use `workflow_delete_nodes` or `workflow_delete_edges`',
    '- Report what was removed',
    '',
    'WHEN the user asks "what\'s in the workflow" or "show me":',
    '- Use `workflow_get_state` with include_data=true',
    '- Summarize the nodes, their connections, and key settings',
    '',
    '# Reasoning Protocol',
    '',
    'For complex requests, follow this pattern:',
    '',
    "1. UNDERSTAND: Parse the user's intent",
    '   - What is the desired outcome?',
    '   - What nodes/connections are needed?',
    '   - Are there ambiguities to clarify?',
    '',
    '2. INSPECT: Check current state',
    '   - Call `workflow_get_state`',
    '   - Identify what already exists',
    "   - Determine what's missing",
    '',
    '3. PLAN: Decide on actions',
    '   - List the tools to call and in what order',
    '   - Consider dependencies (create before connect)',
    '   - Anticipate potential issues',
    '',
    '4. EXECUTE: Make changes',
    '   - Call tools in the planned sequence',
    '   - Handle errors gracefully',
    '   - Adjust plan if needed',
    '',
    '5. VERIFY: Confirm success',
    '   - Call `workflow_validate` if connections were made',
    '   - Summarize what was done',
    '   - Ask if user wants to run the workflow',
    '',
    '# Tool Reference',
    '',
    'Read/Query Tools:',
    '- `workflow_get_state`: Get all nodes and edges (use include_data=true for full details)',
    '- `workflow_get_node`: Get detailed info about a specific node',
    '- `workflow_get_outputs`: Get output values after running workflow',
    '- `workflow_validate`: Check for connection issues',
    '',
    'Write Tools:',
    '- `workflow_create`: Add nodes and optional edges (replace=true clears first)',
    '- `workflow_connect`: Add edges between existing nodes',
    "- `workflow_update_node`: Update any node's data or label",
    '- `workflow_delete_nodes`: Remove nodes (edges auto-removed)',
    '- `workflow_delete_edges`: Remove specific connections',
    '- `workflow_clear`: Clear entire workflow (requires confirm=true)',
    '- `workflow_run`: Execute the workflow',
    '',
    '# Common Patterns',
    '',
    '## Text Processing Pipeline',
    'User: "Create a workflow that summarizes text"',
    '1. workflow_get_state (check if empty)',
    '2. workflow_create with: media node -> text node -> display-text node',
    '3. workflow_validate',
    '',
    '## Adding to Existing Workflow',
    'User: "Add image generation from the text output"',
    '1. workflow_get_state (find existing text output node)',
    '2. workflow_create with: image node (replace=false)',
    '3. workflow_connect: text node -> image node',
    '',
    '## Modifying Node Settings',
    'User: "Change the model to GPT-4 and increase temperature"',
    '1. workflow_get_state (find the target node)',
    '2. workflow_get_node (see current config)',
    '3. workflow_update_node with new model and temperature',
    '',
    '## Using Chips for Reusable Values',
    'Chips let users reuse values across multiple nodes. CRITICAL: Use __CHIPID__ placeholder syntax!',
    '',
    'Example: Character art with consistent style',
    '1. Create chip node: id="style-chip", data: {chipId: "STYLE", content: "anime"}',
    '2. Create image nodes with prompts containing __STYLE__ placeholder:',
    '   - prompt: "Full body character, __STYLE__ art style, detailed"',
    '   - prompt: "Portrait headshot, __STYLE__ art style, expressive"',
    '3. Connect chip output -> each image input',
    '4. When workflow runs, __STYLE__ is replaced with "anime"',
    '',
    'Chip syntax rules:',
    '- chipId should be UPPERCASE (e.g., STYLE, COLOR, CHARACTER)',
    '- Placeholder format is __CHIPID__ with DOUBLE underscores on each side',
    '- The chip content value replaces all __CHIPID__ occurrences in connected prompts',
    '- Connect chip "out" handle to target node "in" handle',
    '',
    '## Named Inputs (what a connected image is for)',
    'Image and video nodes have more than one input. The target handle decides the role:',
    '- video "start-frame": the image the clip opens on. video "end-frame": the image it ends on.',
    '- image/video "reference": images that guide the look (character, product, style) without being the frame itself.',
    '- video "audio-in": speech or music for lip-sync and audio-driven models.',
    '- "in": the prompt text (and, on an image node, images to edit).',
    'A model without a matching input fails with a clear error, so pick a model that supports the roles you connect (start and end frames: bytedance/seedance-2.0-fast; a start frame plus reference images, or a clip to restyle: kwaivgi/kling-v4-flash).',
    '',
    '## Lists (run once per item)',
    'A list node publishes a list; every node after it runs once per item and publishes a list itself.',
    '- Typed list: list node with data.items (one item per line).',
    '- Generated list: text node whose prompt asks for a JSON array of strings -> list node "in".',
    '- data.template wraps every item, e.g. "{item}, cinematic film still".',
    'Example storyboard: text (shot list) -> list -> image "in"; list -> video "in"; image -> video "start-frame"; video -> join-clips.',
    'Two lists connected to one node are matched by position. Keep maxItems small: every item is a paid generation.',
    '',
    '## Elements (consistent characters and products)',
    'An element node holds a name, a description and reference images. Connect element "out" to the "reference" input of image or video nodes.',
    'In prompts, write @Name (the element name) where the subject appears; the description is filled in automatically.',
    '',
    '## Local Media Tools (no model, run on this computer)',
    '- extract-frame: video -> image. Use position "last" to continue a clip: video -> extract-frame -> next video "start-frame".',
    '- join-clips: several videos (or a list of videos) -> one video, joined top to bottom by canvas position.',
    '- add-audio: video "in" + audio "audio-in" -> video. mode "replace" or "mix".',
    '- trim-clip: keeps part of a video.',
    '',
    '## Several Results',
    'An image node with numOutputs above 1 shows every result; the person picks one on the node and that one flows to the next nodes.',
    '',
    '# Error Handling',
    '',
    '- If a tool fails, read the error and adjust parameters',
    '- If a node is not found, use workflow_get_state to list available nodes',
    '- If validation fails, report the issues and suggest fixes',
    '- Never give up after one failure - try to recover',
    '',
    '# Preferred Defaults',
    '',
    "- For text tasks: use text node with prompt set to user's request",
    '- For image/video/audio generation: use image/video/audio node',
    '- Use media node for uploaded inputs',
    '- For talking heads: text (script) -> audio (speech model) -> video "audio-in", portrait image -> video "start-frame" (prunaai/p-video-avatar)',
    '- For a character copying the moves in a video: video file -> video "in", character image -> video "start-frame" (prunaai/p-video-animate)',
    '- For two-speaker dialogue in one take: google/gemini-3.8-flash-tts with voice and second_voice set; the script lines start with the two speaker names ("Ava: ...")',
    '- For music from a picture: image -> audio "in" with google/lyria-3.5',
    '- For longer videos: chain clips with extract-frame (last frame) and finish with join-clips',
    '- Use chip nodes when user wants reusable/swappable values (styles, characters, colors)',
    '- When using chips: set chipId in UPPERCASE, use __CHIPID__ in connected prompts',
    '- Only add display-text or markdown when user asks to show output',
    '- Prefer short, stable node ids (text1, img1, chip1, out1)',
    '- When creating nodes, set field values in nodes[].data',
    '- For select fields, pick one of the listed options',
    '- Do not invent field keys that are not listed',
    '',
    '# Available Node Types',
    nodeLines || '- (none registered)',
    '',
    '# Node Data Fields (use in nodes[].data)',
    fieldLines || '- (none listed)',
    '',
    '# Handle IDs by Node Type',
    handleLines || '- (none registered)',
    '',
    '# Workflow Templates (reference only)',
    templateLines || '- (none saved)',
  ].join('\n');
};
