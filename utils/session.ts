import { createSessionStore } from '@laurelwood/card-class';
import type { SavedSession as SharedSavedSession } from '@laurelwood/card-class';
import type { GameState } from '../types';
import type { SerializedIdentity } from './secureTransport';

const store = createSessionStore<GameState>({
  key: 'flip7_session_v2',
  isValidState: s => Array.isArray(s.players) && !!s.gamePhase && Array.isArray(s.deck),
});

export type SavedSession = SharedSavedSession<GameState> & { identity: SerializedIdentity; hostPublicKey: string };
export const saveSession = (session: Omit<Extract<SavedSession, { role: 'host' }>, 'savedAt'>
  | Omit<Extract<SavedSession, { role: 'client' }>, 'savedAt'>): void => store.save(session);
export const loadSession = (): SavedSession | null => {
  const saved = store.load() as SavedSession | null;
  if (saved && (!saved.identity?.privateKey?.d || !saved.identity.publicKey || !saved.hostPublicKey)) {
    store.clear();
    return null;
  }
  return saved;
};
export const clearSession = store.clear;
