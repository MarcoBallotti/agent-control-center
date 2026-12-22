import type { EventType, RunState } from './types';

export interface RunStateInfo {
  state: RunState;
  pending: number; // interventi aperti (approvazioni e domande)
  detail: { message?: string; resetsAt?: number | null; reason?: string } | null;
}

export const initialRunState: RunStateInfo = { state: 'queued', pending: 0, detail: null };

/**
 * Macchina a stati di un'esecuzione. È una funzione pura sugli eventi del registro:
 * lo stato cambia solo su un evento del motore, su un comando esplicito o sulla fine del processo.
 * Non esiste alcuna transizione che riporti in corso un'esecuzione ferma senza `run.resumed`.
 */
export function reduceRunState(prev: RunStateInfo, type: EventType, payload: any): RunStateInfo {
  switch (type) {
    case 'run.created':
      return { state: 'queued', pending: 0, detail: null };
    case 'run.resumed':
      return { state: 'queued', pending: 0, detail: null };
    case 'run.started':
      return prev.state === 'queued' ? { state: 'running', pending: 0, detail: null } : prev;
    case 'approval.requested':
    case 'question.asked':
      if (prev.state !== 'running' && prev.state !== 'waiting_user') return prev;
      return { state: 'waiting_user', pending: prev.pending + 1, detail: null };
    case 'intervention.resolved': {
      if (prev.state !== 'waiting_user') return prev;
      const pending = Math.max(0, prev.pending - 1);
      return pending === 0 ? { state: 'running', pending: 0, detail: null } : { ...prev, pending };
    }
    case 'quota.exhausted':
      if (!isLive(prev.state)) return prev;
      return { state: 'quota_exhausted', pending: 0, detail: { message: payload?.message, resetsAt: payload?.resetsAt ?? null } };
    case 'error':
      if (!payload?.blocking || !isLive(prev.state)) return prev;
      return { state: 'error', pending: 0, detail: { message: payload?.message } };
    case 'run.interrupted':
      if (!isLive(prev.state)) return prev;
      return { state: 'interrupted', pending: 0, detail: { reason: payload?.reason } };
    case 'turn.completed':
      return prev.state === 'running' ? { state: 'completed', pending: 0, detail: null } : prev;
    default:
      return prev;
  }
}

const isLive = (s: RunState) => s === 'queued' || s === 'running' || s === 'waiting_user';
