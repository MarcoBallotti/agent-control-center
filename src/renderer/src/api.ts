import { useCallback, useEffect, useRef, useState } from 'react';
import type { CcaApi, Snapshot } from '../../core/api';
import type { StoredEvent } from '../../core/types';

interface Bridge {
  call(method: string, ...args: unknown[]): Promise<any>;
  on(cb: (name: string, data: any) => void): () => void;
}
const bridge = (window as unknown as { cca: Bridge }).cca;

type Async<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never };

/** Chiamate al processo principale. Gli errori arrivano con il solo messaggio utile. */
export const api = new Proxy({} as Async<CcaApi>, {
  get: (_t, method: string) => async (...args: unknown[]) => {
    try {
      return await bridge.call(method, ...args);
    } catch (e: any) {
      throw new Error(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  },
});

export const onAppEvent = (cb: (name: string, data: any) => void) => bridge.on(cb);

export function useSnapshot(): Snapshot | null {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => void api.snapshot().then((s) => alive && setSnap(s));
    load();
    const off = onAppEvent((name) => name === 'changed' && load());
    return () => {
      alive = false;
      off();
    };
  }, []);
  return snap;
}

/** Eventi di un'esecuzione, più il testo in arrivo non ancora consolidato. */
export function useRunEvents(deviceId: string | null, runId: string | null): { events: StoredEvent[]; streaming: string } {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [streaming, setStreaming] = useState('');
  const key = `${deviceId}:${runId}`;
  const keyRef = useRef(key);
  keyRef.current = key;

  const load = useCallback(() => {
    if (!deviceId || !runId) return setEvents([]);
    const k = `${deviceId}:${runId}`;
    void api.runEvents(deviceId, runId).then((ev) => {
      if (keyRef.current !== k) return;
      setEvents(ev);
      const last = ev[ev.length - 1];
      if (last && last.type !== 'run.started' && last.type !== 'session.started' && last.type !== 'tool.completed') setStreaming('');
    });
  }, [deviceId, runId]);

  useEffect(() => {
    setEvents([]);
    setStreaming('');
    load();
    return onAppEvent((name, data) => {
      if (name === 'changed') load();
      else if (name === 'delta' && data?.runId === runId) setStreaming((s) => s + data.text);
    });
  }, [load, runId]);

  return { events, streaming };
}
