import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  rectSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
} from '@dnd-kit/sortable';
import { UploadQueueItem } from './UploadQueueItem';
import { WindowedUploadGrid } from './WindowedUploadGrid';
import type { UploadJob } from '../../types';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../i18n';

interface UploadQueueListProps {
  locale?: string;
  jobs: UploadJob[];
  jobIds?: string[];
  reorderDisabled?: boolean;
  actionsDisabled?: boolean;
  retryDisabled?: boolean;
  resizingJobId?: string | null;
  onReorder: (jobs: UploadJob[]) => void;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
  onResize?: (id: string) => void;
}

const findPosition = (jobs: UploadJob[], id: string | number): number | null => {
  const index = jobs.findIndex((job) => job.id === String(id));
  return index < 0 ? null : index + 1;
};

// Sensor descriptors feed dnd-kit's shared context; recreating these options
// broadcasts to every sortable card even when its React props are unchanged.
const POINTER_OPTIONS = { activationConstraint: { distance: 6 } };
const KEYBOARD_OPTIONS = {
  coordinateGetter: sortableKeyboardCoordinates,
  scrollBehavior: 'auto' as const,
};

export const UploadQueueList = ({
  locale,
  jobs,
  jobIds,
  reorderDisabled = false,
  actionsDisabled = false,
  retryDisabled = false,
  resizingJobId = null,
  onReorder,
  onRetry,
  onRemove,
  onResize,
}: UploadQueueListProps) => {
  const currentLocale = locale;
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const latestActions = useRef({ onRetry, onRemove, onResize });
  useLayoutEffect(() => {
    latestActions.current = { onRetry, onRemove, onResize };
  }, [onRetry, onRemove, onResize]);
  const cardActions = useMemo(
    () => ({
      onRetry: (id: string) => latestActions.current.onRetry(id),
      onRemove: (id: string) => latestActions.current.onRemove(id),
      onResize: (id: string) => latestActions.current.onResize?.(id),
    }),
    [],
  );
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_OPTIONS),
    useSensor(KeyboardSensor, KEYBOARD_OPTIONS),
  );
  // SortableContext must not broadcast a new item list for each progress tick.
  const idsKey = jobIds ? '' : JSON.stringify(jobs.map((job) => job.id));
  const sortableIds = useMemo<string[]>(() => jobIds ?? JSON.parse(idsKey), [jobIds, idsKey]);
  // Invalidate positional row heights when their contents change. Progress and
  // disabled controls do not change card geometry, so keep those updates cheap.
  const hasResize = Boolean(onResize);
  const layoutKey = useMemo(
    () =>
      JSON.stringify([
        hasResize,
        jobs.map((job) => [
          job.id,
          job.file.name,
          job.file.size,
          job.file.type,
          job.filename,
          job.status,
          job.error,
          job.retryable,
          job.renameWarning,
        ]),
      ]),
    [jobs, hasResize],
  );

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    setDraggedId(null);
    if (!over || active.id === over.id) return;
    const oldIndex = jobs.findIndex((job) => job.id === active.id);
    const newIndex = jobs.findIndex((job) => job.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    onReorder(arrayMove(jobs, oldIndex, newIndex));
  };

  const renderItems = (start: number, end: number) =>
    jobs
      .slice(start, end)
      .map((job, offset) => (
        <UploadQueueItem
          key={job.id}
          job={job}
          index={start + offset}
          locale={currentLocale}
          totalCount={jobs.length}
          reorderDisabled={reorderDisabled}
          actionsDisabled={actionsDisabled}
          retryDisabled={retryDisabled}
          isResizing={resizingJobId === job.id}
          onRetry={cardActions.onRetry}
          onRemove={cardActions.onRemove}
          onResize={onResize ? cardActions.onResize : undefined}
        />
      ));

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={handleDragEnd}
      onDragStart={({ active }) => setDraggedId(String(active.id))}
      onDragCancel={() => setDraggedId(null)}
      accessibility={{
        screenReaderInstructions: {
          draggable:
            t('Press space to pick up a file. Use the arrow keys to move it through the grid. Press space again to drop, or escape to cancel.'),
        },
        announcements: {
          onDragStart: ({ active }) =>
            t('Picked up {fileName}.', { fileName: jobs.find((job) => job.id === active.id)?.filename ?? t('File') }),
          onDragOver: ({ active, over }) => {
            if (!over) return undefined;
            const name = jobs.find((job) => job.id === active.id)?.filename ?? t('File');
            const position = findPosition(jobs, over.id);
            return t('{name} is over position {position} of {length}.', { name, position: position ?? t('Unknown'), length: jobs.length });
          },
          onDragEnd: ({ active, over }) => {
            const name = jobs.find((job) => job.id === active.id)?.filename ?? t('File');
            if (!over) return t('{name} was not moved.', { name });
            return t('{name} was placed at position {position} of {length}.', { name, position: findPosition(jobs, over.id) ?? t('Unknown'), length: jobs.length });
          },
          onDragCancel: ({ active }) =>
            t('Moving {fileName} was cancelled.', { fileName: jobs.find((job) => job.id === active.id)?.filename ?? t('File') }),
        },
      }}
    >
      <SortableContext items={sortableIds} strategy={rectSortingStrategy}>
        {jobs.length > 80 && typeof ResizeObserver !== 'undefined' ? (
          <WindowedUploadGrid
            count={jobs.length}
            layoutKey={layoutKey}
            pinnedIndices={[
              jobs.findIndex((job) => job.id === draggedId),
              jobs.findIndex((job) => job.id === focusedId),
            ]}
            onFocusCapture={(event) => {
              const card = (event.target as HTMLElement).closest<HTMLElement>('[data-upload-job]');
              setFocusedId(card?.dataset.uploadJob ?? null);
            }}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                setFocusedId(null);
            }}
          >
            {renderItems}
          </WindowedUploadGrid>
        ) : (
          <ul
            className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"
            aria-label={t('Upload queue')}
          >
            {renderItems(0, jobs.length)}
          </ul>
        )}
      </SortableContext>
    </DndContext>
  );
};
