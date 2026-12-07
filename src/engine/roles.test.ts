import { describe, expect, it } from 'vitest';
import {
  END_FRAME_HANDLE,
  FALLBACK_ROLE_FIELDS,
  REFERENCE_HANDLE,
  ROLE_HANDLE_IDS,
  ROLE_LABELS,
  START_FRAME_HANDLE,
  UnsupportedRoleError,
  hasRoleInputs,
  pickRoleField,
} from './roles';

describe('role handles', () => {
  it('names the three role ports', () => {
    expect(START_FRAME_HANDLE).toBe('start-frame');
    expect(END_FRAME_HANDLE).toBe('end-frame');
    expect(REFERENCE_HANDLE).toBe('reference');
    expect([...ROLE_HANDLE_IDS].sort()).toEqual(['end-frame', 'reference', 'start-frame']);
  });

  it('does not treat the general input as a role port', () => {
    expect(ROLE_HANDLE_IDS.has('in')).toBe(false);
  });
});

describe('hasRoleInputs', () => {
  it('is false when nothing is connected for a purpose', () => {
    expect(hasRoleInputs({ references: [] })).toBe(false);
    expect(hasRoleInputs({ startFrame: '', endFrame: '', references: [] })).toBe(false);
  });

  it('is true for a start frame, an end frame or a reference', () => {
    expect(hasRoleInputs({ startFrame: 'a.png', references: [] })).toBe(true);
    expect(hasRoleInputs({ endFrame: 'b.png', references: [] })).toBe(true);
    expect(hasRoleInputs({ references: ['c.png'] })).toBe(true);
  });
});

describe('pickRoleField', () => {
  // Field names of real models, as listed on the providers' pages.
  const MODELS: Record<string, string[]> = {
    'google/veo-3.1': ['prompt', 'image', 'last_frame', 'reference_images', 'duration'],
    'google/veo-3.1-fast': ['prompt', 'image', 'last_frame', 'duration'],
    'bytedance/seedance-1-lite': ['prompt', 'image', 'last_frame_image', 'reference_images'],
    'kwaivgi/kling-v2.5-turbo-pro': ['prompt', 'start_image', 'end_image', 'image'],
    'lightricks/ltx-2-fast': ['prompt', 'image'],
    'wan-video/wan-2.7-i2v': ['prompt', 'first_frame', 'last_frame'],
    'google/nano-banana': ['prompt', 'image_input'],
    'black-forest-labs/flux-2-klein-4b': ['prompt', 'images'],
    'black-forest-labs/flux-kontext-pro': ['prompt', 'input_image'],
    'fal-ai/nano-banana/edit': ['prompt', 'image_urls'],
    'fal-ai/kling-video/v2.1/pro/image-to-video': ['prompt', 'image_url', 'tail_image_url'],
    'fal-ai/veo3.1/first-last-frame-to-video': ['prompt', 'first_frame_url', 'last_frame_url'],
    'fal-ai/bytedance/seedance/v1/lite/reference-to-video': ['prompt', 'reference_image_urls'],
  };

  it.each([
    ['google/veo-3.1', 'image', 'last_frame', 'reference_images'],
    ['google/veo-3.1-fast', 'image', 'last_frame', undefined],
    ['bytedance/seedance-1-lite', 'image', 'last_frame_image', 'reference_images'],
    ['kwaivgi/kling-v2.5-turbo-pro', 'start_image', 'end_image', undefined],
    ['lightricks/ltx-2-fast', 'image', undefined, undefined],
    ['wan-video/wan-2.7-i2v', 'first_frame', 'last_frame', undefined],
    ['google/nano-banana', undefined, undefined, 'image_input'],
    ['black-forest-labs/flux-2-klein-4b', undefined, undefined, 'images'],
    ['black-forest-labs/flux-kontext-pro', 'input_image', undefined, undefined],
    ['fal-ai/nano-banana/edit', undefined, undefined, 'image_urls'],
    ['fal-ai/kling-video/v2.1/pro/image-to-video', 'image_url', 'tail_image_url', undefined],
    ['fal-ai/veo3.1/first-last-frame-to-video', 'first_frame_url', 'last_frame_url', undefined],
    [
      'fal-ai/bytedance/seedance/v1/lite/reference-to-video',
      undefined,
      undefined,
      'reference_image_urls',
    ],
  ])('%s: start frame, end frame and references', (model, start, end, reference) => {
    const fields = MODELS[model];

    expect(pickRoleField(fields, 'startFrame')).toBe(start);
    expect(pickRoleField(fields, 'endFrame')).toBe(end);
    expect(pickRoleField(fields, 'reference')).toBe(reference);
  });

  it('prefers a dedicated start-frame field over a general image field, whatever the order', () => {
    expect(pickRoleField(['image', 'start_image'], 'startFrame')).toBe('start_image');
    expect(pickRoleField(['image_url', 'first_frame_url'], 'startFrame')).toBe('first_frame_url');
  });

  it('prefers a dedicated reference field over a general image list', () => {
    expect(pickRoleField(['images', 'image_input', 'reference_images'], 'reference')).toBe(
      'reference_images'
    );
  });

  it('returns the field name in the model’s own spelling', () => {
    expect(pickRoleField(['Prompt', 'Start_Image'], 'startFrame')).toBe('Start_Image');
    expect(pickRoleField(['First_Clip_Frame'], 'startFrame')).toBe('First_Clip_Frame');
  });

  it('falls back to the naming pattern of the role for unlisted names', () => {
    expect(pickRoleField(['prompt', 'first_keyframe_image'], 'startFrame')).toBe(
      'first_keyframe_image'
    );
    expect(pickRoleField(['prompt', 'tail_frame_file'], 'endFrame')).toBe('tail_frame_file');
    expect(pickRoleField(['prompt', 'character_ref_images'], 'reference')).toBe(
      'character_ref_images'
    );
    expect(pickRoleField(['prompt', 'subject_image'], 'reference')).toBe('subject_image');
  });

  it('never uses an end-frame field for the start frame or the other way round', () => {
    expect(pickRoleField(['last_frame', 'end_image', 'tail_image_url'], 'startFrame')).toBe(
      undefined
    );
    expect(pickRoleField(['start_image', 'first_frame', 'image'], 'endFrame')).toBe(undefined);
  });

  it('does not use the start-frame or end-frame field for references', () => {
    expect(pickRoleField(['image', 'start_image', 'last_frame'], 'reference')).toBe(undefined);
  });

  it('finds nothing among fields that take no image', () => {
    expect(pickRoleField(['prompt', 'seed', 'duration'], 'startFrame')).toBe(undefined);
    expect(pickRoleField([], 'reference')).toBe(undefined);
  });

  it('skips excluded fields so one field does not serve two roles', () => {
    expect(pickRoleField(['start_image', 'image'], 'startFrame', ['start_image'])).toBe('image');
    expect(pickRoleField(['image'], 'startFrame', new Set(['image']))).toBe(undefined);
    expect(
      pickRoleField(['reference_images', 'image_input'], 'reference', ['reference_images'])
    ).toBe('image_input');
  });

  it('accepts any iterable of field names', () => {
    expect(pickRoleField(new Set(['prompt', 'image']), 'startFrame')).toBe('image');
  });
});

