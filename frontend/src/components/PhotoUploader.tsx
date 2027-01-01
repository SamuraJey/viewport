import { forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ImagePlus, Upload } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { toast } from 'sonner';
import { UploadConfirmModal } from './upload/UploadConfirmModal';
import { UploadWorkspaceContext } from './upload/UploadWorkspace';
import { UploadDropzone } from './upload/UploadDropzone';
import {
  isOversizedUploadVideo,
  isSupportedUploadFile,
  prepareUploadSelection,
  filterTopLevelFiles,
} from '../features/upload/intake';
import {
  MAX_UPLOAD_FILE_SIZE_MB,
  MAX_VIDEO_UPLOAD_FILE_SIZE_MB,
  SUPPORTED_UPLOAD_TYPES,
  VIDEO_EXTENSIONS,
} from '../constants/upload';
import type { PhotoUploadResponse } from '../types';
import { t, translateKnownMessage } from '../i18n';

interface PhotoUploaderProps {
  galleryId: string;
  projectId?: string | null;
  galleryName?: string;
  onUploadComplete: (result: PhotoUploadResponse) => void;
  existingFilenames?: string[];
  showDropzone?: boolean;
  onModalStateChange?: (isOpen: boolean) => void;
}

export interface PhotoUploaderHandle {
  openFilePicker: () => void;
  openFolderPicker: () => void;
  isFolderPickerSupported: boolean;
  handleExternalFiles: (fileList: FileList | File[]) => number;
}

const PRIMARY_VIDEO_FORMATS = VIDEO_EXTENSIONS.slice(0, 2)
  .map((extension) => extension.slice(1).toUpperCase())
  .join(' / ');

const supportsDirectoryPicker = (): boolean => {
  if (typeof document === 'undefined') return false;
  const input = document.createElement('input');
  input.type = 'file';
  return 'webkitdirectory' in input;
};

const DropzoneOpenPublisher = ({
  open,
  onReady,
}: {
  open: () => void;
  onReady: (openHandler: (() => void) | null) => void;
}) => {
  useEffect(() => {
    onReady(open);
    return () => onReady(null);
  }, [onReady, open]);

  return null;
};

