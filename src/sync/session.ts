import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import type { BlobStore } from '../core/blobs';
import { deviceIdOf, signText, verifyText } from '../core/identity';
import type { Store } from '../core/store';
import { MAX_SHARED_FILE_BYTES, type Identity, type PeerInfo } from '../core/types';
import { BLOB_CHUNK_BYTES, KNOWN_TYPES, type SyncMessage, type Transport } from './protocol';

export interface SyncDeps {
  store: Store;
  blobs: BlobStore;
  identity: Identity;
  name: string;
  role: 'host' | 'client';
  /** Impronta del certificato TLS del canale: lega l'autenticazione a questa connessione. */
  tlsFingerprint: string;
  getPeer(): PeerInfo | null;
  setPeer(peer: PeerInfo): void;
  /** Host: password attesa. Client: password da inviare alla prima associazione. */
  roomPassword?: string | null;
  onAuthenticated?(peer: PeerInfo): void;
  onActivity?(): void;
  onRejected?(count: number, reason: string): void;
  onIgnored?(type: string): void;
  onBlob?(hash: string): void;
  onError?(message: string): void;
}

const authText = (nonce: string, fingerprint: string) => `cca-auth:${nonce}:${fingerprint}`;
const safeEqual = (a: string, b: string) => {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
};

/**
 * Una connessione tra i due dispositivi, indipendente dal trasporto.
 * La sola lettura è imposta da chi riceve: si accettano soltanto eventi firmati dall'altro
 * dispositivo e si scrivono soltanto nel suo workspace. Questa classe non ha alcun riferimento
 * al runner: per costruzione nessun messaggio di rete può avviare o fermare un agente.
 */
export class SyncSession {
  private nonce = randomBytes(24).toString('base64');
  private peerHello: Extract<SyncMessage, { type: 'hello' }> | null = null;
  private peerVerified = false; // la firma dell'altro è valida e l'altro è autorizzato
  private welcomed = false; // (client) l'host ci ha accettati
  private syncing = false;
  private closedFlag = false;
  private peer: PeerInfo | null = null;

  private sentUpTo = -1;
  private flushing = false;
  private flushAgain = false;

  private currentBlob: string | null = null;
  private unavailable = new Set<string>();
  private serving = false;
  private serveQueue: { hash: string; offset: number }[] = [];

  constructor(private deps: SyncDeps, private transport: Transport) {}

  get authenticated(): boolean {
    return this.syncing && !this.closedFlag;
  }

  start(): void {
    void this.send({ type: 'hello', v: 1, deviceId: this.deps.identity.deviceId, publicKey: this.deps.identity.publicKey, name: this.deps.name, nonce: this.nonce });
  }

  closed(): void {
    this.closedFlag = true;
  }

  private send(msg: SyncMessage): Promise<void> {
    if (this.closedFlag) return Promise.resolve();
    return this.transport.send(msg).catch(() => {});
  }

  private fail(code: 'unauthorized' | 'identity_changed' | 'protocol', message: string): void {
    this.deps.onError?.(message);
    void this.send({ type: 'error', code, message }).then(() => this.transport.close(message));
    this.closedFlag = true;
  }

  /** Da chiamare quando il registro locale riceve un nuovo evento. */
  notifyLocalEvent(): void {
    if (this.authenticated && this.sentUpTo >= 0) void this.flush();
  }

  async handle(raw: unknown): Promise<void> {
    if (this.closedFlag) return;
    const msg = raw as SyncMessage;
    if (!msg || typeof msg !== 'object' || typeof (msg as any).type !== 'string' || !KNOWN_TYPES.has((msg as any).type)) {
      this.deps.onIgnored?.(String((raw as any)?.type ?? 'sconosciuto'));
      return;
    }
    switch (msg.type) {
      case 'hello':
        return this.onHello(msg);
      case 'auth':
        return this.onAuth(msg);
      case 'welcome':
        if (this.deps.role === 'client' && !this.welcomed) {
          this.welcomed = true;
          this.maybeBegin();
        }
        return;
      case 'error':
        this.deps.onError?.(msg.message);
        this.closedFlag = true;
        this.transport.close(msg.message);
        return;
    }
    // Da qui in poi servono identità verificata e autorizzazione.
    if (!this.authenticated || !this.peer) {
      this.deps.onIgnored?.(msg.type);
      return;
    }
    this.deps.onActivity?.();
    switch (msg.type) {
      case 'cursors': {
        const have = Number(msg.have?.[this.deps.identity.deviceId] ?? 0);
        this.sentUpTo = Number.isFinite(have) && have >= 0 ? Math.floor(have) : 0;
        void this.flush();
        void this.fetchNextBlob();
        return;
      }
      case 'events': {
        if (!Array.isArray(msg.events)) return;
        const out = this.deps.store.ingest(msg.events, this.peer);
        if (out.rejected.length) this.deps.onRejected?.(out.rejected.length, out.rejected[0].reason);
        if (out.inserted.length) void this.fetchNextBlob();
        return;
      }
      case 'blob.request':
        this.serveQueue.push({ hash: String(msg.hash), offset: Math.max(0, Math.floor(Number(msg.offset) || 0)) });
        void this.serveBlobs();
        return;
      case 'blob.chunk':
        return this.onChunk(msg);
      case 'blob.missing':
        if (msg.hash === this.currentBlob) {
          this.unavailable.add(msg.hash);
          this.currentBlob = null;
          void this.fetchNextBlob();
        }
        return;
    }
  }

  // ---------------------------------------------------------------- identità

