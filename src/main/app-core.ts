import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import type { CcaApi, EngineInfo, NewRunArgs, PairingInfo, PublicSettings, Snapshot, UseResultArgs } from '../core/api';
import { BlobStore } from '../core/blobs';
import { generateIdentity } from '../core/identity';
import { slug } from '../core/ids';
import { ResultsService } from '../core/results';
import { Runner } from '../core/runner';
import { Store } from '../core/store';
import { ROOM_BUDGET_USD_DEFAULT, type Decision, type EngineId, type Identity, type PeerInfo, type StoredEvent } from '../core/types';
import { ClaudeCodeEngine } from '../engines/claude-code';
import { CodexEngine } from '../engines/codex';
import { FakeEngine } from '../engines/fake';
import type { EngineAdapter } from '../engines/types';
import { McpBridge } from '../mcp/bridge';
import { connectClient, startHost, type ClientHandle, type HostHandle } from '../sync/net';
import { decodePairingCode, encodePairingCode, generateRoomPassword, generateTls, localAddresses, type TlsMaterial } from '../sync/pairing';
import type { SyncStatus, Transport } from '../sync/protocol';
import { SyncSession } from '../sync/session';
import { SecretStore, type Cipher } from './secrets';

export interface AppCoreOptions {
  dataDir: string;
  cipher: Cipher;
  /** Come avviare il server MCP: eseguibile (Electron in modalità Node) e script compilato. */
  mcpLauncher: { command: string; serverScript: string };
  platform: string;
  version: string;
  /** Rende disponibile il motore finto nell'interfaccia (sviluppo e prove senza quota). */
  fakeEngine: boolean;
  chooseDirectory: (title: string) => string | null;
  openPath: (path: string) => void;
}

interface StoredSettings extends PublicSettings {
  peer: PeerInfo | null;
  hosting: boolean;
}

const ENGINE_LABELS: Record<EngineId, string> = { 'claude-code': 'Claude Code', codex: 'Codex', fake: 'Motore finto' };

/**
 * Collega archivio, runner, motori, server MCP e sincronizzazione.
 * Non dipende da Electron: finestre, barra di sistema e notifiche stanno in `index.ts`.
 * Eventi emessi: `changed` (lo stato è cambiato), `delta` (testo in arrivo), `attention` (serve un intervento).
 */
export class AppCore extends EventEmitter implements CcaApi {
  readonly store: Store;
  readonly blobs: BlobStore;
  readonly results: ResultsService;
  readonly runner: Runner;
  private secrets: SecretStore;
  private settings: StoredSettings;
  private settingsFile: string;
  private identity: Identity;
  private bridge: McpBridge;
  private adapters: Partial<Record<EngineId, EngineAdapter>>;
  private engines: EngineInfo[] = [];

  private host: HostHandle | null = null;
  private client: ClientHandle | null = null;
  private session: SyncSession | null = null;
  private tls: TlsMaterial | null = null;
  private sync: SyncStatus = { state: 'idle', role: null, lastSyncAt: null, rejectedEvents: 0, ignoredMessages: 0 };

