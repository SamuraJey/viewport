import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode, type RefObject } from 'react';
import { Link, MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

type MockPopoverCloseTarget = HTMLElement | RefObject<HTMLElement | null>;
type MockPopoverClose = (focusableElement?: MockPopoverCloseTarget) => void;
type MockPopoverPanel = ReactNode | ((close: MockPopoverClose) => ReactNode);

vi.mock('../../../components/ui/AppPopover', () => {
  return {
    AppPopover: ({
      className,
      buttonClassName,
      buttonAriaLabel,
      buttonContent,
      buttonRef,
      panelClassName,
      panel,
      panelFocus = false,
    }: {
      className?: string;
      buttonClassName?: string | ((open: boolean) => string);
      buttonAriaLabel?: string;
      buttonContent: ReactNode | ((open: boolean) => ReactNode);
      buttonRef?: RefObject<HTMLButtonElement | null>;
      panelClassName?: string;
      panel: MockPopoverPanel;
      panelFocus?: boolean;
    }) => {
      const [open, setOpen] = useState(false);
      const close: MockPopoverClose = (focusableElement) => {
        setOpen(false);
        const element =
          focusableElement && 'current' in focusableElement
            ? focusableElement.current
            : focusableElement;
        element?.focus();
      };

      return (
        <div className={className}>
          <button
            type="button"
            ref={buttonRef}
            aria-expanded={open}
            aria-label={buttonAriaLabel}
            className={
              typeof buttonClassName === 'function' ? buttonClassName(open) : buttonClassName
            }
            onClick={() => setOpen((previousOpen) => !previousOpen)}
          >
            {typeof buttonContent === 'function' ? buttonContent(open) : buttonContent}
          </button>

          {open ? (
            <div className={panelClassName} tabIndex={panelFocus ? -1 : undefined}>
              {typeof panel === 'function' ? panel(close) : panel}
            </div>
          ) : null}
        </div>
      );
    },
  };
});

import { GalleryHeader } from '../../../components/gallery/GalleryHeader';
import { changeLocale } from '../../../i18n';

const gallery = {
  id: 'gallery-1',
  name: 'Portfolio Session',
  created_at: '2024-01-01T10:00:00Z',
  total_size_bytes: 37035,
} as any;

const createProps = () => ({
  gallery,
  visiblePhotoCount: 3,
  totalPhotoCount: 5,
  isLoadingPhotos: false,
  shootingDateInput: '2024-01-01',
  onShootingDateChange: vi.fn(),
  isSavingShootingDate: false,
  publicSortBy: 'original_filename' as const,
  publicSortOrder: 'asc' as const,
  onPublicSortChange: vi.fn(),
  isSavingPublicSortSettings: false,
  searchValue: '',
  searchOpen: false,
  onSearchOpenChange: vi.fn(),
  sortBy: 'uploaded_at' as const,
  sortOrder: 'desc' as const,
  onDeleteGallery: vi.fn(),
  onSearchChange: vi.fn(),
  onSortChange: vi.fn(),
});

describe('GalleryHeader', () => {
  afterEach(async () => { await act(() => changeLocale('en-US')); });

  it('opens search with focus and clears the filter when closed', async () => {
    const user = userEvent.setup();
    const props = createProps();
    const ControlledHeader = () => {
      const [searchOpen, setSearchOpen] = useState(false);
      return (
        <GalleryHeader {...props} searchOpen={searchOpen} onSearchOpenChange={setSearchOpen} />
      );
    };
    render(
      <MemoryRouter>
        <ControlledHeader />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: 'Search photos' }));
    const search = screen.getByRole('searchbox', { name: 'Search by filename' });
    expect(search).toHaveFocus();
    await user.type(search, 'a');
    expect(props.onSearchChange).toHaveBeenCalledWith('a');
    await user.click(screen.getByRole('button', { name: 'Close photo search' }));
    expect(props.onSearchChange).toHaveBeenLastCalledWith('');
    expect(screen.getByRole('button', { name: 'Search photos' })).toHaveFocus();
  });

  it('keeps URL search visible and exposes gallery details on demand', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <GalleryHeader {...createProps()} searchValue="portrait" />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Close photo search' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByRole('searchbox', { name: 'Search by filename' })).toHaveValue('portrait');
    const details = screen.getByRole('button', { name: /Details/ });
    const metadata = document.getElementById('gallery-metadata');

    expect(metadata).toHaveClass('hidden');
    expect(details).toHaveAttribute('aria-expanded', 'false');
    await user.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(metadata).not.toHaveClass('hidden');
  });

  it('opens the public sort popover from the button', async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <GalleryHeader {...createProps()} />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: /public sort/i }));

    expect(screen.getByRole('group', { name: /public sort/i })).toBeInTheDocument();
  });

  it('keeps the public sort popover and its selected value while translating its options', async () => {
    const user = userEvent.setup();
    const onPublicSortChange = vi.fn();

    render(
      <MemoryRouter>
        <GalleryHeader {...createProps()} onPublicSortChange={onPublicSortChange} />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: /public sort/i }));
    expect(screen.getByRole('button', { name: 'Filename (A to Z)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await act(() => changeLocale('ru-RU'));

    expect(screen.getByRole('button', { name: 'Имя файла: по возрастанию' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Размер: сначала маленькие' }));
    expect(screen.queryByRole('group', { name: 'Порядок фото для посетителей' })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(onPublicSortChange).toHaveBeenCalledWith({ sortBy: 'file_size', sortOrder: 'asc' });
    });
  });

  it('opens the public sort popover from the global event without toggling it closed', async () => {
    const addEventListenerSpy = vi.spyOn(window, 'addEventListener');

    render(
      <MemoryRouter>
        <GalleryHeader {...createProps()} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(addEventListenerSpy).toHaveBeenCalledWith(
        'gallery:open-public-sort',
        expect.any(Function),
      );
    });
    addEventListenerSpy.mockRestore();

    await act(async () => {
      window.dispatchEvent(new Event('gallery:open-public-sort'));
    });

    await waitFor(() => {
      expect(screen.getByRole('group', { name: /public sort/i })).toBeInTheDocument();
    });

    await act(async () => {
      window.dispatchEvent(new Event('gallery:open-public-sort'));
    });

    expect(screen.getByRole('group', { name: /public sort/i })).toBeInTheDocument();
  });

  it('keeps project settings and gallery navigation in the overflow menu', async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <GalleryHeader
          {...createProps()}
          settingsHref="/projects/project-1"
          projectNavigation={
            <div>
              <Link to="/projects/project-1/galleries/gallery-1">Portfolio Session</Link>
              <Link to="/projects/project-1/galleries/gallery-2">Second Gallery</Link>
            </div>
          }
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: /more gallery actions/i });
    await user.click(trigger);

    expect(await screen.findByRole('link', { name: /project settings/i })).toHaveAttribute(
      'href',
      '/projects/project-1',
    );
    expect(screen.getByRole('link', { name: 'Portfolio Session' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Second Gallery' })).toBeInTheDocument();
  });

  it('requests publication files from the overflow menu with a busy state', async () => {
    const user = userEvent.setup();
    const onPreparePublication = vi.fn();

    const { unmount } = render(
      <MemoryRouter>
        <GalleryHeader
          {...createProps()}
          onPreparePublication={onPreparePublication}
          isPreparingPublication
        />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: /more gallery actions/i }));
    const action = await screen.findByRole('button', { name: 'Prepare publication files' });
    expect(action).toBeDisabled();
    await user.click(action);
    expect(onPreparePublication).not.toHaveBeenCalled();
    unmount();

    render(
      <MemoryRouter>
        <GalleryHeader {...createProps()} onPreparePublication={onPreparePublication} />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: /more gallery actions/i }));
    const enabled = await screen.findByRole('button', { name: 'Prepare publication files' });
    await user.click(enabled);
    expect(onPreparePublication).toHaveBeenCalledTimes(1);
  });

  it('closes the overflow menu with Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <GalleryHeader {...createProps()} />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: /more gallery actions/i });
    await user.click(trigger);

    const deleteButton = await screen.findByRole('button', { name: /delete gallery/i });

    deleteButton.focus();
    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /delete gallery/i })).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it('renders a share-gallery quick action when provided', async () => {
    const user = userEvent.setup();
    const onCreateShareLink = vi.fn();

    render(
      <MemoryRouter>
        <GalleryHeader
          {...createProps()}
          onCreateShareLink={onCreateShareLink}
          shareLinkCount={3}
        />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: /share gallery/i }));

    expect(onCreateShareLink).toHaveBeenCalledTimes(1);
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  describe('upload split action', () => {
    it('calls onAddPhotos from the main button in a single click', async () => {
      const user = userEvent.setup();
      const onAddPhotos = vi.fn();
      const onAddFolder = vi.fn();

      render(
        <MemoryRouter>
          <GalleryHeader {...createProps()} onAddPhotos={onAddPhotos} onAddFolder={onAddFolder} />
        </MemoryRouter>,
      );

      await user.click(screen.getByLabelText('Add photos'));

      expect(onAddPhotos).toHaveBeenCalledTimes(1);
      expect(onAddFolder).not.toHaveBeenCalled();
      // A single click on the main button must not open the options menu.
      expect(screen.queryByLabelText('Upload options')).not.toBeInTheDocument();
    });

    it('opens the upload menu and calls onAddFolder from the folder action', async () => {
      const user = userEvent.setup();
      const onAddPhotos = vi.fn();
      const onAddFolder = vi.fn();

      render(
        <MemoryRouter>
          <GalleryHeader {...createProps()} onAddPhotos={onAddPhotos} onAddFolder={onAddFolder} />
        </MemoryRouter>,
      );

      await user.click(screen.getByLabelText('Add photos or folder'));
      expect(screen.getByLabelText('Upload options')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Upload files' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Upload folder' })).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Upload folder' }));

      expect(onAddFolder).toHaveBeenCalledTimes(1);
      expect(onAddPhotos).not.toHaveBeenCalled();
      // The panel closes once an action is chosen.
      await waitFor(() => {
        expect(screen.queryByLabelText('Upload options')).not.toBeInTheDocument();
      });
    });

    it('calls onAddPhotos from the menu files action', async () => {
      const user = userEvent.setup();
      const onAddPhotos = vi.fn();
      const onAddFolder = vi.fn();

      render(
        <MemoryRouter>
          <GalleryHeader {...createProps()} onAddPhotos={onAddPhotos} onAddFolder={onAddFolder} />
        </MemoryRouter>,
      );

      await user.click(screen.getByLabelText('Add photos or folder'));
      await user.click(await screen.findByRole('button', { name: 'Upload files' }));

      expect(onAddPhotos).toHaveBeenCalledTimes(1);
      expect(onAddFolder).not.toHaveBeenCalled();
    });

    it('closes the upload menu with Escape and returns focus to the trigger', async () => {
      const user = userEvent.setup();
      const onAddFolder = vi.fn();

      render(
        <MemoryRouter>
          <GalleryHeader {...createProps()} onAddPhotos={vi.fn()} onAddFolder={onAddFolder} />
        </MemoryRouter>,
      );

      const trigger = screen.getByLabelText('Add photos or folder');
      await user.click(trigger);
      const folderAction = await screen.findByRole('button', { name: 'Upload folder' });

      folderAction.focus();
      await user.keyboard('{Escape}');

      await waitFor(() => {
        expect(screen.queryByLabelText('Upload options')).not.toBeInTheDocument();
      });
      expect(trigger).toHaveFocus();
      expect(onAddFolder).not.toHaveBeenCalled();
    });

    it('hides the folder action when onAddFolder is not provided', () => {
      render(
        <MemoryRouter>
          <GalleryHeader {...createProps()} onAddPhotos={vi.fn()} />
        </MemoryRouter>,
      );

      expect(screen.getByLabelText('Add photos')).toBeInTheDocument();
      // The split chevron and its menu are absent without a folder handler.
      expect(screen.queryByLabelText('Add photos or folder')).not.toBeInTheDocument();
    });
  });
});
