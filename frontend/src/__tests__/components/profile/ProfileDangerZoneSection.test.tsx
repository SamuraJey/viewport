import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { ProfileAccountDeletionDialog } from '../../../components/profile/ProfileDangerZoneSection';

describe('ProfileAccountDeletionDialog', () => {
  it('requires a separate warning step and clears the current password after a failed attempt', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn().mockResolvedValueOnce('Check your email address and current password and try again.').mockResolvedValueOnce(null);
    const onClose = vi.fn();
    render(<ProfileAccountDeletionDialog isDemo={false} busy={false} onDelete={onDelete} onClose={onClose} />);

    expect(screen.getByRole('dialog', { name: 'Delete your account?' })).toHaveAccessibleDescription(/shared links will stop working/i);
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onDelete).not.toHaveBeenCalled();
    const email = screen.getByLabelText('Email address');
    const password = screen.getByLabelText('Current password');
    const submit = screen.getByRole('button', { name: 'Permanently delete account' });
    await user.type(email, 'person@example.com');
    await user.type(password, 'wrong-password');
    await user.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent(/check your email address/i);
    expect(password).toHaveValue('');
    expect(onClose).not.toHaveBeenCalled();

    expect(email).toHaveValue('person@example.com');
    await user.type(password, 'correct-password');
    await user.click(submit);
    expect(onDelete).toHaveBeenLastCalledWith({ email: 'person@example.com', password: 'correct-password' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('resets the demo only after confirmation, without collecting account credentials', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn().mockResolvedValue(null);
    render(<ProfileAccountDeletionDialog isDemo busy={false} onDelete={onDelete} onClose={vi.fn()} />);

    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Reset demo' }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});
