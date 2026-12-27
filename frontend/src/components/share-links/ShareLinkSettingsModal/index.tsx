import { t, useLocale } from '../../../i18n';
import { apiErrorFeedback, localizeError, type ErrorFeedback } from '../../../lib/errorHandling';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  FileText,
  LoaderCircle,
  PencilLine,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import type { SelectionConfigUpdateRequest, ShareLink } from '../../../types';
import { copyTextToClipboard } from '../../../lib/clipboard';
import { AppDrawer } from '../../ui/AppDrawer';
import { AppTabs } from '../../ui/AppTabs';
import { formatUtcDateTimeInputValue, parseUtcDateTimeInputValue } from '../shareLinkDateTime';
import type {
  PasswordMode,
  SelectionSettingsDraft,
  SettingsTabId,
  ShareLinkSettingsModalProps,
  TtlPreset,
} from './types';
import {
  DEFAULT_SELECTION_DRAFT,
  getSettingsTabs,
  SHARE_LINK_PASSWORD_MIN_LENGTH,
  SHARE_LINK_PASSWORD_MAX_BYTES,
} from './constants';
import {
  formatExpirySummary,
  isDefaultSelectionDraft,
  parseSelectionLimit,
  resolvePresetExpiry,
} from './utils';
import { LinkTab } from './LinkTab';
import { AccessTab } from './AccessTab';
import { SelectionTab } from './SelectionTab';

export type {
  ShareLinkSettingsMode,
  TtlPreset,
  SettingsTabId,
  PasswordMode,
  EditableShareLink,
  SelectionSettingsDraft,
  ShareLinkSettingsModalProps,
} from './types';

const nonFutureExpiryError = 'Choose a future expiration date and time (UTC).';

