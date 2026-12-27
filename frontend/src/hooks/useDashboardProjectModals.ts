import { useRef, useState } from 'react';

import { apiErrorFeedback, type ErrorFeedback } from '../lib/errorHandling';
import { projectService } from '../services/projectService';
import type { Project } from '../types';

interface UseCreateProjectModalOptions {
  onCreated: (project: Project) => void;
}

export const useCreateProjectModal = ({ onCreated }: UseCreateProjectModalOptions) => {
  const [isOpen, setIsOpen] = useState(false);
  const [name, setName] = useState('');
  const [shootingDate, setShootingDate] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<ErrorFeedback | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const open = () => {
    setName('');
    setShootingDate(new Date().toISOString().slice(0, 10));
    setError(null);
    setIsOpen(true);
  };

  const close = () => setIsOpen(false);

  const save = async () => {
    if (!name.trim()) return;
    setIsCreating(true);
    setError(null);
    try {
      const project = await projectService.createProject({
        name: name.trim(),
        shooting_date: shootingDate || undefined,
      });
      setIsOpen(false);
      onCreated(project);
    } catch (err) {
      setError(apiErrorFeedback(err, 'Failed to create project'));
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
      setError(null);
    },
    setShootingDate: (value: string) => {
      setShootingDate(value);
      setError(null);
    },
    shootingDate,
  };
};

interface UseRenameProjectModalOptions {
  onError: (feedback: ErrorFeedback) => void;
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
      onError(apiErrorFeedback(err, 'Failed to rename project'));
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
