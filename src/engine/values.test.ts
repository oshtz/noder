import { describe, expect, it } from 'vitest';
import {
  MAX_LIST_ITEMS,
  applyElementsToPrompt,
  clampListItems,
  expandListInputs,
  getAllValues,
  getListLength,
  getSelectedIndex,
  parseListText,
  type NodeInputItem,
  type NodeInputs,
} from './values';

const list = (values: unknown[], extra: Partial<NodeInputItem> = {}): NodeInputItem => ({
  type: 'text',
  value: values[0],
  values,
  isList: true,
  ...extra,
});

// =============================================================================
// Lists
// =============================================================================

describe('getListLength', () => {
  it('is 0 when nothing is connected', () => {
    expect(getListLength({})).toBe(0);
  });

  it('is 0 when only single values are connected', () => {
    expect(getListLength({ in: { type: 'text', value: 'a' } })).toBe(0);
  });

  it('does not count the variants of a multi-result run as a list', () => {
    expect(
      getListLength({ in: { type: 'image', value: 'a.png', values: ['a.png', 'b.png'] } })
    ).toBe(0);
  });

  it('does not count isList without values', () => {
    expect(getListLength({ in: { type: 'text', value: 'a', isList: true } })).toBe(0);
  });

  it('is the number of items of a connected list', () => {
    expect(getListLength({ in: list(['a', 'b', 'c']) })).toBe(3);
  });

  it('is the length of the longest list, across handles and several connections to one handle', () => {
    const inputs: NodeInputs = {
      in: [list(['a', 'b']), { type: 'text', value: 'plain' }],
      reference: list(['1.png', '2.png', '3.png', '4.png'], { type: 'image' }),
    };

    expect(getListLength(inputs)).toBe(4);
  });

  it('is 0 for an empty list', () => {
    expect(getListLength({ in: list([]) })).toBe(0);
  });
});

