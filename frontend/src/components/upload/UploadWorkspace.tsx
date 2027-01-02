import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { UploadConfirmModal, type UploadConfirmModalProps } from './UploadConfirmModal';
import { readUploadRecovery, createUploadSessionId, createUploadCheckpointWriter, matchPartialSessionFiles, type UploadSessionMetadata, type UploadFileMetadata, type UploadCheckpointWriter } from '../../features/upload/sessionMetadata';
import { photoService } from '../../services/photoService';
import { filterTopLevelFiles, prepareUploadSelection } from '../../features/upload/intake';
import { galleryService } from '../../services/galleryService';
import { apiErrorFeedback, handleApiError, localizeError, type ErrorFeedback } from '../../lib/errorHandling';
import { subscribeToDestinationDeletion, uploadOwnerKey, type UploadDestinationDeletion } from '../../services/uploadDestinationDeletion';
import type { PhotoUploadResponse, UploadPreparedFile } from '../../types';
import { t, useLocale } from '../../i18n';
import { toast } from 'sonner';

type UploadSessionOptions = NonNullable<UploadConfirmModalProps['session']>;
type Refresh = () => void | Promise<void>;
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
  canStage: boolean;
  stage: (galleryId: string, galleryName: string, existingFilenames: string[], files: File[], projectId?: string | null) => number;
  restore: () => void;
  subscribe: (galleryId: string, complete: (result: PhotoUploadResponse) => void, refresh?: Refresh) => () => void;
}
export const UploadWorkspaceContext = createContext<Workspace | null>(null);

async function destinationDetails(galleryId: string) {
  try { return await galleryService.getGallery(galleryId, { limit: 1 }); }
  catch (error) {
    if (handleApiError(error).statusCode === 404) return null;
    throw error;
  }
}

