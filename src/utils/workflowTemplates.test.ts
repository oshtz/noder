/**
 * Tests for workflowTemplates utility functions
 */

import { describe, it, expect, vi } from 'vitest';
import {
  workflowTemplates,
  validateTemplates,
  getTemplateById,
  getTemplatesByCategory,
  applyTemplate,
  resolveTemplateInputs,
  type TemplateCategory,
  type TemplateEdge,
  type TemplateNode,
  type WorkflowTemplate,
} from './workflowTemplates';
import { nodeTypes } from '../nodes';
import { getNodeSchema } from '../nodes/nodeSchemas';
import { areTypesCompatible } from '../constants/handleTypes';
import { END_FRAME_HANDLE, REFERENCE_HANDLE, START_FRAME_HANDLE } from '../engine/roles';
import { getEffectiveChipId } from './chips';

describe('workflowTemplates', () => {
  describe('workflowTemplates array', () => {
    it('should have at least one template', () => {
      expect(workflowTemplates.length).toBeGreaterThan(0);
    });

    it('should have templates with required properties', () => {
      workflowTemplates.forEach((template) => {
        expect(template.id).toBeDefined();
        expect(typeof template.id).toBe('string');
        expect(template.name).toBeDefined();
        expect(typeof template.name).toBe('string');
        expect(template.description).toBeDefined();
        expect(template.icon).toBeDefined();
        expect(template.category).toBeDefined();
        expect(['beginner', 'intermediate', 'advanced']).toContain(template.category);
        expect(Array.isArray(template.nodes)).toBe(true);
        expect(Array.isArray(template.edges)).toBe(true);
      });
    });

    it('should have unique template IDs', () => {
      const ids = workflowTemplates.map((t) => t.id);
      const uniqueIds = new Set(ids);
      expect(uniqueIds.size).toBe(ids.length);
    });

    it('should have templates in each category', () => {
      const categories = new Set(workflowTemplates.map((t) => t.category));
      expect(categories.has('beginner')).toBe(true);
      expect(categories.has('intermediate')).toBe(true);
      expect(categories.has('advanced')).toBe(true);
    });
  });

  describe('validateTemplates', () => {
    it('should return issues array', () => {
      const issues = validateTemplates();
      // brand-campaign-mixed intentionally has orphan nodes (standalone images)
      // This is expected behavior for that template
      expect(Array.isArray(issues)).toBe(true);
    });

    it('should detect intentional orphan nodes in brand-campaign-mixed template', () => {
      const issues = validateTemplates();
      // The brand-campaign-mixed template has standalone image nodes by design
      const orphanIssue = issues.find(
        (i) => i.includes('brand-campaign-mixed') && i.includes('orphan')
      );
      expect(orphanIssue).toBeDefined();
    });

    it('should not have duplicate template IDs', () => {
      const issues = validateTemplates();
      const duplicateIdIssue = issues.find((i) => i.includes('Duplicate template IDs'));
      expect(duplicateIdIssue).toBeUndefined();
    });

    it('should not have duplicate node IDs within templates', () => {
      const issues = validateTemplates();
      const duplicateNodeIdIssue = issues.find((i) => i.includes('duplicate node IDs'));
      expect(duplicateNodeIdIssue).toBeUndefined();
    });

    it('should not have edges referencing non-existent nodes', () => {
      const issues = validateTemplates();
      const nonExistentNodeIssue = issues.find((i) => i.includes('non-existent'));
      expect(nonExistentNodeIssue).toBeUndefined();
    });

    it('should not have templates with missing names', () => {
      const issues = validateTemplates();
      const missingNameIssue = issues.find((i) => i.includes('missing name'));
      expect(missingNameIssue).toBeUndefined();
    });
  });

  describe('getTemplateById', () => {
    it('should return template by valid ID', () => {
      const firstTemplate = workflowTemplates[0];
      const result = getTemplateById(firstTemplate.id);
      expect(result).toBeDefined();
      expect(result?.id).toBe(firstTemplate.id);
    });

    it('should return undefined for non-existent ID', () => {
      const result = getTemplateById('non-existent-template-id');
      expect(result).toBeUndefined();
    });

    it('should return undefined for empty ID', () => {
      const result = getTemplateById('');
      expect(result).toBeUndefined();
    });

    it('should return correct template for character-concept-sheet', () => {
      const result = getTemplateById('character-concept-sheet');
      expect(result).toBeDefined();
      expect(result?.name).toBe('Character Concept Sheet');
      expect(result?.category).toBe('beginner');
    });

    it('should return correct template for ai-prompt-to-image', () => {
      const result = getTemplateById('ai-prompt-to-image');
      expect(result).toBeDefined();
      expect(result?.name).toBe('AI Prompt Generator');
    });
  });

  describe('getTemplatesByCategory', () => {
    it('should return beginner templates', () => {
      const result = getTemplatesByCategory('beginner');
      expect(result.length).toBeGreaterThan(0);
      result.forEach((template) => {
        expect(template.category).toBe('beginner');
      });
    });

    it('should return intermediate templates', () => {
      const result = getTemplatesByCategory('intermediate');
      expect(result.length).toBeGreaterThan(0);
      result.forEach((template) => {
        expect(template.category).toBe('intermediate');
      });
    });

    it('should return advanced templates', () => {
      const result = getTemplatesByCategory('advanced');
      expect(result.length).toBeGreaterThan(0);
      result.forEach((template) => {
        expect(template.category).toBe('advanced');
      });
    });

    it('should return empty array for invalid category', () => {
      const result = getTemplatesByCategory('invalid' as TemplateCategory);
      expect(result).toEqual([]);
    });
  });

  describe('applyTemplate', () => {
    const mockHandleRemoveNode = vi.fn();

    it('should return empty arrays for null template', () => {
      const result = applyTemplate(null, mockHandleRemoveNode);
      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });

    it('should return empty arrays for undefined template', () => {
      const result = applyTemplate(undefined, mockHandleRemoveNode);
      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });

    it('should apply template and add onRemove handler to nodes', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      expect(result.nodes.length).toBe(template!.nodes.length);
      result.nodes.forEach((node) => {
        expect(node.data.onRemove).toBe(mockHandleRemoveNode);
      });
    });

    it('should apply template with correct edge processing', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      expect(result.edges.length).toBe(template!.edges.length);
      result.edges.forEach((edge) => {
        expect(edge.animated).toBe(false);
        expect(edge.data?.isProcessing).toBe(false);
      });
    });

    it('should calculate node size based on aspect ratio string', () => {
      // Get a template with image nodes that have aspect_ratio
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      // Find an image node
      const imageNode = result.nodes.find((n) => n.type === 'image');
      expect(imageNode).toBeDefined();
      expect(imageNode?.style).toBeDefined();
      expect(imageNode?.style?.width).toBeGreaterThan(0);
      expect(imageNode?.style?.height).toBeGreaterThan(0);
    });

    it('should handle 16:9 aspect ratio', () => {
      const template = getTemplateById('thumbnail-generator');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const imageNode = result.nodes.find((n) => n.type === 'image');
      expect(imageNode).toBeDefined();
      // 16:9 ratio with base width 360 would give height of about 202
      expect(imageNode?.style?.width).toBe(360);
      expect(imageNode?.style?.height).toBeGreaterThan(150);
      expect(imageNode?.style?.height).toBeLessThan(300);
    });

    it('should handle 1:1 aspect ratio', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const imageNode = result.nodes.find(
        (n) => n.type === 'image' && n.data?.aspect_ratio === '1:1'
      );
      expect(imageNode).toBeDefined();
      // 1:1 ratio means width and height should be equal
      expect(imageNode?.style?.width).toBe(360);
      expect(imageNode?.style?.height).toBe(360);
    });

    it('should preserve existing node data', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const textNode = result.nodes.find((n) => n.type === 'text');
      expect(textNode).toBeDefined();
      expect(textNode?.data.prompt).toBeDefined();
      expect(textNode?.data.systemPrompt).toBeDefined();
    });

    it('should handle chip nodes', () => {
      const template = getTemplateById('character-concept-sheet');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const chipNode = result.nodes.find((n) => n.type === 'chip');
      expect(chipNode).toBeDefined();
      expect(chipNode?.data.chipId).toBeDefined();
      expect(chipNode?.data.content).toBeDefined();
    });

    it('should handle upscaler nodes', () => {
      const template = getTemplateById('character-concept-sheet');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const upscalerNode = result.nodes.find((n) => n.type === 'upscaler');
      expect(upscalerNode).toBeDefined();
      expect(upscalerNode?.data.scale).toBeDefined();
    });

    it('should deep clone template data to avoid mutations', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const originalPrompt = template!.nodes[0]?.data?.prompt;
      const result = applyTemplate(template!, mockHandleRemoveNode);

      // Modify the result
      result.nodes[0].data.prompt = 'modified';

      // Original should be unchanged
      expect(template!.nodes[0]?.data?.prompt).toBe(originalPrompt);
    });

    it('should handle templates with multiple chips', () => {
      const template = getTemplateById('animation-keyframes');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const chipNodes = result.nodes.filter((n) => n.type === 'chip');
      expect(chipNodes.length).toBe(2); // CHARACTER and STYLE chips
    });

    it('should handle 21:9 aspect ratio for cinematic frames', () => {
      const template = getTemplateById('storyboard-sequence');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const imageNode = result.nodes.find(
        (n) => n.type === 'image' && n.data?.aspect_ratio === '21:9'
      );
      expect(imageNode).toBeDefined();
      // 21:9 ratio is ultra-wide, height should be clamped
      expect(imageNode?.style?.width).toBe(360);
      expect(imageNode?.style?.height).toBeGreaterThanOrEqual(200);
    });

    it('should handle 3:2 aspect ratio', () => {
      const template = getTemplateById('brand-photo-generator');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const imageNode = result.nodes.find(
        (n) => n.type === 'image' && n.data?.aspect_ratio === '3:2'
      );
      expect(imageNode).toBeDefined();
      // 3:2 ratio with base width 360 would give height of 240
      expect(imageNode?.style?.width).toBe(360);
      expect(imageNode?.style?.height).toBe(240);
    });

    it('should handle 3:4 aspect ratio (portrait)', () => {
      const template = getTemplateById('character-concept-sheet');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const imageNode = result.nodes.find(
        (n) => n.type === 'image' && n.data?.aspect_ratio === '3:4'
      );
      expect(imageNode).toBeDefined();
      // 3:4 ratio with base width 360 would give height of 480
      expect(imageNode?.style?.width).toBe(360);
      expect(imageNode?.style?.height).toBe(480);
    });

    it('should handle 4:3 aspect ratio', () => {
      const template = getTemplateById('editorial-photo-series');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      const imageNode = result.nodes.find(
        (n) => n.type === 'image' && n.data?.aspect_ratio === '4:3'
      );
      expect(imageNode).toBeDefined();
      // 4:3 ratio with base width 360 would give height of 270
      expect(imageNode?.style?.width).toBe(360);
      expect(imageNode?.style?.height).toBe(270);
    });

    it('should preserve node position', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      result.nodes.forEach((node, index) => {
        expect(node.position).toEqual(template!.nodes[index].position);
      });
    });

    it('should preserve node id', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      result.nodes.forEach((node, index) => {
        expect(node.id).toBe(template!.nodes[index].id);
      });
    });

    it('should preserve edge structure', () => {
      const template = getTemplateById('ai-prompt-to-image');
      expect(template).toBeDefined();

      const result = applyTemplate(template!, mockHandleRemoveNode);

      result.edges.forEach((edge, index) => {
        expect(edge.id).toBe(template!.edges[index].id);
        expect(edge.source).toBe(template!.edges[index].source);
        expect(edge.target).toBe(template!.edges[index].target);
        expect(edge.sourceHandle).toBe(template!.edges[index].sourceHandle);
        expect(edge.targetHandle).toBe(template!.edges[index].targetHandle);
      });
    });
  });

  describe('template node validation', () => {
    it('should have valid node IDs in all templates', () => {
      workflowTemplates.forEach((template) => {
        const nodeIds = template.nodes.map((n) => n.id);
        const uniqueNodeIds = new Set(nodeIds);
        expect(uniqueNodeIds.size).toBe(nodeIds.length);
      });
    });

    it('should have edges referencing existing nodes', () => {
      workflowTemplates.forEach((template) => {
        const nodeIds = new Set(template.nodes.map((n) => n.id));
        template.edges.forEach((edge) => {
          expect(nodeIds.has(edge.source)).toBe(true);
          expect(nodeIds.has(edge.target)).toBe(true);
        });
      });
    });

    it('should have valid node types', () => {
      const validTypes = [
        'text',
        'image',
        'video',
        'audio',
        'chip',
        'upscaler',
        'media',
        'markdown',
        'group',
        'displayText',
        'list',
        'element',
        'extract-frame',
        'join-clips',
        'add-audio',
        'trim-clip',
      ];
      workflowTemplates.forEach((template) => {
        template.nodes.forEach((node) => {
          expect(validTypes).toContain(node.type);
        });
      });
    });

    it('should have valid positions for all nodes', () => {
      workflowTemplates.forEach((template) => {
        template.nodes.forEach((node) => {
          expect(typeof node.position.x).toBe('number');
          expect(typeof node.position.y).toBe('number');
          expect(node.position.x).toBeGreaterThanOrEqual(0);
          expect(node.position.y).toBeGreaterThanOrEqual(0);
        });
      });
    });

    it('should have execution order defined for nodes that need it', () => {
      workflowTemplates.forEach((template) => {
        const hasEdges = template.edges.length > 0;
        if (hasEdges) {
          template.nodes.forEach((node) => {
            expect(node.data.executionOrder).toBeDefined();
            expect(typeof node.data.executionOrder).toBe('number');
          });
        }
      });
    });
  });

  describe('specific template tests', () => {
    describe('character-concept-sheet', () => {
      it('should have correct structure', () => {
        const template = getTemplateById('character-concept-sheet');
        expect(template).toBeDefined();
        expect(template?.nodes.length).toBe(5); // 1 chip, 2 images, 2 upscalers
        expect(template?.edges.length).toBe(4);
      });

      it('should have chip connected to both images', () => {
        const template = getTemplateById('character-concept-sheet');
        expect(template).toBeDefined();

        const chipEdges = template!.edges.filter((e) => e.source === 'chip-character');
        expect(chipEdges.length).toBe(2);
      });
    });

    describe('concept-variations', () => {
      it('should have text node connected to multiple images', () => {
        const template = getTemplateById('concept-variations');
        expect(template).toBeDefined();

        const textEdges = template!.edges.filter((e) => e.source === 'text-1');
        expect(textEdges.length).toBe(3); // Connected to 3 image nodes
      });
    });

    describe('brand-campaign-mixed', () => {
      it('should have both connected and standalone image nodes', () => {
        const template = getTemplateById('brand-campaign-mixed');
        expect(template).toBeDefined();

        // Should have 1 text, 3 images, 1 upscaler
        expect(template!.nodes.length).toBe(5);

        // Only 2 edges (text->image-1, image-1->upscaler)
        expect(template!.edges.length).toBe(2);

        // image-2 and image-3 are standalone
        const connectedTargets = new Set(template!.edges.map((e) => e.target));
        expect(connectedTargets.has('image-2')).toBe(false);
        expect(connectedTargets.has('image-3')).toBe(false);
      });
    });
  });
});

