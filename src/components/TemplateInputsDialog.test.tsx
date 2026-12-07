import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configure, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { TemplateInputsDialog } from './TemplateInputsDialog';
import type { TemplateInput, WorkflowTemplate } from '../utils/workflowTemplates';

// Under a full-suite run the workers are busy and the default 1 s wait of findBy/waitFor
// is not always enough; give asynchronous assertions more room.
configure({ asyncUtilTimeout: 4000 });

const template = (overrides: Partial<WorkflowTemplate> = {}): WorkflowTemplate => ({
  id: 'product-ad',
  name: 'Product ad',
  description: 'A short ad from one product photo.',
  icon: 'video',
  category: 'beginner',
  nodes: [
    {
      id: 'brief',
      type: 'text',
      position: { x: 0, y: 0 },
      data: { prompt: 'A sparkling water brand for hikers', maxTokens: 400 },
    },
    { id: 'product', type: 'media', position: { x: 0, y: 200 }, data: { mediaPath: '' } },
    { id: 'hero', type: 'element', position: { x: 0, y: 400 }, data: { name: 'Mara' } },
  ],
  edges: [],
  inputs: [
    {
      id: 'brief',
      label: 'What is the ad for?',
      type: 'textarea',
      nodeId: 'brief',
      field: 'prompt',
    },
    {
      id: 'heroName',
      label: 'Name of the hero',
      type: 'text',
      nodeId: 'hero',
      field: 'name',
      help: 'Use @Name in prompts',
    },
    {
      id: 'photo',
      label: 'Product photo',
      type: 'image',
      nodeId: 'product',
      field: 'mediaPath',
      help: 'One clear photo works best',
    },
    { id: 'refs', label: 'Hero references', type: 'images', nodeId: 'hero', field: 'images' },
  ],
  ...overrides,
});

const withInputs = (inputs: TemplateInput[]): WorkflowTemplate => template({ inputs });

const file = (name: string, type = 'image/png'): File => new File(['x'], name, { type });

const pickFiles = (input: HTMLElement, files: File[]): void => {
  fireEvent.change(input, { target: { files } });
};

const savedUploads = (): unknown[] =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === 'save_uploaded_file')
    .map(([, args]) => args);

/** Saving a picked file answers with a path in the app's upload folder. */
const savesFiles = (): void => {
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) =>
    command === 'save_uploaded_file'
      ? `/Users/someone/noder/uploads/${(args as { filename: string }).filename}`
      : undefined
  );
};

const setup = (current: WorkflowTemplate | null = template()) => {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <TemplateInputsDialog template={current} onSubmit={onSubmit} onCancel={onCancel} />
  );
  return { onSubmit, onCancel, ...view };
};

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
});

