import React, { useRef, useState } from 'react';
import { User, Lock, ShieldAlert } from 'lucide-react';

import { useProfileActions } from '../hooks/useProfileActions';
import { getAvatarInitials, stringToHue } from '../lib/avatar';
import { ProfileInfoSection } from './profile/ProfileInfoSection';
import { ProfilePasswordSection } from './profile/ProfilePasswordSection';
import { ProfileAccountDeletionDialog, ProfileDangerZoneSection } from './profile/ProfileDangerZoneSection';
import { AppDrawer } from './ui/AppDrawer';
import { AppTabs } from './ui/AppTabs';
import { LanguageSelect } from './LanguageSelect';
import { t, useLocale } from '../i18n';
import { localizeError } from '../lib/errorHandling';
import { isDemoModeEnabled } from '../lib/demoMode';

type TabId = 'profile' | 'security' | 'account';

export interface ProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const ProfileModal: React.FC<ProfileModalProps> = React.memo(({ isOpen, onClose }) => {
  useLocale();
  const TABS: { id: TabId; label: string; Icon: React.ElementType }[] = [
    { id: 'profile', label: t('Profile'), Icon: User },
    { id: 'security', label: t('Security'), Icon: Lock },
    { id: 'account', label: t('Account'), Icon: ShieldAlert },
  ];
  const {
    email,
    displayName,
    setDisplayName,
    currentPassword,
    setCurrentPassword,
    newPassword,
    setNewPassword,
    confirmPassword,
    setConfirmPassword,
    error,
    savingProfile,
    changingPassword,
    storageUsed,
    storageQuota,
    storagePercent,
    handleProfileSave,
    handlePasswordChange,
    handleLogout,
    deletingAccount,
    handleAccountDeletion,
  } = useProfileActions(isOpen, onClose);

  const [activeTab, setActiveTab] = useState<TabId>('profile');
  const [showAccountDeletion, setShowAccountDeletion] = useState(false);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  const isDemo = isDemoModeEnabled();
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const confirmPassRef = useRef<HTMLInputElement>(null);
  const languageButtonRef = useRef<HTMLButtonElement>(null);

  const [showStorageTooltip, setShowStorageTooltip] = useState(false);
  const [wasOpen, setWasOpen] = useState(false);

  const initials = getAvatarInitials(displayName, email);
  const avatarHue = stringToHue(email || displayName);

  // Reset tab to profile when modal opens
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    setShowAccountDeletion(false);
    if (isOpen) {
      setActiveTab('profile');
    }
  }

  const errorMessage = localizeError(error);

  const profilePanel = (
    <>
      {error && (
        <div className="mb-5 flex items-start gap-3 rounded-xl border border-danger/20 bg-danger/10 p-4">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
          <div className="flex-1">
            <p className="font-semibold text-danger">{t('Error')}</p>
            <p role="alert" className="mt-0.5 text-sm font-medium text-danger/80">{errorMessage}</p>
          </div>
        </div>
      )}

      <ProfileInfoSection
        email={email}
        displayName={displayName}
        storageUsed={storageUsed}
        storageQuota={storageQuota}
        storagePercent={storagePercent}
        showStorageTooltip={showStorageTooltip}
        savingProfile={savingProfile}
        firstFieldRef={firstFieldRef}
        setDisplayName={setDisplayName}
        setShowStorageTooltip={setShowStorageTooltip}
        onProfileSave={handleProfileSave}
      />
      <div className="mt-5 flex items-center justify-between gap-3 border-t border-border pt-4">
        <span className="text-sm font-medium text-text">{t('Language')}</span>
        <LanguageSelect
          placement="drawer"
          buttonRef={languageButtonRef}
          disabled={savingProfile || changingPassword}
        />
      </div>
    </>
  );

  const securityPanel = (
    <>
      {error && (
        <div className="mb-5 flex items-start gap-3 rounded-xl border border-danger/20 bg-danger/10 p-4">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
          <div className="flex-1">
            <p className="font-semibold text-danger">{t('Error')}</p>
            <p role="alert" className="mt-0.5 text-sm font-medium text-danger/80">{errorMessage}</p>
          </div>
        </div>
      )}

      <ProfilePasswordSection
        currentPassword={currentPassword}
        newPassword={newPassword}
        confirmPassword={confirmPassword}
        showCurrentPassword={showCurrentPassword}
        showNewPassword={showNewPassword}
        showConfirmPassword={showConfirmPassword}
        changingPassword={changingPassword}
        confirmPassRef={confirmPassRef}
        setCurrentPassword={setCurrentPassword}
        setNewPassword={setNewPassword}
        setConfirmPassword={setConfirmPassword}
        setShowCurrentPassword={setShowCurrentPassword}
        setShowNewPassword={setShowNewPassword}
        setShowConfirmPassword={setShowConfirmPassword}
        onChangePassword={handlePasswordChange}
      />
    </>
  );

  const accountPanel = (
    <>
      {error && (
        <div className="mb-5 flex items-start gap-3 rounded-xl border border-danger/20 bg-danger/10 p-4">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
          <div className="flex-1">
            <p className="font-semibold text-danger">{t('Error')}</p>
            <p role="alert" className="mt-0.5 text-sm font-medium text-danger/80">{errorMessage}</p>
          </div>
        </div>
      )}

      <ProfileDangerZoneSection
        isDemo={isDemo}
        deleteDisabled={savingProfile || changingPassword}
        onRequestDelete={() => setShowAccountDeletion(true)}
        deleteButtonRef={deleteButtonRef}
        onLogout={handleLogout}
      />
    </>
  );

  const tabItems = TABS.map(({ id, label, Icon }) => ({
    key: id,
    tabClassName: ({ selected }: { selected: boolean }) =>
      `flex items-center gap-2 border-b-2 px-4 py-3 text-sm font-semibold transition-all duration-200 focus:outline-hidden focus-visible:ring-[3px] focus-visible:ring-accent focus-visible:ring-inset ${
        selected
          ? id === 'account'
            ? 'border-danger text-danger'
            : 'border-accent text-accent'
          : 'border-transparent text-muted hover:text-text'
      }`,
    tab: (
      <>
        <Icon className="h-4 w-4" />
        {label}
      </>
    ),
    panel: id === 'profile' ? profilePanel : id === 'security' ? securityPanel : accountPanel,
  }));

  if (isOpen && showAccountDeletion) {
    return (
      <ProfileAccountDeletionDialog
        isDemo={isDemo}
        busy={deletingAccount}
        onDelete={handleAccountDeletion}
        onClose={() => setShowAccountDeletion(false)}
      />
    );
  }

  return (
    <AppDrawer
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onEscapeKeyDown={(event) => {
        // The drawer handles Escape on document capture, before the nested popover.
        const trigger = languageButtonRef.current;
        if (trigger?.getAttribute('aria-expanded') === 'true') {
          event.preventDefault();
          trigger.click();
        }
      }}
      canClose={!savingProfile && !changingPassword}
      width="md"
      title={displayName || email || t('Account settings')}
      description={email || t('Manage your profile, security, and account.')}
      eyebrow="Account center"
      icon={
        <div
          className="flex h-full w-full items-center justify-center text-sm font-bold text-white select-none"
          style={{ background: `hsl(${avatarHue} 55% 50%)` }}
          aria-hidden="true"
        >
          {initials}
        </div>
      }
      initialFocusRef={activeTab === 'account' ? deleteButtonRef : firstFieldRef}
      bodyClassName="p-0 md:px-0 md:py-0"
      closeLabel={t('Close account settings')}
    >
      <AppTabs
        items={tabItems}
        selectedKey={activeTab}
        onChange={setActiveTab}
        listClassName="sticky top-0 z-10 flex shrink-0 gap-1 overflow-x-auto border-b border-border/50 bg-surface/95 px-4 backdrop-blur-xl dark:border-border/40"
        defaultPanelClassName="p-6 sm:p-7"
      />
    </AppDrawer>
  );
});