// =============================================================================
// Wiring: templates are placed on the canvas as they are, so every edge has to
// name handles the node types really have.
// =============================================================================

interface HandleDef {
  id: string;
  type: string;
  dataType?: string;
}

/** The templates built from inputs, lists, elements and the media tools. */
const PIPELINE_IDS = [
  'image-edit-chain',
  'photo-to-music-video',
  'two-voice-podcast',
  'talking-head',
  'motion-transfer',
  'one-clip-many-looks',
  'product-ad',
  'long-video-extension',
  'brief-to-animatic',
  'consistent-character-short',
];

const GENERATION_TYPES = new Set(['text', 'image', 'upscaler', 'video', 'audio']);
const VIDEO_TOOL_TYPES = new Set(['join-clips', 'add-audio', 'trim-clip']);
const PER_ITEM_TOOL_TYPES = new Set(['extract-frame', 'add-audio', 'trim-clip']);

const templateCases = workflowTemplates.map((template) => [template.id, template] as const);
const pipelineCases = templateCases.filter(([id]) => PIPELINE_IDS.includes(id));
const inputTemplateCases = templateCases.filter(([, template]) => (template.inputs || []).length);

const pipeline = (id: string): WorkflowTemplate => {
  const template = getTemplateById(id);
  if (!template) throw new Error(`Template "${id}" is missing`);
  return template;
};