  constructor(private opts: AppCoreOptions) {
    super();
    mkdirSync(opts.dataDir, { recursive: true });
    this.secrets = new SecretStore(join(opts.dataDir, 'secrets.json'), opts.cipher);
    this.settingsFile = join(opts.dataDir, 'settings.json');
    this.settings = this.loadSettings();

    const savedIdentity = this.secrets.get('identity');
    this.identity = savedIdentity ? JSON.parse(savedIdentity) : generateIdentity();
    if (!savedIdentity) this.secrets.set('identity', JSON.stringify(this.identity));

    this.store = new Store(join(opts.dataDir, 'events.sqlite'), this.identity);
    this.blobs = new BlobStore(join(opts.dataDir, 'blobs'));
    this.results = new ResultsService(this.store, this.blobs, () => ({ workDir: this.settings.workDir, outputDir: this.settings.outputDir }));
    this.bridge = new McpBridge(opts.mcpLauncher);
    this.adapters = { 'claude-code': new ClaudeCodeEngine(), codex: new CodexEngine() };
    if (opts.fakeEngine) this.adapters.fake = new FakeEngine(700);
    this.runner = new Runner({
      store: this.store,
      results: this.results,
      adapters: this.adapters,
      registerHost: (runId, host) => this.bridge.register(runId, host),
      getApiKey: () => this.secrets.get('apiKey'),
      budgetUsd: () => this.settings.budgetUsd,
      tmpDir: join(opts.dataDir, 'tmp'),
      onDelta: (runId, text) => this.emit('delta', { runId, text }),
    });

    this.store.on('event', (ev: StoredEvent, meta: { remote: boolean }) => {
      if (!meta.remote) {
        this.session?.notifyLocalEvent();
        if (ev.type === 'approval.requested' || ev.type === 'question.asked' || ev.type === 'quota.exhausted' || (ev.type === 'error' && JSON.parse(ev.payload).blocking))
          this.emit('attention', ev);
      }
      this.emit('changed');
    });
  }

  async init(): Promise<void> {
    await this.bridge.start();
    if (this.store.deviceName(this.store.deviceId) !== this.settings.name) this.store.append('workspace.info', { name: this.settings.name });
    this.runner.recoverOnStartup();
    void this.refreshEngines();
    if (this.settings.role === 'host' && this.settings.hosting) await this.startHosting().catch((e) => this.setSync({ state: 'error', detail: String(e?.message ?? e) }));
    if (this.settings.role === 'client' && this.settings.autoConnect && this.settings.hostFingerprint) this.openClient();
  }

  /** Uscita completa: le esecuzioni vengono interrotte e lo stato salvato. */
  async shutdown(): Promise<void> {
    this.runner.shutdown();
    this.client?.close();
    await this.host?.close().catch(() => {});
    this.bridge.stop();
    this.store.close();
  }

  activeRuns(): number {
    return this.runner.activeCount();
  }

  // ---------------------------------------------------------------- impostazioni

  private loadSettings(): StoredSettings {
    const defaults: StoredSettings = {
      name: hostname().replace(/\.local$/, ''), workDir: '', outputDir: '',
      role: this.opts.platform === 'win32' ? 'client' : 'host', port: 47800, budgetUsd: ROOM_BUDGET_USD_DEFAULT, notifications: true,
      hostAddresses: [], hostPort: null, hostFingerprint: null, autoConnect: false, peer: null, hosting: false,
    };
    if (!existsSync(this.settingsFile)) return defaults;
    try { return { ...defaults, ...JSON.parse(readFileSync(this.settingsFile, 'utf8')) }; } catch { return defaults; }
  }

