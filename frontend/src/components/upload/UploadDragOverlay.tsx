import { createPortal } from 'react-dom';
import { TriangleAlert, LoaderCircle, UploadCloud } from 'lucide-react';
import { MAX_VIDEO_UPLOAD_FILE_SIZE_MB } from '../../constants/upload';
import type { DropPayloadKind } from '../../features/upload/intake';
import { t } from '../../i18n';

interface UploadDragOverlayProps {
  visible: boolean;
  fileCount?: number;
  isRejected?: boolean;
  payloadKind?: DropPayloadKind;
  isScanning?: boolean;
}

const describePayload = (fileCount: number, payloadKind: DropPayloadKind): string => {
  if (payloadKind === 'folders') {
    return (fileCount === 1 ? t('{count} folder detected', { count: fileCount }) : t('{count} folders detected', { count: fileCount }));
  }
  if (payloadKind === 'mixed') {
    return t('{fileCount} items detected', { fileCount });
  }
  if (payloadKind === 'files') {
    return (fileCount === 1 ? t('{count} file detected', { count: fileCount }) : t('{count} files detected', { count: fileCount }));
  }
  return (fileCount === 1 ? t('{count} item detected', { count: fileCount }) : t('{count} items detected', { count: fileCount }));
};

const scanningTitle = (payloadKind: DropPayloadKind): string =>
  payloadKind === 'folders' ? t('Scanning folder') : t('Preparing files');

const scanningSubtitle = (payloadKind: DropPayloadKind): string =>
  payloadKind === 'folders'
    ? t('Collecting photos and videos from the folder.')
    : t('Collecting photos and videos from the dropped items.');

export const UploadDragOverlay = ({
  visible,
  fileCount = 0,
  isRejected = false,
  payloadKind = 'unknown',
  isScanning = false,
}: UploadDragOverlayProps) => {
  if (!visible || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-photo-overlay p-4 backdrop-blur-md"
      aria-hidden="true"
      data-testid="upload-drag-overlay"
    >
      <div
        className={`w-full max-w-xl rounded-3xl border-2 border-dashed bg-surface/96 px-8 py-12 text-center shadow-2xl sm:px-12 ${
          isRejected ? 'border-danger' : 'border-accent'
        }`}
      >
        <div
          className={`mx-auto flex h-20 w-20 items-center justify-center rounded-2xl ${
            isRejected ? 'bg-danger/12 text-danger' : 'bg-accent/12 text-accent'
          }`}
        >
          {isRejected ? (
            <TriangleAlert className="h-10 w-10" />
          ) : isScanning ? (
            <LoaderCircle className="h-10 w-10 animate-spin" />
          ) : (
            <UploadCloud className="h-10 w-10" />
          )}
        </div>
        <p className="mt-6 font-oswald text-3xl font-bold uppercase text-text">
          {isRejected
            ? t('Some files cannot be added')
            : isScanning
              ? scanningTitle(payloadKind)
              : t('Drop files to add them')}
        </p>
        <p className="mx-auto mt-3 max-w-md text-sm font-medium leading-6 text-muted">
          {isRejected
            ? t('Use JPG, PNG, or a supported video format. Videos can be up to {MAX_VIDEO_UPLOAD_FILE_SIZE_MB} MB.', {
                MAX_VIDEO_UPLOAD_FILE_SIZE_MB: String(MAX_VIDEO_UPLOAD_FILE_SIZE_MB),
              })
            : isScanning
              ? scanningSubtitle(payloadKind)
              : t('Release anywhere to stage photos and videos in the upload queue.')}
        </p>
        {!isScanning && fileCount > 0 && (
          <p className="mt-5 text-xs font-bold uppercase tracking-[0.16em] text-accent">
            {describePayload(fileCount, payloadKind)}
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
};