const nodeOf = (template: WorkflowTemplate, nodeId: string): TemplateNode | undefined =>
  template.nodes.find((node) => node.id === nodeId);

const mustNode = (template: WorkflowTemplate, nodeId: string): TemplateNode => {
  const node = nodeOf(template, nodeId);
  if (!node) throw new Error(`${template.id}: node "${nodeId}" is missing`);
  return node;
};

/** A node's handles: its own when the template data carries some, else those of its type. */
const handlesOf = (node: TemplateNode): HandleDef[] => {
  const own = node.data.handles;
  if (Array.isArray(own)) return own as HandleDef[];
  return (nodeTypes[node.type]?.defaultData.handles || []) as HandleDef[];
};

const sourceHandleOf = (node: TemplateNode, handleId: string): HandleDef | undefined =>
  handlesOf(node).find(
    (handle) => handle.id === handleId && (handle.type === 'source' || handle.type === 'output')
  );

const targetHandleOf = (node: TemplateNode, handleId: string): HandleDef | undefined =>
  handlesOf(node).find(
    (handle) => handle.id === handleId && (handle.type === 'target' || handle.type === 'input')
  );

const incoming = (template: WorkflowTemplate, nodeId: string): TemplateEdge[] =>
  template.edges.filter((edge) => edge.target === nodeId);

const outgoing = (template: WorkflowTemplate, nodeId: string): TemplateEdge[] =>
  template.edges.filter((edge) => edge.source === nodeId);

const duplicatesOf = (values: string[]): string[] =>
  values.filter((value, index) => values.indexOf(value) !== index);

const describeEdge = (edge: TemplateEdge): string =>
  `${edge.id} (${edge.source}.${edge.sourceHandle} -> ${edge.target}.${edge.targetHandle})`;

/** True when the node publishes one result per list item. */
const publishesList = (
  template: WorkflowTemplate,
  nodeId: string,
  seen = new Set<string>()
): boolean => {
  if (seen.has(nodeId)) return false;
  seen.add(nodeId);
  const node = nodeOf(template, nodeId);
  if (!node) return false;
  if (node.type === 'list') return true;
  // Join Clips consumes a whole list and publishes a single clip.
  if (node.type === 'join-clips') return false;
  // Generation nodes and the per-item tools run once per item of a connected list.
  if (!GENERATION_TYPES.has(node.type) && !PER_ITEM_TOOL_TYPES.has(node.type)) return false;
  return incoming(template, nodeId).some((edge) => publishesList(template, edge.source, seen));
};

/** The data type a node puts on its output, as far as the template alone tells. */
const publishedType = (node: TemplateNode): string => {
  if (node.type === 'video' || VIDEO_TOOL_TYPES.has(node.type)) return 'video';
  if (node.type === 'image' || node.type === 'upscaler' || node.type === 'extract-frame') {
    return 'image';
  }
  if (node.type === 'media') return String(node.data.mediaType || 'image');
  if (node.type === 'audio') return 'audio';
  if (node.type === 'element') return 'element';
  return 'text';
};

const MENTION = /@([A-Za-z][\w-]*)/g;
/** `@image_1`, `@video_1`: how some models name their own inputs in a prompt. */
const MODEL_INPUT_TOKEN = /^(image|video|audio)_\d+$/;

const mentionsIn = (text: unknown): string[] =>
  typeof text === 'string'
    ? Array.from(text.matchAll(MENTION), (match) => match[1]).filter(
        (name) => !MODEL_INPUT_TOKEN.test(name)
      )
    : [];

/**
 * `@Name` mentions in the prompts a generation node receives (its own prompt
 * and the items of lists connected to it) that no connected element answers.
 */
const unansweredMentions = (
  template: WorkflowTemplate,
  nodes: TemplateNode[] = template.nodes
): string[] => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const problems: string[] = [];
  nodes.forEach((node) => {
    if (!GENERATION_TYPES.has(node.type)) return;
    const sources = incoming(template, node.id)
      .map((edge) => byId.get(edge.source))
      .filter((source): source is TemplateNode => !!source);
    const elementNames = sources
      .filter((source) => source.type === 'element')
      .map((source) => String(source.data.name || '').toLowerCase());
    const mentions = [
      ...mentionsIn(node.data.prompt),
      ...sources
        .filter((source) => source.type === 'list')
        .flatMap((source) => [
          ...mentionsIn(source.data.items),
          ...mentionsIn(source.data.template),
        ]),
    ];
    Array.from(new Set(mentions)).forEach((mention) => {
      if (!elementNames.includes(mention.toLowerCase())) {
        problems.push(`${node.id}: @${mention} has no connected element of that name`);
      }
    });
  });
  return problems;
};