  private saveSettings(): void {
    writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2), 'utf8');
  }

  updateSettings(patch: Partial<PublicSettings>): void {
    const allowed: (keyof PublicSettings)[] = ['name', 'workDir', 'outputDir', 'role', 'port', 'budgetUsd', 'notifications'];
    for (const k of allowed) if (patch[k] !== undefined) (this.settings as any)[k] = patch[k];
    if (patch.workDir && !patch.outputDir && !this.settings.outputDir) this.settings.outputDir = join(patch.workDir, 'output');
    if (patch.workDir && patch.outputDir === undefined && this.settings.outputDir === '') this.settings.outputDir = join(patch.workDir, 'output');
    if (this.settings.outputDir) mkdirSync(this.settings.outputDir, { recursive: true });
    this.settings.name = this.settings.name.trim().slice(0, 40) || 'Senza nome';
    this.settings.budgetUsd = Math.max(0, Number(this.settings.budgetUsd) || 0);
    this.saveSettings();
    if (this.store.deviceName(this.store.deviceId) !== this.settings.name) this.store.append('workspace.info', { name: this.settings.name });
    this.emit('changed');
  }

  chooseDirectory(title: string): string | null {
    return this.opts.chooseDirectory(title);
  }

  setApiKey(key: string): void {
    const k = key.trim();
    if (!/^sk-ant-/.test(k)) throw new Error('Non sembra una chiave API di Anthropic (deve iniziare con sk-ant-).');
    this.secrets.set('apiKey', k);
    this.emit('changed');
  }

  clearApiKey(): void {
    this.secrets.set('apiKey', null);
    this.emit('changed');
  }

  // ---------------------------------------------------------------- motori

  async refreshEngines(): Promise<void> {
    const out: EngineInfo[] = [];
    for (const [id, adapter] of Object.entries(this.adapters) as [EngineId, EngineAdapter][]) {
      try {
        const [probe, models] = await Promise.all([adapter.probe(), adapter.listModels()]);
        out.push({ id, label: ENGINE_LABELS[id], ...probe, models });
      } catch (e: any) {
        out.push({ id, label: ENGINE_LABELS[id], version: `errore: ${e?.message ?? e}`, authenticated: false, accountKind: 'unknown', capabilities: { nativeApprovals: false, interrupt: false, resume: false, quota: false, apiBilling: false, midTurnMessages: false }, models: [] });
      }
      this.engines = [...out];
      this.emit('changed');
    }
    // Le quote di Codex si leggono dal protocollo; quelle di Claude arrivano dalle esecuzioni.
    const codex = this.adapters.codex;
    if (codex && out.find((e) => e.id === 'codex')?.authenticated) {
      const q = await codex.readQuota().catch(() => 'unavailable' as const);
      if (q !== 'unavailable') this.runner.recordQuota('codex', q.windows);
    }
  }

  // ---------------------------------------------------------------- letture

  snapshot(): Snapshot {
    const peer = this.settings.peer;
    const files = [...this.store.files(this.store.deviceId), ...(peer ? this.store.files(peer.deviceId) : [])];
    return {
      me: { deviceId: this.store.deviceId, name: this.settings.name },
      peer: peer ? { deviceId: peer.deviceId, name: this.store.deviceName(peer.deviceId) ?? peer.name } : null,
      settings: this.publicSettings(),
      configured: !!this.settings.workDir,
      runs: this.store.runs(),
      interventions: this.store.openInterventions(),
      results: this.store.results().map((r) => ({ ...r, reportAvailable: this.blobs.has(r.report_hash) })),
      links: this.store.links(),
      files: files.map((f) => ({ ...f, available: !!f.hash && this.blobs.has(f.hash) })),
      budget: this.runner.budget(),
      quotas: this.store.quotas(),
      sync: this.sync,
      pairing: this.pairingInfo(),
      engines: this.engines,
      hasApiKey: !!this.secrets.get('apiKey'),
      platform: this.opts.platform,
      version: this.opts.version,
    };
  }

  private publicSettings(): PublicSettings {
    const { peer: _peer, hosting: _hosting, ...rest } = this.settings;
    return rest;
  }

  runEvents(deviceId: string, runId: string): StoredEvent[] {
    return this.store.runEvents(String(deviceId), String(runId));
  }

  reportText(deviceId: string, resultId: string): string | null {
    const r = this.store.result(String(deviceId), String(resultId));
    return r ? this.results.reportText(r) : null;
  }

  search(query: string) {
    return this.store.search(String(query));
  }

  // ---------------------------------------------------------------- comandi sul proprio workspace

  createRun(args: NewRunArgs): string {
    return this.runner.createRun({ ...args, cwd: this.settings.workDir });
  }

  useResult(args: UseResultArgs): string {
    const { preface, result } = this.results.importContext(String(args.fromDeviceId), String(args.resultId), (args.files ?? []).map(String));
    return this.runner.createRun({
      objective: args.objective, engine: args.engine, model: args.model, billing: args.billing, maxBudgetUsd: args.maxBudgetUsd, private: args.private,
      cwd: this.settings.workDir, contextPreface: preface,
      sourceResult: { deviceId: result.device_id, resultId: result.result_id, runId: result.run_id },
    });
  }

  sendMessage(runId: string, text: string): void {
    void this.runner.sendMessage(String(runId), String(text)).catch((e) => this.emit('problem', String(e?.message ?? e)));
  }

  resumeRun(runId: string, text?: string): void {
    this.runner.resume(String(runId), text);
  }

  interruptRun(runId: string): void {
    void this.runner.interrupt(String(runId)).catch((e) => this.emit('problem', String(e?.message ?? e)));
  }

  answer(requestId: string, decision: Decision): void {
    void this.runner.answer(String(requestId), decision).catch((e) => this.emit('problem', String(e?.message ?? e)));
  }

  setPrivate(runId: string): void {
    this.runner.setPrivate(String(runId));
  }

  confirmResult(resultId: string): void {
    this.results.confirm(String(resultId));
  }

  openFile(deviceId: string, hash: string, name: string): void {
    const known = this.store.referencedBlobs(String(deviceId)).includes(String(hash));
    if (!known || !this.blobs.has(hash)) throw new Error('File non disponibile.');
    // I file si aprono da una copia con il nome originale, così il sistema sceglie l'applicazione giusta.
    const dir = join(this.opts.dataDir, 'tmp', 'aperti', hash.slice(0, 12));
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, basename(String(name)) || 'file');
    copyFileSync(this.blobs.pathOf(hash), dest);
    this.opts.openPath(dest);
  }

  /** Ripiego della sezione 14: i report sono già file Markdown, basta copiarli in una cartella `reports/`. */
  exportReports(): { dir: string; count: number } {
    if (!this.settings.workDir) throw new Error('Scegli prima la cartella di lavoro.');
    const dir = join(this.settings.workDir, 'reports');
    let count = 0;
    for (const r of this.store.results()) {
      if (!this.blobs.has(r.report_hash)) continue;
      const author = slug(this.store.deviceName(r.device_id) ?? r.device_id, 20);
      const sub = join(dir, author);
      mkdirSync(sub, { recursive: true });
      copyFileSync(this.blobs.pathOf(r.report_hash), join(sub, `${new Date(r.created_at).toISOString().slice(0, 10)}-${slug(r.title)}-${r.result_id.slice(-4)}.md`));
      count++;
    }
    return { dir, count };
  }

  // ---------------------------------------------------------------- stanza

  private setSync(patch: Partial<SyncStatus>): void {
    this.sync = { ...this.sync, ...patch };
    this.emit('changed');
  }

  private pairingInfo(): PairingInfo | null {
    if (!this.host || !this.tls) return null;
    const password = this.secrets.get('roomPassword');
    if (!password) return null;
    const addresses = localAddresses();
    return { code: encodePairingCode({ addresses, port: this.host.port, fingerprint: this.tls.fingerprint }), password, addresses, port: this.host.port, fingerprint: this.tls.fingerprint };
  }

  private makeSession(role: 'host' | 'client', fingerprint: string) {
    return (transport: Transport): SyncSession => {
      const session = new SyncSession(
        {
          store: this.store, blobs: this.blobs, identity: this.identity, name: this.settings.name, role, tlsFingerprint: fingerprint,
          getPeer: () => this.settings.peer,
          setPeer: (peer) => {
            this.settings.peer = peer;
            this.saveSettings();
          },
          roomPassword: role === 'host' ? this.secrets.get('roomPassword') : this.secrets.get('joinPassword'),
          onAuthenticated: () => this.setSync({ state: 'connected', detail: undefined, lastSyncAt: Date.now() }),
          onActivity: () => {
            this.sync.lastSyncAt = Date.now();
          },
          onRejected: (n) => this.setSync({ rejectedEvents: this.sync.rejectedEvents + n }),
          onIgnored: () => this.setSync({ ignoredMessages: this.sync.ignoredMessages + 1 }),
          onBlob: (hash) => {
            try { this.store.indexReport(hash, this.blobs.readText(hash)); } catch { /* non è un testo */ }
            this.emit('changed');
          },
          onError: (message) => this.setSync({ state: 'error', detail: message }),
        },
        transport,
      );
      this.session = session;
      return session;
    };
  }

  /** Il Mac ascolta. Ospitare la connessione non dà alcun controllo sul workspace altrui. */
  async startHosting(): Promise<void> {
    this.stopNetworkInternal();
    const saved = this.secrets.get('tls');
    this.tls = saved ? (JSON.parse(saved) as TlsMaterial) : await generateTls();
    if (!saved) this.secrets.set('tls', JSON.stringify(this.tls));
    if (!this.secrets.get('roomPassword')) this.secrets.set('roomPassword', generateRoomPassword());
    this.host = await startHost({
      port: this.settings.port,
      tls: this.tls,
      makeSession: this.makeSession('host', this.tls.fingerprint),
      onConnected: () => this.setSync({ state: 'authenticating', detail: undefined }),
      onDisconnected: () => {
        this.session = null;
        this.setSync({ state: 'listening', detail: 'In attesa dell\'altra persona.' });
      },
    });
    this.settings.role = 'host';
    this.settings.hosting = true;
    this.saveSettings();
    this.setSync({ state: 'listening', role: 'host', detail: 'In attesa dell\'altra persona.' });
  }

  /** Windows si collega: indirizzo, porta e impronta arrivano dal codice di associazione. */
  connectToHost(args: { code: string; password: string; address?: string }): void {
    const code = decodePairingCode(String(args.code));
    const manual = args.address?.trim();
    this.settings.hostAddresses = manual ? [manual, ...code.addresses.filter((a) => a !== manual)] : code.addresses;
    this.settings.hostPort = code.port;
    this.settings.hostFingerprint = code.fingerprint;
    this.settings.role = 'client';
    this.settings.autoConnect = true;
    this.saveSettings();
    if (args.password?.trim()) this.secrets.set('joinPassword', args.password.trim());
    this.openClient();
  }

  private openClient(): void {
    this.stopNetworkInternal();
    const { hostAddresses, hostPort, hostFingerprint } = this.settings;
    if (!hostAddresses.length || !hostPort || !hostFingerprint) throw new Error('Manca il codice di associazione.');
    this.setSync({ state: 'connecting', role: 'client', detail: hostAddresses[0] });
    this.client = connectClient({
      addresses: hostAddresses, port: hostPort, fingerprint: hostFingerprint,
      makeSession: this.makeSession('client', hostFingerprint),
      onState: (state, detail) => {
        if (state === 'connecting') this.setSync({ state: this.sync.state === 'error' ? 'error' : 'connecting', detail: this.sync.state === 'error' ? this.sync.detail : detail });
        else if (state === 'open') this.setSync({ state: 'authenticating', detail });
        else if (state === 'closed') {
          this.session = null;
          if (this.sync.state !== 'error') this.setSync({ state: 'disconnected', detail: 'Connessione persa: nuovo tentativo in corso.' });
        } else if (state === 'error' && this.sync.state !== 'connected') this.setSync({ state: 'error', detail });
      },
    });
  }

  private stopNetworkInternal(): void {
    this.client?.close();
    this.client = null;
    void this.host?.close().catch(() => {});
    this.host = null;
    this.session = null;
  }

  stopNetwork(): void {
    this.stopNetworkInternal();
    this.settings.hosting = false;
    this.settings.autoConnect = false;
    this.saveSettings();
    this.setSync({ state: 'idle', role: null, detail: undefined });
  }

  /** Solo per le prove di disconnessione: chiude la connessione in corso senza fermare la rete. */
  dropConnection(): void {
    this.host?.dropConnection();
    this.client?.dropConnection();
  }
}
