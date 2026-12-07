/**
 * Copying a file the user picked into the app's storage.
 */

import { invoke } from '@tauri-apps/api/core';

const readAsDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });

/** Save a picked file on the desktop side; resolves to its path. */
export async function saveUploadedFile(file: File): Promise<string> {
  const data = await readAsDataUrl(file);
  return invoke<string>('save_uploaded_file', { filename: file.name, data });
}
