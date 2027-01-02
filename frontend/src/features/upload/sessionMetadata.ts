import type { UploadPreparedFile } from '../../types';
import { getUploadSourcePath, setUploadSourcePath } from './intake';
import { resizeImageForUpload } from '../../lib/imageResize';
import { newUuid } from '../../lib/uuid';

interface SourceIdentity {
  name: string;
  size: number;
  type: string;
  lastModified: number;
  sourcePath: string;
}

export interface UploadFileMetadata extends SourceIdentity {
  resizedFrom?: SourceIdentity;
  resizedDigest?: string;
  filename: string;
  client_upload_id?: string;
  photo_id?: string;
  upload_mode?: UploadPreparedFile['upload_mode'];
  upload_id?: string;
  parts_etags?: UploadPreparedFile['parts_etags'];
  transferred?: boolean;
  presignPending?: boolean;
  accepted?: boolean;
}

export interface UploadSessionMetadata {
  owner: string;
  sessionId: string;
  galleryId: string;
  projectId?: string | null;
  galleryName: string;
  files: UploadFileMetadata[];
}

export interface UploadCheckpointWriter {
  /** Claim a new incarnation against the last observed revision. */
  begin(session: UploadSessionMetadata, previousRevision: string | undefined): Promise<boolean>;
  update(changes: ReadonlyMap<number, UploadFileMetadata>): Promise<void>;
  flush(): Promise<void>;
  /** Seal checkpoints and drain first; return the new empty revision if still owned. */
  clear(): Promise<string | undefined>;
}

type SessionHeader = Omit<UploadSessionMetadata, 'files'>;
type StoredHeader = SessionHeader | { owner: string; sessionId: string; cleared: true };

export const createUploadSessionId = newUuid;

const resizedSources = new WeakMap<File, { source: SourceIdentity; digest: string }>();

function identityFor(file: File): SourceIdentity {
  return { name: file.name, size: file.size, type: file.type, lastModified: file.lastModified, sourcePath: getUploadSourcePath(file) };
}

async function digest(file: File): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function rememberResizedSource(original: File, resized: File): Promise<void> {
  if (original !== resized) resizedSources.set(resized, { source: resizedSources.get(original)?.source ?? identityFor(original), digest: await digest(resized) });
}

function checkpointsFor(item: UploadPreparedFile | UploadFileMetadata) {
  const { client_upload_id, photo_id, upload_mode, upload_id, parts_etags, transferred, accepted, presignPending } = item;
  return {
    client_upload_id, photo_id, upload_mode, upload_id, transferred, accepted, presignPending,
    parts_etags: parts_etags?.map(({ ETag, PartNumber }) => ({ ETag, PartNumber })),
  };
}

export function metadataFor(item: UploadPreparedFile): UploadFileMetadata {
  const resized = resizedSources.get(item.file);
  return {
    ...identityFor(item.file),
    resizedFrom: resized?.source,
    resizedDigest: resized?.digest,
    filename: item.filename,
    ...checkpointsFor(item),
  };
}

function identityKey(file: SourceIdentity, includePath = true): string {
  return JSON.stringify([includePath ? file.sourcePath : '', file.name, file.size, file.type, file.lastModified]);
}

export async function matchSessionFiles(metadata: UploadFileMetadata[], files: File[]): Promise<UploadPreparedFile[] | null> {
  if (files.length < metadata.length) return null;
  const selected = new Map<string, File | null>();
  for (const file of files) {
    const key = identityKey(identityFor(file));
    selected.set(key, selected.has(key) ? null : file);
  }

  const matched = new Array<File>(metadata.length);
  const used = new Set<File>();
  const missing = new Map<string, number>();
  // Reserve exact paths before considering pathless reselections of the same file identity.
  for (const [index, entry] of metadata.entries()) {
    const source = entry.resizedFrom ?? entry;
    const file = selected.get(identityKey(source));
    if (file === null || (file && used.has(file))) return null;
    if (file) {
      matched[index] = file;
      used.add(file);
    } else {
      const key = identityKey(source, false);
      if (missing.has(key)) return null;
      missing.set(key, index);
    }
  }
  if (missing.size) {
    for (const file of files) {
      if (used.has(file)) continue;
      const identity = identityFor(file);
      const index = missing.get(identityKey(identity, false));
      if (index === undefined) continue;
      const source = metadata[index].resizedFrom ?? metadata[index];
      if (source.sourcePath && identity.sourcePath) continue;
      if (matched[index]) return null;
      matched[index] = file;
    }
    for (const index of missing.values()) if (!matched[index]) return null;
  }

  const prepared: UploadPreparedFile[] = [];
  for (const [index, entry] of metadata.entries()) {
    let file = matched[index];
    if (entry.resizedFrom) {
      file = await resizeImageForUpload(file);
      if (!entry.resizedDigest || identityKey(identityFor(file), false) !== identityKey(entry, false) || await digest(file) !== entry.resizedDigest) return null;
      resizedSources.set(file, { source: entry.resizedFrom, digest: entry.resizedDigest });
    }
    prepared.push({ file, filename: entry.filename, ...checkpointsFor(entry) });
  }
  for (const [index, entry] of metadata.entries()) setUploadSourcePath(prepared[index].file, entry.sourcePath);
  return prepared;
}

const databaseName = 'viewport-upload-sessions';
let opening: Promise<IDBDatabase> | undefined;

function ownerRows(owner: string): IDBKeyRange {
  return IDBKeyRange.bound([owner, 0], [owner, Number.MAX_SAFE_INTEGER]);
}

