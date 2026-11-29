export const DEMO_OWNER_ID = 'demo-user-1';

export const makeDemoId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  return `demo-${Date.now()}-${Math.random().toString(16).slice(2)}`;
};

export const nowIso = (): string => new Date().toISOString();