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
  /** Drain checkpoints and return the last committed revision known to this writer. */
  flush(): Promise<string | undefined>;
  /** Seal checkpoints and drain first; return the new empty revision if still owned. */
  clear(observedRevision?: string): Promise<string | undefined>;
}

type SessionHeader = Omit<UploadSessionMetadata, 'files'>;
type StoredHeader = (SessionHeader | { owner: string; sessionId: string; cleared: true }) & { revision: string };

export const createUploadSessionId = newUuid;

const resizedSources = new WeakMap<File, { source: SourceIdentity; digest: string }>();
const verifiedDerivatives = new WeakMap<File, { file: File; digest: string }>();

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

export async function matchPartialSessionFiles(
  metadata: readonly UploadFileMetadata[],
  incoming: readonly File[],
  retained: readonly File[] = [],
): Promise<{ files: File[]; prepared: UploadPreparedFile[] | null }> {
  const selected = new Map<string, { file: File | null; identity: SourceIdentity; retained?: true }>();
  for (const file of incoming) {
    const identity = identityFor(file);
    const key = identityKey(identity);
    selected.set(key, { file: selected.has(key) ? null : file, identity });
  }
  // A re-picked copy cannot make a previously verified selection ambiguous.
  for (const file of retained) {
    const identity = identityFor(file);
    selected.set(identityKey(identity), { file, identity, retained: true });
  }

  const sources = metadata.map((entry) => entry.resizedFrom ?? entry);
  const exactCounts = new Map<string, number>();
  for (const source of sources) {
    const key = identityKey(source);
    exactCounts.set(key, (exactCounts.get(key) ?? 0) + 1);
  }

  const matches = new Array<File | undefined>(metadata.length);
  const missingPathless = new Map<string, number | null>();
  const missingWithPath = new Map<string, number | null>();
  for (const [index, source] of sources.entries()) {
    const key = identityKey(source);
    const candidate = selected.get(key);
    const uniqueSource = exactCounts.get(key) === 1;
    if (uniqueSource && candidate?.file) matches[index] = candidate.file;
    else {
      const missing = source.sourcePath ? missingWithPath : missingPathless;
      const withoutPath = identityKey(source, false);
      missing.set(withoutPath, uniqueSource && !candidate && !missing.has(withoutPath) ? index : null);
    }
  }
  if (missingPathless.size || missingWithPath.size) {
    const fallback = new Map<number, File | null>();
    const verifiedFallback = new Map<number, File | null>();
    for (const [key, { file, identity, retained }] of selected) {
      if (exactCounts.has(key)) continue;
      // Each fallback pairs a file with a path and a file without one, never two different paths.
      const missing = identity.sourcePath ? missingPathless : missingWithPath;
      const index = missing.get(identityKey(identity, false));
      if (index == null) continue;
      const candidates = retained ? verifiedFallback : fallback;
      candidates.set(index, candidates.has(index) ? null : file);
    }
    for (const [index, file] of fallback) if (file && !verifiedFallback.has(index)) matches[index] = file;
    for (const [index, file] of verifiedFallback) if (file) matches[index] = file;
  }

  const files: File[] = [];
  const prepared: UploadPreparedFile[] = [];
  for (const [index, entry] of metadata.entries()) {
    const selected = matches[index];
    if (!selected) continue;
    let file = selected;
    if (entry.resizedFrom) {
      if (!entry.resizedDigest) continue;
      const expected = identityKey(entry, false);
      const verified = verifiedDerivatives.get(selected);
      if (verified?.digest === entry.resizedDigest && identityKey(identityFor(verified.file), false) === expected) {
        file = verified.file;
      } else {
        try {
          file = await resizeImageForUpload(selected);
          if (identityKey(identityFor(file), false) !== expected || await digest(file) !== entry.resizedDigest) continue;
        } catch {
          // An unreadable selection must not discard other files that verified successfully.
          continue;
        }
        verifiedDerivatives.set(selected, { file, digest: entry.resizedDigest });
      }
      resizedSources.set(file, { source: entry.resizedFrom, digest: entry.resizedDigest });
    }
    files.push(selected);
    prepared.push({ file, filename: entry.filename, ...checkpointsFor(entry) });
  }
  if (prepared.length !== metadata.length) return { files, prepared: null };
  for (const [index, item] of prepared.entries()) setUploadSourcePath(item.file, metadata[index].sourcePath);
  return { files, prepared };
}

