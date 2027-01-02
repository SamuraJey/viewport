import { isDemoModeEnabled } from '../../lib/demoMode';
import type { AppearanceTemplate } from '../../types/appearance';
import type {
  Gallery,
  GalleryPhoto,
  Project,
  SelectionConfig,
  SelectionSession,
  ShareLink,
  User,
} from '../../types';
import { makeDemoId } from './ids';

export interface DemoSelectionState {
  selectionConfigs?: Record<string, SelectionConfig>;
  selectionSessions?: Record<string, SelectionSession[]>;
}

export interface DemoGalleryState extends DemoSelectionState {
  gallery: Gallery;
  photos: (GalleryPhoto & {
    rotation_original?: Pick<GalleryPhoto, 'url' | 'thumbnail_url' | 'width' | 'height'>;
    client_upload_id?: string;
  })[];
  shareLinks: ShareLink[];
}

export interface DemoProjectState extends DemoSelectionState {
  project: Project;
  shareLinks: ShareLink[];
}

export type DemoSelectionOwnerLookup =
  { kind: 'gallery'; state: DemoGalleryState } | { kind: 'project'; state: DemoProjectState };

export interface DemoPersistedState {
  appearanceTemplates?: AppearanceTemplate[];
  galleries: DemoGalleryState[];
  projects?: DemoProjectState[];
  user: User;
}

export const DEMO_STATE_STORAGE_KEY = 'viewport-demo-state-v1';
const DEMO_ACTIVE_SELECTION_SESSION_STORAGE_KEY = 'viewport-demo-selection-active-sessions-v1';
const RESET_GENERATION_KEY = 'viewport-demo-reset-generation';

const readGeneration = () => {
  try {
    return window.localStorage.getItem(RESET_GENERATION_KEY);
  } catch {
    return undefined;
  }
};

const readActiveSelectionTokens = (): Record<string, string> => {
  if (typeof window === 'undefined') return {};
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(DEMO_ACTIVE_SELECTION_SESSION_STORAGE_KEY) ?? 'null',
    ) as Record<string, string> | null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

/**
 * Owns the two demo persistence formats. Domain code receives plain snapshots
 * and a single save point; it never touches localStorage itself.
 */
export class DemoSession {
  private reset = false;
  private readonly generation = readGeneration();

  private write(key: string, value: unknown): boolean {
    if (this.reset || this.generation === undefined) return false;
    try {
      const serialized = JSON.stringify(value);
      // Another tab can reset and reopen the demo while an upload is in flight.
      if (readGeneration() !== this.generation) return false;
      window.localStorage.setItem(key, serialized);
      return true;
    } catch {
      return false;
    }
  }

  clear(): void {
    window.localStorage.setItem(RESET_GENERATION_KEY, makeDemoId());
    window.localStorage.removeItem(DEMO_STATE_STORAGE_KEY);
    window.localStorage.removeItem(DEMO_ACTIVE_SELECTION_SESSION_STORAGE_KEY);
    this.reset = true;
  }

  load(
    restoreMediaUrls: (photos: DemoGalleryState['photos']) => DemoGalleryState['photos'],
  ): DemoPersistedState | null {
    if (!isDemoModeEnabled() || typeof window === 'undefined') return null;

    try {
      const raw = window.localStorage.getItem(DEMO_STATE_STORAGE_KEY);
      if (!raw) return null;

      const parsed = JSON.parse(raw) as DemoPersistedState;
      if (!parsed || !Array.isArray(parsed.galleries) || !parsed.user?.id) {
        return null;
      }

      return {
        ...parsed,
        galleries: parsed.galleries.map((state) => ({
          ...state,
          photos: restoreMediaUrls(state.photos),
        })),
      };
    } catch {
      return null;
    }
  }

  save(state: DemoPersistedState): boolean {
    return isDemoModeEnabled() && this.write(DEMO_STATE_STORAGE_KEY, state);
  }

  getActiveSelectionToken(shareId: string): string | undefined {
    return readActiveSelectionTokens()[shareId];
  }

  setActiveSelectionToken(shareId: string, resumeToken?: string | null): void {
    if (this.reset || typeof window === 'undefined') return;
    const current = readActiveSelectionTokens();
    if (resumeToken && resumeToken.trim().length > 0) {
      current[shareId] = resumeToken.trim();
    } else {
      delete current[shareId];
    }
    this.write(DEMO_ACTIVE_SELECTION_SESSION_STORAGE_KEY, current);
  }
}