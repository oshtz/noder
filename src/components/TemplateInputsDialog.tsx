/**
 * The fill-in form of a template: a few fields (a brief, a product photo...)
 * that are written into the right nodes when the template is placed.
 */

import React, { useCallback, useEffect, useRef, useState, ChangeEvent, FormEvent } from 'react';
import type {
  TemplateInput,
  TemplateInputValues,
  WorkflowTemplate,
} from '../utils/workflowTemplates';
import { saveUploadedFile } from '../utils/uploads';
import { getErrorMessage } from '../engine/errors';

interface TemplateInputsDialogProps {
  template: WorkflowTemplate | null;
  onSubmit: (template: WorkflowTemplate, values: TemplateInputValues) => void;
  onCancel: () => void;
}

/** What the template shows when a field is left empty. */
const exampleOf = (template: WorkflowTemplate, input: TemplateInput): string => {
  const value = template.nodes.find((node) => node.id === input.nodeId)?.data?.[input.field];
  return typeof value === 'string' ? value : '';
};

const fileName = (path: string): string => path.split(/[\\/]/).pop() || path;

export const TemplateInputsDialog: React.FC<TemplateInputsDialogProps> = ({
  template,
  onSubmit,
  onCancel,
}) => {
  const [values, setValues] = useState<TemplateInputValues>({});
  const [error, setError] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const firstFieldRef = useRef<HTMLDivElement>(null);
  const templateId = template?.id;

  useEffect(() => {
    setValues({});
    setError(null);
  }, [templateId]);

  useEffect(() => {
    if (!templateId) return undefined;
    firstFieldRef.current?.querySelector<HTMLElement>('input, textarea, button')?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [templateId, onCancel]);

  const setValue = useCallback((id: string, value: string | string[] | undefined): void => {
    setValues((current) => ({ ...current, [id]: value }));
  }, []);

  const handleFiles = useCallback(
    async (input: TemplateInput, event: ChangeEvent<HTMLInputElement>): Promise<void> => {
      const picked = Array.from(event.target.files || []);
      event.target.value = '';
      if (picked.length === 0) return;
      // The picker only suggests the right kind; a dropped file can be anything.
      const kind = input.type === 'video' ? 'video' : 'image';
      const files = picked.filter((file) => file.type.startsWith(`${kind}/`));
      if (files.length === 0) {
        setError(kind === 'video' ? 'That file is not a video.' : 'That file is not an image.');
        return;
      }
      setError(null);
      setIsUploading(true);
      const saved: string[] = [];
      try {
        for (const file of input.type === 'images' ? files : files.slice(0, 1)) {
          saved.push(await saveUploadedFile(file));
        }
      } catch (uploadError) {
        setError(`Could not add the file: ${getErrorMessage(uploadError)}`);
      } finally {
        setIsUploading(false);
      }
      // Files that were saved are kept, also when a later one failed.
      if (saved.length > 0) {
        setValues((current) => {
          const existing = current[input.id];
          return {
            ...current,
            [input.id]:
              input.type === 'images'
                ? [...(Array.isArray(existing) ? existing : []), ...saved]
                : saved[0],
          };
        });
      }
    },
    []
  );

  if (!template) return null;
  const inputs = template.inputs || [];

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onSubmit(template, values);
  };

  return (
    <div className="template-inputs-backdrop" onClick={onCancel}>
      <form
        className="template-inputs-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="template-inputs-title"
        onClick={(event) => event.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <h2 id="template-inputs-title" className="template-inputs-title">
          {template.name}
        </h2>
        <p className="template-inputs-description">{template.description}</p>

        <div ref={firstFieldRef} className="template-inputs-fields">
          {inputs.map((input) => {
            const fieldId = `template-input-${input.id}`;
            const value = values[input.id];
            const example = input.placeholder || exampleOf(template, input);

            if (input.type === 'image' || input.type === 'images' || input.type === 'video') {
              const paths = Array.isArray(value) ? value : value ? [value] : [];
              return (
                <div key={input.id} className="template-inputs-field">
                  <label htmlFor={fieldId}>{input.label}</label>
                  <input
                    id={fieldId}
                    type="file"
                    accept={input.type === 'video' ? 'video/*' : 'image/*'}
                    multiple={input.type === 'images'}
                    disabled={isUploading}
                    onChange={(event) => handleFiles(input, event)}
                  />
                  {paths.length > 0 && (
                    <ul className="template-inputs-files">
                      {paths.map((path) => (
                        <li key={path}>
                          {fileName(path)}
                          <button
                            type="button"
                            aria-label={`Remove ${fileName(path)}`}
                            onClick={() =>
                              setValue(
                                input.id,
                                input.type === 'images'
                                  ? paths.filter((entry) => entry !== path)
                                  : undefined
                              )
                            }
                          >
                            ×
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {input.help && <small>{input.help}</small>}
                </div>
              );
            }

            const text = typeof value === 'string' ? value : '';
            return (
              <div key={input.id} className="template-inputs-field">
                <label htmlFor={fieldId}>{input.label}</label>
                {input.type === 'textarea' ? (
                  <textarea
                    id={fieldId}
                    rows={3}
                    value={text}
                    placeholder={example}
                    onChange={(event) => setValue(input.id, event.target.value)}
                  />
                ) : (
                  <input
                    id={fieldId}
                    type="text"
                    value={text}
                    placeholder={example}
                    onChange={(event) => setValue(input.id, event.target.value)}
                  />
                )}
                {input.help && <small>{input.help}</small>}
              </div>
            );
          })}
        </div>

        {error && (
          <div role="alert" className="template-inputs-error">
            {error}
          </div>
        )}

        <p className="template-inputs-note">
          Anything left empty keeps the example shown in grey. Everything can be changed on the
          canvas afterwards.
        </p>

        <div className="template-inputs-actions">
          <button type="button" className="secondary-button" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={isUploading}>
            {isUploading ? 'Adding file...' : 'Create workflow'}
          </button>
        </div>
      </form>
    </div>
  );
};

export default TemplateInputsDialog;