describe('expandListInputs', () => {
  it('returns null when no list is connected', () => {
    expect(expandListInputs({})).toBeNull();
    expect(expandListInputs({ in: { type: 'text', value: 'a' } })).toBeNull();
    expect(
      expandListInputs({ in: { type: 'image', value: 'a.png', values: ['a.png', 'b.png'] } })
    ).toBeNull();
  });

  it('makes one set of inputs per item, each carrying a single value', () => {
    expect(expandListInputs({ in: list(['a', 'b', 'c'], { sourceNode: 'list1' }) })).toEqual([
      { in: { type: 'text', value: 'a', sourceNode: 'list1' } },
      { in: { type: 'text', value: 'b', sourceNode: 'list1' } },
      { in: { type: 'text', value: 'c', sourceNode: 'list1' } },
    ]);
  });

  it('uses a plain value for every run', () => {
    const image: NodeInputItem = {
      type: 'image',
      value: 'https://example.com/hero.png',
      portableValue: 'data:image/png;base64,HERO',
    };

    const expanded = expandListInputs({ in: list(['a', 'b']), reference: image });

    expect(expanded).toEqual([
      { in: { type: 'text', value: 'a' }, reference: image },
      { in: { type: 'text', value: 'b' }, reference: image },
    ]);
  });

  it('keeps the variants of a non-list input untouched', () => {
    const variants: NodeInputItem = { type: 'image', value: 'b.png', values: ['a.png', 'b.png'] };

    const expanded = expandListInputs({ in: list(['x', 'y']), reference: variants });

    expect(expanded?.[0].reference).toEqual(variants);
    expect(expanded?.[1].reference).toEqual(variants);
  });

  it('matches two lists by position', () => {
    const expanded = expandListInputs({
      in: list(['shot 1', 'shot 2']),
      'start-frame': list(['1.png', '2.png'], { type: 'image' }),
    });

    expect(expanded).toEqual([
      { in: { type: 'text', value: 'shot 1' }, 'start-frame': { type: 'image', value: '1.png' } },
      { in: { type: 'text', value: 'shot 2' }, 'start-frame': { type: 'image', value: '2.png' } },
    ]);
  });

  it('repeats the last item of a shorter list', () => {
    const expanded = expandListInputs({
      in: list(['a', 'b', 'c', 'd']),
      reference: list(['1.png', '2.png'], { type: 'image' }),
    });

    expect(expanded?.map((inputs) => (inputs.reference as NodeInputItem).value)).toEqual([
      '1.png',
      '2.png',
      '2.png',
      '2.png',
    ]);
    expect(expanded?.map((inputs) => (inputs.in as NodeInputItem).value)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });

  it('gives each item its own portable and local value', () => {
    const expanded = expandListInputs({
      in: {
        type: 'video',
        value: 'https://replicate/1.mp4',
        portableValue: 'data:video/mp4;base64,ONE',
        localValue: '/out/1.mp4',
        values: ['https://replicate/1.mp4', 'https://replicate/2.mp4'],
        portableValues: ['data:video/mp4;base64,ONE', 'data:video/mp4;base64,TWO'],
        localValues: ['/out/1.mp4', '/out/2.mp4'],
        isList: true,
        metadata: { localPath: '/out/1.mp4' },
      },
    });

    expect(expanded).toEqual([
      {
        in: {
          type: 'video',
          value: 'https://replicate/1.mp4',
          portableValue: 'data:video/mp4;base64,ONE',
          localValue: '/out/1.mp4',
          metadata: { localPath: '/out/1.mp4' },
        },
      },
      {
        in: {
          type: 'video',
          value: 'https://replicate/2.mp4',
          portableValue: 'data:video/mp4;base64,TWO',
          localValue: '/out/2.mp4',
          metadata: { localPath: '/out/1.mp4' },
        },
      },
    ]);
  });

  it('does not hand the first item’s portable or local value to the other items', () => {
    const expanded = expandListInputs({
      in: {
        type: 'image',
        value: '1.png',
        portableValue: 'data:image/png;base64,ONE',
        localValue: '/out/1.png',
        values: ['1.png', '2.png'],
        isList: true,
      },
    });

    expect(expanded).toEqual([
      { in: { type: 'image', value: '1.png' } },
      { in: { type: 'image', value: '2.png' } },
    ]);
  });

  it('leaves out a portable or local value that is missing for an item', () => {
    const expanded = expandListInputs({
      in: {
        type: 'image',
        value: '1.png',
        values: ['1.png', '2.png'],
        portableValues: [null, 'data:image/png;base64,TWO'],
        localValues: ['/out/1.png', undefined],
        isList: true,
      },
    });

    expect(expanded).toEqual([
      { in: { type: 'image', value: '1.png', localValue: '/out/1.png' } },
      { in: { type: 'image', value: '2.png', portableValue: 'data:image/png;base64,TWO' } },
    ]);
  });

  it('expands lists among several connections to one handle and drops empty slots', () => {
    const plain: NodeInputItem = { type: 'image', value: 'plain.png' };
    const entries = [list(['a', 'b']), undefined, plain] as unknown as NodeInputItem[];

    expect(expandListInputs({ in: entries })).toEqual([
      { in: [{ type: 'text', value: 'a' }, plain] },
      { in: [{ type: 'text', value: 'b' }, plain] },
    ]);
  });

  it('does not change the inputs it was given', () => {
    const inputs: NodeInputs = { in: list(['a', 'b']) };
    const before = JSON.parse(JSON.stringify(inputs));

    expandListInputs(inputs);

    expect(inputs).toEqual(before);
  });
});

describe('getAllValues', () => {
  it('returns the single value of a plain input', () => {
    expect(getAllValues({ type: 'text', value: 'a' })).toEqual(['a']);
  });

  it('returns nothing for an empty or missing value', () => {
    expect(getAllValues({ type: 'text', value: '' })).toEqual([]);
    expect(getAllValues({ type: 'text' })).toEqual([]);
    expect(getAllValues({ type: 'text', value: null })).toEqual([]);
  });

  it('returns only the selected value of a multi-result input, not its variants', () => {
    expect(getAllValues({ type: 'image', value: 'b.png', values: ['a.png', 'b.png'] })).toEqual([
      'b.png',
    ]);
  });

  it('returns every item of a list, skipping empty ones', () => {
    expect(getAllValues(list(['a', '', 'b', null, 3]))).toEqual(['a', 'b', '3']);
  });

  it('prefers portable values only when asked', () => {
    const single: NodeInputItem = { type: 'image', value: 'r.png', portableValue: 'data:R' };
    expect(getAllValues(single)).toEqual(['r.png']);
    expect(getAllValues(single, { portable: true })).toEqual(['data:R']);

    const many = list(['1.png', '2.png', '3.png'], {
      type: 'image',
      portableValues: ['data:1', null, undefined],
    });
    expect(getAllValues(many)).toEqual(['1.png', '2.png', '3.png']);
    expect(getAllValues(many, { portable: true })).toEqual(['data:1', '2.png', '3.png']);
  });
});

// =============================================================================
// Text -> list
// =============================================================================

describe('parseListText', () => {
  it('returns no items for empty, blank or non-text input', () => {
    expect(parseListText('')).toEqual([]);
    expect(parseListText('  \n \n')).toEqual([]);
    expect(parseListText(undefined as unknown as string)).toEqual([]);
    expect(parseListText(42 as unknown as string)).toEqual([]);
  });

  describe('auto', () => {
    it('takes one item per line', () => {
      expect(parseListText('a red fox\na blue whale\na green frog\n')).toEqual([
        'a red fox',
        'a blue whale',
        'a green frog',
      ]);
    });

    it('reads Windows line endings', () => {
      expect(parseListText('one\r\ntwo\r\nthree')).toEqual(['one', 'two', 'three']);
    });

    it('strips bullets and numbering', () => {
      expect(
        parseListText(
          [
            '- dash',
            '* star',
            '• dot',
            '1. one',
            '2) two',
            '3: three',
            '(4) four',
            '  12.  twelve',
          ].join('\n')
        )
      ).toEqual(['dash', 'star', 'dot', 'one', 'two', 'three', 'four', 'twelve']);
    });

    it('keeps numbers, dashes and stars that are part of the text', () => {
      expect(
        parseListText('3 cats on a roof\n-5 degrees outside\n*bold* move\n4K footage')
      ).toEqual(['3 cats on a roof', '-5 degrees outside', '*bold* move', '4K footage']);
    });

    it('reads a bare JSON array', () => {
      expect(parseListText('["a fox", "a whale"]')).toEqual(['a fox', 'a whale']);
    });

    it('reads a JSON array that spans several lines', () => {
      expect(parseListText('[\n  "a fox",\n  "a whale"\n]')).toEqual(['a fox', 'a whale']);
    });

    it('reads a JSON array inside a code fence', () => {
      expect(parseListText('```json\n["a fox", "a whale"]\n```')).toEqual(['a fox', 'a whale']);
      expect(parseListText('```\n["a fox"]\n```')).toEqual(['a fox']);
    });

    it('reads a JSON array wrapped in a sentence', () => {
      expect(parseListText('Here are your shots: ["a fox", "a whale"]. Enjoy!')).toEqual([
        'a fox',
        'a whale',
      ]);
    });

    it('reads a fenced JSON array with prose around the fence', () => {
      expect(
        parseListText('Sure!\n\n```json\n["a fox", "a whale"]\n```\n\nAnything else?')
      ).toEqual(['a fox', 'a whale']);
    });

    it('reads the array under the only key of a JSON object', () => {
      expect(parseListText('{"shots": ["a fox", "a whale"]}')).toEqual(['a fox', 'a whale']);
    });

    it('reads the first array of a JSON object with several keys', () => {
      expect(parseListText('{"title": "Film", "shots": ["a"], "notes": ["b"]}')).toEqual(['a']);
    });

    it('reduces object items to their text, preferring prompt over the other keys', () => {
      expect(
        parseListText(
          JSON.stringify([
            { id: 1, prompt: ' a fox ', description: 'ignored' },
            { description: 'a whale' },
            { text: 'a frog' },
            { content: 'a crow' },
            { shot: 'a deer' },
            { scene: 'a bear' },
            { value: 'a wolf' },
          ])
        )
      ).toEqual(['a fox', 'a whale', 'a frog', 'a crow', 'a deer', 'a bear', 'a wolf']);
    });

    it('skips a blank text key in favour of the next one', () => {
      expect(parseListText('[{"prompt": "  ", "description": "a whale"}]')).toEqual(['a whale']);
    });

    it('keeps an object item without a known text key as JSON', () => {
      expect(parseListText('[{"camera": "wide"}]')).toEqual(['{"camera":"wide"}']);
    });

    it('turns numbers and booleans into text and drops empty, null and nested-array items', () => {
      expect(parseListText('[1, true, "", "  ", null, ["nested"], "kept"]')).toEqual([
        '1',
        'true',
        'kept',
      ]);
    });

    it('falls back to lines when the JSON is broken', () => {
      expect(parseListText('["a fox", "a whale"')).toEqual(['["a fox", "a whale"']);
      expect(parseListText('[a fox]\n[a whale]')).toEqual(['[a fox]', '[a whale]']);
    });

    it('falls back to lines when a JSON object holds no array', () => {
      expect(parseListText('{"shot": "a fox"}')).toEqual(['{"shot": "a fox"}']);
    });

    it('falls back to lines when the JSON array is empty', () => {
      expect(parseListText('[]')).toEqual(['[]']);
    });

    it('reads lines that merely contain brackets as lines', () => {
      expect(parseListText('a fox [close-up]\na whale [wide]')).toEqual([
        'a fox [close-up]',
        'a whale [wide]',
      ]);
    });

    it('treats blocks separated by blank lines as items when they group several lines', () => {
      expect(
        parseListText('1. A fox runs\nthrough the snow\n\n2. A whale dives\ninto the deep')
      ).toEqual(['A fox runs through the snow', 'A whale dives into the deep']);
    });

    it('treats blank lines between single lines as plain spacing', () => {
      expect(parseListText('a fox\n\na whale\n\na frog')).toEqual(['a fox', 'a whale', 'a frog']);
    });

    // Suspected bug: a blank line after an introduction makes "paragraphs" win, which glues
    // the numbered lines together ("A fox 2. A whale 3. A frog").
    it('keeps numbered lines apart and leaves out an introduction before them', () => {
      expect(parseListText('Here are three shots:\n\n1. A fox\n2. A whale\n3. A frog')).toEqual([
        'A fox',
        'A whale',
        'A frog',
      ]);
    });

    it('leaves out a closing remark after a bulleted list', () => {
      expect(parseListText('- A fox\n- A whale\n\nLet me know if you want more.')).toEqual([
        'A fox',
        'A whale',
      ]);
    });

    it('joins a line without a marker to the item above it', () => {
      expect(parseListText('1. A fox\nat dawn\n2. A whale')).toEqual(['A fox at dawn', 'A whale']);
    });

    // Suspected bug: same cause; the items come out as "A fox 2. A whale" and "A frog 4. A crow".
    it('keeps numbered lines apart when a blank line splits the numbering in two groups', () => {
      expect(parseListText('1. A fox\n2. A whale\n\n3. A frog\n4. A crow')).toEqual([
        'A fox',
        'A whale',
        'A frog',
        'A crow',
      ]);
    });

    it('reads the lines of a fenced block without the fence', () => {
      expect(parseListText('```\na fox\na whale\n```')).toEqual(['a fox', 'a whale']);
    });
  });

  describe('lines', () => {
    it('never groups lines, even with blank lines between blocks', () => {
      expect(parseListText('A fox runs\nthrough the snow\n\nA whale dives', 'lines')).toEqual([
        'A fox runs',
        'through the snow',
        'A whale dives',
      ]);
    });

    it('does not parse JSON', () => {
      expect(parseListText('["a", "b"]', 'lines')).toEqual(['["a", "b"]']);
    });

    it('strips bullets and numbering', () => {
      expect(parseListText('1. one\n- two', 'lines')).toEqual(['one', 'two']);
    });
  });

  describe('paragraphs', () => {
    it('joins the lines of each block and strips the marker of its first line only', () => {
      expect(
        parseListText('1. A fox runs\n- through the snow\n\n\n2. A whale dives', 'paragraphs')
      ).toEqual(['A fox runs - through the snow', 'A whale dives']);
    });

    it('returns one item when there are no blank lines', () => {
      expect(parseListText('a fox\na whale', 'paragraphs')).toEqual(['a fox a whale']);
    });

    it('treats a line of only spaces as a blank line', () => {
      expect(parseListText('a fox\n   \na whale', 'paragraphs')).toEqual(['a fox', 'a whale']);
    });
  });

  describe('json', () => {
    it('reads arrays the same way as auto', () => {
      expect(
        parseListText('```json\n{"shots": [{"prompt": "a fox"}, "a whale"]}\n```', 'json')
      ).toEqual(['a fox', 'a whale']);
    });

    it('returns no items when the text is not JSON', () => {
      expect(parseListText('a fox\na whale', 'json')).toEqual([]);
      expect(parseListText('{"shot": "a fox"}', 'json')).toEqual([]);
      expect(parseListText('["broken"', 'json')).toEqual([]);
    });
  });
});

describe('clampListItems', () => {
  const items = Array.from({ length: 40 }, (_, index) => `item ${index + 1}`);

  it('keeps 8 items by default', () => {
    expect(clampListItems(items, undefined)).toEqual(items.slice(0, 8));
  });

  it('uses the default for a limit that is not a positive number', () => {
    for (const limit of [0, -3, Number.NaN, '5', null, {}]) {
      expect(clampListItems(items, limit)).toHaveLength(8);
    }
  });

  it('keeps the requested number of items', () => {
    expect(clampListItems(items, 3)).toEqual(['item 1', 'item 2', 'item 3']);
    expect(clampListItems(items, 12)).toHaveLength(12);
  });

  it('rounds a fractional limit down', () => {
    expect(clampListItems(items, 3.9)).toHaveLength(3);
  });

  it('never keeps more than the hard cap of 24', () => {
    expect(MAX_LIST_ITEMS).toBe(24);
    expect(clampListItems(items, 24)).toHaveLength(24);
    expect(clampListItems(items, 25)).toHaveLength(24);
    expect(clampListItems(items, 1000)).toEqual(items.slice(0, 24));
    expect(clampListItems(items, Number.POSITIVE_INFINITY)).toHaveLength(24);
  });

  it('returns a shorter list unchanged, as a copy', () => {
    const short = ['a', 'b'];
    const clamped = clampListItems(short, 5);

    expect(clamped).toEqual(['a', 'b']);
    expect(clamped).not.toBe(short);
  });
});

// =============================================================================
// Variants
// =============================================================================

describe('getSelectedIndex', () => {
  it('is the index the user picked', () => {
    expect(getSelectedIndex({ selectedOutputIndex: 2 }, 4)).toBe(2);
    expect(getSelectedIndex({ selectedOutputIndex: 0 }, 4)).toBe(0);
    expect(getSelectedIndex({ selectedOutputIndex: 3 }, 4)).toBe(3);
  });

  it('is 0 when nothing was picked', () => {
    expect(getSelectedIndex(undefined, 4)).toBe(0);
    expect(getSelectedIndex({}, 4)).toBe(0);
  });

  it('is 0 when the pick is out of range', () => {
    expect(getSelectedIndex({ selectedOutputIndex: 4 }, 4)).toBe(0);
    expect(getSelectedIndex({ selectedOutputIndex: -1 }, 4)).toBe(0);
    expect(getSelectedIndex({ selectedOutputIndex: 1 }, 0)).toBe(0);
  });

  it('is 0 when the pick is not a whole number', () => {
    expect(getSelectedIndex({ selectedOutputIndex: 1.5 }, 4)).toBe(0);
    expect(getSelectedIndex({ selectedOutputIndex: '2' }, 4)).toBe(0);
    expect(getSelectedIndex({ selectedOutputIndex: Number.NaN }, 4)).toBe(0);
  });
});

// =============================================================================
// Elements
// =============================================================================

describe('applyElementsToPrompt', () => {
  const mia = { name: 'Mia', description: 'a girl in a red coat' };
  const rex = { name: 'Rex', description: 'a small brown dog' };

  it('returns the prompt unchanged without elements', () => {
    expect(applyElementsToPrompt('a street at night', [])).toBe('a street at night');
  });

  it('replaces @Name with the name and description', () => {
    expect(applyElementsToPrompt('@Mia walks home', [mia])).toBe(
      'Mia (a girl in a red coat) walks home'
    );
  });

  it('replaces every mention, whatever its case', () => {
    expect(applyElementsToPrompt('@mia waves, then @MIA leaves', [mia])).toBe(
      'Mia (a girl in a red coat) waves, then Mia (a girl in a red coat) leaves'
    );
  });

  it('replaces a mention followed by punctuation', () => {
    expect(applyElementsToPrompt('a portrait of @Mia.', [mia])).toBe(
      'a portrait of Mia (a girl in a red coat).'
    );
    expect(applyElementsToPrompt('@Mia’s coat', [mia])).toBe('Mia (a girl in a red coat)’s coat');
  });

  it('does not treat a longer word as a mention', () => {
    expect(applyElementsToPrompt('a trip to @Miami', [mia])).toBe(
      'a trip to @Miami\n\nMia: a girl in a red coat'
    );
    expect(applyElementsToPrompt('@Mia-Rose smiles', [mia])).toBe(
      '@Mia-Rose smiles\n\nMia: a girl in a red coat'
    );
  });

  it('appends elements the prompt does not mention as "Name: description" lines', () => {
    expect(applyElementsToPrompt('a street at night', [mia, rex])).toBe(
      'a street at night\n\nMia: a girl in a red coat\nRex: a small brown dog'
    );
  });

  it('mixes mentioned and unmentioned elements', () => {
    expect(applyElementsToPrompt('@Rex runs', [mia, rex])).toBe(
      'Rex (a small brown dog) runs\n\nMia: a girl in a red coat'
    );
  });

  it('uses the element notes as the prompt when the prompt is blank', () => {
    expect(applyElementsToPrompt('  ', [mia, rex])).toBe(
      'Mia: a girl in a red coat\nRex: a small brown dog'
    );
  });

  it('trims the prompt before appending notes', () => {
    expect(applyElementsToPrompt('a street at night\n\n', [mia])).toBe(
      'a street at night\n\nMia: a girl in a red coat'
    );
  });

  it('replaces a mention of an element without a description by its name', () => {
    expect(applyElementsToPrompt('@Mia walks', [{ name: 'Mia', description: '' }])).toBe(
      'Mia walks'
    );
  });

  it('adds nothing for an unmentioned element without a description', () => {
    expect(applyElementsToPrompt('a street', [{ name: 'Mia', description: ' ' }])).toBe('a street');
  });

  it('appends just the description of an element without a name', () => {
    expect(applyElementsToPrompt('a street', [{ name: ' ', description: 'film grain' }])).toBe(
      'a street\n\nfilm grain'
    );
  });

  it('skips an element with neither a name nor a description', () => {
    expect(applyElementsToPrompt('a street', [{ name: '', description: '' }])).toBe('a street');
  });

  it('trims names and descriptions', () => {
    expect(applyElementsToPrompt('@Mia walks', [{ name: ' Mia ', description: ' a girl ' }])).toBe(
      'Mia (a girl) walks'
    );
  });

  it('matches names with spaces and special characters literally', () => {
    expect(
      applyElementsToPrompt('@Dr. Who (v2) arrives', [
        { name: 'Dr. Who (v2)', description: 'a time traveller' },
      ])
    ).toBe('Dr. Who (v2) (a time traveller) arrives');
    expect(applyElementsToPrompt('@DrX Who', [{ name: 'Dr. Who', description: 'x' }])).toBe(
      '@DrX Who\n\nDr. Who: x'
    );
  });

  it('inserts descriptions literally, even with replacement patterns in them', () => {
    expect(applyElementsToPrompt('@Mia walks', [{ name: 'Mia', description: 'costs $& $1' }])).toBe(
      'Mia (costs $& $1) walks'
    );
  });
});
