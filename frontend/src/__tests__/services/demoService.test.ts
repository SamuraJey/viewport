import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoSession } from '../../services/demo/session';
import { newUuid } from '../../lib/uuid';

vi.mock('../../lib/demoMode', () => ({
  isDemoModeEnabled: vi.fn(() => true),
}));

vi.mock('../../lib/photoRotation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/photoRotation')>()),
  rotateThumbnail: vi.fn(),
}));

const DEMO_STATE_STORAGE_KEY = 'viewport-demo-state-v1';

const buildDemoState = (expiresAt: string) => ({
  galleries: [
    {
      gallery: {
        id: 'gallery-1',
        owner_id: 'demo-user-1',
        name: 'Test Gallery',
        created_at: '2026-04-01T00:00:00Z',
        shooting_date: null,
        cover_photo_id: null,
        photo_count: 0,
        total_size_bytes: 0,
        has_active_share_links: true,
        cover_photo_thumbnail_url: null,
      },
      photos: [],
      shareLinks: [
        {
          id: 'link-1',
          label: 'Expiring link',
          is_active: true,
          expires_at: expiresAt,
          views: 0,
          zip_downloads: 0,
          single_downloads: 0,
          created_at: '2026-04-01T00:00:00Z',
          updated_at: '2026-04-01T00:00:00Z',
        },
      ],
      selectionConfigs: {},
      selectionSessions: {},
    },
  ],
  user: {
    id: 'demo-user-1',
    email: 'demo@example.com',
    display_name: 'Demo Photographer',
    storage_used: 0,
    storage_quota: 1000,
  },
});

