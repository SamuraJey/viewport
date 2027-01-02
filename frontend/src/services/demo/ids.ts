import { newUuid } from '../../lib/uuid';

export const DEMO_OWNER_ID = 'demo-user-1';

export const makeDemoId = newUuid;

export const nowIso = (): string => new Date().toISOString();