describe('TemplateInputsDialog', () => {
  it('renders nothing without a template', () => {
    const { container } = setup(null);

    expect(container).toBeEmptyDOMElement();
  });

  it('is a dialog named after the template, with its description', () => {
    setup();

    const dialog = screen.getByRole('dialog', { name: 'Product ad' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(within(dialog).getByText('A short ad from one product photo.')).toBeInTheDocument();
  });

  it('renders one field per template input, of the right kind', () => {
    setup();

    const brief = screen.getByLabelText('What is the ad for?');
    expect(brief.tagName).toBe('TEXTAREA');

    const name = screen.getByLabelText<HTMLInputElement>('Name of the hero');
    expect(name.tagName).toBe('INPUT');
    expect(name.type).toBe('text');

    const photo = screen.getByLabelText<HTMLInputElement>('Product photo');
    expect(photo.type).toBe('file');
    expect(photo.multiple).toBe(false);
    expect(photo).toHaveAttribute('accept', 'image/*');

    const refs = screen.getByLabelText<HTMLInputElement>('Hero references');
    expect(refs.type).toBe('file');
    expect(refs.multiple).toBe(true);

    expect(screen.getByText('Use @Name in prompts')).toBeInTheDocument();
    expect(screen.getByText('One clear photo works best')).toBeInTheDocument();
  });

  it('a template without inputs still shows the dialog with its buttons', () => {
    setup(template({ inputs: undefined }));

    expect(screen.getByRole('dialog', { name: 'Product ad' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create workflow' })).toBeEnabled();
  });

  describe('the example shown in an empty field', () => {
    it('is what the template’s node holds in that field', () => {
      setup();

      expect(screen.getByLabelText('What is the ad for?')).toHaveAttribute(
        'placeholder',
        'A sparkling water brand for hikers'
      );
      expect(screen.getByLabelText('Name of the hero')).toHaveAttribute('placeholder', 'Mara');
    });

    it('is the input’s own placeholder when it has one', () => {
      setup(
        withInputs([
          {
            id: 'brief',
            label: 'Brief',
            type: 'textarea',
            nodeId: 'brief',
            field: 'prompt',
            placeholder: 'Describe the product',
          },
        ])
      );

      expect(screen.getByLabelText('Brief')).toHaveAttribute('placeholder', 'Describe the product');
    });

    it('is empty when the node holds no text there or does not exist', () => {
      setup(
        withInputs([
          { id: 'a', label: 'A number field', type: 'text', nodeId: 'brief', field: 'maxTokens' },
          { id: 'b', label: 'A missing field', type: 'text', nodeId: 'brief', field: 'nope' },
          { id: 'c', label: 'A missing node', type: 'text', nodeId: 'ghost', field: 'prompt' },
        ])
      );

      expect(screen.getByLabelText('A number field')).toHaveAttribute('placeholder', '');
      expect(screen.getByLabelText('A missing field')).toHaveAttribute('placeholder', '');
      expect(screen.getByLabelText('A missing node')).toHaveAttribute('placeholder', '');
    });
  });

  it('puts the cursor in the first field', () => {
    setup();

    expect(screen.getByLabelText('What is the ad for?')).toHaveFocus();
  });

  describe('submitting', () => {
    it('hands back the template and what was typed, by input id', () => {
      const current = template();
      const { onSubmit, onCancel } = setup(current);

      fireEvent.change(screen.getByLabelText('What is the ad for?'), {
        target: { value: 'Trail mix for climbers' },
      });
      fireEvent.change(screen.getByLabelText('Name of the hero'), { target: { value: 'Ines' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));

      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit.mock.calls[0]?.[0]).toBe(current);
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        brief: 'Trail mix for climbers',
        heroName: 'Ines',
      });
      expect(onCancel).not.toHaveBeenCalled();
    });

    it('with nothing filled in hands back no values, so the examples are kept', () => {
      const { onSubmit } = setup();

      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));

      expect(onSubmit.mock.calls[0]?.[1]).toEqual({});
    });

    it('shows what was typed', () => {
      setup();
      const brief = screen.getByLabelText<HTMLTextAreaElement>('What is the ad for?');

      fireEvent.change(brief, { target: { value: 'Trail mix' } });

      expect(brief.value).toBe('Trail mix');
    });

    it('pressing Enter in a text field submits', () => {
      const { onSubmit } = setup();
      const name = screen.getByLabelText('Name of the hero');
      fireEvent.change(name, { target: { value: 'Ines' } });

      fireEvent.submit(name.closest('form') as HTMLFormElement);

      expect(onSubmit.mock.calls[0]?.[1]).toEqual({ heroName: 'Ines' });
    });
  });

  describe('cancelling', () => {
    it('the Cancel button cancels without submitting', () => {
      const { onSubmit, onCancel } = setup();

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('Escape cancels', () => {
      const { onCancel } = setup();

      fireEvent.keyDown(document, { key: 'Escape' });

      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it('other keys do not', () => {
      const { onCancel } = setup();

      fireEvent.keyDown(document, { key: 'Enter' });
      fireEvent.keyDown(document, { key: 'a' });

      expect(onCancel).not.toHaveBeenCalled();
    });

    it('a click outside the dialog cancels; a click inside does not', () => {
      const { onCancel, container } = setup();

      fireEvent.click(screen.getByRole('dialog'));
      fireEvent.click(screen.getByLabelText('What is the ad for?'));
      expect(onCancel).not.toHaveBeenCalled();

      fireEvent.click(container.querySelector('.template-inputs-backdrop') as HTMLElement);
      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it('stops listening for Escape once it is closed', () => {
      const { onCancel, rerender, onSubmit } = setup();

      rerender(<TemplateInputsDialog template={null} onSubmit={onSubmit} onCancel={onCancel} />);
      fireEvent.keyDown(document, { key: 'Escape' });

      expect(onCancel).not.toHaveBeenCalled();
    });
  });

  describe('a single image', () => {
    it('is saved, listed by file name, and handed back as its path', async () => {
      savesFiles();
      const { onSubmit } = setup();

      pickFiles(screen.getByLabelText('Product photo'), [file('bottle.png')]);

      expect(await screen.findByText('bottle.png')).toBeInTheDocument();
      expect(savedUploads()).toEqual([
        { filename: 'bottle.png', data: 'data:image/png;base64,eA==' },
      ]);

      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        photo: '/Users/someone/noder/uploads/bottle.png',
      });
    });

    it('uses only the first file when several are dropped on it', async () => {
      savesFiles();
      const { onSubmit } = setup();

      pickFiles(screen.getByLabelText('Product photo'), [file('one.png'), file('two.png')]);

      expect(await screen.findByText('one.png')).toBeInTheDocument();
      expect(screen.queryByText('two.png')).toBeNull();
      expect(savedUploads()).toEqual([{ filename: 'one.png', data: 'data:image/png;base64,eA==' }]);

      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        photo: '/Users/someone/noder/uploads/one.png',
      });
    });

    it('picking again replaces it', async () => {
      savesFiles();
      const { onSubmit } = setup();
      const input = screen.getByLabelText('Product photo');

      pickFiles(input, [file('old.png')]);
      await screen.findByText('old.png');
      pickFiles(input, [file('new.png')]);
      await screen.findByText('new.png');

      expect(screen.queryByText('old.png')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        photo: '/Users/someone/noder/uploads/new.png',
      });
    });

    it('removing it leaves the field empty again', async () => {
      savesFiles();
      const { onSubmit } = setup();
      pickFiles(screen.getByLabelText('Product photo'), [file('bottle.png')]);
      await screen.findByText('bottle.png');

      fireEvent.click(screen.getByRole('button', { name: 'Remove bottle.png' }));

      expect(screen.queryByText('bottle.png')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]?.photo).toBeUndefined();
    });

    it('lists a Windows path by its file name', async () => {
      vi.mocked(invoke).mockImplementation(async (command: string) =>
        command === 'save_uploaded_file' ? 'C:\\Users\\someone\\noder\\uploads\\bottle.png' : null
      );
      setup();

      pickFiles(screen.getByLabelText('Product photo'), [file('bottle.png')]);

      expect(await screen.findByRole('button', { name: 'Remove bottle.png' })).toBeInTheDocument();
    });
  });

  describe('several images', () => {
    it('are all saved and handed back as a list of paths, in the order picked', async () => {
      savesFiles();
      const { onSubmit } = setup();

      pickFiles(screen.getByLabelText('Hero references'), [file('front.png'), file('side.png')]);

      expect(await screen.findByText('side.png')).toBeInTheDocument();
      expect(screen.getByText('front.png')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        refs: ['/Users/someone/noder/uploads/front.png', '/Users/someone/noder/uploads/side.png'],
      });
    });

    it('picking again adds to the ones already there', async () => {
      savesFiles();
      const { onSubmit } = setup();
      const input = screen.getByLabelText('Hero references');

      pickFiles(input, [file('front.png')]);
      await screen.findByText('front.png');
      pickFiles(input, [file('back.png')]);
      await screen.findByText('back.png');

      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        refs: ['/Users/someone/noder/uploads/front.png', '/Users/someone/noder/uploads/back.png'],
      });
    });

    it('removing one keeps the others', async () => {
      savesFiles();
      const { onSubmit } = setup();
      pickFiles(screen.getByLabelText('Hero references'), [
        file('front.png'),
        file('side.png'),
        file('back.png'),
      ]);
      await screen.findByText('back.png');

      fireEvent.click(screen.getByRole('button', { name: 'Remove side.png' }));

      expect(screen.queryByText('side.png')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        refs: ['/Users/someone/noder/uploads/front.png', '/Users/someone/noder/uploads/back.png'],
      });
    });

    it('removing the last one hands back an empty list (the example is kept)', async () => {
      savesFiles();
      const { onSubmit } = setup();
      pickFiles(screen.getByLabelText('Hero references'), [file('front.png')]);
      await screen.findByText('front.png');

      fireEvent.click(screen.getByRole('button', { name: 'Remove front.png' }));
      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));

      expect(onSubmit.mock.calls[0]?.[1]).toEqual({ refs: [] });
    });
  });

  describe('while a file is being saved', () => {
    it('the workflow cannot be created and no other file can be picked', async () => {
      let finish: (path: string) => void = () => {};
      vi.mocked(invoke).mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve as (path: string) => void;
          })
      );
      const { onSubmit } = setup();

      pickFiles(screen.getByLabelText('Product photo'), [file('bottle.png')]);

      const busy = await screen.findByRole('button', { name: 'Adding file...' });
      expect(busy).toBeDisabled();
      expect(screen.getByLabelText('Product photo')).toBeDisabled();
      expect(screen.getByLabelText('Hero references')).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();

      // The file is read before it is sent; finish the save only once it was asked for.
      await waitFor(() =>
        expect(vi.mocked(invoke)).toHaveBeenCalledWith('save_uploaded_file', expect.anything())
      );
      finish('/uploads/bottle.png');

      const ready = await screen.findByRole('button', { name: 'Create workflow' });
      expect(ready).toBeEnabled();
      expect(screen.getByLabelText('Product photo')).toBeEnabled();
      fireEvent.click(ready);
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({ photo: '/uploads/bottle.png' });
    });
  });

  describe('when a file cannot be saved', () => {
    it('says why, keeps what was already filled in, and can be used again', async () => {
      vi.mocked(invoke).mockImplementation(async (command: string) => {
        if (command === 'save_uploaded_file') throw new Error('Disk full');
        return undefined;
      });
      const { onSubmit } = setup();
      fireEvent.change(screen.getByLabelText('Name of the hero'), { target: { value: 'Ines' } });

      pickFiles(screen.getByLabelText('Product photo'), [file('bottle.png')]);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Could not add the file: Disk full'
      );
      expect(screen.queryByText('bottle.png')).toBeNull();
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create workflow' })).toBeEnabled()
      );

      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({ heroName: 'Ines' });
    });

    it('the message goes away on the next pick that works', async () => {
      let fail = true;
      vi.mocked(invoke).mockImplementation(async (command: string) => {
        if (command !== 'save_uploaded_file') return undefined;
        if (fail) throw new Error('Disk full');
        return '/uploads/bottle.png';
      });
      setup();
      const input = screen.getByLabelText('Product photo');

      pickFiles(input, [file('bottle.png')]);
      await screen.findByRole('alert');

      fail = false;
      pickFiles(input, [file('bottle.png')]);

      expect(await screen.findByText('bottle.png')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it('closing the file picker without choosing changes nothing', async () => {
    const { onSubmit } = setup();

    pickFiles(screen.getByLabelText('Product photo'), []);
    await Promise.resolve();

    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Create workflow' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
    expect(onSubmit.mock.calls[0]?.[1]).toEqual({});
  });

  // Suspected source bug: unlike the Element node, the dialog saves whatever file it is given
  // (`accept` only filters the picker; a dropped file gets through) and uses it as an image.
  it('does not take a file that is not an image for an image field', async () => {
    savesFiles();
    const { onSubmit } = setup();

    pickFiles(screen.getByLabelText('Product photo'), [file('notes.txt', 'text/plain')]);
    await Promise.resolve();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create workflow' })).toBeEnabled()
    );

    expect(savedUploads()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
    expect(onSubmit.mock.calls[0]?.[1]).toEqual({});
  });

  describe('a video field', () => {
    const videoTemplate = (): WorkflowTemplate =>
      withInputs([
        { id: 'clip', label: 'Your clip', type: 'video', nodeId: 'product', field: 'mediaPath' },
      ]);

    it('offers videos only and takes one clip', async () => {
      savesFiles();
      const { onSubmit } = setup(videoTemplate());
      const field = screen.getByLabelText('Your clip');

      expect(field).toHaveAttribute('accept', 'video/*');
      expect(field).not.toHaveAttribute('multiple');
      pickFiles(field, [file('dance.mp4', 'video/mp4'), file('other.mp4', 'video/mp4')]);
      await waitFor(() => expect(screen.getByText('dance.mp4')).toBeInTheDocument());

      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({
        clip: '/Users/someone/noder/uploads/dance.mp4',
      });
    });

    it('does not take a picture for a video field', async () => {
      savesFiles();
      setup(videoTemplate());

      pickFiles(screen.getByLabelText('Your clip'), [file('photo.png')]);

      expect(await screen.findByRole('alert')).toHaveTextContent('That file is not a video.');
      expect(savedUploads()).toEqual([]);
    });
  });

  describe('switching templates', () => {
    const other = (): WorkflowTemplate =>
      template({
        id: 'storyboard',
        name: 'Storyboard',
        description: 'Shots from a story.',
        inputs: [
          { id: 'brief', label: 'The story', type: 'textarea', nodeId: 'brief', field: 'prompt' },
        ],
      });

    it('starts the next template with empty fields, even when input ids are the same', () => {
      const { rerender, onSubmit, onCancel } = setup();
      fireEvent.change(screen.getByLabelText('What is the ad for?'), {
        target: { value: 'Trail mix' },
      });

      rerender(<TemplateInputsDialog template={other()} onSubmit={onSubmit} onCancel={onCancel} />);

      expect(screen.getByRole('dialog', { name: 'Storyboard' })).toBeInTheDocument();
      expect(screen.getByLabelText<HTMLTextAreaElement>('The story').value).toBe('');
      fireEvent.click(screen.getByRole('button', { name: 'Create workflow' }));
      expect(onSubmit.mock.calls[0]?.[1]).toEqual({});
    });

    it('forgets what was typed when the dialog is closed and opened again', () => {
      const current = template();
      const { rerender, onSubmit, onCancel } = setup(current);
      fireEvent.change(screen.getByLabelText('What is the ad for?'), {
        target: { value: 'Trail mix' },
      });

      rerender(<TemplateInputsDialog template={null} onSubmit={onSubmit} onCancel={onCancel} />);
      rerender(<TemplateInputsDialog template={current} onSubmit={onSubmit} onCancel={onCancel} />);

      expect(screen.getByLabelText<HTMLTextAreaElement>('What is the ad for?').value).toBe('');
    });
  });
});