async function database(): Promise<IDBDatabase> {
  // A second open queued behind a blocked upgrade does not receive its own `blocked` event.
  if (opening) return opening;
  const request = indexedDB.open(databaseName, 3);
  opening = new Promise((resolve, reject) => {
    let unavailable = false;
    // Opens from another tab can also queue behind a blocked request without an event.
    const deadline = setTimeout(() => {
      unavailable = true;
      reject(new Error('Upload recovery storage did not open in time'));
    }, 1000);
    request.onblocked = () => {
      unavailable = true;
      clearTimeout(deadline);
      reject(new Error('Upload recovery storage is blocked by another tab'));
    };
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      const sessions = oldVersion ? request.transaction!.objectStore('sessions') : db.createObjectStore('sessions', { keyPath: 'owner' });
      const rows = oldVersion < 2 ? db.createObjectStore('files', { keyPath: ['owner', 'index'] }) : request.transaction!.objectStore('files');
      if (!oldVersion) return;
      const headers = sessions.openCursor();
      headers.onsuccess = () => {
        const cursor = headers.result;
        if (!cursor) return;
        const { files, ...header } = cursor.value as Omit<SessionHeader, 'sessionId'> & { files?: UploadFileMetadata[] };
        cursor.update({ ...header, sessionId: createUploadSessionId() });
        files?.forEach((metadata, index) => rows.put({ owner: header.owner, index, metadata }));
        cursor.continue();
      };
    };
    request.onsuccess = () => {
      clearTimeout(deadline);
      opening = undefined;
      const db = request.result;
      db.onversionchange = () => db.close();
      // An unavailable open can still finish later. Never hand over that connection.
      if (unavailable) db.close();
      else resolve(db);
    };
    request.onerror = () => {
      clearTimeout(deadline);
      opening = undefined;
      reject(request.error);
    };
  });
  return opening;
}

export async function readUploadRecovery(owner: string): Promise<{
  session: UploadSessionMetadata | undefined;
  revision: string | undefined;
}> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'files']);
      const header = tx.objectStore('sessions').get(owner);
      const rows = tx.objectStore('files').getAll(ownerRows(owner));
      tx.oncomplete = () => {
        const stored = header.result as StoredHeader | undefined;
        const session = stored && !('cleared' in stored)
          ? { ...stored, files: rows.result.map((row) => row.metadata) }
          : undefined;
        resolve({ session, revision: stored?.sessionId });
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function mutateOwnedSession(
  owner: string,
  expectedSessionId: string | undefined,
  mutate: (sessions: IDBObjectStore, rows: IDBObjectStore) => void,
): Promise<boolean> {
  const db = await database();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(['sessions', 'files'], 'readwrite');
      const sessions = tx.objectStore('sessions');
      const rows = tx.objectStore('files');
      const header = sessions.get(owner);
      let applied = false;
      header.onsuccess = () => {
        if ((header.result as StoredHeader | undefined)?.sessionId !== expectedSessionId) return;
        mutate(sessions, rows);
        applied = true;
      };
      tx.oncomplete = () => resolve(applied);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

/** One session incarnation per writer. An old tab cannot mutate a newer incarnation. */
export function createUploadCheckpointWriter(owner: string, sessionId: string, onError: () => void): UploadCheckpointWriter {
  let pending = new Map<number, UploadFileMetadata>();
  let tail: Promise<void> = Promise.resolve();
  let draining = false;
  let beginning: Promise<boolean> | undefined;
  let sealed = false;
  let failed = false;
  let clearing: Promise<string | undefined> | undefined;

  const enqueue = (write: () => Promise<void>) => {
    tail = tail.then(() => failed ? undefined : write()).catch(() => {
      failed = true;
      pending.clear();
      onError();
    });
    return tail;
  };

  return {
    /** Claim ownership only if the owner still points at the session the caller observed. */
    begin(session: UploadSessionMetadata, previousSessionId: string | undefined) {
      if (beginning) return beginning;
      if (sealed) return Promise.resolve(false);
      const { files, galleryId, projectId, galleryName } = session;
      let applied = false;
      beginning = enqueue(async () => {
        applied = await mutateOwnedSession(owner, previousSessionId, (sessions, rows) => {
          rows.delete(ownerRows(owner));
          sessions.put({ owner, sessionId, galleryId, projectId, galleryName } satisfies SessionHeader);
          files.forEach((metadata, index) => rows.put({ owner, index, metadata }));
        });
      }).then(() => applied);
      return beginning;
    },
    update(changes: ReadonlyMap<number, UploadFileMetadata>) {
      if (sealed || failed) return tail;
      for (const [index, row] of changes) pending.set(index, row);
      if (!draining && pending.size) {
        draining = true;
        enqueue(async () => {
          try {
            while (pending.size) {
              const batch = pending;
              pending = new Map();
              await mutateOwnedSession(owner, sessionId, (_, rows) => {
                for (const [index, metadata] of batch) rows.put({ owner, index, metadata });
              });
            }
          } finally {
            draining = false;
          }
        });
      }
      return tail;
    },
    flush: () => tail,
    /** Drain already-queued writes before clearing; reject late checkpoints immediately. */
    clear() {
      if (clearing) return clearing;
      sealed = true;
      let revision: string | undefined;
      clearing = enqueue(async () => {
        const nextRevision = createUploadSessionId();
        const applied = await mutateOwnedSession(owner, sessionId, (sessions, rows) => {
          rows.delete(ownerRows(owner));
          // Retain a generation even without an active session: absence must not match a stale claim.
          sessions.put({ owner, sessionId: nextRevision, cleared: true } satisfies StoredHeader);
        });
        if (applied) revision = nextRevision;
      }).then(() => revision);
      return clearing;
    },
  };
}