describe('template wiring', () => {
  it.each(templateCases)('%s: every node is of a registered node type', (_id, template) => {
    const unknown = template.nodes
      .filter((node) => !nodeTypes[node.type])
      .map((node) => `${node.id} (${node.type})`);
    expect(unknown).toEqual([]);
  });

  it.each(templateCases)('%s: node ids and edge ids are unique', (_id, template) => {
    expect(duplicatesOf(template.nodes.map((node) => node.id))).toEqual([]);
    expect(duplicatesOf(template.edges.map((edge) => edge.id))).toEqual([]);
  });

  it.each(templateCases)('%s: no connection is made twice', (_id, template) => {
    const connections = template.edges.map(
      (edge) => `${edge.source}.${edge.sourceHandle} -> ${edge.target}.${edge.targetHandle}`
    );
    expect(duplicatesOf(connections)).toEqual([]);
  });

  it.each(templateCases)('%s: every edge joins two nodes of the template', (_id, template) => {
    const dangling = template.edges
      .filter((edge) => !nodeOf(template, edge.source) || !nodeOf(template, edge.target))
      .map(describeEdge);
    expect(dangling).toEqual([]);
  });

  it.each(templateCases)(
    '%s: every edge leaves from an output handle its source node has',
    (_id, template) => {
      const problems = template.edges
        .filter((edge) => {
          const source = nodeOf(template, edge.source);
          return !source || !sourceHandleOf(source, edge.sourceHandle);
        })
        .map(describeEdge);
      expect(problems).toEqual([]);
    }
  );

  it.each(templateCases)(
    '%s: every edge arrives at an input handle its target node has',
    (_id, template) => {
      const problems = template.edges
        .filter((edge) => {
          const target = nodeOf(template, edge.target);
          return !target || !targetHandleOf(target, edge.targetHandle);
        })
        .map(describeEdge);
      expect(problems).toEqual([]);
    }
  );

  it.each(templateCases)(
    '%s: the data types of both ends of every edge are compatible',
    (_id, template) => {
      const problems: string[] = [];
      template.edges.forEach((edge) => {
        const source = nodeOf(template, edge.source);
        const target = nodeOf(template, edge.target);
        const from = source && sourceHandleOf(source, edge.sourceHandle);
        const to = target && targetHandleOf(target, edge.targetHandle);
        if (!from || !to) return; // reported by the handle tests above
        const fromType = from.dataType || 'any';
        const toType = to.dataType || 'any';
        if (!areTypesCompatible(fromType, toType)) {
          problems.push(`${describeEdge(edge)}: ${fromType} cannot feed ${toType}`);
        }
      });
      expect(problems).toEqual([]);
    }
  );

  it.each(templateCases)('%s: the graph has no cycle', (_id, template) => {
    const remaining = new Map(
      template.nodes.map((node) => [node.id, incoming(template, node.id).length])
    );
    const ready = template.nodes
      .filter((node) => remaining.get(node.id) === 0)
      .map((node) => node.id);
    const ordered: string[] = [];
    while (ready.length > 0) {
      const nodeId = ready.shift() as string;
      ordered.push(nodeId);
      outgoing(template, nodeId).forEach((edge) => {
        const left = (remaining.get(edge.target) ?? 0) - 1;
        remaining.set(edge.target, left);
        if (left === 0) ready.push(edge.target);
      });
    }
    expect(ordered.slice().sort()).toEqual(template.nodes.map((node) => node.id).sort());
  });

  it.each(templateCases)(
    '%s: every __CHIP__ placeholder in a prompt is filled by a chip connected to that node',
    (_id, template) => {
      const problems: string[] = [];
      template.nodes.forEach((node) => {
        const prompt = typeof node.data.prompt === 'string' ? node.data.prompt : '';
        const placeholders = Array.from(prompt.matchAll(/__([A-Za-z0-9]+)__/g), (m) => m[1]);
        const connectedChips = incoming(template, node.id)
          .map((edge) => nodeOf(template, edge.source))
          .filter((source): source is TemplateNode => source?.type === 'chip')
          .map((chip) => getEffectiveChipId(chip.id, chip.data.chipId).toLowerCase());
        Array.from(new Set(placeholders)).forEach((placeholder) => {
          if (!connectedChips.includes(placeholder.toLowerCase())) {
            problems.push(`${node.id}: __${placeholder}__ has no connected chip`);
          }
        });
      });
      expect(problems).toEqual([]);
    }
  );

  it.each(templateCases)(
    '%s: every node downstream is numbered after the nodes that feed it',
    (_id, template) => {
      const order = (nodeId: string): number =>
        Number(nodeOf(template, nodeId)?.data.executionOrder);
      const problems = template.edges
        .filter((edge) => !(order(edge.target) > order(edge.source)))
        .map(
          (edge) => `${describeEdge(edge)}: order ${order(edge.source)} -> ${order(edge.target)}`
        );
      expect(problems).toEqual([]);
    }
  );

  it.each(templateCases.filter(([id]) => id !== 'consistent-character-short'))(
    '%s: every @Name in a prompt is answered by an element connected to that node',
    (_id, template) => {
      expect(unansweredMentions(template)).toEqual([]);
    }
  );

  it('the role handles are real inputs of the nodes that take them', () => {
    const imageInputs = (type: string): string[] =>
      (nodeTypes[type].defaultData.handles as HandleDef[])
        .filter((handle) => handle.type === 'target' && handle.dataType === 'image')
        .map((handle) => handle.id);

    expect(imageInputs('video')).toEqual([START_FRAME_HANDLE, END_FRAME_HANDLE, REFERENCE_HANDLE]);
    expect(imageInputs('image')).toEqual([REFERENCE_HANDLE]);
  });
});

describe('template inputs', () => {
  /** Node data the app reads that is not a field of the node's settings form. */
  const EXTRA_FIELDS: Record<string, string[]> = {
    // ElementNode and the executor read the element's own reference images.
    element: ['images'],
  };

  const knownFields = (nodeType: string): string[] => [
    ...(getNodeSchema(nodeType)?.fields || []).map((field) => field.key),
    ...(EXTRA_FIELDS[nodeType] || []),
  ];

  it('each pipeline template asks for inputs', () => {
    const asking = inputTemplateCases.map(([id]) => id);
    expect(PIPELINE_IDS.filter((id) => !asking.includes(id))).toEqual([]);
  });

  it.each(inputTemplateCases)('%s: input ids are unique and labelled', (_id, template) => {
    const inputs = template.inputs || [];
    expect(duplicatesOf(inputs.map((input) => input.id))).toEqual([]);
    expect(inputs.filter((input) => !input.label.trim()).map((input) => input.id)).toEqual([]);
  });

  it.each(inputTemplateCases)(
    '%s: every input points at a node of the template',
    (_id, template) => {
      const missing = (template.inputs || [])
        .filter((input) => !nodeOf(template, input.nodeId))
        .map((input) => `${input.id} -> ${input.nodeId}`);
      expect(missing).toEqual([]);
    }
  );

  it.each(inputTemplateCases)(
    '%s: every input fills a field its node type reads',
    (_id, template) => {
      const problems = (template.inputs || [])
        .filter((input) => {
          const node = nodeOf(template, input.nodeId);
          return !node || !knownFields(node.type).includes(input.field);
        })
        .map((input) => `${input.id} -> ${input.nodeId}.${input.field}`);
      expect(problems).toEqual([]);
    }
  );

  it.each(inputTemplateCases)('%s: no two inputs fill the same field', (_id, template) => {
    const targets = (template.inputs || []).map((input) => `${input.nodeId}.${input.field}`);
    expect(duplicatesOf(targets)).toEqual([]);
  });

  it.each(inputTemplateCases)(
    '%s: the example behind every input has the type the input produces',
    (_id, template) => {
      const problems = (template.inputs || [])
        .filter((input) => {
          const example = nodeOf(template, input.nodeId)?.data[input.field];
          return input.type === 'images' ? !Array.isArray(example) : typeof example !== 'string';
        })
        .map((input) => `${input.id} -> ${input.nodeId}.${input.field}`);
      expect(problems).toEqual([]);
    }
  );

  it.each(inputTemplateCases)(
    '%s: a picked file goes to a media node of the same kind',
    (_id, template) => {
      const problems = (template.inputs || [])
        .filter((input) => input.type === 'image' || input.type === 'video')
        .filter((input) => {
          const node = nodeOf(template, input.nodeId);
          return node?.type !== 'media' || node.data.mediaType !== input.type;
        })
        .map((input) => `${input.id} -> ${input.nodeId}.${input.field}`);
      expect(problems).toEqual([]);
    }
  );
});

describe('validateTemplates (all templates)', () => {
  it('reports nothing but the standalone images of brand-campaign-mixed', () => {
    expect(validateTemplates()).toEqual([
      'brand-campaign-mixed: orphan nodes not connected: image-2, image-3',
    ]);
  });

  it.each(PIPELINE_IDS)('reports no issue for %s', (id) => {
    expect(validateTemplates().filter((issue) => issue.startsWith(`${id}:`))).toEqual([]);
  });
});

// =============================================================================
// Filling in a template
// =============================================================================

const fixtureTemplate = (): WorkflowTemplate => ({
  id: 'fixture',
  name: 'Fixture',
  description: 'A template made for these tests',
  icon: 'star',
  category: 'beginner',
  inputs: [
    { id: 'brief', label: 'Brief', type: 'textarea', nodeId: 'chip', field: 'content' },
    { id: 'name', label: 'Name', type: 'text', nodeId: 'element', field: 'name' },
    { id: 'look', label: 'Look', type: 'textarea', nodeId: 'element', field: 'description' },
    { id: 'photos', label: 'Photos', type: 'images', nodeId: 'element', field: 'images' },
    { id: 'photo', label: 'Photo', type: 'image', nodeId: 'media', field: 'mediaPath' },
  ],
  nodes: [
    {
      id: 'chip',
      type: 'chip',
      position: { x: 0, y: 0 },
      data: { chipId: 'BRIEF', content: 'example brief' },
    },
    {
      id: 'element',
      type: 'element',
      position: { x: 0, y: 200 },
      data: { name: 'Mara', description: 'example look', images: [] },
    },
    {
      id: 'media',
      type: 'media',
      position: { x: 0, y: 400 },
      data: { mediaPath: '', mediaType: 'image' },
    },
    {
      id: 'image',
      type: 'image',
      position: { x: 400, y: 200 },
      data: { prompt: '__BRIEF__ with @Mara', aspect_ratio: '16:9' },
    },
  ],
  edges: [
    { id: 'e-chip', source: 'chip', sourceHandle: 'out', target: 'image', targetHandle: 'in' },
    {
      id: 'e-element',
      source: 'element',
      sourceHandle: 'out',
      target: 'image',
      targetHandle: 'reference',
    },
    { id: 'e-media', source: 'media', sourceHandle: 'out', target: 'image', targetHandle: 'in' },
  ],
});

