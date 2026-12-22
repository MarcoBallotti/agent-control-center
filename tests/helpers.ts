import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobStore } from '../src/core/blobs';
import { generateIdentity } from '../src/core/identity';
import { ResultsService } from '../src/core/results';
import { Runner } from '../src/core/runner';
import { Store } from '../src/core/store';
import type { Identity, PeerInfo, RunState } from '../src/core/types';
import { FakeEngine } from '../src/engines/fake';
import type { SyncMessage, Transport } from '../src/sync/protocol';
import { SyncSession, type SyncDeps } from '../src/sync/session';

export interface Device {
  name: string;
  dir: string;
  workDir: string;
  outputDir: string;
  identity: Identity;
  store: Store;
  blobs: BlobStore;
  results: ResultsService;
  runner: Runner;
  fake: FakeEngine;
  peer: PeerInfo | null;
  apiKey: string | null;
  budgetUsd: number;
}

export function makeDevice(name: string, opts: { maxConcurrent?: number; budgetUsd?: number; apiKey?: string | null } = {}): Device {
  const dir = mkdtempSync(join(tmpdir(), `cca-test-${name}-`));
  const workDir = join(dir, 'work');
  const outputDir = join(workDir, 'output');
  mkdirSync(outputDir, { recursive: true });
  const identity = generateIdentity();
  const store = new Store(join(dir, 'db.sqlite'), identity);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const results = new ResultsService(store, blobs, () => ({ workDir, outputDir }));
  const fake = new FakeEngine(0);
  const d: Device = { name, dir, workDir, outputDir, identity, store, blobs, results, fake, peer: null, apiKey: opts.apiKey ?? null, budgetUsd: opts.budgetUsd ?? 20, runner: null as unknown as Runner };
  d.runner = new Runner({
    store, results, adapters: { fake }, getApiKey: () => d.apiKey, budgetUsd: () => d.budgetUsd, tmpDir: join(dir, 'tmp'), maxConcurrent: opts.maxConcurrent,
  });
  store.append('workspace.info', { name });
  return d;
}

export async function waitFor(cond: () => boolean, ms = 5000, label = 'condizione'): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout in attesa di: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const stateOf = (d: Device, runId: string): RunState => d.store.ownRun(runId)!.state;
export const waitState = (d: Device, runId: string, state: RunState) => waitFor(() => stateOf(d, runId) === state, 5000, `stato ${state} (ora ${stateOf(d, runId)})`);

export const newRun = (d: Device, scenario: string, extra: Partial<Parameters<Runner['createRun']>[0]> = {}) =>
  d.runner.createRun({ objective: `prova ${scenario}`, engine: 'fake', model: `fake-${scenario}`, billing: 'subscription', cwd: d.workDir, ...extra });

/** Collega due dispositivi con un trasporto in memoria. Restituisce i messaggi scambiati e i comandi per interrompere il collegamento. */
export function link(host: Device, client: Device, opts: { password?: string; clientPassword?: string | null; dropAfter?: (msg: SyncMessage, from: 'host' | 'client') => boolean } = {}) {
  const sent: { from: 'host' | 'client'; msg: SyncMessage }[] = [];
  let open = true;
  const fingerprint = 'ab'.repeat(32);
  const password = opts.password ?? 'stanza-di-prova';
  let hostSession: SyncSession;
  let clientSession: SyncSession;
  const chain = { host: Promise.resolve(), client: Promise.resolve() };

  const transport = (from: 'host' | 'client'): Transport => ({
    send: async (msg) => {
      if (!open) throw new Error('chiusa');
      const copy = JSON.parse(JSON.stringify(msg)) as SyncMessage; // come in rete: solo dati serializzati
      sent.push({ from, msg: copy });
      if (opts.dropAfter?.(copy, from)) {
        disconnect();
        return;
      }
      const to = from === 'host' ? 'client' : 'host';
      chain[to] = chain[to].then(() => (open ? (to === 'host' ? hostSession : clientSession).handle(copy) : undefined)).catch(() => {});
    },
    close: () => disconnect(),
  });

  const deps = (d: Device, role: 'host' | 'client'): SyncDeps => ({
    store: d.store, blobs: d.blobs, identity: d.identity, name: d.name, role, tlsFingerprint: fingerprint,
    getPeer: () => d.peer,
    setPeer: (p) => { d.peer = p; },
    roomPassword: role === 'host' ? password : opts.clientPassword === undefined ? password : opts.clientPassword,
    onBlob: (hash) => d.store.indexReport(hash, d.blobs.readText(hash)),
  });

  hostSession = new SyncSession(deps(host, 'host'), transport('host'));
  clientSession = new SyncSession(deps(client, 'client'), transport('client'));
  const onHost = () => hostSession.notifyLocalEvent();
  const onClient = () => clientSession.notifyLocalEvent();
  host.store.on('event', onHost);
  client.store.on('event', onClient);

  function disconnect() {
    if (!open) return;
    open = false;
    hostSession.closed();
    clientSession.closed();
    host.store.off('event', onHost);
    client.store.off('event', onClient);
  }

  hostSession.start();
  clientSession.start();
  return { sent, disconnect, hostSession, clientSession, inject: (to: 'host' | 'client', msg: unknown) => (to === 'host' ? hostSession : clientSession).handle(msg), isOpen: () => open };
}

/** Attende che i due registri contengano gli stessi eventi dell'altro. */
export async function synced(a: Device, b: Device): Promise<void> {
  await waitFor(
    () => b.store.maxSeq(a.store.deviceId) === a.store.maxSeq(a.store.deviceId) && a.store.maxSeq(b.store.deviceId) === b.store.maxSeq(b.store.deviceId),
    5000,
    'sincronizzazione completa',
  );
}
