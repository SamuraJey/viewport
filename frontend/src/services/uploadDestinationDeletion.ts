import { isDemoModeEnabled } from '../lib/demoMode';
import { useAuthStore } from '../stores/authStore';

export type UploadDestinationDeletion = { owner: string; kind: 'gallery' | 'project'; id: string };
const listeners = new Set<(event: UploadDestinationDeletion) => void>();

export function uploadOwnerKey(ownerId = useAuthStore.getState().user?.id ?? ''): string {
  return `${isDemoModeEnabled() ? 'demo' : 'owner'}:${ownerId}`;
}

export function subscribeToDestinationDeletion(listener: (event: UploadDestinationDeletion) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishDestinationDeletion(event: UploadDestinationDeletion): void {
  for (const listener of listeners) listener(event);
}
