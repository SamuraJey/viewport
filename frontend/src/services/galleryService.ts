import { api } from '../lib/api';
import type { TitleFont, TitlePosition } from '../types/appearance';
import { isDemoModeEnabled } from '../lib/demoMode';
import { getDemoService } from './demoService';
import { publishDestinationDeletion, uploadOwnerKey } from './uploadDestinationDeletion';
import type {
  CoverDisplayOption,
  Gallery,
  GalleryDetail,
  GalleryListQueryOptions,
  GalleryListResponse,
  GalleryPhotoQueryOptions,
  GalleryPhotoSortBy,
  PhotoSpacing,
  PublicColorScheme,
  SortOrder,
} from '../types';

const getGalleries = async (
  page = 1,
  size = 10,
  options?: GalleryListQueryOptions,
): Promise<GalleryListResponse> => {
  if (isDemoModeEnabled()) {
    return getDemoService().getGalleries(page, size, options);
  }

  const params = new URLSearchParams();
  params.set('page', page.toString());
  params.set('size', size.toString());
  if (options?.search) params.set('search', options.search);
  if (options?.sort_by) params.set('sort_by', options.sort_by);
  if (options?.order) params.set('order', options.order);
  if (options?.standalone_only) params.set('standalone_only', 'true');
  if (options?.project_id) params.set('project_id', options.project_id);

  const response = await api.get(`/galleries?${params.toString()}`);
  return response.data;
};

const getGallery = async (
  id: string,
  options?: GalleryPhotoQueryOptions,
): Promise<GalleryDetail> => {
  if (isDemoModeEnabled()) {
    return getDemoService().getGallery(id, options);
  }

  const params = new URLSearchParams();
  if (options?.limit) params.append('limit', options.limit.toString());
  if (options?.offset) params.append('offset', options.offset.toString());
  if (options?.search) params.append('search', options.search);
  if (options?.sort_by) params.append('sort_by', options.sort_by);
  if (options?.order) params.append('order', options.order);

  const url = `/galleries/${id}${params.toString() ? `?${params.toString()}` : ''}`;
  const response = await api.get<GalleryDetail>(url);
  return response.data;
};

type CreateGalleryPayload =
  | string
  | {
      name?: string;
      shooting_date?: string | null;
      project_id?: string | null;
      project_position?: number;
      project_visibility?: 'listed' | 'direct_only';
    };

const createGallery = async (payload: CreateGalleryPayload): Promise<Gallery> => {
  const body = typeof payload === 'string' ? { name: payload } : payload;

  if (isDemoModeEnabled()) {
    return getDemoService().createGallery(body ?? {});
  }

  const response = await api.post<Gallery>('/galleries', body ?? {});
  return response.data;
};

const deleteGallery = async (id: string): Promise<void> => {
  const owner = uploadOwnerKey();
  if (isDemoModeEnabled()) await getDemoService().deleteGallery(id);
  else await api.delete(`/galleries/${id}`);
  publishDestinationDeletion({ owner, kind: 'gallery', id });
};
type UpdateGalleryPayload =
  | string
  | {
      name?: string;
      shooting_date?: string | null;
      public_sort_by?: GalleryPhotoSortBy;
      public_sort_order?: SortOrder;
      project_id?: string | null;
      project_position?: number;
      project_visibility?: 'listed' | 'direct_only';
      cover_photo_id?: string | null;
      cover_focal_x?: number;
      cover_focal_y?: number;
      cover_display_option?: CoverDisplayOption;
      title_font?: TitleFont;
      title_position?: TitlePosition;
      public_photo_spacing?: PhotoSpacing;
      public_color_scheme?: PublicColorScheme;
    };

const updateGallery = async (id: string, payload: UpdateGalleryPayload): Promise<Gallery> => {
  const body = typeof payload === 'string' ? { name: payload } : payload;

  if (isDemoModeEnabled()) {
    return getDemoService().updateGallery(id, body ?? {});
  }

  const response = await api.patch<Gallery>(`/galleries/${id}`, body ?? {});
  return response.data;
};

const setCoverPhoto = async (galleryId: string, photoId: string): Promise<Gallery> => {
  if (isDemoModeEnabled()) {
    return getDemoService().setCoverPhoto(galleryId, photoId);
  }

  const response = await api.post<Gallery>(`/galleries/${galleryId}/cover/${photoId}`);
  return response.data;
};

const clearCoverPhoto = async (galleryId: string): Promise<void> => {
  if (isDemoModeEnabled()) {
    await getDemoService().clearCoverPhoto(galleryId);
    return;
  }

  await api.delete(`/galleries/${galleryId}/cover`);
};

export const galleryService = {
  getGalleries,
  getGallery,
  createGallery,
  deleteGallery,
  updateGallery,
  setCoverPhoto,
  clearCoverPhoto,
};