export const PhotoUploader = forwardRef<PhotoUploaderHandle, PhotoUploaderProps>(
  (
    {
      galleryId,
      projectId,
      galleryName = galleryId,
      onUploadComplete,
      existingFilenames,
      showDropzone = true,
      onModalStateChange,
    },
    ref,
  ) => {
    const workspace = useContext(UploadWorkspaceContext);
    const completionRef = useRef(onUploadComplete);
    useEffect(() => { completionRef.current = onUploadComplete; }, [onUploadComplete]);
    const subscribe = workspace?.subscribe;
    useEffect(() => subscribe?.(galleryId, (result) => completionRef.current(result)), [subscribe, galleryId]);
    const visible = workspace?.visible ?? false;
    const managed = Boolean(workspace);
    useEffect(() => { if (managed) onModalStateChange?.(visible); }, [managed, visible, onModalStateChange]);
    const hiddenFileInputRef = useRef<HTMLInputElement>(null);
    const hiddenFolderInputRef = useRef<HTMLInputElement>(null);
    const dropzoneOpenRef = useRef<(() => void) | null>(null);
    const filesRef = useRef<File[]>([]);
    const [files, setFiles] = useState<File[]>([]);
    const [error, setError] = useState('');
    const [showConfirmModal, setShowConfirmModal] = useState(false);
    const [isUploadBusy, setIsUploadBusy] = useState(false);
    const [folderPickerSupported] = useState(supportsDirectoryPicker);

    const openModal = useCallback(() => {
      setShowConfirmModal(true);
      onModalStateChange?.(true);
    }, [onModalStateChange]);

    const handleFilesChange = useCallback((nextFiles: File[]) => {
      filesRef.current = nextFiles;
      setFiles(nextFiles);
    }, []);

    const publishDropzoneOpen = useCallback((openHandler: (() => void) | null) => {
      dropzoneOpenRef.current = openHandler;
    }, []);

    const handleFiles = useCallback(
      (fileList: FileList | File[]) => {
        if (isUploadBusy) {
          toast.warning(t('Wait for the current transfer to finish'), {
            description: t('You can add more files when the active upload is complete.'),
          });
          return 0;
        }
        const rawFiles = Array.from(fileList);
        const supportedFiles = rawFiles.filter(isSupportedUploadFile);
        const acceptedFiles = supportedFiles.filter((file) => !isOversizedUploadVideo(file));

        if (rawFiles.length > supportedFiles.length) {
          setError(t('Some files were skipped. Use JPG, PNG, or a supported video format.'));
        } else if (acceptedFiles.length < supportedFiles.length) {
          setError(
            t('Video files may be up to {maxVideoUploadFileSizeMb} MB.', {
              maxVideoUploadFileSizeMb: String(MAX_VIDEO_UPLOAD_FILE_SIZE_MB),
            }),
          );
        } else {
          setError('');
        }

        if (acceptedFiles.length === 0) return 0;
        if (workspace) return workspace.stage(galleryId, galleryName, existingFilenames ?? [], acceptedFiles, projectId);

        const currentFiles = filesRef.current;
        const selection = prepareUploadSelection(currentFiles, acceptedFiles);
        const stagedCount = selection.files.length - currentFiles.length;
        if (selection.duplicateCount > 0) {
          toast.info(
            (selection.duplicateCount === 1 ? t('{count} duplicate file skipped', { count: selection.duplicateCount }) : t('{count} duplicate files skipped', { count: selection.duplicateCount })),
          );
        }
        if (stagedCount === 0) return 0;

        handleFilesChange(selection.files);
        openModal();
        return stagedCount;
      },
      [handleFilesChange, isUploadBusy, openModal, workspace, galleryId, galleryName, existingFilenames, projectId],
    );

    const handleFileInput = (event: React.ChangeEvent<HTMLInputElement>) => {
      if (event.target.files?.length) handleFiles(event.target.files);
      event.target.value = '';
    };

    const handleFolderInput = (event: React.ChangeEvent<HTMLInputElement>) => {
      if (event.target.files?.length) {
        // The webkitdirectory picker collects the whole tree natively; keep only
        // top-level files so folder intake stays consistent with directory drops.
        handleFiles(filterTopLevelFiles(Array.from(event.target.files)));
      }
      event.target.value = '';
    };

    const handleUploadComplete = (result: PhotoUploadResponse) => {
      setShowConfirmModal(false);
      handleFilesChange([]);
      setIsUploadBusy(false);
      onModalStateChange?.(false);
      onUploadComplete(result);
    };

    const handleCloseConfirmModal = useCallback(() => {
      setShowConfirmModal(false);
      handleFilesChange([]);
      setIsUploadBusy(false);
      onModalStateChange?.(false);
    }, [handleFilesChange, onModalStateChange]);

    const handleModalFilesChange = useCallback(
      (nextFiles: File[]) => {
        if (nextFiles.length === 0) {
          handleCloseConfirmModal();
          return;
        }
        handleFilesChange(nextFiles);
      },
      [handleCloseConfirmModal, handleFilesChange],
    );

    useImperativeHandle(
      ref,
      () => ({
        openFilePicker: () => {
          if (showDropzone && dropzoneOpenRef.current) {
            dropzoneOpenRef.current();
            return;
          }
          hiddenFileInputRef.current?.click();
        },
        openFolderPicker: () => {
          if (isUploadBusy) {
            toast.warning(t('Wait for the current transfer to finish'), {
              description: t('You can add more files when the active upload is complete.'),
            });
            return;
          }
          hiddenFolderInputRef.current?.click();
        },
        isFolderPickerSupported: folderPickerSupported,
        handleExternalFiles: handleFiles,
      }),
      [folderPickerSupported, handleFiles, isUploadBusy, showDropzone],
    );

    return (
      <div>
        {!showDropzone && (
          <input
            type="file"
            ref={hiddenFileInputRef}
            onChange={handleFileInput}
            multiple
            accept={SUPPORTED_UPLOAD_TYPES.join(',')}
            aria-label={t('Choose photos or videos to upload')}
            className="hidden"
          />
        )}

        {folderPickerSupported && (
          <input
            type="file"
            ref={hiddenFolderInputRef}
            onChange={handleFolderInput}
            multiple
            accept={SUPPORTED_UPLOAD_TYPES.join(',')}
            {...({ webkitdirectory: '' } as React.InputHTMLAttributes<HTMLElement>)}
            aria-label={t('Choose a folder to upload')}
            className="hidden"
          />
        )}

        {showDropzone && (
          <UploadDropzone
            onFilesAccepted={handleFiles}
            onFilesRejected={(rejections) => {
              if (rejections.length === 0) return;
              const hasOversizedVideo = rejections.some(({ file }) => isOversizedUploadVideo(file));
              const hasInvalidType = rejections.some(({ errors }) =>
                errors.some((error) => error.code === 'file-invalid-type'),
              );
              if (hasOversizedVideo) {
                setError(
                  t('Video files may be up to {maxVideoUploadFileSizeMb} MB.', {
                    maxVideoUploadFileSizeMb: String(MAX_VIDEO_UPLOAD_FILE_SIZE_MB),
                  }),
                );
              } else if (hasInvalidType) {
                setError(
                  t('Only JPG, PNG and supported video files are allowed. Please select valid files.'),
                );
              } else {
                setError(
                  translateKnownMessage(
                    rejections[0]?.errors[0]?.message ?? '',
                    'Some files could not be added to the upload queue.',
                  ),
                );
              }
            }}
            noClick={false}
            noKeyboard={false}
            rootAriaLabel={t('Upload photos or videos')}
            className="block focus:outline-none focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-offset-[3px] focus-visible:ring-offset-surface"
          >
            {({ isDragActive, isDragReject, open }) => (
              <>
                <DropzoneOpenPublisher open={open} onReady={publishDropzoneOpen} />
                <div
                  className={`uploader-zone relative flex cursor-pointer select-none flex-col items-center justify-center rounded-3xl border-2 border-dashed px-8 py-12 text-center transition-all duration-200 ${
                    isDragReject
                      ? 'border-danger bg-danger/8'
                      : isDragActive
                        ? 'border-accent bg-accent/10 shadow-inner'
                        : 'border-border/50 bg-surface-1/50 hover:border-accent/60 hover:bg-accent/5 dark:border-border/30 dark:bg-surface-dark-1/50'
                  }`}
                  role="presentation"
                >
                  <motion.div
                    animate={isDragActive ? { scale: 1.12, rotate: -6 } : { scale: 1, rotate: 0 }}
                    transition={{ type: 'spring', stiffness: 400, damping: 22 }}
                    className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-surface text-accent shadow-xs dark:bg-surface-dark-2"
                  >
                    {files.length > 0 ? (
                      <ImagePlus className="h-8 w-8" aria-hidden="true" />
                    ) : (
                      <Upload className="h-8 w-8" aria-hidden="true" />
                    )}
                  </motion.div>
                  <p className="text-lg font-bold text-text">
                    {isDragReject
                      ? t('Some files are not supported')
                      : isDragActive
                        ? t('Drop files here')
                        : t('Drag & drop photos or videos here')}
                  </p>
                  <p className="mt-2 max-w-2xl text-sm font-medium text-muted">
                    {t('or click to select files · JPG / PNG / {video} · up to {imageLimit} MB (images) / {videoLimit} MB (video)', {
                      video: PRIMARY_VIDEO_FORMATS,
                      imageLimit: MAX_UPLOAD_FILE_SIZE_MB,
                      videoLimit: String(MAX_VIDEO_UPLOAD_FILE_SIZE_MB),
                    })}
                  </p>
                </div>
              </>
            )}
          </UploadDropzone>
        )}

        {error && (
          <div
            role="status"
            aria-live="polite"
            className="mt-2 rounded-xl bg-danger/10 px-4 py-3 text-sm font-semibold text-danger"
          >
            {error}
          </div>
        )}

        <AnimatePresence>
          {!workspace && showConfirmModal && (
            <UploadConfirmModal
              isOpen={showConfirmModal}
              onClose={handleCloseConfirmModal}
              files={files}
              existingFilenames={existingFilenames}
              galleryId={galleryId}
              onUploadComplete={handleUploadComplete}
              onFilesAdded={handleFiles}
              onFilesChange={handleModalFilesChange}
              onModalStateChange={onModalStateChange}
              onBusyChange={setIsUploadBusy}
            />
          )}
        </AnimatePresence>
      </div>
    );
  },
);

PhotoUploader.displayName = 'PhotoUploader';