describe('FALLBACK_ROLE_FIELDS', () => {
  it('uses Replicate’s common names when a model’s inputs are not known', () => {
    expect(FALLBACK_ROLE_FIELDS.replicate).toEqual({
      startFrame: 'image',
      endFrame: 'last_frame',
      reference: 'reference_images',
    });
  });

  it('uses fal.ai’s common names when a model’s inputs are not known', () => {
    expect(FALLBACK_ROLE_FIELDS.fal).toEqual({
      startFrame: 'image_url',
      endFrame: 'end_image_url',
      reference: 'reference_image_urls',
    });
  });

  it('only uses names that pickRoleField would also pick for that role', () => {
    for (const names of Object.values(FALLBACK_ROLE_FIELDS)) {
      expect(pickRoleField([names.startFrame], 'startFrame')).toBe(names.startFrame);
      expect(pickRoleField([names.endFrame], 'endFrame')).toBe(names.endFrame);
      expect(pickRoleField([names.reference], 'reference')).toBe(names.reference);
    }
  });
});

describe('UnsupportedRoleError', () => {
  it('names the role in a readable message', () => {
    expect(new UnsupportedRoleError('startFrame').message).toBe(
      'The model has no input for a start frame.'
    );
    expect(new UnsupportedRoleError('endFrame').message).toBe(
      'The model has no input for an end frame.'
    );
    expect(new UnsupportedRoleError('reference').message).toBe(
      'The model has no input for reference images.'
    );
  });

  it('is an Error that carries the role', () => {
    const error = new UnsupportedRoleError('endFrame');

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(UnsupportedRoleError);
    expect(error.name).toBe('UnsupportedRoleError');
    expect(error.role).toBe('endFrame');
    expect(ROLE_LABELS[error.role]).toBe('an end frame');
  });
});
