import type { ReactNode } from 'react';
import type { CoverDisplayOption } from '../../types/gallery';
import type { GalleryPhoto } from '../../types/photo';
import type { AppearanceDraft, AppearanceScope } from '../../types/appearance';
import { t } from '../../i18n';

export const COVER_PICKER_PAGE_SIZE = 100;

export interface AppearanceEditorProps {
  scope: AppearanceScope;
  id: string;
  name: string;
  initialDraft: AppearanceDraft;
  galleryIds?: string[];
  onClose: () => void;
  onLoadCoverPhotos: (opts: { limit: number; offset: number }) => Promise<{
    photos: GalleryPhoto[];
    total: number;
  }>;
  onSaveAppearance: (payload: Partial<AppearanceDraft>) => Promise<AppearanceDraft>;
}

export const DISPLAY_OPTION_CONFIG: {
  value: CoverDisplayOption;
  label: string;
  renderMock: () => ReactNode;
}[] = [
  {
    value: 'centered_title',
    get label() { return t('Centered title'); },
    renderMock: () => (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1">
        <div className="h-1 w-3/5 rounded-full bg-white/80" />
        <div className="h-0.5 w-2/5 rounded-full bg-white/50" />
        <div className="h-0.5 w-1/3 rounded-full bg-white/40" />
      </div>
    ),
  },
  {
    value: 'text_block',
    get label() { return t('Cover with text block'); },
    renderMock: () => (
      <div className="flex h-full w-full flex-col justify-end p-1.5">
        <div className="rounded-md bg-white/60 p-1 backdrop-blur-sm">
          <div className="h-1 w-3/4 rounded-full bg-white/90" />
          <div className="mt-0.5 h-0.5 w-1/2 rounded-full bg-white/70" />
        </div>
      </div>
    ),
  },
  {
    value: 'minimalist',
    get label() { return t('Minimalist cover'); },
    renderMock: () => (
      <div className="flex h-full w-full flex-col justify-end p-1.5">
        <div className="h-1 w-2/3 rounded-full bg-white/90" />
        <div className="mt-0.5 flex gap-1">
          <div className="h-0.5 w-8 rounded-full bg-white/50" />
          <div className="h-0.5 w-6 rounded-full bg-white/30" />
        </div>
      </div>
    ),
  },
];
