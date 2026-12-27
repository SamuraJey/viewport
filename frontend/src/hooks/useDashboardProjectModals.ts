import { useRef, useState } from 'react';

import { handleApiError } from '../lib/errorHandling';
import { projectService } from '../services/projectService';
import type { Project } from '../types';
import { t } from '../i18n';

interface UseCreateProjectModalOptions {
  onCreated: (project: Project) => void;
}

export const useCreateProjectModal = ({ onCreated }: UseCreateProjectModalOptions) => {
  const [isOpen, setIsOpen] = useState(false);
  const [name, setName] = useState('');
  const [shootingDate, setShootingDate] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const open = () => {
    setName('');
    setShootingDate(new Date().toISOString().slice(0, 10));
    setError('');
    setIsOpen(true);
  };

  const close = () => setIsOpen(false);

  const save = async () => {
    if (!name.trim()) return;
    setIsCreating(true);
    setError('');
    try {
      const project = await projectService.createProject({
        name: name.trim(),
        shooting_date: shootingDate || undefined,
      });
      setIsOpen(false);
      onCreated(project);
    } catch (err) {
      setError(t(handleApiError(err).message) || t('Failed to create project'));
    } finally {
      setIsCreating(false);
    }
  };

  return {
    close,
    error,
    inputRef,
    isCreating,
    isOpen,
    name,
    open,
    save,
    setName: (value: string) => {
      setName(value);
      setError('');
    },
    setShootingDate: (value: string) => {
      setShootingDate(value);
      setError('');
    },
    shootingDate,
  };
};

interface UseRenameProjectModalOptions {
  onError: (message: string) => void;
  onSaved: () => Promise<void>;
}

export const useRenameProjectModal = ({ onError, onSaved }: UseRenameProjectModalOptions) => {
  const [project, setProject] = useState<Project | null>(null);
  const [value, setValue] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const open = (nextProject: Project) => {
    setProject(nextProject);
    setValue(nextProject.name);
  };

  const close = () => {
    if (!isSaving) setProject(null);
  };

  const save = async () => {
    if (!project || !value.trim()) return;
    setIsSaving(true);
    try {
      await projectService.updateProject(project.id, { name: value.trim() });
      setProject(null);
      await onSaved();
    } catch (err) {
      onError(t(handleApiError(err).message) || t('Failed to rename project'));
    } finally {
      setIsSaving(false);
    }
  };

  return {
    close,
    isOpen: Boolean(project),
    isSaving,
    open,
    project,
    save,
    setValue,
    value,
  };
};