describe('demoService', () => {
  // Import the singleton after resetModules so each test restores its own stored state.
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('discards demo changes and blocks writes from the old session after reset', async () => {
    // Load the singleton after resetModules so this test starts with no cached session.
    const { getDemoService } = await import('../../services/demoService');
    const original = getDemoService();
    original.updateProfile({ display_name: 'Changed demo profile' });
    expect(localStorage.getItem(DEMO_STATE_STORAGE_KEY)).toContain('Changed demo profile');

    original.clearSession();
    expect(localStorage.getItem(DEMO_STATE_STORAGE_KEY)).toBeNull();
    expect(await getDemoService().getCurrentUser()).toMatchObject({ display_name: 'Demo Photographer' });
    original.updateProfile({ display_name: 'Late demo write' });
    expect(localStorage.getItem(DEMO_STATE_STORAGE_KEY)).not.toContain('Late demo write');
  });

  it('keeps a fresh demo intact when another tab completes an old upload or changes selection tokens', async () => {
    // Reimport the singleton across resetModules to simulate independent tabs sharing storage.
    const staleTokens = new DemoSession();
    const stale = (await import('../../services/demoService')).getDemoService();
    const file = new File(['png'], 'late.png', { type: 'image/png' });
    const upload = stale.uploadPhotosPresigned('demo-project-porto-photos', [{ file, filename: file.name }]);

    vi.resetModules();
    const { getDemoService } = await import('../../services/demoService');
    getDemoService().clearSession();
    getDemoService().updateProfile({ display_name: 'Fresh profile' });
    const freshTokens = new DemoSession();
    freshTokens.setActiveSelectionToken('current', 'fresh');

    await vi.runAllTimersAsync();
    expect((await upload).results[0].filename).toBe('late.png');
    expect(localStorage.getItem(DEMO_STATE_STORAGE_KEY)).toContain('Fresh profile');
    staleTokens.setActiveSelectionToken('old', 'discarded');
    staleTokens.setActiveSelectionToken('current', null);
    expect(freshTokens.getActiveSelectionToken('old')).toBeUndefined();
    expect(freshTokens.getActiveSelectionToken('current')).toBe('fresh');
  });

  it('restores personal designs without publishing them and applies a snapshot once', async () => {
    localStorage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify(buildDemoState('2099-01-01T00:00:00Z')));
    const service = (await import('../../services/demoService')).getDemoService();
    expect(await service.listTemplates()).toEqual([]);
    const style = { cover_display_option: 'minimalist', title_font: 'pt_serif', title_position: 'bottom_left', public_color_scheme: 'dark', public_photo_spacing: 'large' } as const;
    const saved = await service.createTemplate('  Album ', style);
    await expect(service.createTemplate('Album', style)).rejects.toMatchObject({statusCode: 409});
    expect((await service.getSharedGallery('link-1')).appearance?.title_font).toBe('pt_sans');
    vi.resetModules();
    const restored = (await import('../../services/demoService')).getDemoService();
    expect(await restored.listTemplates()).toEqual([{...saved, name: 'Album', style}]);
    const project = await restored.createProject({name: 'Another project'});
    const gallery = await restored.createProjectGallery(project.id, {name: 'Secret', project_visibility: 'direct_only'});
    await restored.updateProject(project.id, saved.style);
    const confirmation = { style, gallery_ids: [gallery.id] };
    await expect(
      restored.applyToGalleries(project.id, { ...confirmation, gallery_ids: ['unconfirmed'] }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await restored.getGallery(gallery.id)).title_font).toBe('pt_sans');
    expect(await restored.applyToGalleries(project.id, confirmation)).toEqual({ applied_count: 1 });
    await restored.deleteTemplate(saved.id);
    await restored.updateProject(project.id, {title_font: 'oswald'});
    await expect(restored.applyToGalleries(project.id, confirmation)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await restored.getGallery(gallery.id)).toMatchObject(style);
  });

  it('previews the public order and both covers across pages without recording views', async () => {
    const state = buildDemoState('2099-01-01T00:00:00Z');
    const photos = Array.from({ length: 101 }, (_, index) => ({
      id: `image-${index}`, filename: `${index}.jpg`, file_size: index + 1,
      media_type: 'image', status: 'successful', uploaded_at: '2026-04-01T00:00:00Z',
    }));
    const video = {
      ...photos[0], id: 'video', filename: 'clip.mp4', media_type: 'video', file_size: 200,
      url: '/original.mov', thumbnail_url: '/poster.jpg', playback_url: '/play.mp4',
      width: 1280, height: 720, duration_ms: 1234,
    };
    const entry = state.galleries[0];
    localStorage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify({
      ...state,
      galleries: [{
        ...entry,
        gallery: {
          ...entry.gallery, public_sort_by: 'file_size', public_sort_order: 'desc',
          cover_photo_id: 'image-0',
        },
        photos: [
          ...photos, video, { ...video, id: 'encoding', playback_url: null },
          { ...video, id: 'pending', status: 'processing' },
          { ...video, id: 'no-poster', thumbnail_url: '' },
        ],
      }],
    }));
    const service = (await import('../../services/demoService')).getDemoService();
    const before = localStorage.getItem(DEMO_STATE_STORAGE_KEY);
    const first = await service.getPreview('gallery', 'gallery-1', {});
    const next = await service.getPreview('gallery', 'gallery-1', { offset: 100 });
    expect(localStorage.getItem(DEMO_STATE_STORAGE_KEY)).toBe(before);
    expect(first).toMatchObject({
      title: 'Test Gallery', date: '01.04.2026', photographer: 'Demo Photographer',
      galleries: [], active_gallery_id: null, total_photos: 102, cover: { photo_id: 'image-0' },
      automatic_cover: {
        photo_id: 'video', full_url: '/play.mp4', playback_url: '/play.mp4',
        thumbnail_url: '/poster.jpg', width: 1280, height: 720, duration_ms: 1234,
      },
    });
    expect(first.photos).toHaveLength(100);
    expect(first.photos[0]).toEqual(first.automatic_cover);
    expect(next.photos.map(({ photo_id }) => photo_id)).toEqual(['image-1', 'image-0']);
    expect(next.cover).toEqual(first.cover);
    expect(next.automatic_cover).toEqual(first.automatic_cover);
    expect(await service.getSharedGallery('link-1', { offset: 100, limit: 100 })).toMatchObject({
      photos: next.photos, date: next.date, photographer: next.photographer, cover: next.cover,
    });
    await service.clearCoverPhoto('gallery-1');
    expect((await service.getSharedGallery('link-1')).cover).toEqual(first.automatic_cover);
    await expect(service.getPreview('gallery', 'gallery-1', { offset: -1 }))
      .rejects.toMatchObject({ statusCode: 422 });
  });

  it('previews only listed tabs and resolves saved and automatic covers independently', async () => {
    const service = (await import('../../services/demoService')).getDemoService();
    const project = 'demo-project-porto-delivery';
    const share = 'sp-demo-project-porto';
    const photos = 'demo-project-porto-photos';
    const edits = 'demo-project-porto-3eds';
    const saved = `${photos}-photo-2`;
    await service.updateProject(project, { cover_photo_id: saved, shooting_date: '2026-05-10' });
    await service.updateGallery(edits, { cover_photo_id: null, public_sort_order: 'desc' });
    await service.reorderProjectGalleries(project, [edits, photos]);
    const before = localStorage.getItem(DEMO_STATE_STORAGE_KEY);
    const initial = await service.getPreview('project', project, {});
    const tab = await service.getPreview('project', project, { gallery_id: photos });
    expect(localStorage.getItem(DEMO_STATE_STORAGE_KEY)).toBe(before);
    expect(initial).toMatchObject({
      title: 'Porto Wedding Delivery', date: '10.05.2026', photographer: 'Demo Photographer',
      active_gallery_id: edits, cover: { photo_id: saved },
      automatic_cover: { photo_id: `${edits}-photo-1` },
    });
    expect(initial.photos[0].photo_id).toBe(`${edits}-photo-8`);
    expect(initial.galleries.map(({ gallery_id }) => gallery_id)).toEqual([edits, photos]);
    expect(tab.automatic_cover).toEqual(initial.automatic_cover);
    expect(await service.getSharedGallery(share, { galleryId: photos })).toMatchObject({
      photos: tab.photos, cover: tab.cover,
      project_navigation: { project_name: tab.title, date: tab.date, photographer: tab.photographer },
    });

    await service.updateGallery(photos, { project_visibility: 'direct_only', project_position: 0 });
    await service.updateGallery(edits, { cover_photo_id: `${edits}-photo-3`, project_position: 1 });
    const visible = await service.getPreview('project', project, {});
    expect(visible.galleries).toEqual([{ gallery_id: edits, gallery_name: '3eds', photo_count: 8 }]);
    expect(visible.cover?.photo_id).toBe(`${edits}-photo-3`);
    expect(visible.automatic_cover).toEqual(visible.cover);
    expect((await service.getSharedGallery(share)).cover).toEqual(visible.cover);
    expect((await service.getProject(project)).cover_photo_id).toBe(saved);
    await expect(service.getPreview('project', project, { gallery_id: photos }))
      .rejects.toMatchObject({ statusCode: 404 });
    expect((await service.getPreview('gallery', photos, {})).photos).toEqual(tab.photos);
    const picker = await service.getProjectPhotos(project, { listed_only: true, offset: 7, limit: 2 });
    expect(picker.total).toBe(8);
    expect(picker.photos.map(({ id }) => id)).toEqual([`${edits}-photo-8`]);
    expect((await service.getProjectPhotos(project)).total).toBe(20);
  });

  it('uses the current tab cover and public order when the first listed gallery is empty', async () => {
    const service = (await import('../../services/demoService')).getDemoService();
    const project = 'demo-project-porto-delivery';
    const edits = 'demo-project-porto-3eds';
    const first = await service.createProjectGallery(project, { name: 'Empty' });
    await service.reorderProjectGalleries(project, [first.id, edits, 'demo-project-porto-photos']);
    await service.updateGallery(edits, { cover_photo_id: `${edits}-photo-4`, public_sort_order: 'desc' });
    expect(await service.getPreview('project', project, {})).toMatchObject({
      active_gallery_id: first.id, cover: null, automatic_cover: null, photos: [],
    });
    const selected = await service.getPreview('project', project, { gallery_id: edits });
    expect(selected.cover?.photo_id).toBe(`${edits}-photo-4`);
    await service.clearCoverPhoto(edits);
    const automatic = await service.getPreview('project', project, { gallery_id: edits });
    expect(automatic.automatic_cover?.photo_id).toBe(`${edits}-photo-8`);
    expect((await service.getSharedGallery('sp-demo-project-porto', { galleryId: edits })).cover)
      .toEqual(automatic.automatic_cover);
  });

  it('previews a project without links or listed galleries, but rejects missing scopes and tabs', async () => {
    const service = (await import('../../services/demoService')).getDemoService();
    const project = await service.createProject({ name: 'Unpublished', shooting_date: '2026-04-01' });
    const hidden = await service.createProjectGallery(project.id, {
      name: 'Hidden', project_visibility: 'direct_only',
    });
    expect(await service.getPreview('project', project.id, {})).toEqual({
      title: 'Unpublished', date: '01.04.2026', photographer: 'Demo Photographer',
      galleries: [], active_gallery_id: null, photos: [], total_photos: 0,
      cover: null, automatic_cover: null,
    });
    await expect(service.getPreview('project', project.id, { gallery_id: hidden.id }))
      .rejects.toMatchObject({ statusCode: 404 });
    await service.deleteProject(project.id);
    await expect(service.getPreview('project', project.id, {})).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.getPreview('gallery', hidden.id, {})).rejects.toMatchObject({ statusCode: 404 });
  });

  it('migrates restored image URLs while preserving video records and metadata', async () => {
    const photo = {
      id: 'legacy-image', media_type: 'image' as const, filename: 'portrait.jpg',
      url: 'https://old.example/image.jpg', thumbnail_url: 'https://old.example/thumb.jpg',
      file_size: 1000, status: 'successful', uploaded_at: '2026-04-01T00:00:00Z',
    };
    const video = { ...photo, id: 'legacy-video', media_type: 'video' as const,
      filename: 'clip.mp4', url: 'https://old.example/clip.mp4',
      playback_url: 'https://old.example/playback.mp4' };
    const state = buildDemoState('2099-01-01T00:00:00Z');
    localStorage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify({
      ...state,
      galleries: [{ ...state.galleries[0], photos: [photo, video] }],
    }));
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const detail = await service.getGallery('gallery-1');
    expect(detail.photos.find((item) => item.id === photo.id)).toEqual({
      ...photo,
      url: `${import.meta.env.BASE_URL}demo/placeholder-1.svg`,
      thumbnail_url: `${import.meta.env.BASE_URL}demo/placeholder-1.svg`,
    });
    expect(detail.photos.find((item) => item.id === video.id)).toEqual(video);
    expect(detail.name).toBe(state.galleries[0].gallery.name);
    expect(await service.getShareLinks('gallery-1')).toEqual(state.galleries[0].shareLinks);

    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await service.downloadPhoto('gallery-1', photo.id, { quality: 'original', includeVideos: true });
    expect((click.mock.instances[0] as HTMLAnchorElement).download).toBe('portrait.svg');
  });

  it('downloads uploaded demo placeholders with SVG extensions without renaming the queue files', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const files = [new File(['png'], 'portrait.png', { type: 'image/png' }),
      new File(['jpeg'], 'landscape.jpg', { type: 'image/jpeg' })];
    const upload = service.uploadPhotosPresigned('demo-project-porto-photos',
      files.map((file) => ({ file, filename: file.name })));
    await vi.runAllTimersAsync();
    const result = await upload;
    expect(result.results.map((item) => item.filename)).toEqual(files.map((file) => file.name));
    const detail = await service.getGallery('demo-project-porto-photos');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    for (const file of files) {
      const photo = detail.photos.find((item) => item.filename === file.name)!;
      await service.downloadPhoto(detail.id, photo.id, { quality: 'original', includeVideos: true });
    }
    expect(click.mock.instances.map((anchor) => (anchor as HTMLAnchorElement).download))
      .toEqual(['portrait.svg', 'landscape.svg']);
  });

  it('does not start the next file when cancelled and keeps completed uploads', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const galleryId = 'demo-project-porto-photos';
    const files = ['completed.png', 'cancelled.png'].map((filename) => ({
      filename,
      file: new File(['png'], filename, { type: 'image/png' }),
    }));
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const reported = new Set<string>();
    let removedBeforeAbort = false;
    const upload = service.uploadPhotosPresigned(galleryId, files, (progress) => {
      if (progress.currentFile) reported.add(progress.currentFile);
      if (progress.transferredFiles === 1 && progress.confirmedFiles === 0) {
        removedBeforeAbort = removeListener.mock.calls.some(([event]) => event === 'abort');
        controller.abort();
      }
    }, controller.signal);
    await vi.runAllTimersAsync();

    expect((await upload).results.map((result) => result.filename)).toEqual(['completed.png']);
    expect([...reported]).toEqual(['completed.png']);
    expect(removedBeforeAbort).toBe(true);
    const gallery = await service.getGallery(galleryId);
    expect(gallery.photos.some((photo) => photo.filename === 'completed.png')).toBe(true);
    expect(gallery.photos.some((photo) => photo.filename === 'cancelled.png')).toBe(false);
  });

  it('publishes acceptance only after one durable snapshot and recognizes the same client ID after reload', async () => {
    const galleryId = 'demo-project-porto-photos';
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const storage = localStorage;
    const write = vi.fn(storage.setItem.bind(storage));
    vi.stubGlobal('localStorage', { getItem: storage.getItem.bind(storage), setItem: write });
    const files = ['atomic-a.jpg', 'atomic-b.jpg'].map((filename) => ({
      filename, file: new File(['jpeg'], filename, { type: 'image/jpeg' }), client_upload_id: crypto.randomUUID(),
    }));
    const acceptedSnapshots: string[] = [];
    const upload = service.uploadPhotosPresigned(galleryId, files, undefined, undefined, {
      paused: () => false, waitUntilResumed: async () => {},
      onAccepted: () => { acceptedSnapshots.push(localStorage.getItem(DEMO_STATE_STORAGE_KEY) ?? ''); },
    });
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 2 });
    expect(write.mock.calls.filter(([key]) => key === DEMO_STATE_STORAGE_KEY)).toHaveLength(1);
    expect(acceptedSnapshots).toHaveLength(2);
    expect(acceptedSnapshots.every((snapshot) => snapshot.includes('atomic-a.jpg') && snapshot.includes('atomic-b.jpg'))).toBe(true);

    vi.resetModules();
    const reloaded = (await import('../../services/demoService')).getDemoService();
    const restored = await reloaded.uploadPhotosPresigned(galleryId, files.map(({ filename, file, client_upload_id }) => ({ filename, file, client_upload_id })));
    expect(restored.successful_uploads).toBe(2);
    const gallery = await reloaded.getGallery(galleryId, { limit: 100, offset: 0 });
    expect(gallery.photos.filter(({ filename }) => /^atomic-/.test(filename))).toHaveLength(2);
  });

  it('rolls back demo upload state and never emits acceptance when storage rejects the snapshot', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const galleryId = 'demo-project-porto-photos';
    const before = await service.getGallery(galleryId);
    const onAccepted = vi.fn();
    const storage = localStorage;
    vi.stubGlobal('localStorage', { getItem: storage.getItem.bind(storage), setItem: () => { throw new DOMException('Full', 'QuotaExceededError'); } });
    const upload = service.uploadPhotosPresigned(galleryId, [{ filename: 'unsaved.jpg', file: new File(['jpeg'], 'unsaved.jpg') }], undefined, undefined, {
      paused: () => false, waitUntilResumed: async () => {}, onAccepted,
    });
    await vi.runAllTimersAsync();
    await expect(upload).resolves.toMatchObject({ successful_uploads: 0, failed_uploads: 1 });
    expect(onAccepted).not.toHaveBeenCalled();
    expect(await service.getGallery(galleryId)).toMatchObject({ total_photos: before.total_photos });
  });

  it('creates UUIDs on HTTP when randomUUID is unavailable', async () => {
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal('crypto', { getRandomValues });
    expect(newUuid()).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  });

  it('reports no upload progress for an already cancelled batch', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const file = new File(['png'], 'cancelled.png', { type: 'image/png' });
    const controller = new AbortController();
    controller.abort();
    const onProgress = vi.fn();

    await expect(getDemoService().uploadPhotosPresigned(
      'demo-project-porto-photos', [{ file, filename: file.name }], onProgress, controller.signal,
    )).rejects.toThrow('Upload cancelled');
    expect(onProgress).not.toHaveBeenCalled();
  });

  it.each([
    ['portrait.png', 'data:image/png;base64,aGVsbG8='],
    ['portrait.jpg', 'data:image/jpeg;base64,aGVsbG8='],
  ])('preserves the filename when %s has matching raster content', async (filename, url) => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const detail = await service.getGallery('demo-project-porto-photos');
    const photo = detail.photos.find((item) => item.media_type === 'image')!;
    photo.filename = filename;
    photo.url = url;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await service.downloadPhoto(detail.id, photo.id, { quality: 'original', includeVideos: true });
    const anchor = click.mock.instances[0] as HTMLAnchorElement;
    expect(anchor.href).toBe(url);
    expect(anchor.download).toBe(filename);
  });

  it('downloads demo SVG originals with matching filenames for owner and public access', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const gallery = await service.getGallery('demo-project-porto-photos');
    const photo = gallery.photos.find((item) => item.media_type === 'image')!;
    const options = { quality: 'original', includeVideos: true } as const;

    await service.downloadPhoto(gallery.id, photo.id, options);
    await service.downloadSharedPhoto('sg-demo-project-porto-photos', photo.id, options);

    expect(click).toHaveBeenCalledTimes(2);
    for (const anchor of click.mock.instances as HTMLAnchorElement[]) {
      expect(anchor.getAttribute('href')).toBe(photo.url);
      expect(anchor.pathname).toMatch(/\.svg$/);
      expect(anchor.download).toMatch(/\.svg$/);
    }
  });


  it('estimates the listed project scope rather than one gallery and rejects out-of-scope singles', async () => {
    // Reset modules in beforeEach ensures an independent seeded store.
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const project = await service.getProject('demo-project-porto-delivery');
    const listed = project.galleries.filter((gallery) => (gallery.project_visibility ?? 'listed') === 'listed');
    const estimates = await Promise.all(listed.map((gallery) =>
      service.estimateSharedProjectGalleryDownload('sp-demo-project-porto', gallery.id, true)));
    const projectEstimate = await service.estimateSharedDownload('sp-demo-project-porto', true);
    expect(projectEstimate.original_size_bytes).toBe(estimates.reduce((sum, estimate) => sum + estimate.original_size_bytes, 0));
    expect(projectEstimate.image_count).toBe(estimates.reduce((sum, estimate) => sum + estimate.image_count, 0));
    expect(projectEstimate.video_count).toBe(estimates.reduce((sum, estimate) => sum + estimate.video_count, 0));
    await expect(service.estimateSharedProjectGalleryDownload('sp-demo-project-porto', 'demo-gallery-fashion', true))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(service.downloadSharedPhoto('sp-demo-project-porto', 'demo-gallery-fashion-photo-1', { quality: 'original', includeVideos: true }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('estimates only successful included demo files and validates selection membership', async () => {
    const state = buildDemoState('2099-01-01T00:00:00Z');
    const photo = (id: string, media_type: 'image' | 'video', file_size: number, status = 'successful') => ({
      id, media_type, file_size, status, filename: `${id}.jpg`, url: 'https://example.com/sample.jpg',
      thumbnail_url: '', width: 100, height: 100, uploaded_at: '2026-04-01T00:00:00Z',
    });
    const seeded = {
      ...state,
      galleries: [{ ...state.galleries[0], photos: [
        photo('image-1', 'image', 6_000_000),
        photo('image-2', 'image', 4_000_000),
        photo('video', 'video', 20_000_000),
        photo('unfinished', 'image', 1_000_000, 'processing'),
      ] }],
    };
    localStorage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify(seeded));
    // Reload the store after installing this test's persisted demo state.
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    expect(await service.estimateGalleryDownload('gallery-1', false)).toEqual({
      image_count: 2, video_count: 0, available_video_count: 1,
      original_size_bytes: 10_000_000, publication_size_bytes: 2_500_000, publication_pending_count: 0,
    });
    expect(await service.estimateSharedDownload('link-1', true)).toMatchObject({
      image_count: 2, video_count: 1,
      original_size_bytes: 30_000_000, publication_size_bytes: 22_500_000,
    });
    expect(await service.estimateSelectedDownload('gallery-1', ['image-2', 'image-2', 'unfinished'], true))
      .toMatchObject({ image_count: 1, original_size_bytes: 4_000_000 });
    await expect(service.estimateSelectedDownload('gallery-1', ['missing'], true))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(service.downloadSharedPhoto('missing', 'image-1', { quality: 'publication', includeVideos: true }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('simulates publication requests honestly by marking eligible demo photos ready', async () => {
    const state = buildDemoState('2099-01-01T00:00:00Z');
    const photo = (id: string, media_type: 'image' | 'video', status = 'successful') => ({
      id, media_type, file_size: 1000, status, filename: `${id}.jpg`, url: 'https://example.com/sample.jpg',
      thumbnail_url: '', width: 100, height: 100, uploaded_at: '2026-04-01T00:00:00Z',
    });
    localStorage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify({
      ...state,
      galleries: [{ ...state.galleries[0], photos: [
        photo('image-1', 'image'),
        photo('video-1', 'video'),
        photo('unfinished', 'image', 'processing'),
      ] }],
    }));
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const result = await service.requestPublicationPhotos('gallery-1');
    // Only successful images are counted; videos and unfinished photos are skipped entirely.
    expect(result).toEqual({ requested_count: 1, skipped_count: 0 });
    const stored = JSON.parse(localStorage.getItem(DEMO_STATE_STORAGE_KEY)!);
    const seededGallery = stored.galleries.find(
      (entry: { gallery: { id: string } }) => entry.gallery.id === 'gallery-1',
    );
    const images = seededGallery.photos as Array<{ id: string; publication_state?: string }>;
    expect(images.find((item) => item.id === 'image-1')?.publication_state).toBe('ready');
    expect(images.find((item) => item.id === 'video-1')?.publication_state).toBeUndefined();

    // A second request skips the now-prepared image and reports zero work.
    expect(await service.requestPublicationPhotos('gallery-1')).toEqual({
      requested_count: 0, skipped_count: 1,
    });
    await expect(service.requestPublicationPhotos('missing')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('simulates a project-wide publication request across every gallery', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const project = await service.getProject('demo-project-porto-delivery');
    const expected = project.galleries.reduce((sum, gallery) => sum + gallery.photo_count, 0);
    // The seeded project galleries include one video and possibly unfinished
    // photos, which are never counted; only successful images are prepared.
    const result = await service.requestProjectPublication('demo-project-porto-delivery');
    expect(result.requested_count + result.skipped_count).toBeLessThanOrEqual(expected);
    expect(result.requested_count).toBeGreaterThan(0);
    const detail = await service.getGallery('demo-project-porto-photos');
    expect(
      detail.photos
        .filter((photo) => photo.media_type !== 'video')
        .every((photo) => photo.publication_state === 'ready'),
    ).toBe(true);
    const videos = detail.photos.filter((photo) => photo.media_type === 'video');
    expect(videos.every((photo) => photo.publication_state === undefined)).toBe(true);
    await expect(service.requestProjectPublication('missing')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('keeps demo archives simulated and excludes videos from publication manifests', async () => {
    const state = buildDemoState('2099-01-01T00:00:00Z');
    localStorage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify({
      ...state,
      galleries: [{ ...state.galleries[0], photos: [
        { id: 'image', media_type: 'image', file_size: 1000, status: 'successful', filename: 'portrait.png' },
        { id: 'video', media_type: 'video', file_size: 9000, status: 'successful', filename: 'clip.mp4' },
      ] }],
    }));
    const blobs: Blob[] = [];
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(blob: Blob) { blobs.push(blob); return 'blob:manifest'; }
      static revokeObjectURL() {}
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    // Reload the store after installing this test's persisted demo state.
    const { getDemoService } = await import('../../services/demoService');
    await getDemoService().downloadGalleryZip('gallery-1', { quality: 'publication', includeVideos: false });
    const anchor = click.mock.instances[0] as HTMLAnchorElement;
    expect(anchor.download).toMatch(/_publication\.txt$/);
    const content = await blobs[0].text();
    expect(content).toContain('Demo: sizes and archive downloads are simulated.');
    expect(content).toContain('Quality: publication');
    expect(content).toContain('Simulated size: 250 bytes');
    expect(content).toContain('portrait_publication.jpg');
    expect(content).not.toContain('clip.mp4');
  });
  it('persists rotated demo images as JPEG data URLs and resets to the original', async () => {
    vi.useRealTimers();
    const { rotateThumbnail } = await import('../../lib/photoRotation');
    const render = vi.mocked(rotateThumbnail).mockResolvedValue('blob:jpeg');
    render.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        blob: async () => new Blob(['jpeg'], { type: 'image/jpeg' }),
      }),
    );
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const projects = await service.getProjects(1, 20);
    const project = await service.getProject(projects.projects[0].id);
    const galleryId = project.galleries[0].id;
    const gallery = await service.getGallery(galleryId);
    const original = { ...gallery.photos.find((photo) => photo.media_type === 'image')! };

    const rotated = await service.rotatePhotos(galleryId, [
      {
        photo_id: original.id,
        rotation: 90,
        expected_revision: original.rotation_revision ?? 0,
      },
    ]);
    expect(render).toHaveBeenCalledWith(original.url, 90, 'image/jpeg', 0.85);
    expect(render).toHaveBeenCalledWith(original.thumbnail_url, 90, 'image/jpeg', 0.85);
    expect(rotated.results[0].photo?.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(rotated.results[0].photo?.thumbnail_url).toMatch(/^data:image\/jpeg;base64,/);
    const stored = JSON.parse(localStorage.getItem(DEMO_STATE_STORAGE_KEY)!);
    const saved = stored.galleries
      .find((entry: { gallery: { id: string } }) => entry.gallery.id === galleryId)
      .photos.find((photo: { id: string }) => photo.id === original.id);
    expect(saved.url).toBe(rotated.results[0].photo?.url);
    expect(saved.thumbnail_url).toBe(rotated.results[0].photo?.thumbnail_url);

    const reset = await service.rotatePhotos(galleryId, [
      {
        photo_id: original.id,
        rotation: 0,
        expected_revision: rotated.results[0].photo!.rotation_revision!,
      },
    ]);
    expect(reset.results[0].photo?.url).toBe(original.url);
    expect(reset.results[0].photo?.thumbnail_url).toBe(original.thumbnail_url);
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('treats a link expiring exactly now as expired', async () => {
    vi.setSystemTime(new Date('2026-04-17T12:00:00.000Z'));
    localStorage.setItem(
      DEMO_STATE_STORAGE_KEY,
      JSON.stringify(buildDemoState('2026-04-17T12:00:00.000Z')),
    );

    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const active = await service.getOwnerShareLinks(1, 20, undefined, 'active');
    const expired = await service.getOwnerShareLinks(1, 20, undefined, 'expired');

    expect(active.share_links.some((link) => link.id === 'link-1')).toBe(false);
    expect(expired.share_links.some((link) => link.id === 'link-1')).toBe(true);
  });

  it('backfills a seeded multi-gallery project for legacy demo state', async () => {
    localStorage.setItem(
      DEMO_STATE_STORAGE_KEY,
      JSON.stringify({
        galleries: buildDemoState('2026-04-17T12:00:00.000Z').galleries,
        user: buildDemoState('2026-04-17T12:00:00.000Z').user,
      }),
    );

    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const projects = await service.getProjects(1, 20);
    const seededProject = projects.projects.find(
      (project) => project.name === 'Porto Wedding Delivery',
    );

    expect(seededProject).toBeTruthy();
    expect(seededProject?.gallery_count).toBe(2);

    const detail = await service.getProject(seededProject!.id);
    expect(detail.galleries.map((folder) => folder.name)).toEqual(['Photos', '3eds']);
  });

  it('sorts demo projects by supported fields and directions', async () => {
    vi.setSystemTime(new Date('2026-04-17T12:00:00.000Z'));

    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    await service.createProject({ name: 'Zulu Empty', shooting_date: '2026-04-17' });
    await service.createProject({ name: 'Alpha Empty', shooting_date: '2026-04-17' });

    const nameAsc = await service.getProjects(1, 20, { sort_by: 'name', order: 'asc' });
    const nameDesc = await service.getProjects(1, 20, { sort_by: 'name', order: 'desc' });
    const shootingAsc = await service.getProjects(1, 20, {
      sort_by: 'shooting_date',
      order: 'asc',
    });
    const photoCountDesc = await service.getProjects(1, 1, {
      sort_by: 'photo_count',
      order: 'desc',
    });
    const photoCountAsc = await service.getProjects(1, 1, {
      sort_by: 'photo_count',
      order: 'asc',
    });
    const sizeDesc = await service.getProjects(1, 1, {
      sort_by: 'total_size_bytes',
      order: 'desc',
    });
    const createdAsc = await service.getProjects(1, 20, { sort_by: 'created_at', order: 'asc' });

    expect(nameAsc.projects[0].name).toBe('Alpha Empty');
    expect(nameDesc.projects[0].name).toBe('Zulu Empty');
    expect(shootingAsc.projects[0].name).toBe('Porto Wedding Delivery');
    expect(photoCountDesc.projects[0].name).toBe('Porto Wedding Delivery');
    expect(photoCountDesc.projects[0].total_photo_count).toBeGreaterThan(0);
    expect(photoCountAsc.projects[0].total_photo_count).toBe(0);
    expect(sizeDesc.projects[0].name).toBe('Porto Wedding Delivery');
    expect(createdAsc.projects[0].name).toBe('Porto Wedding Delivery');
  });

  it('persists a partial manual project reorder', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const first = await service.createProject({ name: 'First manual project' });
    const second = await service.createProject({ name: 'Second manual project' });
    const before = await service.getProjects(1, 20, {
      sort_by: 'manual_order',
      order: 'asc',
    });
    const requested = before.projects
      .filter((project) => project.id === first.id || project.id === second.id)
      .map((project) => project.id)
      .reverse();

    await service.reorderProjects(requested);

    const after = await service.getProjects(1, 20, {
      sort_by: 'manual_order',
      order: 'asc',
    });
    expect(
      after.projects
        .filter((project) => project.id === first.id || project.id === second.id)
        .map((project) => project.id),
    ).toEqual(requested);
  });

  it('creates multiple galleries inside a project in demo mode', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const project = await service.createProject({ name: 'Client Delivery' });

    await service.createProjectGallery(project.id, { name: 'Photos' });
    await service.createProjectGallery(project.id, { name: '3eds' });

    const detail = await service.getProject(project.id);

    expect(detail.gallery_count).toBe(2);
    expect(detail.entry_gallery_name).toBe('Photos');
    expect(detail.galleries.map((folder) => folder.name)).toEqual(['Photos', '3eds']);
  });

  it('refreshes project cover thumbnails after changing a gallery cover in demo mode', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    await service.setCoverPhoto('demo-project-porto-photos', 'demo-project-porto-photos-photo-2');

    const projects = await service.getProjects(1, 20);
    const project = projects.projects.find(
      (candidate) => candidate.id === 'demo-project-porto-delivery',
    );

    expect(project?.cover_photo_thumbnail_url).toBe(
      `${import.meta.env.BASE_URL}demo/placeholder-2.svg`,
    );
  });

  it('does not surface password protection for demo shares because public demo access is not gated', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const project = await service.createProject({ name: 'Demo Passwords' });
    const gallery = await service.createProjectGallery(project.id, { name: 'Proofs' });

    const galleryLink = await service.createShareLink(gallery.id, { password: 'client-pass' });
    const projectLink = await service.createProjectShareLink(project.id, {
      password: 'client-pass',
    });

    expect(galleryLink.has_password).toBe(false);
    expect(projectLink.has_password).toBe(false);

    const updatedGalleryLink = await service.updateShareLink(gallery.id, galleryLink.id, {
      password: 'updated-pass',
    });
    const updatedProjectLink = await service.updateProjectShareLink(project.id, projectLink.id, {
      password: 'updated-pass',
    });

    expect(updatedGalleryLink.has_password).toBe(false);
    expect(updatedProjectLink.has_password).toBe(false);
  });

  it.each(['missing', 'unlisted'])('counts only valid demo gallery views after a %s gallery request', async (invalidGallery) => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const project = await service.createProject({ name: 'Demo Views' });
    const listed = await service.createProjectGallery(project.id, { name: 'Listed' });
    const hidden = await service.createProjectGallery(project.id, {
      name: 'Hidden',
      project_visibility: 'direct_only',
    });
    const link = await service.createProjectShareLink(project.id, {});
    const invalidGalleryId = invalidGallery === 'missing' ? 'missing-gallery' : hidden.id;
    const countViews = async () =>
      (await service.getProjectShareLinks(project.id)).find(({ id }) => id === link.id)?.views;

    await expect(service.getSharedGallery(link.id, { galleryId: invalidGalleryId })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(await countViews()).toBe(0);

    await service.getSharedGallery(link.id, { galleryId: listed.id });
    expect(await countViews()).toBe(1);
  });

  it('preserves a stored selection title when omitted and restores the canonical default when cleared', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const shareId = 'sp-demo-project-porto';

    expect((await service.getShareLinkSelectionConfig(shareId)).list_title).toBe('Selected photos');
    await service.updateShareLinkSelectionConfig(shareId, { list_title: '  Выбранные фото  ' });
    expect((await service.updateShareLinkSelectionConfig(shareId, { require_email: true })).list_title)
      .toBe('Выбранные фото');
    await service.updateShareLinkSelectionConfig(shareId, { list_title: '  ' });
    expect((await service.getPublicSelectionConfig(shareId)).list_title).toBe('Selected photos');
  });

  it('supports one project selection session across multiple listed galleries in demo mode', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const shareLinks = await service.getProjectShareLinks('demo-project-porto-delivery');
    const projectShareLink = shareLinks.find((link) => link.id === 'sp-demo-project-porto');
    expect(projectShareLink).toBeTruthy();

    const config = await service.getPublicSelectionConfig(projectShareLink!.id);
    expect(config.is_enabled).toBe(true);

    const session = await service.startPublicSelectionSession(projectShareLink!.id, {
      client_name: 'Client Demo',
    });
    const resumeToken = session.resume_token ?? undefined;

    const project = await service.getProject('demo-project-porto-delivery');
    const projectShare = await service.getSharedGallery(projectShareLink!.id);
    const firstFolderId = project.galleries[0].id;
    const secondFolderId = project.galleries[1].id;

    if (projectShare.scope_type !== 'project') {
      throw new Error('Expected project root route to resolve to a project payload');
    }

    const listedProjectGalleries = project.galleries.filter(
      (gallery) => (gallery.project_visibility ?? 'listed') === 'listed',
    );
    expect(projectShare.total_size_bytes).toBe(
      listedProjectGalleries.reduce((sum, gallery) => sum + (gallery.total_size_bytes || 0), 0),
    );

    const firstGallery = await service.getSharedGallery(projectShareLink!.id, {
      galleryId: firstFolderId,
    });
    const secondGallery = await service.getSharedGallery(projectShareLink!.id, {
      galleryId: secondFolderId,
    });

    if (firstGallery.scope_type !== 'gallery' || secondGallery.scope_type !== 'gallery') {
      throw new Error('Expected nested project routes to resolve to gallery payloads');
    }

    expect(firstGallery.total_size_bytes).toBe(project.galleries[0].total_size_bytes);
    expect(firstGallery.project_navigation?.project_name).toBe('Porto Wedding Delivery');
    expect(firstGallery.project_navigation?.total_size_bytes).toBe(projectShare.total_size_bytes);
    expect(secondGallery.project_navigation?.galleries).toHaveLength(2);

    await service.togglePublicSelectionItem(
      projectShareLink!.id,
      firstGallery.photos[0].photo_id,
      resumeToken,
    );
    await service.togglePublicSelectionItem(
      projectShareLink!.id,
      secondGallery.photos[0].photo_id,
      resumeToken,
    );

    const restoredSession = await service.getPublicSelectionSession(
      projectShareLink!.id,
      resumeToken,
    );
    expect(restoredSession.selected_count).toBe(2);
    expect(new Set(restoredSession.items.map((item) => item.gallery_name))).toEqual(
      new Set(['Photos', '3eds']),
    );

    const selectedPhotos = await service.getPublicPhotosByIds(
      projectShareLink!.id,
      restoredSession.items.map((item) => item.photo_id),
    );
    expect(selectedPhotos).toHaveLength(2);
  });

  it('matches production 404 semantics when a project share has no listed galleries', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const project = await service.createProject({ name: 'Hidden Project' });
    const detail = await service.getProject(project.id);

    for (const folder of detail.galleries) {
      await service.updateGallery(folder.id, { project_visibility: 'direct_only' });
    }

    const shareLink = await service.createProjectShareLink(project.id, {});

    await expect(service.getSharedGallery(shareLink.id)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('deletes a project together with its galleries and share links in demo mode', async () => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();

    const project = await service.createProject({ name: 'Delete Me' });
    const gallery = await service.createProjectGallery(project.id, { name: 'Proofs' });
    const galleryId = gallery.id;
    const projectShareLink = await service.createProjectShareLink(project.id, {});
    const galleryShareLink = await service.createShareLink(galleryId, {});

    await service.deleteProject(project.id);

    await expect(service.getProject(project.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.getGallery(galleryId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.getSharedGallery(projectShareLink.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(service.getSharedGallery(galleryShareLink.id)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it.each(['gallery', 'project'] as const)('does not report upload success after deleting the %s during transfer', async (kind) => {
    const { getDemoService } = await import('../../services/demoService');
    const service = getDemoService();
    const project = await service.createProject({ name: 'Delete while uploading' });
    const gallery = await service.createProjectGallery(project.id, { name: 'Transfer' });
    const file = new File(['bytes'], 'a.jpg', { type: 'image/jpeg' });
    const report = vi.fn();
    const result = service.uploadPhotosPresigned(gallery.id, [{ file, filename: file.name }], report);
    await vi.advanceTimersByTimeAsync(10);
    if (kind === 'gallery') await service.deleteGallery(gallery.id);
    else await service.deleteProject(project.id);
    await Promise.all([expect(result).rejects.toMatchObject({ statusCode: 404 }), vi.advanceTimersByTimeAsync(200)]);
    expect(report.mock.calls.every(([progress]) => progress.successCount === 0)).toBe(true);
    await expect(service.getGallery(gallery.id)).rejects.toMatchObject({ statusCode: 404 });
  });
});
