import { api } from '../lib/api';
import { isDemoModeEnabled } from '../lib/demoMode';
import { getDemoService } from './demoService';
import { publishDestinationDeletion, uploadOwnerKey } from './uploadDestinationDeletion';
import type {
  CreateProjectRequest,
  GalleryPhoto,
  Project,
  ProjectDetail,
  ProjectListQueryOptions,
  ProjectListResponse,
  PublicationRequestResponse,
  UpdateProjectRequest,
} from '../types';
const normalizeProjectListOptions = (
  options?: ProjectListQueryOptions | string,
): ProjectListQueryOptions => {
  if (typeof options === 'string') {
    return { search: options };
  }
  return options ?? {};
};

const getProjects = async (
  page = 1,
  size = 10,
  options?: ProjectListQueryOptions | string,
): Promise<ProjectListResponse> => {
  const normalizedOptions = normalizeProjectListOptions(options);

  if (isDemoModeEnabled()) {
    return getDemoService().getProjects(page, size, normalizedOptions);
  }

  const params = new URLSearchParams({
    page: page.toString(),
    size: size.toString(),
  });
  if (normalizedOptions.search?.trim()) {
    params.set('search', normalizedOptions.search.trim());
  }
  if (normalizedOptions.sort_by) {
    params.set('sort_by', normalizedOptions.sort_by);
  }
  if (normalizedOptions.order) {
    params.set('order', normalizedOptions.order);
  }

  const response = await api.get<ProjectListResponse>(`/projects?${params.toString()}`);
  return response.data;
};

const getProject = async (projectId: string): Promise<ProjectDetail> => {
  if (isDemoModeEnabled()) {
    return getDemoService().getProject(projectId);
  }
  const response = await api.get<ProjectDetail>(`/projects/${projectId}`);
  return response.data;
};

const createProject = async (payload: CreateProjectRequest): Promise<Project> => {
  if (isDemoModeEnabled()) {
    return getDemoService().createProject(payload);
  }
  const response = await api.post<Project>('/projects', payload ?? {});
  return response.data;
};

const updateProject = async (
  projectId: string,
  payload: UpdateProjectRequest,
): Promise<Project> => {
  if (isDemoModeEnabled()) {
    return getDemoService().updateProject(projectId, payload);
  }
  const response = await api.patch<Project>(`/projects/${projectId}`, payload);
  return response.data;
};

const deleteProject = async (projectId: string): Promise<void> => {
  const owner = uploadOwnerKey();
  if (isDemoModeEnabled()) await getDemoService().deleteProject(projectId);
  else await api.delete(`/projects/${projectId}`);
  publishDestinationDeletion({ owner, kind: 'project', id: projectId });
};

const reorderProjects = async (projectIds: string[]): Promise<void> => {
  if (isDemoModeEnabled()) {
    await getDemoService().reorderProjects(projectIds);
    return;
  }

  await api.patch('/projects/reorder', {
    project_ids: projectIds,
  });
};

const createProjectGallery = async (
  projectId: string,
  payload: {
    name?: string;
    shooting_date?: string | null;
    public_sort_by?: 'uploaded_at' | 'original_filename' | 'file_size';
    public_sort_order?: 'asc' | 'desc';
    project_position?: number;
    project_visibility?: 'listed' | 'direct_only';
  },
) => {
  if (isDemoModeEnabled()) {
    return getDemoService().createProjectGallery(projectId, payload);
  }
  const response = await api.post(`/projects/${projectId}/galleries`, payload ?? {});
  return response.data;
};

const reorderProjectGalleries = async (projectId: string, galleryIds: string[]): Promise<void> => {
  if (isDemoModeEnabled()) {
    await getDemoService().reorderProjectGalleries(projectId, galleryIds);
    return;
  }

  await api.put(`/projects/${projectId}/galleries/reorder`, {
    gallery_ids: galleryIds,
  });
};

const getProjectPhotos = async (
  projectId: string,
  opts: { limit?: number; offset?: number; listed_only?: boolean } = {},
): Promise<{ photos: GalleryPhoto[]; total: number }> => {
  if (isDemoModeEnabled()) {
    return getDemoService().getProjectPhotos(projectId, opts);
  }
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set('limit', opts.limit.toString());
  if (opts.offset !== undefined) params.set('offset', opts.offset.toString());
  if (opts.listed_only) params.set('listed_only', 'true');
  const response = await api.get<{ photos: GalleryPhoto[]; total: number }>(
    `/projects/${projectId}/photos?${params.toString()}`,
  );
  return response.data;
};

const requestProjectPublication = async (
  projectId: string,
): Promise<PublicationRequestResponse> => {
  if (isDemoModeEnabled()) return getDemoService().requestProjectPublication(projectId);
  return (
    await api.post<PublicationRequestResponse>(`/projects/${projectId}/publication`)
  ).data;
};

export const projectService = {
  getProjects,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  reorderProjects,
  createProjectGallery,
  reorderProjectGalleries,
  getProjectPhotos,
  requestProjectPublication,
};
