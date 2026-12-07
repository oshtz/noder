/**
 * Input roles: what a connected image is *for*.
 *
 * A generation node has named ports besides its general input. An image on
 * "start frame" opens a video, one on "end frame" closes it, and "reference"
 * images guide the look (a character, a product, a style). Models name these
 * inputs differently, so each role is matched against the model's own input
 * fields.
 */

export const START_FRAME_HANDLE = 'start-frame';
export const END_FRAME_HANDLE = 'end-frame';
export const REFERENCE_HANDLE = 'reference';

export const ROLE_HANDLE_IDS = new Set<string>([
  START_FRAME_HANDLE,
  END_FRAME_HANDLE,
  REFERENCE_HANDLE,
]);

export type InputRole = 'startFrame' | 'endFrame' | 'reference';

export interface RoleInputs {
  startFrame?: string;
  endFrame?: string;
  /** Images on the Reference port. A model that cannot take them fails the run. */
  references: string[];
  /**
   * Reference images that come with an element. They are used when the model
   * has room for them and left out when it has not; the element's description
   * is in the prompt either way.
   */
  optionalReferences?: string[];
  /**
   * References need an input of their own. Set for video, where a model's
   * only image input is its first frame, not a reference.
   */
  ownReferenceField?: boolean;
}

export const ROLE_LABELS: Record<InputRole, string> = {
  startFrame: 'a start frame',
  endFrame: 'an end frame',
  reference: 'reference images',
};

export function hasRoleInputs(roles: RoleInputs): boolean {
  return !!roles.startFrame || !!roles.endFrame || roles.references.length > 0;
}

/** Field names providers use for each role, most specific first. */
const ROLE_FIELD_NAMES: Record<InputRole, string[]> = {
  startFrame: [
    'start_image',
    'start_image_url',
    'first_frame_image',
    'first_frame',
    'first_frame_url',
    'first_image_url',
    'start_frame',
    'image',
    'image_url',
    'input_image',
    'init_image',
  ],
  endFrame: [
    'end_image',
    'end_image_url',
    'last_frame',
    'last_frame_image',
    'last_frame_url',
    'last_image',
    'last_image_url',
    'end_frame',
    'tail_image',
    'tail_image_url',
  ],
  reference: [
    'reference_images',
    'reference_image_urls',
    'reference_image',
    'reference_image_url',
    'subject_reference',
    'style_reference_images',
    'style_reference',
    'image_input',
    'input_images',
    'image_urls',
    'images',
  ],
};

const ROLE_FIELD_PATTERNS: Record<InputRole, RegExp> = {
  startFrame: /^(start|first)_.*(image|frame)/,
  endFrame: /^(end|last|tail)_.*(image|frame)/,
  reference: /(reference|subject|ref_)/,
};

/**
 * The model input that plays `role`, chosen from the model's field names.
 * `exclude` keeps one field from serving two roles.
 */
export function pickRoleField(
  fieldNames: Iterable<string>,
  role: InputRole,
  exclude: Iterable<string> = []
): string | undefined {
  const taken = new Set(exclude);
  const available = Array.from(fieldNames).filter((name) => !taken.has(name));
  const lower = new Map(available.map((name) => [name.toLowerCase(), name]));

  for (const candidate of ROLE_FIELD_NAMES[role]) {
    const match = lower.get(candidate);
    if (match) return match;
  }
  return available.find((name) => ROLE_FIELD_PATTERNS[role].test(name.toLowerCase()));
}

/** Names used when a model's inputs are not known. */
export const FALLBACK_ROLE_FIELDS: Record<'replicate' | 'fal', Record<InputRole, string>> = {
  replicate: { startFrame: 'image', endFrame: 'last_frame', reference: 'reference_images' },
  fal: { startFrame: 'image_url', endFrame: 'end_image_url', reference: 'reference_image_urls' },
};

/** Thrown when more images are connected than the model's image input takes. */
export class TooManyImagesError extends Error {
  readonly count: number;

  constructor(count: number) {
    super(`The model accepts a single image input, but ${count} are connected.`);
    this.name = 'TooManyImagesError';
    this.count = count;
  }
}

/** Thrown when a model has no input for a connected role. */
export class UnsupportedRoleError extends Error {
  readonly role: InputRole;

  constructor(role: InputRole) {
    super(`The model has no input for ${ROLE_LABELS[role]}.`);
    this.name = 'UnsupportedRoleError';
    this.role = role;
  }
}
