import { useCallback, useEffect, useRef, useState } from 'react';
import { emptyPreview, type RunPreview } from '../engine/runPreview';
import { getErrorMessage } from '../engine/errors';
import { previewWorkflow, type PreviewOptions } from '../utils/workflowExecutor';

export function useRunPreview(workflowId?: string | null) {
  const [preview, setPreview] = useState<RunPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const pending = useRef<((confirmed: boolean) => void) | null>(null);

  const close = useCallback((confirmed: boolean) => {
    pending.current?.(confirmed);
    pending.current = null;
    setPreview(null);
    setLoading(false);
  }, []);

  useEffect(() => () => close(false), [close, workflowId]);

  const reviewRun = useCallback((options: PreviewOptions, title: string) => {
    const controller = new AbortController();
    setPreview(emptyPreview(title));
    setLoading(true);
    return new Promise<boolean>((resolve) => {
      pending.current = (confirmed) => {
        controller.abort();
        resolve(confirmed);
      };
      previewWorkflow({ ...options, signal: controller.signal }, title)
        .catch((error) => ({ ...emptyPreview(title), errors: [getErrorMessage(error)] }))
        .then((result) => {
          if (controller.signal.aborted) return;
          setPreview(result);
          setLoading(false);
        });
    });
  }, []);

  return {
    reviewRun,
    dialog: {
      preview,
      loading,
      onCancel: () => close(false),
      onConfirm: () => {
        if (preview && !loading && !preview.errors.length) close(true);
      },
    },
  };
}