export const ShareLinkSettingsModal = ({
  isOpen,
  mode,
  galleryName,
  link,
  showSelectionSettings = mode === 'create',
  onClose,
  onCreate,
  onSave,
  onSaveSelectionConfig,
  onManageCreated,
}: ShareLinkSettingsModalProps) => {
  useLocale();
  const [label, setLabel] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [ttlPreset, setTtlPreset] = useState<TtlPreset>('none');
  const [customExpiresAt, setCustomExpiresAt] = useState('');
  const [passwordMode, setPasswordMode] = useState<PasswordMode>('none');
  const [password, setPassword] = useState('');
  const [selectionDraft, setSelectionDraft] = useState<SelectionSettingsDraft>(DEFAULT_SELECTION_DRAFT);
  const [createdLink, setCreatedLink] = useState<ShareLink | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isRetryingSelection, setIsRetryingSelection] = useState(false);
  const [error, setError] = useState<ErrorFeedback | null>(null);
  const [selectionSaveError, setSelectionSaveError] = useState<ErrorFeedback | null>(null);
  const [copied, setCopied] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTabId>('link');
  const labelInputRef = useRef<HTMLInputElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const copyResetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const formId = `${useId()}-share-link-settings-${mode}`;
  const expirationErrorId = error === nonFutureExpiryError ? `${formId}-expiration-error` : undefined;

  useEffect(
    () => () => {
      if (copyResetTimeoutRef.current) {
        clearTimeout(copyResetTimeoutRef.current);
      }
    },
    [],
  );

  const [lastResetKey, setLastResetKey] = useState<string | null>(null);
  const resetKey = isOpen ? `open|${mode}|${link?.id ?? 'new'}` : null;
  if (isOpen && lastResetKey !== resetKey) {
    setLastResetKey(resetKey);

    setError(null);
    setSelectionSaveError(null);
    setCopied(false);
    setCreatedLink(null);
    setSelectionDraft(DEFAULT_SELECTION_DRAFT);
    setActiveTab(mode === 'create' ? 'setup' : 'link');

    if (mode === 'edit' && link) {
      setLabel(link.label ?? '');
      setIsActive(link.is_active ?? true);
      setTtlPreset(link.expires_at ? 'custom' : 'none');
      setCustomExpiresAt(formatUtcDateTimeInputValue(link.expires_at));
      setPasswordMode(link.has_password ? 'keep' : 'none');
      setPassword('');
    } else {
      setLabel('');
      setIsActive(true);
      setTtlPreset('none');
      setCustomExpiresAt('');
      setPasswordMode('none');
      setPassword('');
    }
  } else if (!isOpen && lastResetKey !== null) {
    setLastResetKey(null);
  }

  useEffect(() => {
    if (createdLink && copyButtonRef.current) {
      copyButtonRef.current.focus();
    }
  }, [createdLink]);

  const resolvedExpiresAt = useMemo(
    () => resolvePresetExpiry(ttlPreset, customExpiresAt),
    [customExpiresAt, ttlPreset],
  );

  const selectionLimit = useMemo(
    () => parseSelectionLimit(selectionDraft.limit_value),
    [selectionDraft],
  );

  const selectionTitle = selectionDraft.list_title.trim();
  const selectionPayload = useMemo<SelectionConfigUpdateRequest>(
    () => ({
      is_enabled: selectionDraft.is_enabled,
      ...(selectionTitle ? { list_title: selectionTitle } : {}),
      limit_enabled: selectionDraft.limit_enabled,
      limit_value: selectionDraft.limit_enabled && selectionLimit !== null ? selectionLimit : null,
      allow_photo_comments: selectionDraft.allow_photo_comments,
      require_email: selectionDraft.require_email,
      require_phone: selectionDraft.require_phone,
      require_client_note: selectionDraft.require_client_note,
    }),
    [selectionDraft, selectionLimit, selectionTitle],
  );

  const normalizedLabel = label.trim();
  const normalizedPassword = password;
  const passwordByteLength = useMemo(() => new TextEncoder().encode(password).length, [password]);
  const passwordPayload = useMemo(() => {
    if (passwordMode === 'set') {
      return { password: normalizedPassword };
    }
    if (mode === 'edit' && passwordMode === 'clear') {
      return { password_clear: true };
    }
    return {};
  }, [mode, normalizedPassword, passwordMode]);

  const sharePayload = useMemo(
    () => ({
      label: normalizedLabel.length > 0 ? normalizedLabel : null,
      is_active: isActive,
      expires_at: resolvedExpiresAt,
      ...passwordPayload,
    }),
    [isActive, normalizedLabel, passwordPayload, resolvedExpiresAt],
  );

  const hasEditChanges = useMemo(() => {
    if (mode !== 'edit' || !link) {
      return true;
    }

    const currentExpiresAt = parseUtcDateTimeInputValue(
      formatUtcDateTimeInputValue(link.expires_at),
    );

    return (
      sharePayload.label !== (link.label ?? null) ||
      sharePayload.is_active !== (link.is_active ?? true) ||
      sharePayload.expires_at !== currentExpiresAt ||
      passwordMode === 'set' ||
      passwordMode === 'clear'
    );
  }, [link, mode, passwordMode, sharePayload]);

  const hasInvalidCustomExpiry =
    ttlPreset === 'custom' &&
    customExpiresAt.trim().length > 0 &&
    parseUtcDateTimeInputValue(customExpiresAt) === null;
  const hasMissingCustomExpiry = ttlPreset === 'custom' && customExpiresAt.trim().length === 0;
  const hasInvalidSelectionLimit =
    selectionDraft.limit_enabled &&
    (selectionDraft.limit_value.trim().length === 0 || selectionLimit === null);
  const hasInvalidPassword =
    passwordMode === 'set' &&
    (password.trim().length === 0 ||
      password.length < SHARE_LINK_PASSWORD_MIN_LENGTH ||
      passwordByteLength > SHARE_LINK_PASSWORD_MAX_BYTES);
  const canSubmit =
    !isSaving &&
    !createdLink &&
    !hasInvalidCustomExpiry &&
    !hasMissingCustomExpiry &&
    !hasInvalidSelectionLimit &&
    !hasInvalidPassword &&
    (mode === 'create' || hasEditChanges);

  const publicUrl = createdLink ? `${window.location.origin}/share/${createdLink.id}` : '';

  const handleClose = () => {
    if (isSaving || isRetryingSelection) {
      return;
    }
    onClose();
  };

  const handleSubmit = async () => {
    if (!canSubmit) {
      return;
    }
    if (
      ttlPreset === 'custom' &&
      resolvedExpiresAt !== null &&
      Date.parse(resolvedExpiresAt) <= Date.now()
    ) {
      setError(nonFutureExpiryError);
      return;
    }

    setError(null);
    setSelectionSaveError(null);
    setIsSaving(true);

    try {
      if (mode === 'create') {
        if (!onCreate) {
          throw new Error('Create handler is unavailable.');
        }

        const created = await onCreate(sharePayload);

        if (
          showSelectionSettings &&
          onSaveSelectionConfig &&
          !isDefaultSelectionDraft(selectionDraft)
        ) {
          try {
            await onSaveSelectionConfig(created.id, selectionPayload);
          } catch (err) {
            setSelectionSaveError(apiErrorFeedback(err, 'Link was created, but selection settings were not saved.'));
            setCreatedLink(created);
            return;
          }
        }
        onClose();
        return;
      }

      if (!onSave) {
        throw new Error('Save handler is unavailable.');
      }
      await onSave(sharePayload);
      onClose();
    } catch (err) {
      setError(apiErrorFeedback(err, 'Failed to save share link settings.'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubmitForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleSubmit();
  };

  const handleRetrySelectionSave = async () => {
    if (!createdLink || !onSaveSelectionConfig) {
      return;
    }

    setIsRetryingSelection(true);
    setSelectionSaveError(null);

    try {
      await onSaveSelectionConfig(createdLink.id, selectionPayload);
      onClose();
    } catch (err) {
      setSelectionSaveError(apiErrorFeedback(err, 'Failed to save selection settings.'));
    } finally {
      setIsRetryingSelection(false);
    }
  };

  const handleCopyCreatedLink = async () => {
    if (!publicUrl) {
      return;
    }

    const copiedToClipboard = await copyTextToClipboard(publicUrl);
    if (!copiedToClipboard) {
      return;
    }

    setCopied(true);
    if (copyResetTimeoutRef.current) {
      clearTimeout(copyResetTimeoutRef.current);
    }
    copyResetTimeoutRef.current = setTimeout(() => {
      setCopied(false);
      copyResetTimeoutRef.current = null;
    }, 2000);
  };

  const title = mode === 'create' ? t('Create share link') : t('Edit share link');
  const description =
    mode === 'create'
      ? galleryName
        ? t('Set up public access for {name}', { name: galleryName })
        : t('Set up public access before creating the link')
      : t('Update label, availability, and expiration');

  const reviewPanel = (
    <section className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-text">{t('Review')}</h3>
        <p className="text-xs text-muted">{t('Confirm the public state before saving.')}</p>
      </div>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div className="rounded-2xl border border-border/50 bg-surface-1 px-4 py-3 dark:bg-surface-dark-1">
          <dt className="text-xs font-semibold uppercase text-muted">{t('Label')}</dt>
          <dd className="mt-1 text-text">{normalizedLabel || t('Untitled share link')}</dd>
        </div>
        <div className="rounded-2xl border border-border/50 bg-surface-1 px-4 py-3 dark:bg-surface-dark-1">
          <dt className="text-xs font-semibold uppercase text-muted">{t('Public access')}</dt>
          <dd className="mt-1 text-text">{isActive ? t('Active') : t('Paused')}</dd>
        </div>
        <div className="rounded-2xl border border-border/50 bg-surface-1 px-4 py-3 dark:bg-surface-dark-1">
          <dt className="text-xs font-semibold uppercase text-muted">{t('Expiration')}</dt>
          <dd className="mt-1 text-text">{formatExpirySummary(resolvedExpiresAt)}</dd>
        </div>
        <div className="rounded-2xl border border-border/50 bg-surface-1 px-4 py-3 dark:bg-surface-dark-1">
          <dt className="text-xs font-semibold uppercase text-muted">{t('Password')}</dt>
          <dd className="mt-1 text-text">
            {passwordMode === 'set'
              ? t('Required')
              : passwordMode === 'clear' || passwordMode === 'none'
                ? t('Not required')
                : t('Current password kept')}
          </dd>
        </div>
        <div className="rounded-2xl border border-border/50 bg-surface-1 px-4 py-3 dark:bg-surface-dark-1">
          <dt className="text-xs font-semibold uppercase text-muted">{t('Selection')}</dt>
          <dd className="mt-1 text-text">
            {showSelectionSettings && selectionDraft.is_enabled ? t('Enabled') : t('Off')}
          </dd>
        </div>
      </dl>
    </section>
  );

  const linkPanel = (
    <LinkTab
      label={label}
      setLabel={setLabel}
      normalizedLabel={normalizedLabel}
      isSaving={isSaving}
      labelInputRef={labelInputRef}
    />
  );

  const accessPanel = (
    <AccessTab
      mode={mode}
      isActive={isActive}
      setIsActive={setIsActive}
      ttlPreset={ttlPreset}
      setTtlPreset={(value) => {
        setTtlPreset(value);
        if (error === nonFutureExpiryError) setError(null);
      }}
      customExpiresAt={customExpiresAt}
      expirationErrorId={expirationErrorId}
      setCustomExpiresAt={(value) => {
        setCustomExpiresAt(value);
        if (error === nonFutureExpiryError) setError(null);
      }}
      passwordMode={passwordMode}
      setPasswordMode={setPasswordMode}
      password={password}
      setPassword={setPassword}
      link={link}
      isSaving={isSaving}
    />
  );

  const selectionPanel = showSelectionSettings ? (
    <SelectionTab
      selectionDraft={selectionDraft}
      setSelectionDraft={setSelectionDraft}
      isSaving={isSaving}
    />
  ) : null;

  const setupPanel = (
    <div className="space-y-6">
      {linkPanel}
      {accessPanel}
    </div>
  );

  const tabItems = (
    mode === 'create'
      ? [
          { id: 'setup' as const, label: t('Setup'), Icon: FileText, panel: setupPanel },
          ...(showSelectionSettings && selectionPanel
            ? [
                {
                  id: 'selection' as const,
                  label: t('Selection'),
                  Icon: Users,
                  panel: selectionPanel,
                },
              ]
            : []),
          { id: 'review' as const, label: t('Review'), Icon: Sparkles, panel: reviewPanel },
        ]
      : getSettingsTabs().filter((tab) => !(tab.createOnly && !showSelectionSettings)).map(
          ({ id, label: tabLabel, Icon }) => ({
            id,
            label: tabLabel,
            Icon,
            panel:
              id === 'link'
                ? linkPanel
                : id === 'access'
                  ? accessPanel
                  : id === 'selection'
                    ? selectionPanel
                    : reviewPanel,
          }),
        )
  ).map(({ id, label: tabLabel, Icon, panel }) => ({
    key: id,
    tabClassName: ({ selected }: { selected: boolean }) =>
      `flex items-center gap-2 border-b-2 px-4 py-3 text-sm font-semibold transition-all duration-200 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-inset ${
        selected ? 'border-accent text-accent' : 'border-transparent text-muted hover:text-text'
      }`,
    tab: (
      <>
        <Icon className="h-4 w-4" />
        {tabLabel}
      </>
    ),
    panel,
  }));

  const drawerFooter = createdLink ? undefined : (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <button
        type="button"
        onClick={handleClose}
        className="rounded-xl border border-border/50 px-4 py-2.5 text-sm font-semibold text-text transition-colors hover:bg-surface-1"
        disabled={isSaving}
      >
        {t('Cancel')}
      </button>
      <button
        type="submit"
        form={formId}
        className="inline-flex items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-60"
        disabled={!canSubmit}
      >
        {isSaving ? (
          <LoaderCircle className="h-4 w-4 animate-spin" />
        ) : (
          <Share2 className="h-4 w-4" />
        )}
        {mode === 'create' ? t('Create link') : t('Save changes')}
      </button>
    </div>
  );

  return (
    <AppDrawer
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
      canClose={!isSaving && !isRetryingSelection}
      width="lg"
      title={title}
      description={description}
      eyebrow={mode === 'create' ? t('Public delivery') : t('Link settings')}
      icon={mode === 'create' ? <Share2 className="h-5 w-5" /> : <PencilLine className="h-5 w-5" />}
      initialFocusRef={labelInputRef}
      bodyClassName="p-0 md:px-0 md:py-0"
      footer={drawerFooter}
      closeLabel={t('Close share link settings')}
    >
      {createdLink ? (
        <div className="space-y-5 px-5 py-5 sm:px-6">
          <div className="rounded-2xl border border-success/30 bg-success/10 px-4 py-4 text-success">
            <div className="flex items-center gap-2 font-semibold">
              <Check className="h-5 w-5" />
              {t('Share link created')}
            </div>
            <p className="mt-2 break-all text-sm text-text">{publicUrl}</p>
          </div>

          {selectionSaveError ? (
            <div className="rounded-2xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">
              <p role="alert">{localizeError(selectionSaveError)}</p>
              <button
                type="button"
                onClick={() => void handleRetrySelectionSave()}
                disabled={isRetryingSelection}
                className="mt-3 inline-flex items-center gap-2 rounded-xl border border-danger/30 px-3 py-2 text-xs font-semibold transition-colors hover:bg-danger/10 disabled:opacity-60"
              >
                {isRetryingSelection ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
                {t('Retry selection settings')}
              </button>
            </div>
          ) : null}

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <button
              ref={copyButtonRef}
              type="button"
              onClick={() => void handleCopyCreatedLink()}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent/90"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? t('Copied') : t('Copy link')}
            </button>
            <a
              href={publicUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-border/50 bg-surface-1 px-4 py-2.5 text-sm font-semibold text-text transition-colors hover:border-accent/40"
            >
              <ExternalLink className="h-4 w-4" />
              {t('Open public view')}
            </a>
            {onManageCreated ? (
              <button
                type="button"
                onClick={() => onManageCreated(createdLink.id)}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-border/50 bg-surface-1 px-4 py-2.5 text-sm font-semibold text-text transition-colors hover:border-accent/40"
              >
                <SlidersHorizontal className="h-4 w-4" />
                {t('Manage analytics')}
              </button>
            ) : null}
            <button
              type="button"
              onClick={handleClose}
              className="inline-flex items-center justify-center rounded-xl border border-border/50 px-4 py-2.5 text-sm font-semibold text-text transition-colors hover:bg-surface-1"
            >
              {t('Close')}
            </button>
          </div>
        </div>
      ) : (
        <form id={formId} onSubmit={handleSubmitForm}>
          <button
            type="submit"
            className="sr-only"
            tabIndex={-1}
            aria-label={t('Submit share link form')}
          />
          <AppTabs
            items={tabItems}
            selectedKey={activeTab}
            onChange={setActiveTab}
            preserveInactivePanels
            listClassName="share-link-tabs sticky top-0 z-10 flex shrink-0 gap-0 overflow-x-auto border-b border-border/50 bg-surface/95 px-1 backdrop-blur-xl dark:border-border/40 sm:gap-1 sm:px-4"
            defaultPanelClassName="px-4 py-4 sm:px-6 sm:py-5"
          />

          <div className="space-y-2 px-4 pb-4 sm:px-6">
            {hasMissingCustomExpiry ? (
              <p className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
                {t('Choose a custom expiration date or select another TTL.')}
              </p>
            ) : null}
            {hasInvalidCustomExpiry ? (
              <p className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
                {t('Enter a valid expiration date and time.')}
              </p>
            ) : null}
            {hasInvalidSelectionLimit ? (
              <p className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
                {t('Selection limit must be at least 1.')}
              </p>
            ) : null}
            {hasInvalidPassword ? (
              <p className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
                {t('Share password must be non-blank, at least 8 characters, and at most 72 UTF-8 bytes.')}
              </p>
            ) : null}
            {error ? (
              <p
                id={expirationErrorId}
                role="alert"
                className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger"
              >
                {localizeError(error)}
              </p>
            ) : null}
          </div>
        </form>
      )}
    </AppDrawer>
  );
};
