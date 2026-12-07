/**
 * MediaNode - Holds an image, video or audio file (or URL) for other nodes to use.
 */

import React, { useState, useEffect, useRef, CSSProperties } from 'react';
import { Position } from '@xyflow/react';
import { FaMusic } from 'react-icons/fa';
import BaseNode from '../../components/BaseNode';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import { SchemaForm } from '../../components/SchemaForm';
import NodeSettingsClipboard from '../../components/NodeSettingsClipboard';
import { HANDLE_TYPES, HandleDataType } from '../../constants/handleTypes';
import { invoke } from '@tauri-apps/api/core';
import { getNodeSchema, NodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import {
  uploadFileToReplicate,
  deleteFileFromReplicate,
  shouldUploadFile,
  isCacheValid,
} from '../../utils/replicateFiles';
import { on } from '../../utils/eventBus';
import { updateNodeData } from '../../utils/nodeData';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useMediaPreviewStore } from '../../stores/useMediaPreviewStore';
import { useSettingsStore } from '../../stores/useSettingsStore';

import { logger } from '../../utils/logger';
// =============================================================================
// Types
// =============================================================================

type MediaType = 'image' | 'video' | 'audio';
type UploadStatus = 'idle' | 'uploading' | 'uploaded' | 'error';
type ObjectFit = 'contain' | 'cover' | 'fill' | 'none' | 'scale-down';

interface HandleDefinition {
  id: string;
  type: 'source' | 'target';
  position: Position;
  dataType: HandleDataType;
}

interface FormState {
  autoUpload?: string;
  showUploadStatus?: string;
  autoPlay?: string;
  loop?: string;
  objectFit?: ObjectFit;
  [key: string]: unknown;
}

interface MediaNodeData {
  title?: string;
  onRemove?: (id: string) => void;
  mediaPath?: string;
  mediaType?: MediaType;
  replicateFileId?: string | null;
  replicateUrl?: string | null;
  replicateExpiresAt?: string | null;
  uploadedMediaPath?: string | null;
  handles?: HandleDefinition[];
  [key: string]: unknown;
}

interface MediaNodeProps {
  id: string;
  data: MediaNodeData;
  selected?: boolean;
}

interface CreateNodeParams {
  id: string;
  position?: { x: number; y: number };
  handleRemoveNode?: (id: string) => void;
}

interface ContentChangedEvent {
  detail: {
    targetId?: string;
    content?: {
      type?: string;
      value?: unknown;
    };
  };
}

// =============================================================================
// Constants
// =============================================================================

export const NODE_TYPE = 'media';
const definition = getNodeSchema(NODE_TYPE) as NodeSchema;
const handles: HandleDefinition[] = (definition?.handles as HandleDefinition[]) || [];
const MEDIA_TYPES: MediaType[] = ['image', 'video', 'audio'];

/** A source the webview can display as it is. */
const isUrl = (path: string): boolean =>
  path.startsWith('http://') || path.startsWith('https://') || path.startsWith('data:');

/** The Replicate upload belongs to one file; a new file starts without one. */
const CLEARED_UPLOAD = {
  replicateFileId: null,
  replicateUrl: null,
  replicateExpiresAt: null,
  uploadedMediaPath: null,
};

// =============================================================================
// MediaNode Component
// =============================================================================

