/**
 * Workflow Templates for Quick Start
 *
 * Each template defines a pre-configured workflow with nodes and edges
 */

// Type definitions
export interface TemplateNodeStyle {
  width: number;
  height: number;
}

export interface TemplateNodePosition {
  x: number;
  y: number;
}

export interface TemplateNodeData {
  chipId?: string;
  content?: string;
  prompt?: string;
  systemPrompt?: string;
  maxTokens?: number;
  aspect_ratio?: string;
  output_format?: string;
  output_quality?: number;
  scale?: number;
  width?: number;
  height?: number;
  executionOrder?: number;
  onRemove?: (id: string) => void;
  [key: string]: unknown;
}

export interface TemplateNode {
  id: string;
  type: string;
  position: TemplateNodePosition;
  style?: TemplateNodeStyle;
  data: TemplateNodeData;
}

export interface TemplateEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  targetHandle: string;
  animated?: boolean;
  data?: {
    isProcessing?: boolean;
  };
}

export type TemplateCategory = 'beginner' | 'intermediate' | 'advanced';

/**
 * Something the person fills in before a template is placed on the canvas
 * (a brief, a product photo...). The value is written to one field of one
 * node, so the rest of the graph can stay untouched.
 */
export interface TemplateInput {
  id: string;
  label: string;
  /** `image` and `video` are one picked file, `images` several. */
  type: 'text' | 'textarea' | 'image' | 'images' | 'video';
  nodeId: string;
  /** The key of the node's data that receives the value. */
  field: string;
  placeholder?: string;
  help?: string;
}

export type TemplateInputValues = Record<string, string | string[] | undefined>;

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: TemplateCategory;
  nodes: TemplateNode[];
  edges: TemplateEdge[];
  inputs?: TemplateInput[];
}

export interface AppliedTemplate {
  nodes: TemplateNode[];
  edges: TemplateEdge[];
}

/** A template edge; ids are derived so they cannot collide. */
const link = (
  source: string,
  sourceHandle: string,
  target: string,
  targetHandle: string
): TemplateEdge => ({
  id: `e-${source}-${target}-${targetHandle}`,
  source,
  sourceHandle,
  target,
  targetHandle,
});

/*
 * Models the pipelines use, checked against each model's published input
 * schema (December 2026). Prices are Replicate's list prices at that time.
 */
/** Google Nano Banana 2.1: edits and generates from up to 14 images, about $0.03 an image. */
const EDIT_MODEL = 'google/nano-banana-2.1';
/** Pruna P-Image: sub-second text to image, about half a cent an image. */
const FAST_IMAGE_MODEL = 'prunaai/p-image';
/** Pruna P-Image Upscale: up to 128 MP, about half a cent an image. */
const UPSCALE_MODEL = 'prunaai/p-image-upscale';
/** Seedance 2.0 Fast: start and end frames, sound generated with the picture. */
const FRAME_VIDEO_MODEL = 'bytedance/seedance-2.0-fast';
/** Kling 4.0 Flash: a start frame plus reference images, or a clip to restyle. */
const REFERENCE_VIDEO_MODEL = 'kwaivgi/kling-v4-flash';
/** Pruna P-Video: has a draft mode at half a cent a second, for rough cuts. */
const DRAFT_VIDEO_MODEL = 'prunaai/p-video';
/** Pruna P-Video Avatar: a portrait and a voice track become a talking video. */
const AVATAR_MODEL = 'prunaai/p-video-avatar';
/** Pruna P-Video Animate: a picture takes on the motion of a video. */
const MOTION_MODEL = 'prunaai/p-video-animate';
/** Gemini 3.8 Flash TTS: delivery direction and two-speaker dialogue. */
const SPEECH_MODEL = 'google/gemini-3.8-flash-tts';
/** Lyria 3.5: full songs from a prompt, or from pictures. */
const MUSIC_MODEL = 'google/lyria-3.5';

/**
 * Pipelines: templates built from named inputs, lists, elements and the local
 * media tools. They come first in each category.
 */
