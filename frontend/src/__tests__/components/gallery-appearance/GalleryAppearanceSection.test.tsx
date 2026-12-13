import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GalleryAppearanceSection } from '../../../components/gallery-appearance/GalleryAppearanceSection';
import { useModal } from '../../../hooks/useModal';
import { appearanceService } from '../../../services/appearanceService';
import type { GalleryDetail } from '../../../types';

vi.mock('../../../services/appearanceService', () => ({
  appearanceService: {
    getPreview: vi.fn().mockResolvedValue({
      title: 'Gallery', date: '01.01.2026', photographer: 'Photographer',
      cover: null, automatic_cover: null, galleries: [], active_gallery_id: null,
      photos: [], total_photos: 0,
    }),
    listTemplates: vi.fn().mockResolvedValue([]),
  },
}));

const gallery: GalleryDetail = {
  id: 'gallery-1',
  owner_id: 'user-1',
  project_id: 'project-1',
  name: 'Gallery',
  created_at: '2026-01-01T00:00:00Z',
  shooting_date: '2026-01-01',
  public_sort_by: 'original_filename',
  public_sort_order: 'asc',
  photo_count: 0,
  total_size_bytes: 0,
  has_active_share_links: false,
  cover_photo_id: null,
  cover_focal_x: 50,
  cover_focal_y: 50,
  cover_display_option: 'minimalist',
  public_photo_spacing: 'large',
  public_color_scheme: 'light',
  title_font: 'pt_serif',
  title_position: 'bottom_left',
  photos: [],
  total_photos: 0,
};

const onSaveAppearance = vi.fn();
const onLoadCoverPhotos = vi.fn();

function GalleryPanel() {
  const editor = useModal<HTMLElement>();
  return (
    <GalleryAppearanceSection
      gallery={gallery}
      editor={editor}
      onLoadCoverPhotos={onLoadCoverPhotos}
      onSaveAppearance={onSaveAppearance}
    />
  );
}

describe('GalleryAppearanceSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the saved direct-link design without loading the studio or picker', () => {
    render(<GalleryPanel />);
    expect(screen.getByRole('heading', { name: 'Editorial' })).toBeInTheDocument();
    expect(screen.getByText(/PT Serif · bottom left · light theme · large spacing/)).toBeVisible();
    expect(screen.getByText(/direct gallery links only/i)).toBeVisible();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(appearanceService.getPreview).not.toHaveBeenCalled();
    expect(onLoadCoverPhotos).not.toHaveBeenCalled();
  });

  it('drops an unpublished preset on close and reopens the saved design for an empty gallery', async () => {
    const user = userEvent.setup();
    render(<GalleryPanel />);
    const open = screen.getByRole('button', { name: 'Open editor' });
    await user.click(open);
    await user.click(await screen.findByRole('button', { name: 'Classic' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Apply to all galleries' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(open).toHaveFocus());
    await user.click(open);
    expect(await screen.findByRole('button', { name: 'Editorial' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(onSaveAppearance).not.toHaveBeenCalled();
    expect(onLoadCoverPhotos).not.toHaveBeenCalled();
  });
});
