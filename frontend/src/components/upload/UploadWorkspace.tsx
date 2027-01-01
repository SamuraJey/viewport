import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { UploadConfirmModal } from './UploadConfirmModal';
import { readUploadSession, createUploadCheckpointWriter, matchSessionFiles, type UploadSessionMetadata, type UploadFileMetadata } from '../../features/upload/sessionMetadata';
import { photoService } from '../../services/photoService';
import { filterTopLevelFiles, prepareUploadSelection } from '../../features/upload/intake';
import { galleryService } from '../../services/galleryService';
import { ApiError } from '../../lib/errorHandling';
import { subscribeToDestinationDeletion, uploadOwnerKey, type UploadDestinationDeletion } from '../../services/uploadDestinationDeletion';
import type { PhotoUploadResponse, UploadPreparedFile } from '../../types';
import { t } from '../../i18n';
import { toast } from 'sonner';

interface Session {
  galleryId: string;
  projectId?: string | null;
  galleryName: string;
  existingFilenames: string[];
  files: File[];
  recovered?: UploadPreparedFile[];
}
interface Workspace {
  galleryId?: string;
  busy: boolean;
  visible: boolean;
  stage: (galleryId: string, galleryName: string, existingFilenames: string[], files: File[], projectId?: string | null) => number;
  restore: () => void;
  subscribe: (galleryId: string, complete: (result: PhotoUploadResponse) => void) => () => void;
}
export const UploadWorkspaceContext = createContext<Workspace | null>(null);

async function destinationDetails(galleryId: string) {
  try { return await galleryService.getGallery(galleryId, { limit: 1 }); }
  catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) return null;
    throw error;
  }
}

