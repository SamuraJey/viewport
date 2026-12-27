import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppearanceEditor } from '../../components/appearance/AppearanceEditor';
import type { AppearanceEditorProps } from '../../components/appearance/constants';
import { pickAppearanceStyle } from '../../features/appearance/style';
import { changeLocale } from '../../i18n';
import { ApiError } from '../../lib/errorHandling';
import { appearanceService } from '../../services/appearanceService';
import type { AppearanceDraft, AppearancePreview } from '../../types/appearance';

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
const coverImage = () => frame().contentDocument?.querySelector('.pg-hero img');
const fallbackNotice = () => screen.queryByText(/saved cover isn’t available/);

function mockBreakpoint() {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', (query: string) =>
    query === '(min-width: 1024px)' ? media : Object.assign(new EventTarget(), { matches: false }),
  );
  return (desktop: boolean) =>
    act(() => {
      media.matches = desktop;
      media.dispatchEvent(new Event('change'));
    });
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 1024px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.mocked(appearanceService.getPreview).mockResolvedValue(preview);
  vi.mocked(appearanceService.listTemplates).mockResolvedValue([]);
});
afterEach(async () => {
  await act(() => changeLocale('en-US'));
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

it('translates the studio in place without replacing its preset controls or preview', async () => {
  const user = userEvent.setup();
  render(<AppearanceEditor {...props()} />);
  await waitFor(() => expect(title()?.textContent).toBe('First'));
  const document = frame().contentDocument;
  const defaultPreset = button('Default');
  const classic = button('Classic');
  await user.click(classic);

  await act(() => changeLocale('ru-RU'));

  expect(button('По умолчанию')).toBe(defaultPreset);
  expect(button('Классика')).toBe(classic);
  expect(classic).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTitle('Предпросмотр галереи')).toHaveProperty('contentDocument', document);
  expect(document?.title).toBe('Предпросмотр галереи');
  expect(appearanceService.getPreview).toHaveBeenCalledOnce();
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

it.each([false, true])('uses the post-save cover response (saved cover hidden: %s)', async (hidden) => {
  const user = userEvent.setup();
  const refreshed = Promise.withResolvers<AppearancePreview>();
  const replacement = {
    photo_id: 'two',
    full_url: '/fresh.jpg',
    thumbnail_url: '/fresh-thumb.jpg',
  };
  vi.mocked(appearanceService.getPreview)
    .mockResolvedValueOnce(preview)
    .mockReturnValueOnce(refreshed.promise);
  render(<AppearanceEditor {...props()} scope="project" />);
  await user.click(screen.getByRole('tab', { name: 'Cover' }));
  await user.click(button('Choose cover'));
  await user.click(await screen.findByRole('button', { name: /select .*two\.jpg/i }));
  await user.click(button('Save'));
  await waitFor(() => expect(appearanceService.getPreview).toHaveBeenCalledTimes(2));
  expect(coverImage()).toHaveAttribute('src', '/two-thumb.jpg');

  await act(async () =>
    refreshed.resolve({ ...preview, cover: hidden ? preview.automatic_cover : replacement }),
  );
  expect(coverImage()).toHaveAttribute('src', hidden ? '/auto-thumb.jpg' : '/fresh-thumb.jpg');
  expect(Boolean(fallbackNotice())).toBe(hidden);
  expect(button('Automatic cover')).toHaveAttribute('aria-pressed', 'false');
  expect(button('Save')).toBeDisabled();
});

it('reports a fallback for the saved comparison but not for a valid draft replacement', async () => {
  const user = userEvent.setup();
  vi.mocked(appearanceService.getPreview).mockResolvedValue({
    ...preview,
    cover: preview.automatic_cover,
  });
  render(<AppearanceEditor {...props()} scope="project" />);
  await waitFor(() => expect(fallbackNotice()).toBeInTheDocument());
  await user.click(screen.getByRole('tab', { name: 'Cover' }));
  await user.click(button('Choose cover'));
  await user.click(await screen.findByRole('button', { name: /select .*two\.jpg/i }));
  expect(coverImage()).toHaveAttribute('src', '/two-thumb.jpg');
  expect(fallbackNotice()).not.toBeInTheDocument();
  await user.click(button('Compare with saved'));
  expect(coverImage()).toHaveAttribute('src', '/auto-thumb.jpg');
  expect(fallbackNotice()).toBeInTheDocument();
  await user.click(button('Compare with saved'));
  expect(fallbackNotice()).not.toBeInTheDocument();
});

it('preserves template input and cover picker results across breakpoints', async () => {
  const resize = mockBreakpoint();
  const user = userEvent.setup();
  const input = props();
  render(<AppearanceEditor {...input} />);
  await user.click(button('Save as template'));
  await user.type(screen.getByRole('textbox', { name: 'Template name' }), 'Client book');
  resize(false);
  expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue('Client book');
  await user.click(button('Cancel'));
  await user.click(button('Cover'));
  await user.click(button('Choose cover'));
  await screen.findByRole('button', { name: /select .*two\.jpg/i });
  resize(true);
  await user.click(button('Select two.jpg as cover'));
  expect(coverImage()).toHaveAttribute('src', '/two-thumb.jpg');
  expect(input.onLoadCoverPhotos).toHaveBeenCalledOnce();
});

it('preserves the confirmed gallery set and apply progress across breakpoints', async () => {
  const resize = mockBreakpoint();
  const user = userEvent.setup();
  const input = { ...props(), scope: 'project' as const, galleryIds: ['first', 'direct'] };
  const pending = Promise.withResolvers<{ applied_count: number }>();
  vi.mocked(appearanceService.applyToGalleries).mockReturnValueOnce(pending.promise);
  const view = render(<AppearanceEditor {...input} />);
  await user.click(button('Apply to all galleries'));
  expect(screen.getByRole('dialog', { name: 'Apply to 2 galleries?' })).toBeInTheDocument();
  view.rerender(<AppearanceEditor {...input} galleryIds={['first', 'new']} />);
  await user.click(button('Apply'));
  resize(false);
  expect(button('Applying…')).toBeDisabled();
  expect(appearanceService.applyToGalleries).toHaveBeenCalledExactlyOnceWith(input.id, {
    style: pickAppearanceStyle(initialDraft),
    gallery_ids: ['first', 'direct'],
  });
  await act(async () => pending.resolve({ applied_count: 2 }));
  expect(screen.getByText('Applied to 2 galleries.')).toBeVisible();
  resize(true);
  expect(screen.getByText('Applied to 2 galleries.')).toBeVisible();
});

it('does not retry a rejected confirmation after the project changes', async () => {
  const user = userEvent.setup();
  vi.mocked(appearanceService.applyToGalleries).mockRejectedValueOnce(new ApiError(409, 'Changed'));
  render(<AppearanceEditor {...props()} scope="project" galleryIds={['first']} />);
  await user.click(button('Apply to all galleries'));
  await user.click(button('Apply'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Reload the project');
  expect(button('Apply')).toBeDisabled();
  expect(screen.queryByText(/Applied to/)).not.toBeInTheDocument();
});