const databaseName = 'viewport-upload-sessions';
let opening: Promise<IDBDatabase> | undefined;

function ownerRows(owner: string): IDBKeyRange {
  return IDBKeyRange.bound([owner, 0], [owner, Number.MAX_SAFE_INTEGER]);
}

async function database(): Promise<IDBDatabase> {
  // A second open queued behind a blocked upgrade does not receive its own `blocked` event.
  if (opening) return opening;
  const request = indexedDB.open(databaseName, 4);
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
        const { files, ...header } = cursor.value as Omit<StoredHeader, 'revision' | 'sessionId'> & {
          sessionId?: string;
          files?: UploadFileMetadata[];
        };
        cursor.update({ ...header, sessionId: header.sessionId ?? createUploadSessionId(), revision: createUploadSessionId() });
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
        if (!stored || 'cleared' in stored) {
          resolve({ session: undefined, revision: stored?.revision });
          return;
        }
        const { revision, ...session } = stored;
        resolve({ session: { ...session, files: rows.result.map((row) => row.metadata) }, revision });
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function mutateOwnedSession(
  owner: string,
  expectedRevision: string | undefined,
  mutate: (sessions: IDBObjectStore, rows: IDBObjectStore, stored: StoredHeader | undefined) => boolean,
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
        const stored = header.result as StoredHeader | undefined;
        if (stored?.revision === expectedRevision) applied = mutate(sessions, rows, stored);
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
  let ownRevision: string | undefined;
  let clearing: Promise<string | undefined> | undefined;

  const enqueue = (write: () => Promise<void>) => {
    tail = tail.then(() => failed ? undefined : write()).catch(() => {
      failed = true;
      ownRevision = undefined;
      pending.clear();
      onError();
    });
    return tail;
  };

  return {
    /** Claim ownership only if the owner still points at the session the caller observed. */
    begin(session: UploadSessionMetadata, previousRevision: string | undefined) {
      if (beginning) return beginning;
      if (sealed) return Promise.resolve(false);
      const { files, galleryId, projectId, galleryName } = session;
      let applied = false;
      beginning = enqueue(async () => {
        applied = await mutateOwnedSession(owner, previousRevision, (sessions, rows) => {
          rows.delete(ownerRows(owner));
          sessions.put({ owner, sessionId, revision: sessionId, galleryId, projectId, galleryName } satisfies StoredHeader);
          files.forEach((metadata, index) => rows.put({ owner, index, metadata }));
          return true;
        });
        if (applied) ownRevision = sessionId;
      }).then(() => applied);
      return beginning;
    },
    update(changes: ReadonlyMap<number, UploadFileMetadata>) {
      if (sealed || failed || !beginning) return tail;
      for (const [index, row] of changes) pending.set(index, row);
      if (!draining && pending.size) {
        draining = true;
        enqueue(async () => {
          try {
            while (ownRevision && pending.size) {
              const batch = pending;
              pending = new Map();
              const nextRevision = createUploadSessionId();
              const applied = await mutateOwnedSession(owner, ownRevision, (sessions, rows, stored) => {
                if (!stored || 'cleared' in stored || stored.sessionId !== sessionId) return false;
                for (const [index, metadata] of batch) rows.put({ owner, index, metadata });
                sessions.put({ ...stored, revision: nextRevision });
                return true;
              });
              ownRevision = applied ? nextRevision : undefined;
            }
            if (!ownRevision) pending.clear();
          } finally {
            draining = false;
          }
        });
      }
      return tail;
    },
    flush: () => tail.then(() => ownRevision),
    /** Drain already-queued writes before clearing; reject late checkpoints immediately. */
    clear(observedRevision?: string) {
      if (clearing) return clearing;
      sealed = true;
      let revision: string | undefined;
      clearing = enqueue(async () => {
        const expectedRevision = beginning ? ownRevision : observedRevision;
        if (!expectedRevision) return;
        const nextRevision = createUploadSessionId();
        const applied = await mutateOwnedSession(owner, expectedRevision, (sessions, rows, stored) => {
          if (!stored || 'cleared' in stored || stored.sessionId !== sessionId) return false;
          rows.delete(ownerRows(owner));
          // Retain a revision even without an active session: absence must not match a stale claim.
          sessions.put({ owner, sessionId, revision: nextRevision, cleared: true } satisfies StoredHeader);
          return true;
        });
        ownRevision = undefined;
        if (applied) revision = nextRevision;
      }).then(() => revision);
      return clearing;
    },
  };
}