const pipelineTemplates: WorkflowTemplate[] = [
  {
    id: 'image-edit-chain',
    name: 'Image Edit Chain',
    description:
      'Start from your own photo and apply edits one after another, then upscale. Change any step and only the steps after it run again.',
    icon: 'magic',
    category: 'beginner',
    inputs: [
      {
        id: 'photo',
        label: 'Your photo',
        type: 'image',
        nodeId: 'media-source',
        field: 'mediaPath',
      },
      {
        id: 'edit-1',
        label: 'First edit',
        type: 'textarea',
        nodeId: 'image-edit-1',
        field: 'prompt',
      },
      {
        id: 'edit-2',
        label: 'Second edit',
        type: 'textarea',
        nodeId: 'image-edit-2',
        field: 'prompt',
      },
    ],
    nodes: [
      {
        id: 'media-source',
        type: 'media',
        position: { x: 100, y: 200 },
        style: { width: 300, height: 300 },
        data: { mediaPath: '', mediaType: 'image' },
      },
      {
        id: 'image-edit-1',
        type: 'image',
        position: { x: 500, y: 200 },
        style: { width: 320, height: 320 },
        data: {
          model: EDIT_MODEL,
          prompt:
            'Replace the background with a clean sunlit studio backdrop. Keep the subject exactly as it is.',
        },
      },
      {
        id: 'image-edit-2',
        type: 'image',
        position: { x: 920, y: 200 },
        style: { width: 320, height: 320 },
        data: {
          model: EDIT_MODEL,
          prompt: 'Add soft golden-hour rim light and a gentle film grain. Change nothing else.',
        },
      },
      {
        id: 'upscaler-final',
        type: 'upscaler',
        position: { x: 1340, y: 200 },
        data: { model: UPSCALE_MODEL },
      },
    ],
    edges: [
      link('media-source', 'out', 'image-edit-1', 'in'),
      link('image-edit-1', 'out', 'image-edit-2', 'in'),
      link('image-edit-2', 'out', 'upscaler-final', 'in'),
    ],
  },
  {
    id: 'photo-to-music-video',
    name: 'Photo to Music Video',
    description:
      'One photo becomes a song and a moving shot. The music model listens to the picture itself, the video model brings it to life, and the two are put together.',
    icon: 'music',
    category: 'beginner',
    inputs: [
      {
        id: 'photo',
        label: 'Your photo',
        type: 'image',
        nodeId: 'media-photo',
        field: 'mediaPath',
      },
      {
        id: 'song',
        label: 'What kind of song?',
        type: 'textarea',
        nodeId: 'audio-song',
        field: 'prompt',
      },
      {
        id: 'motion',
        label: 'How should the picture move?',
        type: 'textarea',
        nodeId: 'video-motion',
        field: 'prompt',
      },
    ],
    nodes: [
      {
        id: 'media-photo',
        type: 'media',
        position: { x: 100, y: 240 },
        style: { width: 300, height: 300 },
        data: { mediaPath: '', mediaType: 'image' },
      },
      {
        id: 'video-motion',
        type: 'video',
        position: { x: 500, y: 80 },
        style: { width: 360, height: 300 },
        data: {
          model: REFERENCE_VIDEO_MODEL,
          prompt:
            'The scene comes gently alive: light shifts, hair and fabric move in a soft breeze, slow cinematic push-in',
          duration: 10,
        },
      },
      {
        id: 'audio-song',
        type: 'audio',
        position: { x: 500, y: 480 },
        style: { width: 320, height: 200 },
        data: {
          model: MUSIC_MODEL,
          prompt:
            'A short, warm indie-folk song inspired by this picture, with soft vocals and acoustic guitar',
        },
      },
      {
        id: 'add-song',
        type: 'add-audio',
        position: { x: 960, y: 260 },
        style: { width: 260, height: 220 },
        data: { mode: 'replace' },
      },
    ],
    edges: [
      link('media-photo', 'out', 'video-motion', 'start-frame'),
      link('media-photo', 'out', 'audio-song', 'in'),
      link('video-motion', 'video-out', 'add-song', 'in'),
      link('audio-song', 'out', 'add-song', 'audio-in'),
    ],
  },
  {
    id: 'two-voice-podcast',
    name: 'Two-Voice Podcast',
    description:
      'A topic becomes a short conversation between two hosts, spoken by two different voices in one take, with cover art for the episode.',
    icon: 'microphone',
    category: 'beginner',
    inputs: [
      {
        id: 'topic',
        label: 'What is the episode about?',
        type: 'textarea',
        nodeId: 'chip-topic',
        field: 'content',
      },
    ],
    nodes: [
      {
        id: 'chip-topic',
        type: 'chip',
        position: { x: 100, y: 240 },
        style: { width: 280, height: 120 },
        data: { chipId: 'TOPIC', content: 'why octopuses are so clever' },
      },
      {
        id: 'text-dialogue',
        type: 'text',
        position: { x: 480, y: 60 },
        style: { width: 340, height: 300 },
        data: {
          prompt:
            'Write a lively 10-line podcast conversation about __TOPIC__ between two hosts, Ava and Leo. Every line starts with "Ava:" or "Leo:" followed by what they say. Output only those lines: no title, no stage directions, no blank lines.',
        },
      },
      {
        id: 'audio-dialogue',
        type: 'audio',
        position: { x: 920, y: 80 },
        style: { width: 320, height: 200 },
        data: {
          model: SPEECH_MODEL,
          prompt: '',
          voice: 'Kore',
          second_voice: 'Puck',
          style: 'relaxed and curious, like two friends talking, with natural laughs',
        },
      },
      {
        id: 'image-cover',
        type: 'image',
        position: { x: 480, y: 480 },
        style: { width: 320, height: 320 },
        data: {
          model: EDIT_MODEL,
          prompt:
            'Podcast cover art for an episode about __TOPIC__. Bold, readable title text, flat graphic illustration, two bright colours',
          aspect_ratio: '1:1',
        },
      },
    ],
    edges: [
      link('chip-topic', 'out', 'text-dialogue', 'in'),
      link('text-dialogue', 'out', 'audio-dialogue', 'in'),
      link('chip-topic', 'out', 'image-cover', 'in'),
    ],
  },
  {
    id: 'talking-head',
    name: 'Talking Head',
    description:
      'A topic becomes a script, the script is read with direction, and a generated presenter speaks it with lip-sync.',
    icon: 'comment',
    category: 'intermediate',
    inputs: [
      {
        id: 'topic',
        label: 'What should the presenter talk about?',
        type: 'textarea',
        nodeId: 'chip-topic',
        field: 'content',
      },
      {
        id: 'presenter',
        label: 'What does the presenter look like?',
        type: 'textarea',
        nodeId: 'image-portrait',
        field: 'prompt',
      },
    ],
    nodes: [
      {
        id: 'chip-topic',
        type: 'chip',
        position: { x: 100, y: 120 },
        style: { width: 280, height: 120 },
        data: { chipId: 'TOPIC', content: 'why a short walk after lunch helps you focus' },
      },
      {
        id: 'text-script',
        type: 'text',
        position: { x: 480, y: 80 },
        style: { width: 320, height: 260 },
        data: {
          prompt:
            'Write a spoken script of about 45 words on this topic: __TOPIC__. Friendly and direct, as said to camera. Output only the words to be spoken: no title, no stage directions, no quotation marks.',
        },
      },
      {
        id: 'audio-voice',
        type: 'audio',
        position: { x: 900, y: 80 },
        style: { width: 320, height: 200 },
        data: {
          model: SPEECH_MODEL,
          prompt: '',
          voice: 'Kore',
          style: 'warm and upbeat, speaking to camera',
        },
      },
      {
        id: 'image-portrait',
        type: 'image',
        position: { x: 480, y: 420 },
        style: { width: 320, height: 427 },
        data: {
          model: EDIT_MODEL,
          prompt:
            'Front-facing portrait of a friendly presenter in a bright studio, looking straight at the camera, mouth closed, head and shoulders, soft key light, photo',
          aspect_ratio: '3:4',
        },
      },
      {
        id: 'video-talk',
        type: 'video',
        position: { x: 1320, y: 240 },
        style: { width: 360, height: 420 },
        data: {
          model: AVATAR_MODEL,
          prompt: 'The presenter talks to camera with small natural head movements and gestures.',
        },
      },
    ],
    edges: [
      link('chip-topic', 'out', 'text-script', 'in'),
      link('text-script', 'out', 'audio-voice', 'in'),
      link('image-portrait', 'out', 'video-talk', 'start-frame'),
      link('audio-voice', 'out', 'video-talk', 'audio-in'),
    ],
  },
  {
    id: 'motion-transfer',
    name: 'Motion Transfer',
    description:
      'Film yourself, describe a character, and the character performs your moves and expressions, keeping the sound of your clip.',
    icon: 'running',
    category: 'intermediate',
    inputs: [
      {
        id: 'performance',
        label: 'Your performance (a short video)',
        type: 'video',
        nodeId: 'media-performance',
        field: 'mediaPath',
        help: 'A few seconds of one person moving or talking, filmed straight on',
      },
      {
        id: 'character',
        label: 'Who should perform it?',
        type: 'textarea',
        nodeId: 'image-character',
        field: 'prompt',
      },
    ],
    nodes: [
      {
        id: 'media-performance',
        type: 'media',
        position: { x: 100, y: 80 },
        style: { width: 300, height: 300 },
        data: { mediaPath: '', mediaType: 'video' },
      },
      {
        id: 'image-character',
        type: 'image',
        position: { x: 100, y: 480 },
        style: { width: 300, height: 400 },
        data: {
          model: EDIT_MODEL,
          prompt:
            'Full-body character: a friendly fox astronaut in a white space suit, standing and facing the camera, plain light background, 3D animated film style',
          aspect_ratio: '3:4',
        },
      },
      {
        id: 'video-performance',
        type: 'video',
        position: { x: 560, y: 260 },
        style: { width: 360, height: 420 },
        data: { model: MOTION_MODEL, prompt: '' },
      },
    ],
    edges: [
      link('media-performance', 'out', 'video-performance', 'in'),
      link('image-character', 'out', 'video-performance', 'start-frame'),
    ],
  },
  {
    id: 'one-clip-many-looks',
    name: 'One Clip, Many Looks',
    description:
      'Your clip is restyled once for every look in a list, keeping its motion and timing, and the versions are joined into one reel to compare.',
    icon: 'palette',
    category: 'intermediate',
    inputs: [
      {
        id: 'clip',
        label: 'Your clip (3 to 20 seconds)',
        type: 'video',
        nodeId: 'media-clip',
        field: 'mediaPath',
      },
      {
        id: 'looks',
        label: 'Looks, one per line',
        type: 'textarea',
        nodeId: 'list-looks',
        field: 'items',
      },
    ],
    nodes: [
      {
        id: 'media-clip',
        type: 'media',
        position: { x: 100, y: 80 },
        style: { width: 300, height: 300 },
        data: { mediaPath: '', mediaType: 'video' },
      },
      {
        id: 'list-looks',
        type: 'list',
        position: { x: 100, y: 480 },
        style: { width: 320, height: 240 },
        data: {
          items:
            'a claymation stop-motion film\na hand-painted watercolour animation\na 1970s 16mm film with warm grain',
          mode: 'lines',
          maxItems: 4,
          template:
            'Restyle @video_1 as {item}. Keep the motion, framing and timing exactly the same.',
        },
      },
      {
        id: 'video-restyle',
        type: 'video',
        position: { x: 560, y: 240 },
        style: { width: 360, height: 300 },
        data: { model: REFERENCE_VIDEO_MODEL, prompt: '' },
      },
      {
        id: 'join-reel',
        type: 'join-clips',
        position: { x: 1020, y: 280 },
        style: { width: 260, height: 220 },
        data: { filename: 'looks-reel.mp4' },
      },
    ],
    edges: [
      link('media-clip', 'out', 'video-restyle', 'in'),
      link('list-looks', 'out', 'video-restyle', 'in'),
      link('video-restyle', 'video-out', 'join-reel', 'in'),
    ],
  },
  {
    id: 'product-ad',
    name: 'Product Ad',
    description:
      'One product element keeps the product consistent in the stills and in the motion. Each shot is animated, the clips are joined, and a directed voiceover and music bed are added.',
    icon: 'star',
    category: 'intermediate',
    inputs: [
      {
        id: 'product',
        label: 'Describe the product',
        type: 'textarea',
        nodeId: 'element-product',
        field: 'description',
      },
      {
        id: 'photos',
        label: 'Product photos (optional)',
        type: 'images',
        nodeId: 'element-product',
        field: 'images',
        help: 'Sent to the image and video models as references, so the real product appears in every shot',
      },
      {
        id: 'voiceover',
        label: 'Voiceover line',
        type: 'textarea',
        nodeId: 'audio-voice',
        field: 'prompt',
      },
    ],
    nodes: [
      {
        id: 'element-product',
        type: 'element',
        position: { x: 100, y: 300 },
        style: { width: 280, height: 260 },
        data: {
          name: 'Product',
          description: 'a matte black insulated water bottle with a bamboo cap',
          images: [],
        },
      },
      {
        id: 'image-hero',
        type: 'image',
        position: { x: 480, y: 80 },
        style: { width: 360, height: 203 },
        data: {
          model: EDIT_MODEL,
          prompt:
            'Studio hero shot of @Product standing on wet slate, soft top light, shallow depth of field, premium commercial photography',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'image-lifestyle',
        type: 'image',
        position: { x: 480, y: 480 },
        style: { width: 360, height: 203 },
        data: {
          model: EDIT_MODEL,
          prompt:
            '@Product held by a hiker on a mountain trail at sunrise, natural light, lifestyle photography',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'video-hero',
        type: 'video',
        position: { x: 940, y: 80 },
        style: { width: 360, height: 300 },
        data: {
          model: REFERENCE_VIDEO_MODEL,
          prompt: 'Slow push-in on @Product, droplets catching the light, subtle camera drift',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'video-lifestyle',
        type: 'video',
        position: { x: 940, y: 480 },
        style: { width: 360, height: 300 },
        data: {
          model: REFERENCE_VIDEO_MODEL,
          prompt: 'The hiker lifts @Product and drinks, morning mist drifting, handheld feel',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'join-shots',
        type: 'join-clips',
        position: { x: 1400, y: 300 },
        style: { width: 260, height: 220 },
        data: {},
      },
      {
        id: 'audio-voice',
        type: 'audio',
        position: { x: 1400, y: 620 },
        style: { width: 300, height: 180 },
        data: {
          model: SPEECH_MODEL,
          prompt: 'Built for the long way round. Cold all day, yours for years.',
          voice: 'Charon',
          style: 'calm, low and confident, like a premium outdoor brand',
        },
      },
      {
        id: 'add-voice',
        type: 'add-audio',
        position: { x: 1760, y: 300 },
        style: { width: 260, height: 220 },
        data: { mode: 'replace' },
      },
      {
        id: 'audio-music',
        type: 'audio',
        position: { x: 1760, y: 620 },
        style: { width: 300, height: 180 },
        data: {
          model: MUSIC_MODEL,
          prompt:
            'Instrumental only, no vocals. Uplifting minimal electronic bed, warm pads, light percussion, 100 bpm',
        },
      },
      {
        id: 'add-music',
        type: 'add-audio',
        position: { x: 2120, y: 300 },
        style: { width: 260, height: 220 },
        data: { mode: 'mix' },
      },
    ],
    edges: [
      link('element-product', 'out', 'image-hero', 'reference'),
      link('element-product', 'out', 'image-lifestyle', 'reference'),
      link('image-hero', 'out', 'video-hero', 'start-frame'),
      link('image-lifestyle', 'out', 'video-lifestyle', 'start-frame'),
      // The video model takes the product photos too, so the product holds up in motion.
      link('element-product', 'out', 'video-hero', 'reference'),
      link('element-product', 'out', 'video-lifestyle', 'reference'),
      link('video-hero', 'video-out', 'join-shots', 'in'),
      link('video-lifestyle', 'video-out', 'join-shots', 'in'),
      link('join-shots', 'out', 'add-voice', 'in'),
      link('audio-voice', 'out', 'add-voice', 'audio-in'),
      link('add-voice', 'out', 'add-music', 'in'),
      link('audio-music', 'out', 'add-music', 'audio-in'),
    ],
  },
  {
    id: 'long-video-extension',
    name: 'Long Video by Extension',
    description:
      'Three clips that play as one take, with sound: each clip starts on the last frame of the one before, and the clips are joined at the end.',
    icon: 'film',
    category: 'advanced',
    inputs: [
      {
        id: 'opening',
        label: 'Opening image',
        type: 'textarea',
        nodeId: 'image-start',
        field: 'prompt',
      },
      { id: 'shot-1', label: 'First move', type: 'textarea', nodeId: 'video-1', field: 'prompt' },
      { id: 'shot-2', label: 'Then', type: 'textarea', nodeId: 'video-2', field: 'prompt' },
      { id: 'shot-3', label: 'Finally', type: 'textarea', nodeId: 'video-3', field: 'prompt' },
    ],
    nodes: [
      {
        id: 'image-start',
        type: 'image',
        position: { x: 100, y: 120 },
        style: { width: 360, height: 203 },
        data: {
          model: EDIT_MODEL,
          prompt:
            'A lone lighthouse on a rocky coast at dusk, cinematic wide shot, heavy clouds, film still',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'video-1',
        type: 'video',
        position: { x: 560, y: 80 },
        style: { width: 360, height: 300 },
        data: {
          model: FRAME_VIDEO_MODEL,
          prompt:
            'Slow aerial approach toward the lighthouse as its lamp turns on, waves crashing below',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'frame-1',
        type: 'extract-frame',
        position: { x: 1020, y: 120 },
        style: { width: 260, height: 220 },
        data: { position: 'last' },
      },
      {
        id: 'video-2',
        type: 'video',
        position: { x: 1380, y: 80 },
        style: { width: 360, height: 300 },
        data: {
          model: FRAME_VIDEO_MODEL,
          prompt: 'The camera continues past the lighthouse and out over the dark sea, wind rising',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'frame-2',
        type: 'extract-frame',
        position: { x: 1840, y: 120 },
        style: { width: 260, height: 220 },
        data: { position: 'last' },
      },
      {
        id: 'video-3',
        type: 'video',
        position: { x: 2200, y: 80 },
        style: { width: 360, height: 300 },
        data: {
          model: FRAME_VIDEO_MODEL,
          prompt:
            'The camera rises into the clouds as lightning flickers on the horizon, distant thunder',
          aspect_ratio: '16:9',
        },
      },
      {
        id: 'join-all',
        type: 'join-clips',
        position: { x: 2660, y: 480 },
        style: { width: 300, height: 240 },
        data: {},
      },
    ],
    edges: [
      link('image-start', 'out', 'video-1', 'start-frame'),
      link('video-1', 'video-out', 'frame-1', 'in'),
      link('frame-1', 'out', 'video-2', 'start-frame'),
      link('video-2', 'video-out', 'frame-2', 'in'),
      link('frame-2', 'out', 'video-3', 'start-frame'),
      link('video-1', 'video-out', 'join-all', 'in'),
      link('video-2', 'video-out', 'join-all', 'in'),
      link('video-3', 'video-out', 'join-all', 'in'),
    ],
  },
  {
    id: 'brief-to-animatic',
    name: 'Brief to Animatic',
    description:
      'A one-line brief becomes a shot list. Every shot gets a frame and a draft clip for a few cents, the clips are joined in order, and a song is laid under the cut. Turn Draft off on the video node for a finished cut.',
    icon: 'video',
    category: 'advanced',
    inputs: [
      {
        id: 'brief',
        label: 'Brief',
        type: 'textarea',
        nodeId: 'chip-brief',
        field: 'content',
      },
      {
        id: 'music',
        label: 'Music',
        type: 'text',
        nodeId: 'audio-music',
        field: 'prompt',
      },
    ],
    nodes: [
      {
        id: 'chip-brief',
        type: 'chip',
        position: { x: 100, y: 200 },
        style: { width: 280, height: 140 },
        data: {
          chipId: 'BRIEF',
          content: 'A 20-second spot for a neighbourhood bakery opening at dawn',
        },
      },
      {
        id: 'text-shots',
        type: 'text',
        position: { x: 480, y: 140 },
        style: { width: 340, height: 300 },
        data: {
          prompt:
            'Break this brief into 4 shots: __BRIEF__\n\nReturn ONLY a JSON array of 4 strings. Each string describes one shot as a single image: subject, action, framing and lighting, in one sentence.',
          systemPrompt: 'You are a storyboard artist. You answer with valid JSON and nothing else.',
        },
      },
      {
        id: 'list-shots',
        type: 'list',
        position: { x: 920, y: 160 },
        style: { width: 300, height: 260 },
        data: {
          items: '',
          mode: 'auto',
          maxItems: 4,
          template: '{item}. Cinematic film still, warm colour grade',
        },
      },
      {
        id: 'image-frames',
        type: 'image',
        position: { x: 1320, y: 60 },
        style: { width: 360, height: 203 },
        data: { model: FAST_IMAGE_MODEL, prompt: '', aspect_ratio: '16:9' },
      },
      {
        id: 'video-shots',
        type: 'video',
        position: { x: 1780, y: 160 },
        style: { width: 360, height: 300 },
        data: {
          model: DRAFT_VIDEO_MODEL,
          prompt: '',
          aspect_ratio: '16:9',
          draft: true,
        },
      },
      {
        id: 'join-cut',
        type: 'join-clips',
        position: { x: 2240, y: 200 },
        style: { width: 260, height: 220 },
        data: {},
      },
      {
        id: 'audio-music',
        type: 'audio',
        position: { x: 2240, y: 520 },
        style: { width: 300, height: 180 },
        data: {
          model: MUSIC_MODEL,
          prompt: 'Instrumental only, no vocals. Gentle acoustic morning theme, warm and hopeful',
        },
      },
      {
        id: 'add-music',
        type: 'add-audio',
        position: { x: 2600, y: 200 },
        style: { width: 260, height: 220 },
        data: { mode: 'replace' },
      },
    ],
    edges: [
      link('chip-brief', 'out', 'text-shots', 'in'),
      link('text-shots', 'out', 'list-shots', 'in'),
      link('list-shots', 'out', 'image-frames', 'in'),
      link('list-shots', 'out', 'video-shots', 'in'),
      link('image-frames', 'out', 'video-shots', 'start-frame'),
      link('video-shots', 'video-out', 'join-cut', 'in'),
      link('join-cut', 'out', 'add-music', 'in'),
      link('audio-music', 'out', 'add-music', 'audio-in'),
    ],
  },
  {
    id: 'consistent-character-short',
    name: 'Consistent Character Short',
    description:
      'One character element drives every scene in a list, so the same person appears in each frame and in the motion. The frames are animated and joined into a short.',
    icon: 'robot',
    category: 'advanced',
    inputs: [
      {
        id: 'name',
        label: 'Character name',
        type: 'text',
        nodeId: 'element-character',
        field: 'name',
        help: 'Scenes refer to the character as @Name',
      },
      {
        id: 'look',
        label: 'What the character looks like',
        type: 'textarea',
        nodeId: 'element-character',
        field: 'description',
      },
      {
        id: 'photos',
        label: 'Reference photos (optional)',
        type: 'images',
        nodeId: 'element-character',
        field: 'images',
      },
      {
        id: 'scenes',
        label: 'Scenes, one per line',
        type: 'textarea',
        nodeId: 'list-scenes',
        field: 'items',
      },
    ],
    nodes: [
      {
        id: 'element-character',
        type: 'element',
        position: { x: 100, y: 420 },
        style: { width: 280, height: 260 },
        data: {
          name: 'Mara',
          description: 'a young woman with short silver hair, round glasses and a yellow raincoat',
          images: [],
        },
      },
      {
        id: 'list-scenes',
        type: 'list',
        position: { x: 100, y: 80 },
        style: { width: 320, height: 260 },
        data: {
          items:
            '@Mara waits at a rainy bus stop at night, neon reflections on the wet street\n@Mara rides an empty night bus, looking out of the window\n@Mara steps off into a quiet street as the rain stops, first light of dawn',
          mode: 'lines',
          maxItems: 6,
          template: '{item}. Cinematic film still, 35mm',
        },
      },
      {
        id: 'image-scenes',
        type: 'image',
        position: { x: 540, y: 240 },
        style: { width: 360, height: 203 },
        data: { model: EDIT_MODEL, prompt: '', aspect_ratio: '16:9' },
      },
      {
        id: 'video-scenes',
        type: 'video',
        position: { x: 1000, y: 200 },
        style: { width: 360, height: 300 },
        data: { model: REFERENCE_VIDEO_MODEL, prompt: '', aspect_ratio: '16:9' },
      },
      {
        id: 'join-short',
        type: 'join-clips',
        position: { x: 1460, y: 240 },
        style: { width: 300, height: 240 },
        data: {},
      },
    ],
    edges: [
      link('list-scenes', 'out', 'image-scenes', 'in'),
      link('element-character', 'out', 'image-scenes', 'reference'),
      link('list-scenes', 'out', 'video-scenes', 'in'),
      // The video model takes the character's photos as well as the frame.
      link('element-character', 'out', 'video-scenes', 'reference'),
      link('image-scenes', 'out', 'video-scenes', 'start-frame'),
      link('video-scenes', 'video-out', 'join-short', 'in'),
    ],
  },
];

/** Number each node by how far it is from the start of the graph (1 = no inputs). */
const withExecutionOrder = (template: WorkflowTemplate): WorkflowTemplate => {
  const depth = new Map<string, number>();
  const depthOf = (nodeId: string, trail: Set<string>): number => {
    const known = depth.get(nodeId);
    if (known !== undefined) return known;
    if (trail.has(nodeId)) return 1;
    const upstream = template.edges.filter((edge) => edge.target === nodeId);
    const next = new Set(trail).add(nodeId);
    const value = 1 + Math.max(0, ...upstream.map((edge) => depthOf(edge.source, next)));
    depth.set(nodeId, value);
    return value;
  };
  return {
    ...template,
    nodes: template.nodes.map((node) => ({
      ...node,
      data: { ...node.data, executionOrder: depthOf(node.id, new Set()) },
    })),
  };
};

export const workflowTemplates: WorkflowTemplate[] = [
  ...pipelineTemplates.map(withExecutionOrder),

  // ============ BEGINNER TEMPLATES ============
  // Simple workflows - standalone nodes with their own prompts, or simple LLM->Image chains

  // CHIP-DRIVEN: Character description flows to multiple image nodes
  {
    id: 'character-concept-sheet',
    name: 'Character Concept Sheet',
    description:
      'Generate character full-body and portrait images from a single character description chip',
    icon: 'palette',
    category: 'beginner',
    nodes: [
      {
        id: 'chip-character',
        type: 'chip',
        position: { x: 100, y: 300 },
        style: { width: 280, height: 120 },
        data: {
          chipId: 'CHARACTER',
          content:
            'elven ranger with silver braided hair and emerald eyes, wearing weathered dark green leather armor with silver leaf clasps, crescent moon scar on left cheek',
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 500, y: 100 },
        style: { width: 320, height: 427 },
        data: {
          prompt:
            'Full-body character concept art, __CHARACTER__, longbow across back, dynamic three-quarter pose, neutral background, professional game art style, clean linework with painted rendering',
          aspect_ratio: '3:4',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-2',
        type: 'image',
        position: { x: 500, y: 650 },
        style: { width: 320, height: 320 },
        data: {
          prompt:
            'Character portrait headshot, __CHARACTER__, expressive face showing determination, dramatic side lighting, painterly digital art style, high detail on facial features, dialogue box portrait style',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'upscaler-1',
        type: 'upscaler',
        position: { x: 950, y: 100 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
      {
        id: 'upscaler-2',
        type: 'upscaler',
        position: { x: 950, y: 650 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
    ],
    edges: [
      {
        id: 'e-chip-image-1',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-2',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-image-1-upscaler-1',
        source: 'image-1',
        sourceHandle: 'out',
        target: 'upscaler-1',
        targetHandle: 'in',
      },
      {
        id: 'e-image-2-upscaler-2',
        source: 'image-2',
        sourceHandle: 'out',
        target: 'upscaler-2',
        targetHandle: 'in',
      },
    ],
  },

  // LLM-DRIVEN: Text node generates prompt, image node receives it (empty prompt)
  {
    id: 'ai-prompt-to-image',
    name: 'AI Prompt Generator',
    description: 'Use an LLM to expand your idea into a detailed image prompt',
    icon: 'wand',
    category: 'beginner',
    nodes: [
      {
        id: 'text-1',
        type: 'text',
        position: { x: 100, y: 300 },
        data: {
          prompt: 'a cozy coffee shop on a rainy day',
          systemPrompt:
            "You are an image prompt expert. Take the user's simple idea and expand it into a detailed, high-quality image generation prompt. Include: subject details, composition, lighting, mood, color palette, and art style. Maintain a strict non-conversational policy, output ONLY the prompt text, nothing else.",
          maxTokens: 512,
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 550, y: 300 },
        style: { width: 320, height: 320 },
        data: {
          prompt: '',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
    ],
    edges: [
      {
        id: 'e-text-1-image-1',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
    ],
  },

  // CHIP-DRIVEN: Product description flows to multiple image nodes
  {
    id: 'product-photo-suite',
    name: 'Product Photo Suite',
    description: 'Generate hero and lifestyle product shots from a single product description chip',
    icon: 'comment',
    category: 'beginner',
    nodes: [
      {
        id: 'chip-product',
        type: 'chip',
        position: { x: 100, y: 300 },
        style: { width: 280, height: 100 },
        data: {
          chipId: 'PRODUCT',
          content: 'artisan ceramic coffee mug with speckled glaze',
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 500, y: 100 },
        style: { width: 320, height: 320 },
        data: {
          prompt:
            'Premium product photography, __PRODUCT__ on marble surface, dramatic side lighting with soft shadows, steam rising from hot beverage, shallow depth of field, clean e-commerce style, studio shot on neutral gradient background',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-2',
        type: 'image',
        position: { x: 500, y: 550 },
        style: { width: 320, height: 320 },
        data: {
          prompt:
            'Lifestyle product photography, __PRODUCT__ in cozy morning scene, rustic wooden table by window with rain outside, soft natural light, open book and reading glasses nearby, plants in background, aspirational home aesthetic, editorial style',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'upscaler-1',
        type: 'upscaler',
        position: { x: 950, y: 100 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
      {
        id: 'upscaler-2',
        type: 'upscaler',
        position: { x: 950, y: 550 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
    ],
    edges: [
      {
        id: 'e-chip-image-1',
        source: 'chip-product',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-2',
        source: 'chip-product',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-image-1-upscaler-1',
        source: 'image-1',
        sourceHandle: 'out',
        target: 'upscaler-1',
        targetHandle: 'in',
      },
      {
        id: 'e-image-2-upscaler-2',
        source: 'image-2',
        sourceHandle: 'out',
        target: 'upscaler-2',
        targetHandle: 'in',
      },
    ],
  },

  // LLM-DRIVEN: Thumbnail generator
  {
    id: 'thumbnail-generator',
    name: 'Thumbnail Generator',
    description: 'AI generates a click-worthy thumbnail from your video topic',
    icon: 'video',
    category: 'beginner',
    nodes: [
      {
        id: 'text-1',
        type: 'text',
        position: { x: 100, y: 300 },
        data: {
          prompt: '5 productivity hacks that actually work',
          systemPrompt:
            'You are a YouTube thumbnail expert. Create a detailed image prompt for a high-CTR thumbnail based on the video topic. Include: visual composition, colors (high contrast), text placement area, emotional hook, and style. Maintain a strict non-conversational policy, output ONLY the image prompt text, nothing else.',
          maxTokens: 512,
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 550, y: 300 },
        style: { width: 320, height: 180 },
        data: {
          prompt: '',
          aspect_ratio: '16:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
    ],
    edges: [
      {
        id: 'e-text-1-image-1',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
    ],
  },

  // ============ INTERMEDIATE TEMPLATES ============
  // Mix of standalone and LLM-driven workflows

  // CHIP-DRIVEN: Subject description flows to multiple editorial shots
  {
    id: 'editorial-photo-series',
    name: 'Editorial Photo Series',
    description: 'Three cohesive editorial shots from a single subject description chip',
    icon: 'balance',
    category: 'intermediate',
    nodes: [
      {
        id: 'chip-subject',
        type: 'chip',
        position: { x: 100, y: 450 },
        style: { width: 280, height: 100 },
        data: {
          chipId: 'SUBJECT',
          content: 'rose gold luxury watch with midnight blue dial',
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 500, y: 100 },
        style: { width: 320, height: 320 },
        data: {
          prompt:
            'Luxury hero shot, __SUBJECT__ on black obsidian surface, dramatic chiaroscuro lighting, visible craftsmanship details, metal catching precise highlights, reflection on polished surface, Patek Philippe advertisement quality',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-2',
        type: 'image',
        position: { x: 500, y: 550 },
        style: { width: 320, height: 320 },
        data: {
          prompt:
            'Macro detail shot, extreme close-up of __SUBJECT__, visible texture and finishing, shallow depth of field, museum-quality documentation style, technical perfection',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-3',
        type: 'image',
        position: { x: 500, y: 1000 },
        style: { width: 320, height: 240 },
        data: {
          prompt:
            'Lifestyle editorial photo, __SUBJECT__ on wrist of person in tailored navy suit, candid moment at upscale event, champagne glass nearby, warm ambient lighting, sophisticated social setting, aspirational wealth aesthetic',
          aspect_ratio: '4:3',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'upscaler-1',
        type: 'upscaler',
        position: { x: 950, y: 100 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
    ],
    edges: [
      {
        id: 'e-chip-image-1',
        source: 'chip-subject',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-2',
        source: 'chip-subject',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-3',
        source: 'chip-subject',
        sourceHandle: 'out',
        target: 'image-3',
        targetHandle: 'in',
      },
      {
        id: 'e-image-1-upscaler-1',
        source: 'image-1',
        sourceHandle: 'out',
        target: 'upscaler-1',
        targetHandle: 'in',
      },
    ],
  },

  // LLM-DRIVEN: Album art from music description
  {
    id: 'album-art-generator',
    name: 'Album Art Generator',
    description: 'AI creates album artwork from your music description',
    icon: 'music',
    category: 'intermediate',
    nodes: [
      {
        id: 'text-1',
        type: 'text',
        position: { x: 100, y: 300 },
        data: {
          prompt:
            'dreamy indie electronic, melancholic synths, late night city drives, influenced by Tycho and Bonobo',
          systemPrompt:
            "You are an album cover designer. Create a detailed image prompt for album artwork that captures the music's mood and genre. Include: visual concept, color palette, composition, style (abstract, photographic, illustrated), and mood. Maintain a strict non-conversational policy, output ONLY the image prompt text, nothing else.",
          maxTokens: 512,
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 550, y: 300 },
        style: { width: 320, height: 320 },
        data: {
          prompt: '',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'upscaler-1',
        type: 'upscaler',
        position: { x: 1000, y: 300 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
    ],
    edges: [
      {
        id: 'e-text-1-image-1',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-image-1-upscaler-1',
        source: 'image-1',
        sourceHandle: 'out',
        target: 'upscaler-1',
        targetHandle: 'in',
      },
    ],
  },

  // CHIP-DRIVEN: Environment description flows to multiple concept art shots
  {
    id: 'game-environment-kit',
    name: 'Game Environment Kit',
    description: 'Environment concept art from a single environment description chip',
    icon: 'seedling',
    category: 'intermediate',
    nodes: [
      {
        id: 'chip-environment',
        type: 'chip',
        position: { x: 100, y: 450 },
        style: { width: 280, height: 120 },
        data: {
          chipId: 'ENVIRONMENT',
          content:
            'abandoned space station corridor overgrown with bioluminescent alien plants, broken panels revealing organic growth',
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 500, y: 100 },
        style: { width: 320, height: 180 },
        data: {
          prompt:
            'Game environment concept art, __ENVIRONMENT__, emergency lights flickering through fog, cinematic wide establishing shot, AAA game quality, painted concept art style',
          aspect_ratio: '16:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-2',
        type: 'image',
        position: { x: 500, y: 550 },
        style: { width: 320, height: 320 },
        data: {
          prompt:
            'Environment detail shot, close-up of __ENVIRONMENT__, tendrils wrapping around buttons and screens, juxtaposition of organic and technological, eerie bioluminescent glow, texture reference quality, game asset documentation style',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-3',
        type: 'image',
        position: { x: 500, y: 1000 },
        style: { width: 320, height: 213 },
        data: {
          prompt:
            'Game props concept sheet for __ENVIRONMENT__, sci-fi horror items on white background: damaged computer terminal, alien egg sac, broken containment tube, emergency supply crate, withered space suit, clean presentation, labeled prop designs for 3D artists',
          aspect_ratio: '3:2',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'upscaler-1',
        type: 'upscaler',
        position: { x: 950, y: 100 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
    ],
    edges: [
      {
        id: 'e-chip-image-1',
        source: 'chip-environment',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-2',
        source: 'chip-environment',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-3',
        source: 'chip-environment',
        sourceHandle: 'out',
        target: 'image-3',
        targetHandle: 'in',
      },
      {
        id: 'e-image-1-upscaler-1',
        source: 'image-1',
        sourceHandle: 'out',
        target: 'upscaler-1',
        targetHandle: 'in',
      },
    ],
  },

  // LLM-DRIVEN: Brand photography from concept
  {
    id: 'brand-photo-generator',
    name: 'Brand Photo Generator',
    description: 'AI creates brand photography from your brand description',
    icon: 'book',
    category: 'intermediate',
    nodes: [
      {
        id: 'text-1',
        type: 'text',
        position: { x: 100, y: 300 },
        data: {
          prompt:
            'sustainable outdoor apparel brand for eco-conscious adventurers, earth tones, authentic not polished, Patagonia meets REI',
          systemPrompt:
            'You are a brand photographer. Create a detailed image prompt for aspirational brand photography. Include: scene/setting, subjects, lighting, color grading, mood, and style reference. Maintain a strict non-conversational policy, output ONLY the image prompt text, nothing else.',
          maxTokens: 512,
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 550, y: 300 },
        style: { width: 320, height: 213 },
        data: {
          prompt: '',
          aspect_ratio: '3:2',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
    ],
    edges: [
      {
        id: 'e-text-1-image-1',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
    ],
  },

  // ============ ADVANCED TEMPLATES ============
  // Complex workflows showing both patterns

  // CHIP-DRIVEN: Character description flows to all storyboard frames
  {
    id: 'storyboard-sequence',
    name: 'Storyboard Sequence',
    description: 'Four-frame storyboard with consistent character from a chip',
    icon: 'rocket',
    category: 'advanced',
    nodes: [
      {
        id: 'chip-character',
        type: 'chip',
        position: { x: 100, y: 500 },
        style: { width: 280, height: 120 },
        data: {
          chipId: 'CHARACTER',
          content:
            'elderly woman with silver hair and weathered hands, former NASA radio operator, wearing faded vintage cardigan',
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 500, y: 100 },
        style: { width: 320, height: 137 },
        data: {
          prompt:
            'Storyboard frame, wide establishing shot, __CHARACTER__ alone in modest apartment, walls covered with faded space mission memorabilia, morning light through dusty blinds, melancholic isolation, desaturated color palette, cinematic 2.39:1 aspect ratio feel',
          aspect_ratio: '21:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-2',
        type: 'image',
        position: { x: 500, y: 350 },
        style: { width: 320, height: 137 },
        data: {
          prompt:
            'Storyboard frame, close-up shot, vintage radio equipment crackling to life, green LED lights reflecting in wide eyes of __CHARACTER__, tension and disbelief, Dutch angle, noir lighting with dramatic shadows, Interstellar cinematography style',
          aspect_ratio: '21:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-3',
        type: 'image',
        position: { x: 500, y: 600 },
        style: { width: 320, height: 137 },
        data: {
          prompt:
            'Storyboard frame, epic wide shot, __CHARACTER__ standing before massive radio telescope at night, stars wheeling overhead, small figure against cosmic scale, spiritual and awe-inspiring, Spielbergian wonder, backlit silhouette',
          aspect_ratio: '21:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-4',
        type: 'image',
        position: { x: 500, y: 850 },
        style: { width: 320, height: 137 },
        data: {
          prompt:
            'Storyboard frame, intimate close-up, __CHARACTER__ face wearing headphones, single tear, expression of peace and closure, soft warm lighting suggesting dawn, emotional catharsis, handheld feeling, Moon movie aesthetic',
          aspect_ratio: '21:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'upscaler-1',
        type: 'upscaler',
        position: { x: 950, y: 700 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
    ],
    edges: [
      {
        id: 'e-chip-image-1',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-2',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-3',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-3',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-image-4',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-4',
        targetHandle: 'in',
      },
      {
        id: 'e-image-3-upscaler-1',
        source: 'image-3',
        sourceHandle: 'out',
        target: 'upscaler-1',
        targetHandle: 'in',
      },
    ],
  },

  // LLM-DRIVEN: Single prompt generates variations
  {
    id: 'concept-variations',
    name: 'Concept Variations',
    description: 'AI expands your idea into multiple image variations',
    icon: 'layers',
    category: 'advanced',
    nodes: [
      {
        id: 'text-1',
        type: 'text',
        position: { x: 100, y: 400 },
        data: {
          prompt: 'a magical library with floating books',
          systemPrompt:
            "You are an image prompt expert. Take the user's concept and create a detailed, evocative image prompt. Include rich visual details: lighting, atmosphere, composition, color palette, and artistic style. Maintain a strict non-conversational policy, output ONLY the prompt text, nothing else.",
          maxTokens: 512,
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 550, y: 100 },
        style: { width: 320, height: 320 },
        data: {
          prompt: '',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-2',
        type: 'image',
        position: { x: 550, y: 550 },
        style: { width: 320, height: 320 },
        data: {
          prompt: '',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-3',
        type: 'image',
        position: { x: 550, y: 1000 },
        style: { width: 320, height: 320 },
        data: {
          prompt: '',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
    ],
    edges: [
      {
        id: 'e-text-1-image-1',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-text-1-image-2',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-text-1-image-3',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-3',
        targetHandle: 'in',
      },
    ],
  },

  // MIXED: Some standalone, some connected - demonstrating both in one workflow
  {
    id: 'brand-campaign-mixed',
    name: 'Brand Campaign',
    description: 'AI hero image + standalone supporting shots',
    icon: 'star',
    category: 'advanced',
    nodes: [
      // LLM-driven hero image
      {
        id: 'text-1',
        type: 'text',
        position: { x: 100, y: 100 },
        data: {
          prompt:
            'premium plant-based restaurant, natural materials, warm earth tones, Kinfolk magazine aesthetic',
          systemPrompt:
            'You are a food/lifestyle photographer. Create a hero image prompt for this restaurant brand. Include: dish presentation, setting, lighting, mood, and style. Maintain a strict non-conversational policy, output ONLY the prompt text, nothing else.',
          maxTokens: 512,
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 550, y: 100 },
        style: { width: 320, height: 320 },
        data: {
          prompt: '',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      // Standalone supporting images (not connected to LLM)
      {
        id: 'image-2',
        type: 'image',
        position: { x: 550, y: 550 },
        style: { width: 320, height: 213 },
        data: {
          prompt:
            'Restaurant interior mood shot, natural materials and living plant wall, dappled sunlight through windows, empty table set for service, premium but welcoming atmosphere, architectural digest quality, warm earth tones',
          aspect_ratio: '3:2',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 1,
        },
      },
      {
        id: 'image-3',
        type: 'image',
        position: { x: 550, y: 900 },
        style: { width: 320, height: 320 },
        data: {
          prompt:
            'Brand pattern tile, botanical line art illustration, repeating leaf and herb motifs, elegant and minimal, suitable for packaging and menus, single color on cream background, William Morris meets modern minimalism, seamless repeat',
          aspect_ratio: '1:1',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 1,
        },
      },
      {
        id: 'upscaler-1',
        type: 'upscaler',
        position: { x: 1000, y: 100 },
        data: {
          scale: 4,
          executionOrder: 3,
        },
      },
    ],
    edges: [
      {
        id: 'e-text-1-image-1',
        source: 'text-1',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-image-1-upscaler-1',
        source: 'image-1',
        sourceHandle: 'out',
        target: 'upscaler-1',
        targetHandle: 'in',
      },
    ],
  },

  // CHIP-DRIVEN: Character and style flow to all animation keyframes
  {
    id: 'animation-keyframes',
    name: 'Animation Keyframes',
    description: 'Sequential animation frames with consistent character and style from chips',
    icon: 'film',
    category: 'advanced',
    nodes: [
      {
        id: 'chip-character',
        type: 'chip',
        position: { x: 100, y: 350 },
        style: { width: 280, height: 100 },
        data: {
          chipId: 'CHARACTER',
          content: 'origami paper crane with delicate folds, expressive paper wings',
          executionOrder: 1,
        },
      },
      {
        id: 'chip-style',
        type: 'chip',
        position: { x: 100, y: 550 },
        style: { width: 280, height: 80 },
        data: {
          chipId: 'STYLE',
          content: 'Pixar 3D style, whimsical and heartwarming, soft magical lighting',
          executionOrder: 1,
        },
      },
      {
        id: 'image-1',
        type: 'image',
        position: { x: 500, y: 100 },
        style: { width: 320, height: 180 },
        data: {
          prompt:
            'Animation keyframe, __STYLE__, __CHARACTER__ on desk in moonlit bedroom, first flutter of movement, magical sparkles appearing, child sleeping in background soft focus, soft blue moonlight, wide establishing shot',
          aspect_ratio: '16:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-2',
        type: 'image',
        position: { x: 500, y: 350 },
        style: { width: 320, height: 180 },
        data: {
          prompt:
            'Animation keyframe, __STYLE__, __CHARACTER__ taking first wobbly flight, wings catching moonlight, expression of wonder and curiosity, bedroom objects looming large below, low angle dynamic shot',
          aspect_ratio: '16:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-3',
        type: 'image',
        position: { x: 500, y: 600 },
        style: { width: 320, height: 180 },
        data: {
          prompt:
            'Animation keyframe, __STYLE__, __CHARACTER__ discovering snow globe on shelf, peering into miniature world with amazement, reflection of tiny village in its paper eye, intimate close-up, warm practical light from globe',
          aspect_ratio: '16:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
      {
        id: 'image-4',
        type: 'image',
        position: { x: 500, y: 850 },
        style: { width: 320, height: 180 },
        data: {
          prompt:
            'Animation keyframe, __STYLE__, __CHARACTER__ settling on sleeping child pillow, protective pose watching over them, first light of dawn through window, tender and peaceful, warm golden tones emerging, emotional resolution',
          aspect_ratio: '16:9',
          output_format: 'png',
          output_quality: 100,
          executionOrder: 2,
        },
      },
    ],
    edges: [
      {
        id: 'e-chip-char-image-1',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-char-image-2',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-char-image-3',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-3',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-char-image-4',
        source: 'chip-character',
        sourceHandle: 'out',
        target: 'image-4',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-style-image-1',
        source: 'chip-style',
        sourceHandle: 'out',
        target: 'image-1',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-style-image-2',
        source: 'chip-style',
        sourceHandle: 'out',
        target: 'image-2',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-style-image-3',
        source: 'chip-style',
        sourceHandle: 'out',
        target: 'image-3',
        targetHandle: 'in',
      },
      {
        id: 'e-chip-style-image-4',
        source: 'chip-style',
        sourceHandle: 'out',
        target: 'image-4',
        targetHandle: 'in',
      },
    ],
  },
];

/**
 * Validate all templates for common issues
 * Returns an array of issue strings, empty if all valid
 */
export const validateTemplates = (): string[] => {
  const issues: string[] = [];
  const ids = workflowTemplates.map((t) => t.id);

  // Check for duplicate IDs
  const duplicateIds = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (duplicateIds.length) {
    issues.push(`Duplicate template IDs: ${duplicateIds.join(', ')}`);
  }

  workflowTemplates.forEach((template) => {
    const nodeIds = template.nodes.map((n) => n.id);

    // Check for duplicate node IDs within template
    const duplicateNodeIds = nodeIds.filter((id, i) => nodeIds.indexOf(id) !== i);
    if (duplicateNodeIds.length) {
      issues.push(`${template.id}: duplicate node IDs: ${duplicateNodeIds.join(', ')}`);
    }

    // Check for orphan nodes (nodes not connected when edges exist)
    if (template.edges.length > 0) {
      const connectedNodes = new Set([
        ...template.edges.map((e) => e.source),
        ...template.edges.map((e) => e.target),
      ]);
      const orphans = template.nodes.filter((n) => !connectedNodes.has(n.id));
      if (orphans.length) {
        issues.push(
          `${template.id}: orphan nodes not connected: ${orphans.map((n) => n.id).join(', ')}`
        );
      }
    }

    // Check for edges referencing non-existent nodes
    template.edges.forEach((edge) => {
      if (!nodeIds.includes(edge.source)) {
        issues.push(`${template.id}: edge references non-existent source: ${edge.source}`);
      }
      if (!nodeIds.includes(edge.target)) {
        issues.push(`${template.id}: edge references non-existent target: ${edge.target}`);
      }
    });

    // Inputs must point at a node of the template
    (template.inputs || []).forEach((input) => {
      if (!nodeIds.includes(input.nodeId)) {
        issues.push(`${template.id}: input "${input.id}" references missing node ${input.nodeId}`);
      }
    });

    // Check for missing required fields
    if (!template.name) issues.push(`${template.id}: missing name`);
    if (!template.description) issues.push(`${template.id}: missing description`);
    if (!template.category) issues.push(`${template.id}: missing category`);
    if (!template.nodes || template.nodes.length === 0) {
      issues.push(`${template.id}: no nodes defined`);
    }
  });

  return issues;
};

/**
 * Get template by ID
 */
export const getTemplateById = (id: string): WorkflowTemplate | undefined => {
  return workflowTemplates.find((template) => template.id === id);
};

/**
 * Get templates by category
 */
export const getTemplatesByCategory = (category: TemplateCategory): WorkflowTemplate[] => {
  return workflowTemplates.filter((template) => template.category === category);
};

/**
 * Calculate node dimensions based on image aspect ratio
 * Supports both width/height numbers and aspect_ratio strings (e.g., "16:9")
 */
const calculateNodeSizeFromAspectRatio = (
  widthOrRatio: string | number,
  height?: number,
  baseWidth = 360
): TemplateNodeStyle => {
  let aspectRatio: number | undefined;

  // Handle aspect_ratio string format (e.g., "16:9", "1:1")
  if (typeof widthOrRatio === 'string' && widthOrRatio.includes(':')) {
    const [w, h] = widthOrRatio.split(':').map(Number);
    if (w && h) {
      aspectRatio = w / h;
    }
  } else if (typeof widthOrRatio === 'number' && typeof height === 'number') {
    // Handle width/height numbers
    aspectRatio = widthOrRatio / height;
  }

  if (!aspectRatio) return { width: baseWidth, height: 300 };

  const nodeHeight = Math.round(baseWidth / aspectRatio);

  // Clamp height to reasonable bounds
  const clampedHeight = Math.max(200, Math.min(600, nodeHeight));

  return { width: baseWidth, height: clampedHeight };
};

/**
 * Apply a template to the workflow
 * This function creates the nodes and edges from a template
 */
/** The node data each filled-in template input stands for, by node id. */
export const resolveTemplateInputs = (
  template: WorkflowTemplate,
  values: TemplateInputValues = {}
): Record<string, Record<string, unknown>> => {
  const patches: Record<string, Record<string, unknown>> = {};
  (template.inputs || []).forEach((input) => {
    const value = values[input.id];
    // An input left empty keeps the template's own example.
    const isEmpty =
      value === undefined ||
      (typeof value === 'string' && value.trim() === '') ||
      (Array.isArray(value) && value.length === 0);
    if (isEmpty) return;
    if (input.type === 'images' && !Array.isArray(value)) return;
    if (input.type !== 'images' && typeof value !== 'string') return;
    patches[input.nodeId] = { ...(patches[input.nodeId] || {}), [input.field]: value };
  });
  return patches;
};

export const applyTemplate = (
  template: WorkflowTemplate | undefined | null,
  handleRemoveNode: (id: string) => void,
  inputValues: TemplateInputValues = {}
): AppliedTemplate => {
  if (!template) return { nodes: [], edges: [] };

  const inputPatches = resolveTemplateInputs(template, inputValues);

  // Renaming an element renames its @mentions in the template's example text.
  const renames: Array<{ pattern: RegExp; to: string }> = [];
  template.nodes.forEach((node) => {
    const from = typeof node.data?.name === 'string' ? node.data.name.trim() : '';
    const next = inputPatches[node.id]?.name;
    const to = typeof next === 'string' ? next.trim() : '';
    if (node.type !== 'element' || !from || !to || from === to) return;
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    renames.push({ pattern: new RegExp(`@${escaped}(?![\\w-])`, 'g'), to });
  });
  const renameMentions = (data: Record<string, unknown>): Record<string, unknown> => {
    if (renames.length === 0) return data;
    const renamed: Record<string, unknown> = {};
    Object.entries(data).forEach(([key, value]) => {
      renamed[key] =
        typeof value === 'string'
          ? renames.reduce((text, { pattern, to }) => text.replace(pattern, () => `@${to}`), value)
          : value;
    });
    return renamed;
  };

  const templateNodeStyle: TemplateNodeStyle = { width: 360, height: 300 };

  // Deep clone the template data to avoid mutations
  const nodes = template.nodes.map((node) => {
    // For image/video nodes, calculate size based on aspect ratio from data
    let nodeStyle: TemplateNodeStyle = node.style ? { ...node.style } : { ...templateNodeStyle };

    if (node.type === 'image' || node.type === 'video') {
      // Support both aspect_ratio string and width/height numbers
      if (node.data?.aspect_ratio) {
        nodeStyle = calculateNodeSizeFromAspectRatio(node.data.aspect_ratio);
      } else if (node.data?.width && node.data?.height) {
        nodeStyle = calculateNodeSizeFromAspectRatio(
          node.data.width as number,
          node.data.height as number
        );
      }
    }

    return {
      ...node,
      style: nodeStyle,
      data: {
        ...renameMentions(node.data || {}),
        ...(inputPatches[node.id] || {}),
        onRemove: handleRemoveNode,
      },
    };
  });

  const edges = template.edges.map((edge) => ({
    ...edge,
    type: 'custom',
    animated: false,
    data: {
      isProcessing: false,
    },
  }));

  return { nodes, edges };
};