export function UploadWorkspace({ ownerId, children }: { ownerId: string; children: ReactNode }) {
  const owner = uploadOwnerKey(ownerId);
  const [session, setSession] = useState<Session | null>(null);
  const [sessionOptions, setSessionOptions] = useState<SessionOptions>();
  const sessionRef = useRef<Session | null>(null);
  const [recovery, setRecovery] = useState<UploadSessionMetadata>();
  const recoveryRef = useRef<UploadSessionMetadata | undefined>(undefined);
  const revision = useRef<string | undefined>(undefined);
  const deleted = useRef<UploadDestinationDeletion[]>([]);
  useLocale();
  const [recoveryError, setRecoveryError] = useState<ErrorFeedback>();
  const [loading, setLoading] = useState(true);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);
  const unavailable = useRef(false);
  const callbacks = useRef(new Map<string, { complete: (result: PhotoUploadResponse) => void; refresh?: Refresh }>());
  const [recovering, setRecovering] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState<ErrorFeedback>();
  const operation = useRef(false);
  const discardController = useRef<AbortController | undefined>(undefined);
  const recoveryGeneration = useRef(0);
  const started = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<File[]>([]);
  const [mismatch, setMismatch] = useState(false);
  const [folderSupported] = useState(() => 'webkitdirectory' in document.createElement('input'));
  const storageError = useCallback(() => { unavailable.current = true; setStorageFailed(true); }, []);
  const setSavedRecovery = useCallback((value: UploadSessionMetadata | undefined) => {
    recoveryRef.current = value;
    setRecovery(value);
    setSelection([]);
  }, []);
  const update = useCallback((value: Session | null) => {
    sessionRef.current = value;
    setSession(value);
    if (!value) setSessionOptions(undefined);
  }, []);
  const reset = useCallback(() => {
    recoveryGeneration.current++;
    discardController.current?.abort();
    discardController.current = undefined;
    operation.current = false;
    setRecovering(false);
    setMismatch(false);
    started.current = false;
    update(null);
    setSavedRecovery(undefined);
    setRecoveryError(undefined);
    setDiscardError(undefined);
    setDiscarding(false);
    setVisible(false);
    setBusy(false);
  }, [update, setSavedRecovery]);
  const writer = useRef<UploadCheckpointWriter | undefined>(undefined);
  const settling = useRef<UploadSessionMetadata | undefined>(undefined);
  const reloadRecovery = useCallback(async (expected?: UploadCheckpointWriter) => {
    try {
      const snapshot = await readUploadRecovery(owner);
      if (writer.current !== expected) return;
      revision.current = snapshot.revision;
      writer.current = snapshot.session ? createUploadCheckpointWriter(owner, snapshot.session.sessionId, storageError) : undefined;
      setSavedRecovery(snapshot.session);
    } catch { storageError(); }
  }, [owner, setSavedRecovery, storageError]);
  const clear = useCallback(async () => {
    const current = writer.current;
    writer.current = undefined;
    settling.current = undefined;
    reset();
    if (!current || unavailable.current) return;
    setLoading(true);
    const next = await current.clear(revision.current);
    if (next) revision.current = next;
    else if (!unavailable.current) await reloadRecovery();
    setLoading(false);
  }, [reset, reloadRecovery]);
  const invalidateDeleted = useCallback(async (destination: Session | UploadSessionMetadata, event: UploadDestinationDeletion) => {
    if (event.kind === 'gallery') {
      if (destination.galleryId !== event.id) return;
    } else {
      // Galleries can move between projects after the session was saved.
      try { if (await destinationDetails(destination.galleryId)) return; } catch { return; }
    }
    const current = sessionRef.current ?? recoveryRef.current ?? settling.current;
    if (current?.galleryId === destination.galleryId) void clear();
  }, [clear]);
  useEffect(() => {
    let active = true;
    let reading = true;
    const unsubscribe = subscribeToDestinationDeletion((event) => {
      if (event.owner !== owner) return;
      const destination = sessionRef.current ?? recoveryRef.current ?? settling.current;
      if (destination) void invalidateDeleted(destination, event);
      else if (reading) deleted.current.push(event);
    });
    void readUploadRecovery(owner).then(({ session: saved, revision: current }) => {
      if (!active) return;
      revision.current = current;
      if (!saved) return;
      writer.current = createUploadCheckpointWriter(owner, saved.sessionId, storageError);
      setSavedRecovery(saved);
      for (const event of deleted.current) void invalidateDeleted(saved, event);
    }).catch(() => { if (active) storageError(); })
      .finally(() => { reading = false; if (active) { deleted.current = []; setLoading(false); } });
    return () => { active = false; discardController.current?.abort(); unsubscribe(); };
  }, [owner, invalidateDeleted, setSavedRecovery, storageError]);

  const claim = useCallback(async (saved: UploadSessionMetadata) => {
    if (unavailable.current) return false;
    const sessionId = createUploadSessionId();
    const next = createUploadCheckpointWriter(owner, sessionId, storageError);
    const previous = revision.current;
    writer.current = next;
    const applied = await next.begin({ ...saved, sessionId }, previous);
    if (writer.current !== next) return false;
    if (applied) {
      revision.current = sessionId;
      return true;
    }
    if (!unavailable.current) {
      const snapshot = await readUploadRecovery(owner).catch(() => { storageError(); });
      if (!snapshot) return false;
      if (writer.current !== next) return false;
      revision.current = snapshot.revision;
      writer.current = snapshot.session ? createUploadCheckpointWriter(owner, snapshot.session.sessionId, storageError) : undefined;
      setSavedRecovery(snapshot.session);
      toast.warning(t('This upload changed in another tab. Review the current upload before continuing.'));
    }
    return false;
  }, [owner, setSavedRecovery, storageError]);
  const discardRecovery = async () => {
    if (!recovery || operation.current) return;
    operation.current = true;
    setDiscarding(true);
    setDiscardError(undefined);
    const generation = recoveryGeneration.current;
    const controller = new AbortController();
    discardController.current = controller;
    try {
      const available = await destinationDetails(recovery.galleryId);
      if (generation !== recoveryGeneration.current) return;
      if (available) {
        if (!await claim(recovery)) { if (unavailable.current) setDiscardError('Could not discard this upload. Check your connection and try again.'); return; }
        if (controller.signal.aborted) return;
        try { await photoService.discardUploadSession(recovery.galleryId, recovery.files, controller.signal); }
        catch (error) { if (!controller.signal.aborted && await destinationDetails(recovery.galleryId)) throw error; }
      }
      if (!controller.signal.aborted && generation === recoveryGeneration.current) void clear();
    } catch (error) {
      if (!controller.signal.aborted && generation === recoveryGeneration.current) setDiscardError(apiErrorFeedback(error, 'Could not discard this upload. Check your connection and try again.'));
    } finally {
      if (discardController.current === controller) {
        discardController.current = undefined;
        operation.current = false;
        setDiscarding(false);
      }
    }
  };
  const openSession = useCallback((value: Session) => {
    setSessionOptions(createSessionOptions(value, {
      owner, claim, setSavedRecovery, update, reset, clear, sessionRef, started, unavailable, revision, writer, callbacks, setLoading, setVisible, settling, reloadRecovery,
    }));
    update(value);
  }, [owner, claim, setSavedRecovery, update, reset, clear, reloadRecovery]);
  const stage = useCallback((galleryId: string, galleryName: string, existingFilenames: string[], files: File[], projectId?: string | null) => {
    const current = sessionRef.current;
    if (loading || recoveryRef.current || (current && (current.galleryId !== galleryId || busy || started.current || current.recovered))) {
      toast.warning(t('Finish or restore the current upload first.'));
      setVisible(true);
      return 0;
    }
    const selection = prepareUploadSelection(current?.files ?? [], files);
    const added = selection.files.length - (current?.files.length ?? 0);
    if (selection.duplicateCount) toast.info(t('Duplicate files skipped'));
    if (added) openSession({ galleryId, galleryName, projectId, existingFilenames: current?.existingFilenames ?? existingFilenames, files: selection.files });
    if (added) setVisible(true);
    return added;
  }, [busy, loading, openSession]);
  const onFilesChange = useCallback((files: File[]) => {
    const current = sessionRef.current;
    if (!current || !files.length) reset();
    else openSession({ ...current, files });
  }, [reset, openSession]);
  const onComplete = useCallback((result: PhotoUploadResponse) => {
    const current = sessionRef.current;
    if (current) callbacks.current.get(current.galleryId)?.complete(result);
  }, []);
  const restore = useCallback(() => setVisible(true), []);
  const subscribe = useCallback((galleryId: string, complete: (result: PhotoUploadResponse) => void, refresh?: Refresh) => {
    const entry = { complete, refresh };
    callbacks.current.set(galleryId, entry);
    return () => { if (callbacks.current.get(galleryId) === entry) callbacks.current.delete(galleryId); };
  }, []);
  const canStage = !loading && !session && !recovery;
  const context = useMemo(() => ({ galleryId: session?.galleryId ?? recovery?.galleryId, busy, visible, canStage, stage, restore, subscribe }), [session?.galleryId, recovery?.galleryId, busy, visible, canStage, stage, restore, subscribe]);
  const reselect = async (files: File[]) => {
    if (!recovery || operation.current || !files.length) return;
    operation.current = true;
    const generation = ++recoveryGeneration.current;
    setRecovering(true);
    setMismatch(false);
    setRecoveryError(undefined);
    setDiscardError(undefined);
    try {
      const details = await destinationDetails(recovery.galleryId);
      if (generation !== recoveryGeneration.current) return;
      if (!details) { toast.info(t('The upload gallery is no longer available.')); void clear(); return; }
      const { files: selected, prepared: matched } = await matchPartialSessionFiles(recovery.files, files, selection);
      if (generation !== recoveryGeneration.current) return;
      if (!matched) {
        setSelection(selected);
        setMismatch(selected.length === selection.length);
        return;
      }
      openSession({ galleryId: recovery.galleryId, galleryName: recovery.galleryName, projectId: details.project_id, existingFilenames: [], files: matched.map((file) => file.file), recovered: matched });
      setVisible(true);
    } catch (error) {
      if (generation === recoveryGeneration.current) setRecoveryError(apiErrorFeedback(error, 'Could not check the upload destination. Check your connection and try again.'));
    } finally {
      if (generation === recoveryGeneration.current) { operation.current = false; setRecovering(false); }
    }
  };
  return (
    <UploadWorkspaceContext.Provider value={context}>
      {children}
      {recovery && !session && (
        <section aria-label={t('Recover upload')} className="fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 max-w-sm rounded-2xl border border-border bg-surface p-4 text-text shadow-lg md:bottom-5 md:left-auto md:right-5 dark:bg-surface-dark">
          <p className="font-bold">{t('Recover upload')} · {recovery.galleryName}</p>
          <p className="mt-1 text-sm text-muted">{t('Select the original files or folder again to resume. Files are not stored in this browser.')}</p>
          {selection.length > 0 && <p role="status" className="mt-2 text-sm text-muted">{t('{count} of {total} files selected. Select the remaining files.', { count: selection.length, total: recovery.files.length })}</p>}
          {mismatch && <p role="alert" className="mt-2 text-sm text-danger">{t('The selected files do not match this upload. Choose the original selection.')}</p>}
          {recoveryError && <p role="alert" className="mt-2 text-sm text-danger">{localizeError(recoveryError)}</p>}
          {discardError && <p role="alert" className="mt-2 text-sm text-danger">{localizeError(discardError)}</p>}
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
      {session && sessionOptions && <UploadConfirmModal key={session.galleryId} isOpen={visible} galleryId={session.galleryId} galleryName={session.galleryName} files={session.files} existingFilenames={session.existingFilenames} onClose={sessionOptions.close} onUploadComplete={onComplete} onBusyChange={setBusy} onFilesChange={onFilesChange} onFilesAdded={session.recovered ? undefined : (files) => stage(session.galleryId, session.galleryName, session.existingFilenames, files, session.projectId)} onMinimize={() => setVisible(false)} onRestore={restore} session={sessionOptions} storageFailed={storageFailed} />}
    </UploadWorkspaceContext.Provider>
  );
}

interface SessionOptions extends UploadSessionOptions { close: () => void }

function createSessionOptions(session: Session, options: {
  owner: string;
  claim: (record: UploadSessionMetadata) => Promise<boolean>;
  setSavedRecovery: (value: UploadSessionMetadata | undefined) => void;
  update: (value: Session | null) => void;
  reset: () => void;
  clear: () => Promise<void>;
  sessionRef: { current: Session | null };
  started: { current: boolean };
  unavailable: { current: boolean };
  revision: { current: string | undefined };
  writer: { current: UploadCheckpointWriter | undefined };
  settling: { current: UploadSessionMetadata | undefined };
  reloadRecovery: (expected?: UploadCheckpointWriter) => Promise<void>;
  callbacks: { current: Map<string, { refresh?: Refresh }> };
  setLoading: (value: boolean) => void;
  setVisible: (value: boolean) => void;
}): SessionOptions {
  const { owner, claim, setSavedRecovery, update, reset, clear, sessionRef, started, unavailable, revision, writer, callbacks, setLoading, setVisible, settling, reloadRecovery } = options;
  const { galleryId, galleryName, projectId, recovered } = session;
  let refreshing = false;
  let dirty = false;
  const refresh = async () => {
    dirty = true;
    if (refreshing) return;
    refreshing = true;
    try {
      while (dirty) {
        dirty = false;
        await callbacks.current.get(galleryId)?.refresh?.();
      }
    } finally { refreshing = false; }
  };
  let pending = 0;
  let closed = false;
  let saved: UploadSessionMetadata | undefined;
  let owned: UploadCheckpointWriter | undefined;
  const finish = async () => {
    if (!closed || pending || !saved || !owned || writer.current !== owned) return;
    if (!saved.files.some((file) => !file.accepted && (file.photo_id || file.presignPending))) {
      await clear();
      return;
    }
    await owned.flush();
    if (writer.current !== owned) return;
    if (!unavailable.current) await reloadRecovery(owned);
    if (settling.current !== saved) return;
    settling.current = undefined;
    setLoading(false);
  };
  return {
    recovered,
    async initialize(files: UploadFileMetadata[]) {
      if (sessionRef.current !== session) return false;
      started.current = true;
      if (unavailable.current && !recovered) return true;
      const record = { owner, galleryId, galleryName, projectId, files, sessionId: revision.current ?? '' };
      const applied = await claim(record);
      if (sessionRef.current !== session) return false;
      if (!applied) {
        if (unavailable.current && !recovered) return true;
        started.current = false;
        update(null);
        setVisible(false);
        return false;
      }
      owned = writer.current;
      saved = { ...record, sessionId: revision.current! };
      setSavedRecovery(undefined);
      return true;
    },
    checkpoint(rows: ReadonlyMap<number, UploadFileMetadata>) {
      if (!saved || !owned || writer.current !== owned) return Promise.resolve();
      for (const [index, row] of rows) saved.files[index] = row;
      return owned.update(rows);
    },
    onStarted() { pending++; },
    onSettled() { pending--; void finish(); },
    onAccepted() { void refresh(); },
    close() {
      if (sessionRef.current !== session) return;
      if (!started.current && recovered) { update(null); setVisible(false); return; }
      if (!saved) {
        if (started.current) void clear();
        else reset();
        return;
      }
      settling.current = saved;
      reset();
      closed = true;
      setLoading(true);
      void finish();
    },
  };
}
