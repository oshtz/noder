import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { saveUploadedFile } from './uploads';

beforeEach(() => {
  vi.mocked(invoke).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('saveUploadedFile', () => {
  it('sends the file name and its contents as a data URL, and resolves to the saved path', async () => {
    vi.mocked(invoke).mockResolvedValue('/Users/someone/noder/uploads/mara.png');
    const file = new File(['hello'], 'mara.png', { type: 'image/png' });

    const path = await saveUploadedFile(file);

    expect(path).toBe('/Users/someone/noder/uploads/mara.png');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('save_uploaded_file', {
      filename: 'mara.png',
      // "hello" in base64
      data: 'data:image/png;base64,aGVsbG8=',
    });
  });

  it('keeps the name the file was picked with, spaces and all', async () => {
    vi.mocked(invoke).mockResolvedValue('/saved');
    const file = new File(['x'], 'Product shot (final).JPG', { type: 'image/jpeg' });

    await saveUploadedFile(file);

    expect(invoke).toHaveBeenCalledWith('save_uploaded_file', {
      filename: 'Product shot (final).JPG',
      data: 'data:image/jpeg;base64,eA==',
    });
  });

  it('fails with the desktop side’s error when the file cannot be saved', async () => {
    vi.mocked(invoke).mockRejectedValue(new Error('Disk full'));
    const file = new File(['hello'], 'mara.png', { type: 'image/png' });

    await expect(saveUploadedFile(file)).rejects.toThrow('Disk full');
  });

  it('fails without saving anything when the file cannot be read', async () => {
    class FailingReader {
      error = new Error('Permission denied');
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal('FileReader', FailingReader);
    const file = new File(['hello'], 'mara.png', { type: 'image/png' });

    await expect(saveUploadedFile(file)).rejects.toThrow('Permission denied');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('says so when the reader fails without giving a reason', async () => {
    class SilentReader {
      error: Error | null = null;
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal('FileReader', SilentReader);
    const file = new File(['hello'], 'mara.png', { type: 'image/png' });

    await expect(saveUploadedFile(file)).rejects.toThrow('Could not read the file.');
    expect(invoke).not.toHaveBeenCalled();
  });
});
