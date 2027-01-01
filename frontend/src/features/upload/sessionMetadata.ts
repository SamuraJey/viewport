import type { UploadPreparedFile } from '../../types';
import { getUploadSourcePath, transferUploadSourcePath } from './intake';
import { resizeImageForUpload } from '../../lib/imageResize';
import { isVideoUploadFile } from '../../constants/upload';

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
  transferred?: boolean;
  accepted?: boolean;
}

export interface UploadSessionMetadata {
  owner: string;
  galleryId: string;
  projectId?: string | null;
  galleryName: string;
  files: UploadFileMetadata[];
}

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

export function metadataFor(item: UploadPreparedFile): UploadFileMetadata {
  const resumable = !isVideoUploadFile(item.file) || item.accepted;
  return {
    ...identityFor(item.file),
    resizedFrom: resizedSources.get(item.file)?.source,
    resizedDigest: resizedSources.get(item.file)?.digest,
    filename: item.filename, client_upload_id: resumable ? item.client_upload_id : undefined,
    photo_id: resumable ? item.photo_id : undefined, transferred: resumable ? item.transferred : undefined, accepted: item.accepted,
  };
}

export async function matchSessionFiles(metadata: UploadFileMetadata[], files: File[]): Promise<UploadPreparedFile[] | null> {
  const key = (file: SourceIdentity) =>
    JSON.stringify([file.sourcePath, file.name, file.size, file.type, file.lastModified]);
  const selected = new Map<string, File | null>();
  for (const file of files) {
    const identity = key(identityFor(file));
    selected.set(identity, selected.has(identity) ? null : file);
  }
  const matched: UploadPreparedFile[] = [];
  const identities = new Set<string>();
  for (const entry of metadata) {
    const identity = key(entry.resizedFrom ?? entry);
    let file = selected.get(identity);
    if (!file || identities.has(identity)) return null;
    identities.add(identity);
    if (entry.resizedFrom) {
      const original = file;
      file = await resizeImageForUpload(original);
      transferUploadSourcePath(original, file);
      if (key(identityFor(file)) !== key(entry) || await digest(file) !== entry.resizedDigest) return null;
      resizedSources.set(file, { source: entry.resizedFrom, digest: entry.resizedDigest });
    }
    matched.push({ file, filename: entry.filename, client_upload_id: entry.client_upload_id,
      photo_id: entry.photo_id, transferred: entry.transferred, accepted: entry.accepted });
  }
  return matched;
}

async function database(): Promise<IDBDatabase> {
  const request = indexedDB.open('viewport-upload-sessions', 2);
  return new Promise((resolve, reject) => {
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('sessions')) request.result.createObjectStore('sessions', { keyPath: 'owner' });
      request.result.createObjectStore('files', { keyPath: ['owner', 'index'] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readUploadSession(owner: string): Promise<UploadSessionMetadata | undefined> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'files']);
      const request = tx.objectStore('sessions').get(owner);
      const rows = tx.objectStore('files').getAll(ownerRows(owner));
      tx.oncomplete = () => {
        const header = request.result as UploadSessionMetadata | undefined;
        resolve(header && { ...header, files: header.files ?? rows.result.map((row) => row.metadata) });
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

function ownerRows(owner: string): IDBKeyRange {
  return IDBKeyRange.bound([owner, 0], [owner, Number.MAX_SAFE_INTEGER]);
}

export async function writeUploadSession(owner: string, session: UploadSessionMetadata | null): Promise<void> {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['sessions', 'files'], 'readwrite');
      const store = tx.objectStore('sessions');
      const rows = tx.objectStore('files');
      rows.delete(ownerRows(owner));
      if (session) {
        const { files, ...header } = session;
        store.put(header);
        files.forEach((metadata, index) => rows.put({ owner, index, metadata }));
      } else store.delete(owner);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function writeUploadRows(owner: string, changes: ReadonlyMap<number, UploadFileMetadata>): Promise<void> {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      const rows = tx.objectStore('files');
      for (const [index, metadata] of changes) rows.put({ owner, index, metadata });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

/** One write in flight; newer checkpoints replace pending rows, never queue snapshots. */
export function createUploadCheckpointWriter(owner: string, onError: () => void) {
  let pending = new Map<number, UploadFileMetadata>();
  let inFlight: Promise<void> = Promise.resolve();
  let draining = false;
  const drain = () => {
    if (draining) return inFlight;
    draining = true;
    inFlight = inFlight.then(async () => {
      while (pending.size) {
        const batch = pending;
        pending = new Map();
        try { await writeUploadRows(owner, batch); } catch { onError(); }
      }
      draining = false;
    });
    return inFlight;
  };
  return {
    replace(session: UploadSessionMetadata | null) {
      pending.clear();
      inFlight = inFlight.then(() => writeUploadSession(owner, session)).catch(onError);
      return inFlight;
    },
    update(changes: ReadonlyMap<number, UploadFileMetadata>) {
      for (const [index, row] of changes) pending.set(index, row);
      return pending.size ? drain() : inFlight;
    },
  };
}