describe('resolveTemplateInputs', () => {
  it('returns nothing when no values are given', () => {
    expect(resolveTemplateInputs(fixtureTemplate())).toEqual({});
    expect(resolveTemplateInputs(fixtureTemplate(), {})).toEqual({});
  });

  it('returns nothing for a template without inputs', () => {
    const { inputs: _inputs, ...withoutInputs } = fixtureTemplate();
    expect(resolveTemplateInputs(withoutInputs, { brief: 'A new brief' })).toEqual({});
  });

  it('writes a text value to the field of the node the input names', () => {
    expect(resolveTemplateInputs(fixtureTemplate(), { brief: 'A new brief' })).toEqual({
      chip: { content: 'A new brief' },
    });
  });

  it('collects several inputs of one node into one patch', () => {
    expect(
      resolveTemplateInputs(fixtureTemplate(), {
        name: 'Kai',
        look: 'a tall man in a red coat',
        photos: ['/photos/kai-1.png', '/photos/kai-2.png'],
      })
    ).toEqual({
      element: {
        name: 'Kai',
        description: 'a tall man in a red coat',
        images: ['/photos/kai-1.png', '/photos/kai-2.png'],
      },
    });
  });

  it('writes a picked file to its node as a single path', () => {
    expect(resolveTemplateInputs(fixtureTemplate(), { photo: '/photos/me.png' })).toEqual({
      media: { mediaPath: '/photos/me.png' },
    });
  });

  it('leaves out inputs that were left empty, so the template example stays', () => {
    expect(
      resolveTemplateInputs(fixtureTemplate(), {
        brief: '',
        name: '   \n ',
        look: undefined,
        photos: [],
        photo: 'kept.png',
      })
    ).toEqual({ media: { mediaPath: 'kept.png' } });
  });

  it('ignores values for inputs the template does not have', () => {
    expect(
      resolveTemplateInputs(fixtureTemplate(), { nope: 'ignored', brief: 'A new brief' })
    ).toEqual({ chip: { content: 'A new brief' } });
  });

  it('ignores a value of the wrong kind for its input', () => {
    expect(
      resolveTemplateInputs(fixtureTemplate(), {
        // one path where a list of files is expected, and the other way round
        photos: '/photos/kai-1.png',
        photo: ['/photos/me.png'],
        brief: ['not', 'text'],
      })
    ).toEqual({});
  });

  it('changes neither the template nor the values', () => {
    const template = fixtureTemplate();
    const values = { brief: 'A new brief', photos: ['/photos/kai-1.png'] };
    resolveTemplateInputs(template, values);
    expect(template).toEqual(fixtureTemplate());
    expect(values).toEqual({ brief: 'A new brief', photos: ['/photos/kai-1.png'] });
  });
});

describe('applyTemplate with input values', () => {
  const withoutHandler = (node: TemplateNode): Record<string, unknown> => {
    const { onRemove: _onRemove, ...data } = node.data;
    return data;
  };

  it('writes each filled-in value to its node; a renamed element keeps its @mentions', () => {
    const onRemove = vi.fn();
    const { nodes } = applyTemplate(fixtureTemplate(), onRemove, {
      brief: 'A new brief',
      name: 'Kai',
      photos: ['/photos/kai-1.png', '/photos/kai-2.png'],
      photo: '/photos/me.png',
    });

    expect(nodes.map((node) => [node.id, node.data])).toEqual([
      ['chip', { chipId: 'BRIEF', content: 'A new brief', onRemove }],
      [
        'element',
        {
          name: 'Kai',
          description: 'example look',
          images: ['/photos/kai-1.png', '/photos/kai-2.png'],
          onRemove,
        },
      ],
      ['media', { mediaPath: '/photos/me.png', mediaType: 'image', onRemove }],
      ['image', { prompt: '__BRIEF__ with @Kai', aspect_ratio: '16:9', onRemove }],
    ]);
  });

  it('keeps the template examples when the values are omitted or blank', () => {
    const template = fixtureTemplate();
    const omitted = applyTemplate(template, vi.fn());
    const blank = applyTemplate(template, vi.fn(), { brief: '  ', name: '', photos: [] });

    expect(omitted.nodes.map(withoutHandler)).toEqual(template.nodes.map((node) => node.data));
    expect(blank.nodes.map(withoutHandler)).toEqual(template.nodes.map((node) => node.data));
  });

  it('hands every node the remove handler without calling it', () => {
    const onRemove = vi.fn();
    const { nodes } = applyTemplate(fixtureTemplate(), onRemove, { brief: 'A new brief' });

    expect(nodes.map((node) => node.data.onRemove === onRemove)).toEqual([true, true, true, true]);
    expect(onRemove).not.toHaveBeenCalled();
  });

  it('keeps node ids, types and positions', () => {
    const template = fixtureTemplate();
    const { nodes } = applyTemplate(template, vi.fn(), { brief: 'A new brief' });

    expect(nodes.map(({ id, type, position }) => ({ id, type, position }))).toEqual(
      template.nodes.map(({ id, type, position }) => ({ id, type, position }))
    );
  });

  it('sizes nodes: image nodes by aspect ratio, the others by a default', () => {
    const { nodes } = applyTemplate(fixtureTemplate(), vi.fn());

    expect(nodes.map((node) => [node.id, node.style])).toEqual([
      ['chip', { width: 360, height: 300 }],
      ['element', { width: 360, height: 300 }],
      ['media', { width: 360, height: 300 }],
      // 360 wide at 16:9
      ['image', { width: 360, height: 203 }],
    ]);
  });

  it('turns every template edge into an idle custom edge between the placed nodes', () => {
    const template = fixtureTemplate();
    const { nodes, edges } = applyTemplate(template, vi.fn(), { brief: 'A new brief' });

    expect(edges).toEqual(
      template.edges.map((edge) => ({
        ...edge,
        type: 'custom',
        animated: false,
        data: { isProcessing: false },
      }))
    );
    const placed = new Set(nodes.map((node) => node.id));
    expect(edges.filter((edge) => !placed.has(edge.source) || !placed.has(edge.target))).toEqual(
      []
    );
  });

  it('does not change the template it was given', () => {
    const template = fixtureTemplate();
    applyTemplate(template, vi.fn(), {
      brief: 'A new brief',
      photos: ['/photos/kai-1.png'],
      photo: '/photos/me.png',
    });
    expect(template).toEqual(fixtureTemplate());
  });

  it.each(pipelineCases)(
    '%s: placed without values, it is the template as written',
    (_id, template) => {
      const onRemove = vi.fn();
      const { nodes, edges } = applyTemplate(template, onRemove);

      expect(nodes.map((node) => node.id)).toEqual(template.nodes.map((node) => node.id));
      expect(nodes.map(withoutHandler)).toEqual(template.nodes.map((node) => node.data));
      expect(nodes.every((node) => node.data.onRemove === onRemove)).toBe(true);
      expect(
        edges.map(({ id, source, sourceHandle, target, targetHandle }) => ({
          id,
          source,
          sourceHandle,
          target,
          targetHandle,
        }))
      ).toEqual(template.edges);
    }
  );

  const inputCases = pipelineCases.flatMap(([id, template]) =>
    (template.inputs || []).map((input) => [id, input.id, template, input] as const)
  );

  it.each(inputCases)(
    '%s: filling in "%s" changes that one field and nothing else',
    (_id, _inputId, template, input) => {
      const value = input.type === 'images' ? ['/picked/a.png', '/picked/b.png'] : 'filled in';
      const { nodes } = applyTemplate(template, vi.fn(), { [input.id]: value });

      // Renaming an element also renames its @mentions in the example text.
      const owner = template.nodes.find((node) => node.id === input.nodeId);
      const oldName = owner?.type === 'element' && input.field === 'name' ? owner.data.name : null;
      const renamed = (data: Record<string, unknown>): Record<string, unknown> =>
        typeof oldName === 'string'
          ? Object.fromEntries(
              Object.entries(data).map(([key, entry]) => [
                key,
                typeof entry === 'string' ? entry.split(`@${oldName}`).join(`@${value}`) : entry,
              ])
            )
          : data;

      const expected = template.nodes.map((node) =>
        node.id === input.nodeId ? { ...node.data, [input.field]: value } : renamed(node.data)
      );
      expect(nodes.map(withoutHandler)).toEqual(expected);
    }
  );

  it('image-edit-chain: the photo becomes the media file and the edits become the prompts', () => {
    const { nodes } = applyTemplate(pipeline('image-edit-chain'), vi.fn(), {
      photo: '/photos/portrait.jpg',
      'edit-1': 'Make it night',
      'edit-2': 'Add snow',
    });
    const data = (nodeId: string): Record<string, unknown> =>
      nodes.find((node) => node.id === nodeId)?.data || {};

    expect(data('media-source').mediaPath).toBe('/photos/portrait.jpg');
    expect(data('media-source').mediaType).toBe('image');
    expect(data('image-edit-1').prompt).toBe('Make it night');
    expect(data('image-edit-2').prompt).toBe('Add snow');
    expect(data('image-edit-1').model).toBe('google/nano-banana-2.1');
  });

  it('motion-transfer: the picked clip becomes the performance video', () => {
    const { nodes } = applyTemplate(pipeline('motion-transfer'), vi.fn(), {
      performance: '/clips/dance.mp4',
      character: 'A knight in shining armour',
    });
    const data = (nodeId: string): Record<string, unknown> =>
      nodes.find((node) => node.id === nodeId)?.data || {};

    expect(data('media-performance').mediaPath).toBe('/clips/dance.mp4');
    expect(data('media-performance').mediaType).toBe('video');
    expect(data('image-character').prompt).toBe('A knight in shining armour');
  });

  it('product-ad: description and photos go to the product element, the line to the voice', () => {
    const { nodes } = applyTemplate(pipeline('product-ad'), vi.fn(), {
      product: 'a red enamel mug',
      photos: ['/photos/mug-1.png', '/photos/mug-2.png'],
      voiceover: 'Mornings, sorted.',
    });
    const data = (nodeId: string): Record<string, unknown> =>
      nodes.find((node) => node.id === nodeId)?.data || {};

    expect(data('element-product').name).toBe('Product');
    expect(data('element-product').description).toBe('a red enamel mug');
    expect(data('element-product').images).toEqual(['/photos/mug-1.png', '/photos/mug-2.png']);
    expect(data('audio-voice').prompt).toBe('Mornings, sorted.');
    expect(data('audio-music').prompt).toBe(
      'Instrumental only, no vocals. Uplifting minimal electronic bed, warm pads, light percussion, 100 bpm'
    );
  });

  it('consistent-character-short: scenes replace the list items', () => {
    const { nodes } = applyTemplate(pipeline('consistent-character-short'), vi.fn(), {
      scenes: '@Mara opens a door\n@Mara climbs the stairs',
    });
    const list = nodes.find((node) => node.id === 'list-scenes');

    expect(list?.data.items).toBe('@Mara opens a door\n@Mara climbs the stairs');
    expect(list?.data.mode).toBe('lines');
    expect(list?.data.template).toBe('{item}. Cinematic film still, 35mm');
  });

  it('consistent-character-short: renaming the character keeps the example scenes pointing at it', () => {
    // Skipped: suspected source bug. The "name" input renames the element, but
    // the example scenes kept for a blank "scenes" input still say @Mara, which
    // no element answers any more.
    const template = pipeline('consistent-character-short');
    const { nodes } = applyTemplate(template, vi.fn(), { name: 'Kai' });

    expect(unansweredMentions(template, nodes).filter((line) => line.startsWith('image-'))).toEqual(
      []
    );
  });
});

