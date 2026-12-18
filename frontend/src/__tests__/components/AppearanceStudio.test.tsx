import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppearanceEditor } from '../../components/appearance/AppearanceEditor';
import type { AppearanceEditorProps } from '../../components/appearance/constants';
import { appearanceService } from '../../services/appearanceService';
import type { AppearanceDraft, AppearancePreview } from '../../types/appearance';
import { ApiError } from '../../lib/errorHandling';

vi.mock('../../services/appearanceService', () => ({
  appearanceService: {
    getPreview: vi.fn(),
    listTemplates: vi.fn(),
    createTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    applyToGalleries: vi.fn(),
  },
}));

const initialDraft: AppearanceDraft = {
  cover_photo_id: 'one',
  cover_focal_x: 20,
  cover_focal_y: 80,
  cover_display_option: 'centered_title',
  title_font: 'pt_sans',
  title_position: 'auto',
  public_color_scheme: 'light',
  public_photo_spacing: 'medium',
};
const photo = { photo_id: 'one', full_url: '/one.jpg', thumbnail_url: '/one-thumb.jpg' };
const preview: AppearancePreview = {
  title: 'First',
  date: '',
  photographer: '',
  cover: photo,
  automatic_cover: { photo_id: 'auto', full_url: '/auto.jpg', thumbnail_url: '/auto-thumb.jpg' },
  galleries: [],
  active_gallery_id: null,
  total_photos: 1,
  photos: [photo],
};
const props = (): AppearanceEditorProps => ({
  scope: 'gallery',
  id: 'first',
  name: 'First',
  initialDraft,
  onClose: vi.fn(),
  onSaveAppearance: vi.fn(async (patch) => ({ ...initialDraft, ...patch })),
  onLoadCoverPhotos: vi.fn().mockResolvedValue({
    photos: [
      {
        id: 'two',
        url: '/two.jpg',
        thumbnail_url: '/two-thumb.jpg',
        filename: 'two.jpg',
        status: 'successful',
        media_type: 'image',
      },
    ],
    total: 1,
  }),
});
const button = (name: string) => screen.getByRole('button', { name });
const frame = () => screen.getByTitle('Gallery preview') as HTMLIFrameElement;
const title = () => frame().contentDocument?.querySelector('h1');

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 1024px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.mocked(appearanceService.getPreview).mockResolvedValue(preview);
  vi.mocked(appearanceService.listTemplates).mockResolvedValue([]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('preserves the same document on device change and publishes only the diff once', async () => {
  const input = props();
  const pending = Promise.withResolvers<AppearanceDraft>();
  vi.mocked(input.onSaveAppearance).mockReturnValueOnce(pending.promise);
  const user = userEvent.setup();
  render(<AppearanceEditor {...input} />);
  await waitFor(() => expect(title()?.textContent).toBe('First'));
  const doc = frame().contentDocument;
  await user.click(button('Editorial'));
  await user.click(button('Mobile'));
  await user.click(button('100%'));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  expect(frame().contentDocument).toBe(doc);
  expect(frame()).toHaveAttribute('width', '390');
  expect(title()).toHaveAttribute('data-title-font', 'pt_serif');
  expect(appearanceService.getPreview).toHaveBeenCalledTimes(1);
  expect(input.onSaveAppearance).not.toHaveBeenCalled();
  await user.click(button('Save'));
  expect(button('Save')).toBeDisabled();
  expect(button('Close')).toBeDisabled();
  expect(input.onSaveAppearance).toHaveBeenCalledExactlyOnceWith({
    cover_display_option: 'minimalist',
    title_font: 'pt_serif',
    title_position: 'bottom_left',
    public_photo_spacing: 'large',
  });
  await act(async () =>
    pending.resolve({ ...initialDraft, ...vi.mocked(input.onSaveAppearance).mock.calls[0][0] }),
  );
  expect(button('Save')).toBeDisabled();
  expect(button('Discard')).toBeDisabled();
  expect(input.onClose).not.toHaveBeenCalled();
});

it('keeps the draft after failure, retries, discards to the saved version and confirms dirty close', async () => {
  const input = props();
  vi.mocked(input.onSaveAppearance).mockRejectedValueOnce(new Error('offline'));
  const user = userEvent.setup();
  render(<AppearanceEditor {...input} />);
  await user.click(await screen.findByRole('button', { name: 'Cinema' }));
  expect(fireEvent(window, new Event('beforeunload', { cancelable: true }))).toBe(false);
  await user.click(button('Save'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
  expect(button('Cinema')).toHaveAttribute('aria-pressed', 'true');
  await user.click(button('Retry'));
  expect(input.onSaveAppearance).toHaveBeenCalledTimes(2);
  await user.click(button('Classic'));
  await user.click(button('Discard'));
  expect(button('Cinema')).toHaveAttribute('aria-pressed', 'true');
  expect(fireEvent(window, new Event('beforeunload', { cancelable: true }))).toBe(true);
  await user.click(button('Minimal'));
  await user.click(button('Close'));
  await user.click(button('Keep editing'));
  expect(input.onClose).not.toHaveBeenCalled();
  await user.click(button('Close'));
  await user.click(button('Discard changes'));
  expect(input.onClose).toHaveBeenCalledOnce();
});

it('compares without publishing, restores a discarded draft and drops redo on a new edit', async () => {
  const input = props();
  const user = userEvent.setup();
  render(<AppearanceEditor {...input} />);
  await waitFor(() => expect(title()?.textContent).toBe('First'));
  await user.click(button('Editorial'));
  await user.click(button('Compare with saved'));
  expect(title()).toHaveAttribute('data-title-font', 'pt_sans');
  expect(button('Save')).toBeDisabled();
  await user.click(button('Compare with saved'));
  expect(title()).toHaveAttribute('data-title-font', 'pt_serif');
  await user.click(button('Discard'));
  await user.click(button('Undo'));
  expect(title()).toHaveAttribute('data-title-font', 'pt_serif');
  await user.click(button('Redo'));
  expect(button('Save')).toBeDisabled();
  await user.click(button('Undo'));
  await user.click(screen.getByRole('tab', { name: 'Type' }));
  await user.click(button('Top right'));
  expect(button('Redo')).toBeDisabled();
  expect(input.onSaveAppearance).not.toHaveBeenCalled();
  await user.click(button('Save'));
  expect(input.onSaveAppearance).toHaveBeenCalledWith(
    expect.objectContaining({ title_position: 'top_right' }),
  );
  expect(button('Undo')).toBeDisabled();
});

it('recognizes the original cover as Default and restores it after Classic', async () => {
  const user = userEvent.setup();
  render(<AppearanceEditor {...props()} />);
  await waitFor(() => expect(title()?.textContent).toBe('First'));
  expect(button('Default')).toHaveAttribute('aria-pressed', 'true');
  await user.click(button('Classic'));
  expect(title()?.closest('[data-title-position]')).toHaveAttribute(
    'data-title-position',
    'middle_center',
  );
  await user.click(button('Default'));
  expect(title()?.closest('[data-title-position]')).toHaveAttribute('data-title-position', 'auto');
  expect(button('Save')).toBeDisabled();
});

it('undoes a continuous focal adjustment in one step', async () => {
  const user = userEvent.setup();
  render(<AppearanceEditor {...props()} />);
  await user.click(screen.getByRole('tab', { name: 'Cover' }));
  const slider = await screen.findByRole('slider', { name: 'Horizontal focus' });
  fireEvent.pointerDown(slider);
  fireEvent.change(slider, { target: { value: '40' } });
  fireEvent.change(slider, { target: { value: '70' } });
  fireEvent.pointerUp(slider);
  await user.click(button('Undo'));
  expect(slider).toHaveValue('20');
  await user.click(button('Redo'));
  expect(slider).toHaveValue('70');
});

it('does not carry edits or pending preview responses across route identities', async () => {
  const old = Promise.withResolvers<AppearancePreview>();
  vi.mocked(appearanceService.getPreview)
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ ...preview, title: 'Second', cover: null, automatic_cover: null });
  const input = props();
  const user = userEvent.setup();
  const view = render(<AppearanceEditor {...input} />);
  await user.click(await screen.findByRole('button', { name: 'Minimal' }));
  view.rerender(
    <AppearanceEditor
      {...input}
      id="second"
      name="Second"
      initialDraft={{ ...initialDraft, cover_photo_id: null }}
    />,
  );
  await act(async () => old.resolve(preview));
  await waitFor(() => expect(title()?.textContent).toBe('Second'));
  expect(button('Save')).toBeDisabled();
  await user.click(button('Classic'));
  await user.click(button('Save'));
  expect(input.onSaveAppearance).toHaveBeenCalledExactlyOnceWith({
    title_position: 'middle_center',
  });
});

it('retains a picked photo across presets and reports missing media before explicit automatic reset', async () => {
  const user = userEvent.setup();
  const input = props();
  vi.mocked(input.onSaveAppearance).mockRejectedValueOnce(new ApiError(404, 'Cover not found'));
  render(<AppearanceEditor {...input} />);
  await user.click(await screen.findByRole('tab', { name: 'Cover' }));
  await user.click(button('Choose cover'));
  await user.click(await screen.findByRole('button', { name: /select .*two\.jpg/i }));
  await user.click(screen.getByRole('tab', { name: 'Design' }));
  await user.click(button('Editorial'));
  expect(frame().contentDocument?.querySelector('.pg-hero img')).toHaveAttribute(
    'src',
    '/two-thumb.jpg',
  );
  await user.click(button('Save'));
  expect(input.onSaveAppearance).toHaveBeenCalledWith(
    expect.objectContaining({ cover_photo_id: 'two', cover_focal_x: 50, cover_focal_y: 50 }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('Automatic cover');
  await user.click(screen.getByRole('tab', { name: 'Cover' }));
  await user.click(button('Automatic cover'));
  expect(frame().contentDocument?.querySelector('.pg-hero img')).toHaveAttribute(
    'src',
    '/auto-thumb.jpg',
  );
  expect(input.onSaveAppearance).toHaveBeenCalledOnce();
  await user.click(button('Save'));
  expect(input.onSaveAppearance).toHaveBeenLastCalledWith(
    expect.objectContaining({ cover_photo_id: null, title_font: 'pt_serif' }),
  );
});
