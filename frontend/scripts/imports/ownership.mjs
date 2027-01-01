export const APP = Symbol('app');
export const SHARED = Symbol('shared');

// Legacy UI directories retain their capability until a reason to move them arises.
const componentOwners = {
  ui: SHARED, dialog: SHARED, a11y: SHARED, dashboard: 'project-dashboard',
  gallery: 'gallery-management', 'gallery-appearance': 'appearance',
  'project-page': 'project-management', 'upload-confirm': 'upload-ui', upload: 'upload-ui',
  command: 'commands', 'share-link-detail': 'sharing', 'share-links': 'sharing',
  'share-links-dashboard': 'sharing',
};
const shell = new Set(['AppToaster', 'Layout', 'WorkspaceSidebar', 'RouteTransition', 'RequireAuth', 'ThemeInitializer', 'ReadabilityInitializer', 'DeferredLenis', 'ErrorBoundary']);
const roots = { PhotoUploader: 'upload-ui', PhotoRenameModal: 'gallery-management', ProfileModal: 'profile', AuthLayout: 'auth', ConfirmationModal: 'confirmation', ProgressiveSlide: 'lightbox' };
const hookOwners = { usePhotoUpload: 'upload', useGalleryActions: 'gallery-management', usePhotoRotation: 'gallery-management', useRotationPreviews: 'gallery-management', usePublicGallery: 'public-gallery', usePublicGalleryShare: 'public-gallery', usePublicSelection: 'public-gallery', useProfileActions: 'profile', useDashboardProjectModals: 'project-dashboard' };

export function owner(file) {
  const [root, sub, nested] = file.split('/');
  if (root === 'app' || root === 'pages' || root === 'App.tsx' || root === 'main.tsx') return APP;
  if (root === 'features') return sub;
  if (root === 'hooks') return hookOwners[sub.split('.')[0]] ?? SHARED;
  if (root === 'components') {
    if (nested) return componentOwners[sub] ?? sub;
    const name = sub.split('.')[0];
    return shell.has(name) ? APP : (roots[name] ?? SHARED);
  }
  return SHARED;
}

// Reviewed, independently consumed leaves; exporting a symbol doesn't implicitly
// grant another feature access to its implementation.
export const publicLeaves = new Set([
  'features/upload/intake.ts', 'features/commands/command.ts',
  'features/upload/sessionMetadata.ts',
  'components/public-gallery/PublicGalleryPresentation.tsx',
  'features/public-gallery/usePublicGalleryGrid.ts', 'features/public-gallery/galleryAppearance.ts',
  'features/public-gallery/publicPhotoGridLayout.ts', 'features/gallery-management/GalleryNameEditor.tsx',
  'features/confirmation/useConfirmation.tsx', 'features/lightbox/usePhotoLightbox.tsx',
]);
