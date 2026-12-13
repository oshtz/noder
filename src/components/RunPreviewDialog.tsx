import { useEffect, useRef } from 'react';
import { FaPlay } from 'react-icons/fa';
import './RunPreviewDialog.css';

import type { RunPreview } from '../engine/runPreview';
export type { RunPreview } from '../engine/runPreview';

interface RunPreviewDialogProps {
  preview: RunPreview | null;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function cost(usd: number | null): string {
  if (usd === null) return 'Unavailable';
  if (usd > 0 && usd < 0.001) return '< $0.001';
  return '$' + usd.toFixed(usd > 0 && usd < 0.1 ? 3 : 2);
}

function duration(ms: number | null): string {
  if (ms === null) return 'Unavailable';
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return [`${Math.floor(seconds / 60)}m`, seconds % 60 && `${seconds % 60}s`]
    .filter(Boolean)
    .join(' ');
}

export function RunPreviewDialog({ preview, loading, onConfirm, onCancel }: RunPreviewDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const open = !!preview;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [open]);

  if (!preview) return null;
  const { title, rows, errors, warnings, uploads } = preview;
  const uncertain = rows.some((row) => row.uncertain);
  const total = (key: 'generate' | 'cached' | 'local') =>
    rows.reduce((sum, row) => sum + row[key], 0);

  const generations = total('generate');
  const localOperations = total('local');

  return (
    <dialog
      className="run-preview"
      aria-labelledby="run-preview-title"
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <header>
        <h2 id="run-preview-title">{title}</h2>
        {loading ? (
          <div role="status">Checking workflow…</div>
        ) : (
          <div className="run-preview-counts">
            <span>
              <b>{total('cached')}</b> cached
            </span>
            <span>
              <b>{generations}</b> {generations === 1 ? 'generation' : 'generations'}
            </span>
            <span>
              <b>{localOperations}</b> local {localOperations === 1 ? 'operation' : 'operations'}
            </span>
          </div>
        )}
        {!loading && uncertain && <small>Counts are estimates until upstream nodes finish.</small>}
      </header>

      {!loading && (
        <div className="run-preview-body" tabIndex={0}>
          {errors.length > 0 && (
            <section role="alert">
              <strong>Fix before running</strong>
              {errors.map((error, i) => (
                <div key={i}>{error}</div>
              ))}
            </section>
          )}
          {warnings.length > 0 && (
            <section>
              <strong>Warnings</strong>
              {warnings.map((warning, i) => (
                <div key={i}>{warning}</div>
              ))}
            </section>
          )}
          {uploads.length > 0 && (
            <section>
              <strong>File uploads</strong>
              {uploads.map(({ path, provider }, i) => (
                <div className="run-preview-row" key={i}>
                  <span>{path}</span>
                  <b>→ {provider}</b>
                </div>
              ))}
            </section>
          )}
          {rows.map(({ id, name, model, provider, detail, cached, generate, local, uncertain }) => (
            <div className="run-preview-row" key={id}>
              <div>
                <b>{name}</b>
                {(provider || model) && (
                  <small>{[provider, model].filter(Boolean).join(' · ')}</small>
                )}
                {detail && <small>{detail}</small>}
              </div>
              <div>
                {uncertain && <small>Estimated</small>}
                {[
                  cached && `${cached} cached`,
                  generate && `${generate} to generate`,
                  local && `${local} local`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </div>
          ))}
        </div>
      )}

      <footer>
        {!loading && (
          <div>
            <div>
              Estimated cost <b>{cost(preview.costUsd)}</b>
            </div>
            <div>
              Estimated time <b>{duration(preview.durationMs)}</b>
            </div>
          </div>
        )}
        <button type="button" className="execution-action" onClick={onCancel}>
          Cancel
        </button>
        {!loading && (
          <button
            type="button"
            className="execution-action run-preview-confirm"
            onClick={onConfirm}
            disabled={errors.length > 0}
          >
            <FaPlay aria-hidden="true" size={10} /> Run
          </button>
        )}
      </footer>
    </dialog>
  );
}
