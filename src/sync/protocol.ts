import type { WireEvent } from '../core/types';

/**
 * Messaggi della stanza. L'elenco è chiuso: trasportano identità, eventi e file.
 * Non esiste alcun messaggio che avvii, fermi o comandi un agente.
 */
export type SyncMessage =
  | { type: 'hello'; v: 1; deviceId: string; publicKey: string; name: string; nonce: string }
  | { type: 'auth'; sig: string; password?: string }
  | { type: 'welcome' }
  | { type: 'error'; code: 'unauthorized' | 'identity_changed' | 'protocol'; message: string }
  | { type: 'cursors'; have: Record<string, number> }
  | { type: 'events'; events: WireEvent[] }
  | { type: 'blob.request'; hash: string; offset: number }
  | { type: 'blob.chunk'; hash: string; offset: number; data: string; last: boolean }
  | { type: 'blob.missing'; hash: string };

export const KNOWN_TYPES = new Set(['hello', 'auth', 'welcome', 'error', 'cursors', 'events', 'blob.request', 'blob.chunk', 'blob.missing']);

export interface Transport {
  send(msg: SyncMessage): Promise<void>;
  close(reason?: string): void;
}

export interface SyncStatus {
  state: 'idle' | 'listening' | 'connecting' | 'authenticating' | 'connected' | 'disconnected' | 'error';
  role: 'host' | 'client' | null;
  detail?: string;
  /** Ultimo momento in cui è arrivato qualcosa dall'altra persona. */
  lastSyncAt: number | null;
  rejectedEvents: number;
  ignoredMessages: number;
}

export const BLOB_CHUNK_BYTES = 256 * 1024;
