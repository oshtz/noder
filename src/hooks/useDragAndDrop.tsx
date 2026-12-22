import { useEffect, useState } from 'react';
import { event } from '@tauri-apps/api';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import { Node, ReactFlowInstance } from '@xyflow/react';
import { NODE_TYPE as MEDIA_NODE_TYPE } from '../nodes/core/MediaNode';
import { nodeCreators } from '../nodes';
import { isTauriRuntime } from '../utils/runtime';
import { notifyError } from '../utils/appFeedback';

import { logger } from '../utils/logger';
// ============================================================================
// Types
// ============================================================================

interface DragEvent {
  payload?: {
    paths?: string[];
    position?: { x: number; y: number };
  };
}

export interface UseDragAndDropReturn {
  isDragging: boolean;
  dragCounter: number;
}

// ============================================================================
// Helpers
// ============================================================================

// Helper to detect image files
const isImageFile = (path: string): boolean => {
  const lower = path.toLowerCase();
  return /\.(jpg|jpeg|png|gif|webp|bmp|svg)$/.test(lower);
};

// ============================================================================
// Hook Implementation
// ============================================================================

export const useDragAndDrop = (
  setNodes: (nodes: Node[] | ((nodes: Node[]) => Node[])) => void,
  importWorkflow: (raw: unknown) => Promise<unknown>,
  handleRemoveNode: (nodeId: string) => void,
  reactFlowInstance: ReactFlowInstance | null
): UseDragAndDropReturn => {
  const [isDragging, setIsDragging] = useState(false);
  const [dragCounter, setDragCounter] = useState(0);

  useEffect(() => {
    if (!isTauriRuntime()) return undefined;

    const promises: Promise<() => void>[] = [];

    // Drag enter event
    promises.push(
      event.listen('tauri://drag-enter', (evt: DragEvent) => {
        logger.debug('Drag enter event:', evt);
        setIsDragging(true);
        setDragCounter((prev) => prev + 1);
      })
    );

    // Drag leave event
    promises.push(
      event.listen('tauri://drag-leave', (evt: DragEvent) => {
        logger.debug('Drag leave event:', evt);
        setDragCounter((prev) => {
          const newCount = Math.max(0, prev - 1);
          if (newCount === 0) {
            setIsDragging(false);
          }
          return newCount;
        });
      })
    );

    // Drag over event
    promises.push(
      event.listen('tauri://drag-over', (evt: DragEvent) => {
        logger.debug('Drag over event:', evt);
      })
    );

    // Drop event
    promises.push(
      event.listen('tauri://drag-drop', async (evt: DragEvent) => {
        logger.debug('Drop event:', evt);
        setIsDragging(false);
        setDragCounter(0);

        if (evt.payload && evt.payload.paths && evt.payload.paths.length > 0) {
          const paths = evt.payload.paths;

          // Check if any dropped files are images
          const imagePaths = paths.filter(isImageFile);

          if (imagePaths.length > 0) {
            // Handle image files - create media nodes
            try {
              // Get drop position from event and convert to flow coordinates
              const dropPosition = evt.payload.position || { x: 100, y: 100 };
              let flowX = dropPosition.x;
              let flowY = dropPosition.y;

              if (reactFlowInstance) {
                // Get the flow wrapper bounds to calculate relative position
                const flowWrapper = document.querySelector('.flow-wrapper');
                const bounds = flowWrapper?.getBoundingClientRect() || { left: 0, top: 0 };
                const viewport = reactFlowInstance.getViewport();

                // Convert screen coordinates to flow coordinates
                flowX = (dropPosition.x - bounds.left - viewport.x) / viewport.zoom;
                flowY = (dropPosition.y - bounds.top - viewport.y) / viewport.zoom;
              }

              for (let i = 0; i < imagePaths.length; i++) {
                const filePath = imagePaths[i];
                const pathParts = filePath?.split(/[/\\]/);
                const filename = pathParts?.[pathParts.length - 1] || 'unknown';

                // Read file as base64 using Tauri command
                const base64Data = await invoke<string>('read_file_as_base64', {
                  filePath: filePath,
                });

                // Save to uploads folder via Tauri
                const savedPath = await invoke<string>('save_uploaded_file', {
                  filename,
                  data: base64Data,
                });

                // Create media node at drop position (offset each one if multiple)
                const nodeId = `media-${Date.now()}-${i}`;
                const nodeCreator = nodeCreators[MEDIA_NODE_TYPE];
                if (!nodeCreator) continue;

                const newNode = nodeCreator({
                  id: nodeId,
                  handleRemoveNode,
                  position: { x: flowX + i * 50, y: flowY + i * 50 },
                });

                // Set the media path and type
                newNode.data = {
                  ...newNode.data,
                  mediaPath: savedPath,
                  mediaType: 'image',
                };

                setNodes((nds) => [...nds, newNode]);
              }
            } catch (error) {
              logger.error('Error handling dropped image:', error);
            }
            return;
          }

          // Handle JSON workflow files
          try {
            const firstPath = paths[0];
            if (!firstPath) return;

            const content = await readTextFile(firstPath);
            await importWorkflow(JSON.parse(content));
          } catch (error) {
            logger.error('Error loading workflow:', error);
            notifyError('Error loading workflow file');
          }
        }
      })
    );

    return () => {
      // Cleanup all listeners
      promises.forEach((promise) => {
        promise.then((unlisten) => unlisten());
      });
    };
  }, [handleRemoveNode, importWorkflow, setNodes, reactFlowInstance]);

  // Debug isDragging state
  useEffect(() => {
    logger.debug('isDragging state changed:', isDragging);
  }, [isDragging]);

  return {
    isDragging,
    dragCounter,
  };
};
