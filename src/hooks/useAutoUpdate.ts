import { useEffect, useRef } from 'react';
import { confirmAction } from '../utils/appFeedback';

export interface AutoUpdateConfig {
  updateSupported: boolean;
  checkForUpdate: () => Promise<unknown>;
  downloadUpdate: (info: unknown) => Promise<string | null>;
  installUpdate: () => Promise<void>;
}

/**
 * Hook that automatically checks for updates, downloads them, and prompts the user to install.
 * Only runs once on mount when updates are supported.
 */
export function useAutoUpdate({
  updateSupported,
  checkForUpdate,
  downloadUpdate,
  installUpdate,
}: AutoUpdateConfig): void {
  const autoUpdateCheckRef = useRef<boolean>(false);
  const autoUpdatePromptRef = useRef<boolean>(false);
  // These change while the update is on its way (the version loads, the download
  // finishes). That must not end it, and installing needs the latest ones.
  const actionsRef = useRef({ checkForUpdate, downloadUpdate, installUpdate });
  actionsRef.current = { checkForUpdate, downloadUpdate, installUpdate };

  useEffect(() => {
    if (!updateSupported || autoUpdateCheckRef.current) return;
    autoUpdateCheckRef.current = true;

    let cancelled = false;

    const runAutoUpdate = async (): Promise<void> => {
      const info = await actionsRef.current.checkForUpdate();
      if (cancelled || !info) return;

      const path = await actionsRef.current.downloadUpdate(info);
      if (cancelled || !path || autoUpdatePromptRef.current) return;

      autoUpdatePromptRef.current = true;
      const version = (info as { version?: string })?.version || 'new version';
      const shouldInstall = await confirmAction({
        title: 'Update Ready',
        message: `Update ${version} is ready. Restart to apply it now?`,
        confirmLabel: 'Restart',
      });
      if (shouldInstall) await actionsRef.current.installUpdate();
    };

    runAutoUpdate();

    return () => {
      cancelled = true;
    };
  }, [updateSupported]);
}
