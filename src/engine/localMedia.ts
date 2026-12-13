/**
 * Making a file on this machine readable by whoever consumes it next.
 *
 * Replicate reads files uploaded to its own storage; every other provider
 * needs a data URL; local tools read the path itself.
 */

import { invoke } from '@tauri-apps/api/core';
import { isCacheValid, shouldUploadFile, uploadFileToReplicate } from '../utils/replicateFiles';
import { useSettingsStore } from '../stores/useSettingsStore';
import { logger } from '../utils/logger';

export interface UploadRecord {
  url: string;
  id?: string;
  expiresAt?: string | null;
}

/** Uploads already made for a node's files, by path. */
export type UploadCache = Record<string, UploadRecord>;

/** Which forms of a file the nodes consuming it need. */
export interface ConsumerNeeds {
  /** A consumer runs on Replicate. */
  replicate: boolean;
  /** A consumer runs on a provider that needs an http or data URL. */
  portable: boolean;
}

export interface PublishedFile {
  /** What a Replicate request gets: the upload URL, or the path/URL itself. */
  value: string;
  portableValue?: string;
  localValue?: string;
  /** Set when the file was uploaded during this call. */
  upload?: UploadRecord;
}

const isHttpOrDataUrl = (value: string): boolean => /^(https?:|data:)/i.test(value);

export async function publishLocalFile(
  path: string,
  mediaType: 'image' | 'video' | 'audio',
  needs: ConsumerNeeds,
  cache: UploadCache = {},
  previewUpload?: (path: string) => string
): Promise<PublishedFile> {
  if (!path) return { value: '' };
  if (isHttpOrDataUrl(path) || !shouldUploadFile(path)) {
    return { value: path, portableValue: isHttpOrDataUrl(path) ? path : undefined };
  }

  const published: PublishedFile = { value: path, localValue: path };

  if (needs.replicate && useSettingsStore.getState().replicateApiKey) {
    const cached = cache[path];
    const stillValid =
      !!cached &&
      (await isCacheValid(
        {
          replicateUrl: cached.url,
          replicateExpiresAt: cached.expiresAt || null,
          uploadedMediaPath: path,
        },
        path,
        false
      ));
    if (stillValid && cached) {
      published.value = cached.url;
    } else if (previewUpload) {
      published.value = previewUpload(path);
    } else {
      try {
        const upload = await uploadFileToReplicate(path, mediaType);
        published.value = upload.url;
        published.upload = { url: upload.url, id: upload.id, expiresAt: upload.expiresAt };
      } catch (error) {
        logger.warn(`[LocalMedia] Could not upload ${path}:`, error);
      }
    }
  }

  // A data URL serves the other providers, and Replicate when the upload failed.
  if (needs.portable || (needs.replicate && published.value === path)) {
    try {
      published.portableValue = await invoke<string>('read_file_as_base64', { filePath: path });
    } catch (error) {
      logger.warn(`[LocalMedia] Could not read ${path}:`, error);
    }
  }

  return published;
}

/** Publish several files, returning the uploads made along the way. */
export async function publishLocalFiles(
  paths: string[],
  mediaType: 'image' | 'video' | 'audio',
  needs: ConsumerNeeds,
  cache: UploadCache = {},
  previewUpload?: (path: string) => string
): Promise<{ files: PublishedFile[]; uploads: UploadCache | null }> {
  const files: PublishedFile[] = [];
  let uploads: UploadCache | null = null;
  for (const path of paths) {
    const file = await publishLocalFile(path, mediaType, needs, cache, previewUpload);
    if (file.upload) {
      // Only uploads of files that are still in use are kept.
      uploads = { ...(uploads || {}), [path]: file.upload };
    }
    files.push(file);
  }
  if (uploads) {
    paths.forEach((path) => {
      if (!uploads?.[path] && cache[path]) (uploads as UploadCache)[path] = cache[path];
    });
  }
  return { files, uploads };
}