const MediaNode: React.FC<MediaNodeProps> = ({ id, data, selected = false }) => {
  const { formState, settings, applyForm } = useNodeForm<FormState>(
    id,
    definition as unknown as NodeSchemaDefinition,
    data
  );
  const mediaPath = typeof data.mediaPath === 'string' ? data.mediaPath : '';
  const mediaType: MediaType = MEDIA_TYPES.includes(data.mediaType as MediaType)
    ? (data.mediaType as MediaType)
    : 'image';
  const replicateUrl = data.replicateUrl || null;
  const hasReplicateKey = useSettingsStore((state) => !!state.replicateApiKey);
  const setPreview = useMediaPreviewStore((state) => state.setPreview);

  const [convertedSrc, setConvertedSrc] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [uploadStatus, setUploadStatus] = useState<UploadStatus>(
    data.replicateUrl ? 'uploaded' : 'idle'
  );
  const dataRef = useRef(data);
  dataRef.current = data;

  // Load a local file as a data URL for the preview; URLs are shown directly.
  useEffect(() => {
    let cancelled = false;
    setError('');

    if (!mediaPath) {
      setConvertedSrc('');
      setPreview(id, null);
      setLoading(false);
      return undefined;
    }

    if (isUrl(mediaPath)) {
      setConvertedSrc(mediaPath);
      setPreview(id, mediaPath);
      setLoading(false);
      return undefined;
    }

    setLoading(true);
    invoke<string>('read_file_as_base64', { filePath: mediaPath })
      .then((dataUrl) => {
        if (cancelled) return;
        setConvertedSrc(dataUrl);
        setPreview(id, dataUrl);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        logger.error('Error loading media file:', err);
        setConvertedSrc('');
        setPreview(id, null);
        setError('Failed to load media file');
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [id, mediaPath, setPreview]);

  useEffect(() => () => setPreview(id, null), [id, setPreview]);

  // Upload local files to Replicate ahead of a run (respects the autoUpload
  // setting). A run uploads on demand anyway, so a failure here only shows in
  // the upload status.
  useEffect(() => {
    if (
      !mediaPath ||
      !hasReplicateKey ||
      !shouldUploadFile(mediaPath) ||
      formState.autoUpload !== 'true'
    ) {
      return undefined;
    }

    let cancelled = false;

    const uploadFile = async (): Promise<void> => {
      try {
        const current = dataRef.current;
        const cacheValid = await isCacheValid(
          {
            replicateUrl: current.replicateUrl || null,
            replicateExpiresAt: current.replicateExpiresAt || null,
            uploadedMediaPath: current.uploadedMediaPath || null,
          },
          mediaPath,
          false
        );
        if (cancelled) return;

        if (cacheValid) {
          setUploadStatus('uploaded');
          return;
        }

        setUploadStatus('uploading');
        logger.debug(`[MediaNode] Uploading file for node ${id}`);

        // The previous upload is for a different file or has expired.
        if (current.replicateFileId) {
          await deleteFileFromReplicate(current.replicateFileId);
        }

        const result = await uploadFileToReplicate(mediaPath, mediaType);
        if (cancelled) return;

        updateNodeData(id, {
          replicateFileId: result.id,
          replicateUrl: result.url,
          replicateExpiresAt: result.expiresAt,
          uploadedMediaPath: mediaPath,
        });
        setUploadStatus('uploaded');
      } catch (err) {
        if (cancelled) return;
        logger.error(`[MediaNode] Failed to upload file for node ${id}:`, err);
        setUploadStatus('error');
      }
    };

    uploadFile();

    return () => {
      cancelled = true;
    };
  }, [mediaPath, mediaType, id, formState.autoUpload, hasReplicateKey]);

  // A file sent to this node (upload button, upstream output) becomes its media.
  useEffect(() => {
    const handleContentChange = (event: ContentChangedEvent): void => {
      const { targetId, content } = event.detail || {};
      if (targetId !== id) return;
      const type = content?.type as MediaType;
      if (!MEDIA_TYPES.includes(type) || typeof content?.value !== 'string') return;

      const current = dataRef.current;
      if (current.mediaPath === content.value && current.mediaType === type) return;

      updateNodeData(id, { mediaType: type, mediaPath: content.value, ...CLEARED_UPLOAD });
      setUploadStatus('idle');
    };

    return on('nodeContentChanged', handleContentChange as (event: unknown) => void);
  }, [id]);

  /** Settings edits: changing the file drops the upload made for the old one. */
  const handleFormChange = (next: Record<string, unknown>): void => {
    if (typeof next.mediaPath === 'string' && next.mediaPath !== mediaPath) {
      updateNodeData(id, CLEARED_UPLOAD);
      setUploadStatus('idle');
    }
    applyForm(next);
  };

  const renderMedia = (): React.JSX.Element => {
    const showUploadBadge = formState.showUploadStatus === 'true';
    const shouldAutoPlay = formState.autoPlay === 'true';
    const shouldLoop = formState.loop === 'true';
    const imageFit: ObjectFit = (formState.objectFit as ObjectFit) || 'contain';

    if (loading) {
      return (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            color: '#888',
            fontSize: '14px',
            gap: '8px',
          }}
        >
          <div>Loading media...</div>
          {uploadStatus === 'uploading' && showUploadBadge && (
            <div style={{ fontSize: '12px', opacity: 0.7 }}>Uploading to Replicate...</div>
          )}
        </div>
      );
    }

    if (error) {
      return (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            color: '#f44336',
            fontSize: '14px',
          }}
        >
          {error}
        </div>
      );
    }

    if (!convertedSrc) {
      return (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            color: '#888',
            fontSize: '14px',
          }}
        >
          No media loaded
        </div>
      );
    }

    switch (mediaType) {
      case 'image':
        return (
          <div style={{ position: 'relative', width: '100%', height: '100%' }}>
            <img
              src={convertedSrc}
              alt="Uploaded media"
              style={{
                width: '100%',
                height: '100%',
                objectFit: imageFit,
                borderRadius: '8px',
              }}
            />
            {showUploadBadge && uploadStatus === 'uploaded' && replicateUrl && (
              <div
                style={{
                  position: 'absolute',
                  bottom: '8px',
                  right: '8px',
                  background: 'rgba(0, 0, 0, 0.7)',
                  color: '#4ade80',
                  padding: '4px 8px',
                  borderRadius: '4px',
                  fontSize: '11px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <span>Uploaded</span>
              </div>
            )}
            {showUploadBadge && uploadStatus === 'uploading' && (
              <div
                style={{
                  position: 'absolute',
                  bottom: '8px',
                  right: '8px',
                  background: 'rgba(0, 0, 0, 0.7)',
                  color: '#fbbf24',
                  padding: '4px 8px',
                  borderRadius: '4px',
                  fontSize: '11px',
                }}
              >
                Uploading...
              </div>
            )}
          </div>
        );
      case 'video':
        return (
          <video
            src={convertedSrc}
            controls
            autoPlay={shouldAutoPlay}
            loop={shouldLoop}
            muted
            playsInline
            style={{
              width: '100%',
              height: '100%',
              objectFit: imageFit,
              display: 'block',
              borderRadius: '8px',
            }}
          />
        );
      case 'audio':
        return (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              gap: '10px',
            }}
          >
            <div
              style={{
                color: HANDLE_TYPES.AUDIO.color,
              }}
            >
              <FaMusic size={48} />
            </div>
            <audio
              src={convertedSrc}
              controls
              autoPlay={shouldAutoPlay}
              loop={shouldLoop}
              style={{
                width: '90%',
                maxWidth: '300px',
              }}
            />
          </div>
        );
      default:
        return (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              color: '#888',
            }}
          >
            Unsupported media type
          </div>
        );
    }
  };

  return (
    <>
      <BaseNode
        id={id}
        data={{
          ...data,
          title: data.title || 'Media',
          metadata: mediaType.charAt(0).toUpperCase() + mediaType.slice(1),
        }}
        selected={selected}
        handles={handles}
        contentStyle={{
          padding: 0,
          borderRadius: '16px',
          overflow: 'hidden',
        }}
        dragHandleStyle={
          {
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: '16px',
            minHeight: 0,
            padding: 0,
            zIndex: 2,
          } as CSSProperties
        }
      >
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {renderMedia()}
        </div>
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="Media Settings">
        <NodeSettingsClipboard nodeType={NODE_TYPE} values={settings} onApply={handleFormChange} />
        <SchemaForm definition={definition} values={formState} onChange={handleFormChange} />
        <div
          style={{
            marginTop: '16px',
            padding: '12px',
            background: 'rgba(100, 100, 100, 0.1)',
            borderRadius: '6px',
            fontSize: '12px',
            color: 'var(--text-color)',
            opacity: 0.8,
          }}
        >
          <div style={{ marginBottom: '8px', fontWeight: 500 }}>Upload Status:</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div>File: {mediaPath ? mediaPath.split(/[/\\]/).pop() : 'No file loaded'}</div>
            {replicateUrl && <div style={{ color: '#4ade80' }}>Uploaded to Replicate</div>}
            {uploadStatus === 'uploading' && <div style={{ color: '#fbbf24' }}>Uploading...</div>}
            {uploadStatus === 'error' && (
              <div style={{ color: '#ef4444' }}>
                Upload to Replicate failed. It will be retried when the workflow runs.
              </div>
            )}
          </div>
        </div>
      </NodeSettingsPopover>
    </>
  );
};

// =============================================================================
// Node Factory
// =============================================================================

export const createNode = ({
  id,
  position,
  handleRemoveNode,
}: CreateNodeParams): {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: MediaNodeData;
  style: { width: number; height: number };
} => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  data: {
    title: 'Media',
    onRemove: handleRemoveNode,
    mediaPath: '',
    mediaType: 'image',
    replicateFileId: null,
    replicateUrl: null,
    replicateExpiresAt: null,
    uploadedMediaPath: null,
    handles,
    ...definition.defaults,
  },
  style: { width: 300, height: 300 },
});

export default MediaNode;