export function UploadWorkspace({ ownerId, children }: { ownerId: string; children: ReactNode }) {
  const owner = uploadOwnerKey(ownerId);
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const [recovery, setRecovery] = useState<UploadSessionMetadata>();
  const recoveryRef = useRef<UploadSessionMetadata | undefined>(undefined);
  const deleted = useRef<UploadDestinationDeletion[]>([]);
  const [recoveryError, setRecoveryError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);
  const callbacks = useRef(new Map<string, (result: PhotoUploadResponse) => void>());
  const [writer] = useState(() => createUploadCheckpointWriter(owner, () => setStorageFailed(true)));
  const [recovering, setRecovering] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState(false);
  const operation = useRef(false);
  const recoveryGeneration = useRef(0);
  const started = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [mismatch, setMismatch] = useState(false);
  const [folderSupported] = useState(() => 'webkitdirectory' in document.createElement('input'));
  const setSavedRecovery = useCallback((value: UploadSessionMetadata | undefined) => {
    recoveryRef.current = value;
    setRecovery(value);
  }, []);
  const update = useCallback((value: Session | null) => {
    sessionRef.current = value;
    setSession(value);
  }, []);
  const initialize = useCallback((files: UploadFileMetadata[]) => {
    const current = sessionRef.current;
    started.current = true;
    return current ? writer.replace({ owner, galleryId: current.galleryId, galleryName: current.galleryName, projectId: current.projectId, files }) : Promise.resolve();
  }, [owner, writer]);
  const checkpoint = useCallback((rows: ReadonlyMap<number, UploadFileMetadata>) => sessionRef.current ? writer.update(rows) : Promise.resolve(), [writer]);
  const dismiss = useCallback(() => {
    recoveryGeneration.current++;
    operation.current = false;
    setRecovering(false);
    setMismatch(false);
    started.current = false;
    update(null);
    setSavedRecovery(undefined);
    setRecoveryError(false);
    setDiscardError(false);
    setDiscarding(false);
    setVisible(false);
    setBusy(false);
    void writer.replace(null);
  }, [writer, update, setSavedRecovery]);
  const invalidateDeleted = useCallback(async (destination: Session | UploadSessionMetadata, event: UploadDestinationDeletion) => {
    let matches = event.kind === 'gallery' ? destination.galleryId === event.id : destination.projectId === event.id;
    if (!matches && event.kind === 'project' && destination.projectId === undefined) {
      try { matches = !(await destinationDetails(destination.galleryId)); } catch { return; }
    }
    if (matches && (sessionRef.current === destination || recoveryRef.current === destination)) dismiss();
  }, [dismiss]);
  useEffect(() => {
    let active = true;
    let reading = true;
    const unsubscribe = subscribeToDestinationDeletion((event) => {
      if (event.owner !== owner) return;
      if (reading && !recoveryRef.current) deleted.current.push(event);
      const destination = sessionRef.current ?? recoveryRef.current;
      if (destination) void invalidateDeleted(destination, event);
    });
    void readUploadSession(owner).then(async (saved) => {
      if (!active || !saved) return;
      setSavedRecovery(saved);
      for (const event of deleted.current) await invalidateDeleted(saved, event);
    }).catch(() => { if (active) setStorageFailed(true); })
      .finally(() => { reading = false; if (active) { deleted.current = []; setLoading(false); } });
    return () => { active = false; unsubscribe(); };
  }, [owner, invalidateDeleted, setSavedRecovery]);
  const discardRecovery = async () => {
    if (!recovery || operation.current) return;
    operation.current = true;
    setDiscarding(true);
    setDiscardError(false);
    const generation = recoveryGeneration.current;
    try {
      const available = await destinationDetails(recovery.galleryId);
      if (generation !== recoveryGeneration.current) return;
      if (available) {
        try { await photoService.discardUploadSession(recovery.galleryId, recovery.files); }
        catch (error) { if (await destinationDetails(recovery.galleryId)) throw error; }
      }
      if (generation === recoveryGeneration.current) dismiss();
    } catch {
      if (generation === recoveryGeneration.current) setDiscardError(true);
    } finally {
      if (generation === recoveryGeneration.current) { operation.current = false; setDiscarding(false); }
    }
  };
  const stage = useCallback((galleryId: string, galleryName: string, existingFilenames: string[], files: File[], projectId?: string | null) => {
    const current = sessionRef.current;
    if (loading || recovery || (current && (current.galleryId !== galleryId || busy || started.current || current.recovered))) {
      toast.warning(t('Finish or restore the current upload first.'));
      setVisible(true);
      return 0;
    }
    const selection = prepareUploadSelection(current?.files ?? [], files);
    const added = selection.files.length - (current?.files.length ?? 0);
    if (selection.duplicateCount) toast.info(t('Duplicate files skipped'));
    if (added) update({ galleryId, galleryName, projectId, existingFilenames: current?.existingFilenames ?? existingFilenames, files: selection.files });
    if (added) setVisible(true);
    return added;
  }, [busy, loading, recovery, update]);
  const onFilesChange = useCallback((files: File[]) => {
    const current = sessionRef.current;
    if (!current || !files.length) dismiss();
    else update({ ...current, files });
  }, [dismiss, update]);
  const onComplete = useCallback((result: PhotoUploadResponse) => {
    const current = sessionRef.current;
    if (current) callbacks.current.get(current.galleryId)?.(result);
  }, []);
  const restore = useCallback(() => setVisible(true), []);
  const subscribe = useCallback((galleryId: string, complete: (result: PhotoUploadResponse) => void) => {
    callbacks.current.set(galleryId, complete);
    return () => { if (callbacks.current.get(galleryId) === complete) callbacks.current.delete(galleryId); };
  }, []);
  const context = useMemo(() => ({ galleryId: session?.galleryId ?? recovery?.galleryId, busy, visible, stage, restore, subscribe }), [session?.galleryId, recovery?.galleryId, busy, visible, stage, restore, subscribe]);
  const reselect = async (files: File[]) => {
    if (!recovery || operation.current) return;
    operation.current = true;
    const generation = ++recoveryGeneration.current;
    setRecovering(true);
    setMismatch(false);
    setRecoveryError(false);
    try {
      const details = await destinationDetails(recovery.galleryId);
      if (generation !== recoveryGeneration.current) return;
      if (!details) { toast.info(t('The upload gallery is no longer available.')); dismiss(); return; }
      const matched = await matchSessionFiles(recovery.files, files);
      if (generation !== recoveryGeneration.current) return;
      if (!matched) { setMismatch(true); return; }
      update({ galleryId: recovery.galleryId, galleryName: recovery.galleryName, projectId: details.project_id, existingFilenames: [], files: matched.map((file) => file.file), recovered: matched });
      setSavedRecovery(undefined);
      setVisible(true);
    } catch {
      if (generation === recoveryGeneration.current) setRecoveryError(true);
    } finally {
      if (generation === recoveryGeneration.current) { operation.current = false; setRecovering(false); }
    }
  };
  const sessionOptions = useMemo(() => ({ recovered: session?.recovered, initialize, checkpoint }), [session?.recovered, initialize, checkpoint]);
  return (
    <UploadWorkspaceContext.Provider value={context}>
      {children}
      {recovery && !session && (
        <section aria-label={t('Recover upload')} className="fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 max-w-sm rounded-2xl border border-border bg-surface p-4 text-text shadow-lg md:bottom-5 md:left-auto md:right-5 dark:bg-surface-dark">
          <p className="font-bold">{t('Recover upload')} · {recovery.galleryName}</p>
          <p className="mt-1 text-sm text-muted">{t('Select the original files or folder again to resume. Files are not stored in this browser.')}</p>
          {mismatch && <p role="alert" className="mt-2 text-sm text-danger">{t('The selected files do not match this upload. Choose the original selection.')}</p>}
          {recoveryError && <p role="alert" className="mt-2 text-sm text-danger">{t('Could not check the upload destination. Check your connection and try again.')}</p>}
          {discardError && <p role="alert" className="mt-2 text-sm text-danger">{t('Could not discard this upload. Check your connection and try again.')}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" disabled={recovering || discarding} className="min-h-11 rounded-xl bg-accent px-3 font-bold text-white disabled:opacity-45 focus-visible:ring-[3px] focus-visible:ring-accent" onClick={() => fileInput.current?.click()}>{t('Select files')}</button>
            {folderSupported && <button disabled={recovering || discarding} type="button" className="min-h-11 rounded-xl border border-border px-3 font-bold disabled:opacity-45 focus-visible:ring-[3px] focus-visible:ring-accent" onClick={() => folderInput.current?.click()}>{t('Select folder')}</button>}
            <button type="button" disabled={recovering || discarding} className="min-h-11 rounded-xl px-3 text-muted disabled:opacity-45 focus-visible:ring-[3px] focus-visible:ring-accent" onClick={() => void discardRecovery()}>{discarding ? t('Discarding upload…') : t('Discard upload')}</button>
            {recovering && <p role="status" className="text-sm text-muted">{t('Checking original files…')}</p>}
          </div>
          <input ref={fileInput} type="file" multiple className="hidden" onChange={(e) => { reselect(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
          <input ref={folderInput} type="file" multiple {...({ webkitdirectory: '' })} className="hidden" onChange={(e) => { reselect(filterTopLevelFiles(Array.from(e.target.files ?? []))); e.target.value = ''; }} />
        </section>
      )}
      {session && <UploadConfirmModal key={session.galleryId} isOpen={visible} galleryId={session.galleryId} galleryName={session.galleryName} files={session.files} existingFilenames={session.existingFilenames} onClose={dismiss} onUploadComplete={onComplete} onBusyChange={setBusy} onFilesChange={onFilesChange} onFilesAdded={session.recovered ? undefined : (files) => stage(session.galleryId, session.galleryName, session.existingFilenames, files, session.projectId)} onMinimize={() => setVisible(false)} onRestore={restore} session={sessionOptions} storageFailed={storageFailed} />}
    </UploadWorkspaceContext.Provider>
  );
}
