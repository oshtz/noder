import { useEffect, useRef, useState } from 'react';
import './WorkflowVersionsDialog.css';

import type { WorkflowVersion } from '../types/tauri';

interface WorkflowVersionsDialogProps {
  workflowName: string;
  versions: WorkflowVersion[] | null;
  error: string | null;
  saving: boolean;
  onRestore: (version: WorkflowVersion) => void;
  onClose: () => void;
}

const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

export function WorkflowVersionsDialog({
  workflowName,
  versions,
  error,
  saving,
  onRestore,
  onClose,
}: WorkflowVersionsDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const selectedRow = useRef<HTMLLIElement>(null);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    selectedRow.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, error]);

  return (
    <dialog
      ref={ref}
      className="workflow-versions"
      aria-labelledby="workflow-versions-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onClose();
      }}
      onClick={(event) => {
        if (!saving && event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header>
        <div>
          <h2 id="workflow-versions-title">Version history</h2>
          {workflowName}
        </div>
        <button type="button" className="execution-action" disabled={saving} onClick={onClose}>
          Close
        </button>
      </header>

      {error && <p role="alert">{error}</p>}
      {!error && versions === null && <p role="status">Loading versions…</p>}
      {!error && versions?.length === 0 && (
        <p>No earlier versions yet. Save a change to keep the previous version here.</p>
      )}
      {versions && versions.length > 0 && (
        <ol>
          {[...versions]
            .sort((a, b) => b.savedAt - a.savedAt)
            .map((version) => {
              const { versionId, savedAt, nodeCount, edgeCount } = version;
              const expanded = selected === versionId;
              const date = timestamp.format(savedAt);
              return (
                <li key={versionId} ref={expanded ? selectedRow : undefined}>
                  <div>
                    <time dateTime={new Date(savedAt).toISOString()}>{date}</time>
                    <small>
                      {nodeCount} {nodeCount === 1 ? 'node' : 'nodes'} · {edgeCount}{' '}
                      {edgeCount === 1 ? 'connection' : 'connections'}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="execution-action"
                    disabled={saving}
                    aria-expanded={expanded}
                    aria-label={expanded ? 'Cancel' : `Restore version from ${date}`}
                    onClick={() => setSelected(expanded ? null : versionId)}
                  >
                    {expanded ? 'Cancel' : 'Restore…'}
                  </button>
                  {expanded && (
                    <div className="workflow-versions-confirm">
                      <span role="status">
                        {saving ? 'Restoring…' : 'Your current canvas will be saved first.'}
                      </span>
                      <button
                        type="button"
                        className="execution-action primary"
                        disabled={saving}
                        onClick={() => onRestore(version)}
                      >
                        Confirm restore
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
        </ol>
      )}
    </dialog>
  );
}
