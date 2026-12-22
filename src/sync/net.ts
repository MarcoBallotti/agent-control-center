import { createServer, type Server } from 'node:https';
import type { TLSSocket } from 'node:tls';
import WebSocket, { WebSocketServer } from 'ws';
import { normalizeFingerprint, type TlsMaterial } from './pairing';
import type { SyncMessage, Transport } from './protocol';
import type { SyncSession } from './session';

const MAX_PAYLOAD = 8 * 1024 * 1024;
const PING_MS = 10_000;

function transportOf(ws: WebSocket): Transport {
  return {
    send: (msg: SyncMessage) =>
      new Promise<void>((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) return reject(new Error('connessione chiusa'));
        ws.send(JSON.stringify(msg), (err) => (err ? reject(err) : resolve()));
      }),
    close: () => {
      try { ws.close(); } catch { /* già chiusa */ }
    },
  };
}

function attach(ws: WebSocket, session: SyncSession, onClose: () => void): void {
  let alive = true;
  let queue = Promise.resolve();
  ws.on('pong', () => (alive = true));
  const timer = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    try { ws.ping(); } catch { /* chiusa */ }
  }, PING_MS);
  ws.on('message', (data) => {
    let msg: unknown;
    try { msg = JSON.parse(String(data)); } catch { return; }
    // I messaggi si elaborano in ordine, uno alla volta.
    queue = queue.then(() => session.handle(msg)).catch(() => {});
  });
  ws.on('close', () => {
    clearInterval(timer);
    session.closed();
    onClose();
  });
  ws.on('error', () => {});
  session.start();
}

export interface HostHandle {
  port: number;
  close(): Promise<void>;
  /** Chiude la connessione in corso senza smettere di ascoltare (per le prove di disconnessione). */
  dropConnection(): void;
}

/** Il Mac ascolta: WebSocket su TLS con il proprio certificato. Una sola connessione alla volta. */
export function startHost(opts: {
  port: number;
  host?: string;
  tls: TlsMaterial;
  makeSession: (t: Transport) => SyncSession;
  onConnected?: (s: SyncSession) => void;
  onDisconnected?: () => void;
}): Promise<HostHandle> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer({ cert: opts.tls.cert, key: opts.tls.key });
    const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD });
    let current: WebSocket | null = null;
    wss.on('connection', (ws) => {
      if (current) current.terminate();
      current = ws;
      const session = opts.makeSession(transportOf(ws));
      opts.onConnected?.(session);
      attach(ws, session, () => {
        if (current === ws) {
          current = null;
          opts.onDisconnected?.();
        }
      });
    });
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      const addr = server.address();
      resolve({
        port: typeof addr === 'object' && addr ? addr.port : opts.port,
        dropConnection: () => current?.terminate(),
        close: () =>
          new Promise<void>((done) => {
            current?.terminate();
            wss.close(() => server.close(() => done()));
          }),
      });
    });
  });
}

export interface ClientHandle {
  close(): void;
  dropConnection(): void;
}

/** Windows si collega: verifica l'impronta del certificato prima di inviare qualsiasi cosa, e si ricollega da solo. */
export function connectClient(opts: {
  addresses: string[];
  port: number;
  fingerprint: string;
  makeSession: (t: Transport) => SyncSession;
  onState?: (state: 'connecting' | 'open' | 'closed' | 'error', detail?: string) => void;
  onConnected?: (s: SyncSession) => void;
  retryMs?: number;
}): ClientHandle {
  let stopped = false;
  let ws: WebSocket | null = null;
  let attempt = 0;
  let timer: NodeJS.Timeout | null = null;
  const expected = normalizeFingerprint(opts.fingerprint);

  const connect = () => {
    if (stopped) return;
    const address = opts.addresses[attempt % opts.addresses.length];
    attempt++;
    opts.onState?.('connecting', address);
    // Il certificato è autofirmato: l'autenticità si verifica confrontando l'impronta con quella del codice di associazione.
    const sock = new WebSocket(`wss://${address.includes(':') ? `[${address}]` : address}:${opts.port}`, { rejectUnauthorized: false, maxPayload: MAX_PAYLOAD, handshakeTimeout: 6000 });
    ws = sock;
    let opened = false;
    sock.on('open', () => {
      const cert = ((sock as any)._socket as TLSSocket | undefined)?.getPeerCertificate?.();
      const actual = normalizeFingerprint(cert?.fingerprint256 ?? '');
      if (!actual || actual !== expected) {
        opts.onState?.('error', 'L\'impronta del certificato non corrisponde al codice di associazione.');
        sock.terminate();
        return;
      }
      opened = true;
      opts.onState?.('open', address);
      const session = opts.makeSession(transportOf(sock));
      opts.onConnected?.(session);
      attach(sock, session, () => {});
    });
    sock.on('error', (e) => {
      if (!opened) opts.onState?.('error', e.message);
    });
    sock.on('close', () => {
      if (ws === sock) ws = null;
      if (stopped) return;
      opts.onState?.('closed');
      timer = setTimeout(connect, opts.retryMs ?? 3000);
    });
  };
  connect();

  return {
    close: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      ws?.terminate();
    },
    dropConnection: () => ws?.terminate(),
  };
}