// =============================================================================
// The pipeline templates: wiring that decides what a run does
// =============================================================================

describe('pipeline templates', () => {
  it('come first, in this order', () => {
    expect(workflowTemplates.slice(0, PIPELINE_IDS.length).map((t) => t.id)).toEqual(PIPELINE_IDS);
  });

  it.each(pipelineCases)(
    '%s: every node is numbered by its depth in the graph',
    (_id, template) => {
      const depth = (nodeId: string): number =>
        1 + Math.max(0, ...incoming(template, nodeId).map((edge) => depth(edge.source)));
      expect(template.nodes.map((node) => [node.id, node.data.executionOrder])).toEqual(
        template.nodes.map((node) => [node.id, depth(node.id)])
      );
    }
  );

  it.each(pipelineCases)('%s: every model named on a node is an owner/name id', (_id, template) => {
    const problems = template.nodes
      .filter((node) => 'model' in node.data)
      .filter(
        (node) => typeof node.data.model !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(node.data.model)
      )
      .map((node) => `${node.id}: ${String(node.data.model)}`);
    expect(problems).toEqual([]);
  });

  it.each(pipelineCases)(
    '%s: nodes that get a role image or an element name the model they were built for',
    (_id, template) => {
      const roleHandles = [START_FRAME_HANDLE, END_FRAME_HANDLE, REFERENCE_HANDLE, 'audio-in'];
      const problems = template.nodes
        .filter((node) => GENERATION_TYPES.has(node.type))
        .filter((node) =>
          incoming(template, node.id).some((edge) => roleHandles.includes(edge.targetHandle))
        )
        .filter((node) => typeof node.data.model !== 'string' || !node.data.model.trim())
        .map((node) => node.id);
      expect(problems).toEqual([]);
    }
  );

  it.each(pipelineCases)(
    '%s: an image enters a video node as its start frame, an element as a reference',
    (_id, template) => {
      const problems: string[] = [];
      template.edges.forEach((edge) => {
        const source = mustNode(template, edge.source);
        const target = mustNode(template, edge.target);
        const kind = publishedType(source);
        let expected = 'in';
        if (kind === 'element') expected = REFERENCE_HANDLE;
        else if (target.type === 'video' && kind === 'image') expected = START_FRAME_HANDLE;
        else if (target.type === 'video' && kind === 'audio') expected = 'audio-in';
        else if (target.type === 'add-audio' && kind === 'audio') expected = 'audio-in';
        if (edge.targetHandle !== expected) {
          problems.push(`${describeEdge(edge)}: expected ${expected}`);
        }
      });
      expect(problems).toEqual([]);
    }
  );

  it.each(pipelineCases)('%s: elements only feed image and video nodes', (_id, template) => {
    const problems = template.edges
      .filter((edge) => mustNode(template, edge.source).type === 'element')
      .filter((edge) => !['image', 'video'].includes(mustNode(template, edge.target).type))
      .map(describeEdge);
    expect(problems).toEqual([]);
  });

  it.each(pipelineCases)('%s: every list is usable as written', (_id, template) => {
    const problems: string[] = [];
    template.nodes
      .filter((node) => node.type === 'list')
      .forEach((list) => {
        const { items, mode, maxItems, template: wrap } = list.data;
        const hasText = incoming(template, list.id).some(
          (edge) => mustNode(template, edge.source).type === 'text'
        );
        if (!hasText && !(typeof items === 'string' && items.trim())) {
          problems.push(`${list.id}: no items and no connected text`);
        }
        if (!['auto', 'lines', 'paragraphs', 'json'].includes(String(mode))) {
          problems.push(`${list.id}: mode ${String(mode)}`);
        }
        if (typeof maxItems !== 'number' || maxItems < 1 || maxItems > 24) {
          problems.push(`${list.id}: maxItems ${String(maxItems)}`);
        }
        if (typeof wrap === 'string' && wrap.trim() && !wrap.includes('{item}')) {
          problems.push(`${list.id}: template without {item}`);
        }
        const consumers = outgoing(template, list.id).map(
          (edge) => mustNode(template, edge.target).type
        );
        if (consumers.length === 0 || consumers.some((type) => !GENERATION_TYPES.has(type))) {
          problems.push(`${list.id}: feeds ${consumers.join(', ') || 'nothing'}`);
        }
      });
    expect(problems).toEqual([]);
  });

  it.each(pipelineCases)(
    '%s: Join Clips gets at least two clips, or one node that makes a clip per list item',
    (_id, template) => {
      const problems: string[] = [];
      template.nodes
        .filter((node) => node.type === 'join-clips')
        .forEach((join) => {
          const clips = incoming(template, join.id);
          const notVideo = clips.filter(
            (edge) => publishedType(mustNode(template, edge.source)) !== 'video'
          );
          if (notVideo.length > 0) problems.push(`${join.id}: ${notVideo.map(describeEdge)}`);
          const enough =
            clips.length >= 2 || clips.some((edge) => publishesList(template, edge.source));
          if (!enough) problems.push(`${join.id}: ${clips.length} clip(s), none of them a list`);
        });
      expect(problems).toEqual([]);
    }
  );

  it.each(pipelineCases)(
    '%s: Add Audio gets one single video and one single audio track',
    (_id, template) => {
      const problems: string[] = [];
      template.nodes
        .filter((node) => node.type === 'add-audio')
        .forEach((mixer) => {
          const edges = incoming(template, mixer.id);
          const video = edges.filter((edge) => edge.targetHandle === 'in');
          const audio = edges.filter((edge) => edge.targetHandle === 'audio-in');
          if (edges.length !== 2 || video.length !== 1 || audio.length !== 1) {
            problems.push(`${mixer.id}: ${edges.map(describeEdge).join('; ')}`);
            return;
          }
          const videoSource = mustNode(template, video[0].source);
          const audioSource = mustNode(template, audio[0].source);
          if (publishedType(videoSource) !== 'video') problems.push(`${mixer.id}: video input`);
          if (audioSource.type !== 'audio') problems.push(`${mixer.id}: audio input`);
          if (!['replace', 'mix'].includes(String(mixer.data.mode))) {
            problems.push(`${mixer.id}: mode ${String(mixer.data.mode)}`);
          }
        });
      expect(problems).toEqual([]);
    }
  );

  it.each(pipelineCases)(
    '%s: Extract Frame and Trim Clip get exactly one video',
    (_id, template) => {
      const problems = template.nodes
        .filter((node) => node.type === 'extract-frame' || node.type === 'trim-clip')
        .filter((tool) => {
          const edges = incoming(template, tool.id);
          return (
            edges.length !== 1 ||
            edges[0].targetHandle !== 'in' ||
            publishedType(mustNode(template, edges[0].source)) !== 'video'
          );
        })
        .map((tool) => tool.id);
      expect(problems).toEqual([]);
    }
  );

  it('consistent-character-short: every @Name in a prompt is answered by an element connected to that node', () => {
    // Skipped: suspected source bug. The scene list (items say @Mara) also feeds
    // video-scenes, which has no element connected, so the video prompt keeps a
    // literal "@Mara".
    expect(unansweredMentions(pipeline('consistent-character-short'))).toEqual([]);
  });

  describe('image-edit-chain', () => {
    const template = pipeline('image-edit-chain');

    it('edits the photo twice, each edit starting from the result before, then upscales', () => {
      const chain = ['media-source', 'image-edit-1', 'image-edit-2', 'upscaler-final'];
      expect(template.nodes.map((node) => node.id)).toEqual(chain);
      expect(template.edges.map((edge) => [edge.source, edge.target, edge.targetHandle])).toEqual([
        ['media-source', 'image-edit-1', 'in'],
        ['image-edit-1', 'image-edit-2', 'in'],
        ['image-edit-2', 'upscaler-final', 'in'],
      ]);
    });

    it('starts from an image file and edits with an image-editing model', () => {
      expect(mustNode(template, 'media-source').data.mediaType).toBe('image');
      expect(mustNode(template, 'image-edit-1').data.model).toBe('google/nano-banana-2.1');
      expect(mustNode(template, 'image-edit-2').data.model).toBe('google/nano-banana-2.1');
      expect(mustNode(template, 'upscaler-final').data.model).toBe('prunaai/p-image-upscale');
    });
  });

  describe('photo-to-music-video', () => {
    const template = pipeline('photo-to-music-video');

    it('shows the photo to the music model and animates it from the first frame', () => {
      expect(
        incoming(template, 'audio-song').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([['media-photo', 'in']]);
      expect(mustNode(template, 'audio-song').data.model).toBe('google/lyria-3.5');
      expect(
        incoming(template, 'video-motion').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([['media-photo', START_FRAME_HANDLE]]);
      expect(mustNode(template, 'video-motion').data.model).toBe('kwaivgi/kling-v4-flash');
    });

    it('replaces the clip sound with the song', () => {
      expect(
        incoming(template, 'add-song').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['video-motion', 'in'],
        ['audio-song', 'audio-in'],
      ]);
      expect(mustNode(template, 'add-song').data.mode).toBe('replace');
    });
  });

  describe('two-voice-podcast', () => {
    const template = pipeline('two-voice-podcast');

    it('speaks the written dialogue with two voices', () => {
      const voice = mustNode(template, 'audio-dialogue');
      expect(incoming(template, 'audio-dialogue').map((edge) => edge.source)).toEqual([
        'text-dialogue',
      ]);
      expect(voice.data.prompt).toBe('');
      expect(voice.data.model).toBe('google/gemini-3.8-flash-tts');
      expect(voice.data.voice).not.toBe(voice.data.second_voice);
    });

    it('asks for lines that start with the two speaker names the voice model expects', () => {
      const prompt = String(mustNode(template, 'text-dialogue').data.prompt);
      expect(prompt).toContain('"Ava:"');
      expect(prompt).toContain('"Leo:"');
      expect(prompt).toContain('__TOPIC__');
    });

    it('draws cover art from the same topic', () => {
      expect(incoming(template, 'image-cover').map((edge) => edge.source)).toEqual(['chip-topic']);
      expect(String(mustNode(template, 'image-cover').data.prompt)).toContain('__TOPIC__');
    });
  });

  describe('motion-transfer', () => {
    const template = pipeline('motion-transfer');

    it('gives the motion model the clip as its video and the character as its image', () => {
      expect(
        incoming(template, 'video-performance').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['media-performance', 'in'],
        ['image-character', START_FRAME_HANDLE],
      ]);
      expect(mustNode(template, 'media-performance').data.mediaType).toBe('video');
      expect(mustNode(template, 'video-performance').data.model).toBe('prunaai/p-video-animate');
    });
  });

  describe('one-clip-many-looks', () => {
    const template = pipeline('one-clip-many-looks');

    it('restyles the clip once per look and joins the versions', () => {
      expect(
        incoming(template, 'video-restyle').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['media-clip', 'in'],
        ['list-looks', 'in'],
      ]);
      expect(mustNode(template, 'video-restyle').data.model).toBe('kwaivgi/kling-v4-flash');
      expect(String(mustNode(template, 'list-looks').data.template)).toContain('@video_1');
      expect(String(mustNode(template, 'list-looks').data.items).split('\n')).toHaveLength(3);
      expect(publishesList(template, 'video-restyle')).toBe(true);
      expect(incoming(template, 'join-reel').map((edge) => edge.source)).toEqual(['video-restyle']);
    });
  });

  describe('talking-head', () => {
    const template = pipeline('talking-head');

    it('speaks the written script: the voice has no prompt of its own', () => {
      expect(incoming(template, 'audio-voice').map((edge) => edge.source)).toEqual(['text-script']);
      expect(mustNode(template, 'audio-voice').data.prompt).toBe('');
      expect(mustNode(template, 'audio-voice').data.model).toBe('google/gemini-3.8-flash-tts');
      expect(mustNode(template, 'audio-voice').data.style).toBeTruthy();
    });

    it('gives the lip-sync model the portrait as start frame and the speech as audio', () => {
      expect(
        incoming(template, 'video-talk').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['image-portrait', START_FRAME_HANDLE],
        ['audio-voice', 'audio-in'],
      ]);
      expect(mustNode(template, 'video-talk').data.model).toBe('prunaai/p-video-avatar');
    });

    it('puts the topic into the script prompt through its chip', () => {
      expect(mustNode(template, 'chip-topic').data.chipId).toBe('TOPIC');
      expect(String(mustNode(template, 'text-script').data.prompt)).toContain('__TOPIC__');
      expect(incoming(template, 'text-script').map((edge) => edge.source)).toEqual(['chip-topic']);
    });
  });

  describe('product-ad', () => {
    const template = pipeline('product-ad');

    it('shows the product element to both shots, which mention it by name', () => {
      expect(mustNode(template, 'element-product').data.name).toBe('Product');
      ['image-hero', 'image-lifestyle'].forEach((nodeId) => {
        expect(incoming(template, nodeId).map((edge) => [edge.source, edge.targetHandle])).toEqual([
          ['element-product', REFERENCE_HANDLE],
        ]);
        expect(String(mustNode(template, nodeId).data.prompt)).toContain('@Product');
        expect(mustNode(template, nodeId).data.model).toBe('google/nano-banana-2.1');
      });
    });

    it('animates each shot from its own frame, with the product photos as references', () => {
      expect(
        incoming(template, 'video-hero').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['image-hero', START_FRAME_HANDLE],
        ['element-product', REFERENCE_HANDLE],
      ]);
      expect(
        incoming(template, 'video-lifestyle').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['image-lifestyle', START_FRAME_HANDLE],
        ['element-product', REFERENCE_HANDLE],
      ]);
      expect(mustNode(template, 'video-hero').data.model).toBe('kwaivgi/kling-v4-flash');
      expect(mustNode(template, 'video-lifestyle').data.model).toBe('kwaivgi/kling-v4-flash');
    });

    it('joins the hero shot before the lifestyle shot (top to bottom on the canvas)', () => {
      const clips = incoming(template, 'join-shots').map((edge) => mustNode(template, edge.source));
      const topToBottom = clips
        .slice()
        .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
        .map((node) => node.id);
      expect(topToBottom).toEqual(['video-hero', 'video-lifestyle']);
    });

    it('replaces the sound with the voiceover, then mixes the music under it', () => {
      expect(
        incoming(template, 'add-voice').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['join-shots', 'in'],
        ['audio-voice', 'audio-in'],
      ]);
      expect(mustNode(template, 'add-voice').data.mode).toBe('replace');
      expect(
        incoming(template, 'add-music').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['add-voice', 'in'],
        ['audio-music', 'audio-in'],
      ]);
      expect(mustNode(template, 'add-music').data.mode).toBe('mix');
      expect(mustNode(template, 'audio-voice').data.model).toBe('google/gemini-3.8-flash-tts');
      expect(mustNode(template, 'audio-music').data.model).toBe('google/lyria-3.5');
    });
  });

  describe('long-video-extension', () => {
    const template = pipeline('long-video-extension');

    it('starts every clip on the last frame of the clip before it', () => {
      expect(
        ['video-1', 'video-2', 'video-3'].map((nodeId) =>
          incoming(template, nodeId).map((edge) => [edge.source, edge.targetHandle])
        )
      ).toEqual([
        [['image-start', START_FRAME_HANDLE]],
        [['frame-1', START_FRAME_HANDLE]],
        [['frame-2', START_FRAME_HANDLE]],
      ]);
      expect(incoming(template, 'frame-1').map((edge) => edge.source)).toEqual(['video-1']);
      expect(incoming(template, 'frame-2').map((edge) => edge.source)).toEqual(['video-2']);
      expect(mustNode(template, 'frame-1').data.position).toBe('last');
      expect(mustNode(template, 'frame-2').data.position).toBe('last');
    });

    it('joins the three clips in story order (top to bottom, then left to right)', () => {
      const clips = incoming(template, 'join-all').map((edge) => mustNode(template, edge.source));
      const canvasOrder = clips
        .slice()
        .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
        .map((node) => node.id);
      expect(canvasOrder).toEqual(['video-1', 'video-2', 'video-3']);
    });

    it('uses a video model that takes a start frame', () => {
      expect(
        ['video-1', 'video-2', 'video-3'].map((nodeId) => mustNode(template, nodeId).data.model)
      ).toEqual([
        'bytedance/seedance-2.0-fast',
        'bytedance/seedance-2.0-fast',
        'bytedance/seedance-2.0-fast',
      ]);
    });
  });

  describe('brief-to-animatic', () => {
    const template = pipeline('brief-to-animatic');

    it('splits the written shot list instead of typed items', () => {
      const list = mustNode(template, 'list-shots');
      expect(incoming(template, 'list-shots').map((edge) => edge.source)).toEqual(['text-shots']);
      expect(list.data.items).toBe('');
      expect(list.data.mode).toBe('auto');
      expect(list.data.maxItems).toBe(4);
      expect(list.data.template).toBe('{item}. Cinematic film still, warm colour grade');
      expect(String(mustNode(template, 'text-shots').data.prompt)).toContain('__BRIEF__');
      expect(mustNode(template, 'chip-brief').data.chipId).toBe('BRIEF');
    });

    it('makes a frame and a clip per shot: the shot is the prompt, the frame the start frame', () => {
      expect(
        incoming(template, 'image-frames').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([['list-shots', 'in']]);
      expect(
        incoming(template, 'video-shots').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['list-shots', 'in'],
        ['image-frames', START_FRAME_HANDLE],
      ]);
      // The prompts come from the list, not from the nodes themselves.
      expect(mustNode(template, 'image-frames').data.prompt).toBe('');
      expect(mustNode(template, 'video-shots').data.prompt).toBe('');
      expect(publishesList(template, 'image-frames')).toBe(true);
      expect(publishesList(template, 'video-shots')).toBe(true);
    });

    it('joins the clips into one cut and lays the music over it', () => {
      expect(incoming(template, 'join-cut').map((edge) => edge.source)).toEqual(['video-shots']);
      expect(publishesList(template, 'join-cut')).toBe(false);
      expect(
        incoming(template, 'add-music').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['join-cut', 'in'],
        ['audio-music', 'audio-in'],
      ]);
      expect(mustNode(template, 'audio-music').data.model).toBe('google/lyria-3.5');
    });

    it('drafts cheaply: fast frames and the video model in draft mode', () => {
      expect(mustNode(template, 'image-frames').data.model).toBe('prunaai/p-image');
      expect(mustNode(template, 'video-shots').data.model).toBe('prunaai/p-video');
      expect(mustNode(template, 'video-shots').data.draft).toBe(true);
    });
  });

  describe('consistent-character-short', () => {
    const template = pipeline('consistent-character-short');

    it('draws every scene with the character element as reference', () => {
      expect(
        incoming(template, 'image-scenes').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['list-scenes', 'in'],
        ['element-character', REFERENCE_HANDLE],
      ]);
      expect(mustNode(template, 'image-scenes').data.model).toBe('google/nano-banana-2.1');
      expect(mustNode(template, 'image-scenes').data.prompt).toBe('');
    });

    it('has three example scenes, each naming the example character', () => {
      const list = mustNode(template, 'list-scenes');
      const scenes = String(list.data.items).split('\n');
      expect(scenes).toHaveLength(3);
      expect(scenes.every((scene) => scene.startsWith('@Mara '))).toBe(true);
      expect(mustNode(template, 'element-character').data.name).toBe('Mara');
      expect(list.data.mode).toBe('lines');
      expect(list.data.maxItems).toBe(6);
    });

    it('animates every scene from its frame and joins the clips', () => {
      expect(
        incoming(template, 'video-scenes').map((edge) => [edge.source, edge.targetHandle])
      ).toEqual([
        ['list-scenes', 'in'],
        // The video model takes the character's photos as references.
        ['element-character', 'reference'],
        ['image-scenes', START_FRAME_HANDLE],
      ]);
      expect(incoming(template, 'join-short').map((edge) => edge.source)).toEqual(['video-scenes']);
      expect(publishesList(template, 'video-scenes')).toBe(true);
    });
  });
});
