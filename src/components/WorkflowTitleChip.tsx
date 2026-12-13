import React, { useState } from 'react';
import { FaHistory, FaSave } from 'react-icons/fa';
import { invoke, type WorkflowVersion } from '../types/tauri';
import { WorkflowVersionsDialog } from './WorkflowVersionsDialog';
import './WorkflowUX.css';

interface WorkflowTitleChipProps {
  activeWorkflow: { id: string; name: string } | null;
  hasUnsavedChanges: boolean;
  onRestoreVersion?: (versionId: string) => Promise<void>;
  onSave?: () => void | Promise<unknown>;
}

const WorkflowTitleChip: React.FC<WorkflowTitleChipProps> = ({
  activeWorkflow,
  hasUnsavedChanges,
  onSave,
  onRestoreVersion,
}) => {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [versions, setVersions] = useState<WorkflowVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const showVersions = async () => {
    if (!activeWorkflow) return;
    setOpen(true);
    setVersions(null);
    setError(null);
    try {
      setVersions(await invoke('list_workflow_versions', { id: activeWorkflow.id }));
    } catch {
      setError('Unable to read version history. Reopen the workflow and try again.');
    }
  };

  const restore = async ({ versionId }: WorkflowVersion) => {
    if (!onRestoreVersion || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onRestoreVersion(versionId);
      setOpen(false);
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : 'Unable to restore this version. Your current canvas is unchanged.'
      );
    } finally {
      setSaving(false);
    }
  };

  const name = activeWorkflow?.name || 'Untitled Workflow';

  return (
    <section className="workflow-title-chip" aria-label="Active workflow">
      <span className="workflow-title-chip-name" title={name}>
        {name}
      </span>
      {hasUnsavedChanges && <span className="workflow-title-chip-status">Unsaved</span>}
      {(hasUnsavedChanges || !activeWorkflow) && onSave && (
        <button
          type="button"
          className="workflow-title-chip-save"
          onClick={() => void onSave()}
          aria-label="Save workflow"
          title="Save workflow"
        >
          <FaSave aria-hidden="true" />
        </button>
      )}
      {activeWorkflow && onRestoreVersion && (
        <button
          type="button"
          className="workflow-title-chip-save"
          onClick={showVersions}
          aria-label="Version history"
          title="Version history"
        >
          <FaHistory aria-hidden="true" />
        </button>
      )}
      {open && activeWorkflow && onRestoreVersion && (
        <WorkflowVersionsDialog
          workflowName={name}
          versions={versions}
          error={error}
          saving={saving}
          onRestore={restore}
          onClose={() => setOpen(false)}
        />
      )}
    </section>
  );
};

export default WorkflowTitleChip;