  private onHello(msg: Extract<SyncMessage, { type: 'hello' }>): void {
    if (this.peerHello) return;
    if (msg.v !== 1 || typeof msg.publicKey !== 'string' || typeof msg.nonce !== 'string' || deviceIdOf(msg.publicKey) !== msg.deviceId || msg.deviceId === this.deps.identity.deviceId)
      return this.fail('protocol', 'Identità non valida.');
    this.peerHello = msg;
    const password = this.deps.role === 'client' && this.deps.roomPassword ? this.deps.roomPassword : undefined;
    void this.send({ type: 'auth', sig: signText(this.deps.identity.privateKey, authText(msg.nonce, this.deps.tlsFingerprint)), password });
  }

  private onAuth(msg: Extract<SyncMessage, { type: 'auth' }>): void {
    const hello = this.peerHello;
    if (!hello || this.peerVerified) return;
    if (typeof msg.sig !== 'string' || !verifyText(hello.publicKey, authText(this.nonce, this.deps.tlsFingerprint), msg.sig))
      return this.fail('unauthorized', 'Firma non valida.');
    const known = this.deps.getPeer();
    const candidate: PeerInfo = { deviceId: hello.deviceId, publicKey: hello.publicKey, name: String(hello.name ?? '').slice(0, 60) || 'Senza nome' };
    if (this.deps.role === 'host') {
      const isKnown = !!known && known.publicKey === hello.publicKey;
      const passwordOk = !!this.deps.roomPassword && typeof msg.password === 'string' && safeEqual(msg.password, this.deps.roomPassword);
      if (!isKnown && !passwordOk) return this.fail('unauthorized', 'Dispositivo non associato o password della stanza errata.');
    } else if (known && known.publicKey !== hello.publicKey && !this.deps.roomPassword) {
      return this.fail('identity_changed', 'L\'identità dell\'host è cambiata: ripeti l\'associazione.');
    }
    this.peer = candidate;
    this.peerVerified = true;
    if (!known || known.publicKey !== candidate.publicKey || known.name !== candidate.name) this.deps.setPeer(candidate);
    if (this.deps.role === 'host') void this.send({ type: 'welcome' });
    this.maybeBegin();
  }

  private maybeBegin(): void {
    if (this.syncing || !this.peerVerified || !this.peer) return;
    if (this.deps.role === 'client' && !this.welcomed) return;
    this.syncing = true;
    this.deps.onAuthenticated?.(this.peer);
    // Ciascuno dichiara l'ultimo seq che possiede per il dispositivo dell'altro.
    void this.send({ type: 'cursors', have: { [this.peer.deviceId]: this.deps.store.maxSeq(this.peer.deviceId) } });
  }

  // ---------------------------------------------------------------- eventi

  private async flush(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      return;
    }
    this.flushing = true;
    try {
      do {
        this.flushAgain = false;
        for (;;) {
          if (this.closedFlag) return;
          const batch = this.deps.store.wireEventsAfter(this.sentUpTo, 200);
          if (batch.length === 0) break;
          await this.send({ type: 'events', events: batch });
          this.sentUpTo = batch[batch.length - 1].seq;
        }
      } while (this.flushAgain);
    } finally {
      this.flushing = false;
    }
  }

  // ---------------------------------------------------------------- file

  private async fetchNextBlob(): Promise<void> {
    if (this.currentBlob || !this.peer || this.closedFlag) return;
    const next = this.deps.store.referencedBlobs(this.peer.deviceId).find((h) => !this.deps.blobs.has(h) && !this.unavailable.has(h));
    if (!next) return;
    this.currentBlob = next;
    // Ripresa dal punto di interruzione: si chiede a partire da quanto già ricevuto.
    await this.send({ type: 'blob.request', hash: next, offset: this.deps.blobs.partialSize(next) });
  }

  private async onChunk(msg: Extract<SyncMessage, { type: 'blob.chunk' }>): Promise<void> {
    if (msg.hash !== this.currentBlob || typeof msg.data !== 'string') return;
    const { blobs } = this.deps;
    const chunk = Buffer.from(msg.data, 'base64');
    const offset = Math.floor(Number(msg.offset));
    if (offset + chunk.length > MAX_SHARED_FILE_BYTES || !blobs.appendPartial(msg.hash, offset, chunk)) {
      // Blocco fuori sequenza o file oltre il limite: si scarta e non si insiste in questa connessione.
      blobs.remove(msg.hash);
      this.unavailable.add(msg.hash);
      this.currentBlob = null;
      return void this.fetchNextBlob();
    }
    if (!msg.last) return;
    const ok = await blobs.finalizePartial(msg.hash);
    this.currentBlob = null;
    if (ok) this.deps.onBlob?.(msg.hash);
    else this.unavailable.add(msg.hash); // hash non verificato: il file viene scartato
    void this.fetchNextBlob();
  }

  private async serveBlobs(): Promise<void> {
    if (this.serving) return;
    this.serving = true;
    try {
      for (let req = this.serveQueue.shift(); req; req = this.serveQueue.shift()) {
        const { hash } = req;
        const { blobs, store } = this.deps;
        let shareable = false;
        try { shareable = /^[0-9a-f]{64}$/.test(hash) && blobs.has(hash) && store.isBlobShareable(hash); } catch { shareable = false; }
        if (!shareable) {
          await this.send({ type: 'blob.missing', hash });
          continue;
        }
        const total = blobs.size(hash);
        let offset = Math.min(req.offset, total);
        do {
          if (this.closedFlag) return;
          const chunk = blobs.readChunk(hash, offset, BLOB_CHUNK_BYTES);
          const last = offset + chunk.length >= total;
          await this.send({ type: 'blob.chunk', hash, offset, data: chunk.toString('base64'), last });
          offset += chunk.length;
          if (last) break;
        } while (offset < total);
      }
    } finally {
      this.serving = false;
    }
  }
}
