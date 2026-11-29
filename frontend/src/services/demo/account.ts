import type { AuthTokens, LoginRequest, LoginResponse, User } from '../../types';
import { DEMO_OWNER_ID, makeDemoId } from './ids';

const initialUser: User = {
  id: DEMO_OWNER_ID,
  email: 'demo@viewport.local',
  display_name: 'Demo Photographer',
  storage_used: 0,
  storage_quota: 50 * 1024 * 1024 * 1024,
};

/** Owns the demo identity. Profile writes commit through the domain callback. */
export class DemoAccount {
  private user: User;
  private readonly onChange: () => void;

  constructor(restored: User | undefined, onChange: () => void) {
    this.user = restored ?? { ...initialUser };
    this.onChange = onChange;
  }

  getUser(): User {
    return { ...this.user };
  }

  getPhotographerName(): string {
    return this.user.display_name || this.user.email;
  }

  getTokens(): AuthTokens {
    return {
      access_token: `demo-access-${makeDemoId()}`,
      refresh_token: `demo-refresh-${makeDemoId()}`,
      token_type: 'bearer',
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  login(_: LoginRequest): LoginResponse {
    return {
      ...this.user,
      tokens: this.getTokens(),
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  refreshToken(_: string): AuthTokens {
    return this.getTokens();
  }

  getCurrentUser(): User {
    return this.getUser();
  }

  setStorageUsed(storageUsed: number): void {
    this.user = { ...this.user, storage_used: storageUsed };
  }

  updateProfile(data: { display_name: string | null }): User {
    this.user = {
      ...this.user,
      display_name: data.display_name,
    };
    this.onChange();
    return this.getUser();
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  changePassword(_: {
    current_password: string;
    new_password: string;
    confirm_password: string;
  }): { message: string } {
    return { message: 'Password changed in demo mode.' };
  }
}