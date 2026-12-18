import { api } from '../lib/api';
import { isDemoModeEnabled } from '../lib/demoMode';
import type {
  AppearanceApplyConfirmation,
  AppearancePreview,
  AppearanceScope,
  AppearanceStyle,
  AppearanceTemplate,
  PreviewOptions,
} from '../types/appearance';
import { getDemoService } from './demoService';

export const appearanceService = {
  async getPreview(
    scope: AppearanceScope,
    id: string,
    options: PreviewOptions = {},
  ): Promise<AppearancePreview> {
    if (isDemoModeEnabled()) return getDemoService().getPreview(scope, id, options);
    const collection = scope === 'gallery' ? 'galleries' : 'projects';
    return (
      await api.get<AppearancePreview>(`/${collection}/${id}/appearance-preview`, {
        params: options,
      })
    ).data;
  },
  async listTemplates(): Promise<AppearanceTemplate[]> {
    if (isDemoModeEnabled()) return getDemoService().listTemplates();
    return (await api.get<AppearanceTemplate[]>('/appearance-templates')).data;
  },
  async createTemplate(name: string, style: AppearanceStyle): Promise<AppearanceTemplate> {
    if (isDemoModeEnabled()) return getDemoService().createTemplate(name, style);
    return (await api.post<AppearanceTemplate>('/appearance-templates', { name, style })).data;
  },
  async deleteTemplate(id: string): Promise<void> {
    if (isDemoModeEnabled()) return getDemoService().deleteTemplate(id);
    await api.delete(`/appearance-templates/${id}`);
  },
  async applyToGalleries(
    projectId: string,
    confirmation: AppearanceApplyConfirmation,
  ): Promise<{ applied_count: number }> {
    if (isDemoModeEnabled()) return getDemoService().applyToGalleries(projectId, confirmation);
    return (
      await api.post<{ applied_count: number }>(`/projects/${projectId}/appearance/apply`, confirmation)
    ).data;
  },
};
