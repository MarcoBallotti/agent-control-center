import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineAdapter, EngineEvent, McpEndpoint, RunHandle, RunToolHost, StartInput } from '../engines/types';
import { canStartApiRun, computeBudget, type BudgetStatus } from './budget';
import { newId } from './ids';
import { redactDeep, redactText } from './redact';
import { gitInfo, type ResultsService } from './results';
import type { Store } from './store';
import { ACTIVE_STATES, MAX_CONCURRENT_RUNS, type Billing, type Decision, type EngineId, type QuotaWindow, type RunRow } from './types';

export interface CreateRunInput {
  title?: string;
  objective: string;
  engine: EngineId;
  model: string;
  billing: Billing;
  maxBudgetUsd?: number | null;
  private?: boolean;
  cwd: string;
  /** Testo premesso all'obiettivo quando l'esecuzione nasce da «Usa nel mio agente». */
  contextPreface?: string;
  sourceResult?: { deviceId: string; resultId: string; runId: string | null };
}

export interface RunnerDeps {
  store: Store;
  results: ResultsService;
  adapters: Partial<Record<EngineId, EngineAdapter>>;
  /** Registra i servizi di un'esecuzione presso il ponte MCP e restituisce come raggiungerlo. */
  registerHost?: (runId: string, host: RunToolHost) => { endpoint: McpEndpoint; unregister: () => void };
  getApiKey: () => string | null;
  budgetUsd: () => number;
  tmpDir: string;
  onDelta?: (runId: string, text: string) => void;
  maxConcurrent?: number;
}

interface Live {
  runId: string;
  adapter: EngineAdapter;
  handle: RunHandle;
  unregister?: () => void;
  interruptReason: 'user' | 'app_exit' | null;
}

const MAX_FIELD = 6000;
const clip = (s: string) => (s.length > MAX_FIELD ? s.slice(0, MAX_FIELD) + `\n… [${s.length - MAX_FIELD} caratteri omessi]` : s);
const clipDeep = (v: unknown): unknown => {
  const s = JSON.stringify(v ?? null);
  return s.length > MAX_FIELD ? { troncato: clip(s) } : v;
};

/**
 * Avvia e controlla le esecuzioni locali. Scrive nel registro soltanto nel proprio workspace.
 * Regole: nessuna ripresa automatica, nessun cambio automatico di modello o motore,
 * al massimo `maxConcurrent` esecuzioni attive per computer.
 */
export class Runner {
  private live = new Map<string, Live>();
  private starting = new Set<string>();
  /** Esecuzioni in coda con il messaggio da inviare al momento dell'avvio. */
  private pendingStart = new Map<string, { resume: boolean; prompt: string }>();
  private pendingAnswers = new Map<string, { runId: string; resolve: (d: Decision) => void }>();
  private shuttingDown = false;
  private lastQuota = new Map<string, string>();

  constructor(private deps: RunnerDeps) {}

  private get store(): Store {
    return this.deps.store;
  }

  budget(): BudgetStatus {
    return computeBudget(
      this.deps.budgetUsd(),
      this.store.runs().map((r) => ({ billing: r.billing, costUsd: r.cost_usd, maxBudgetUsd: r.max_budget_usd, state: r.state })),
    );
  }

  private checkApi(engine: EngineId, maxBudgetUsd: number | null | undefined, excludeRunId?: string): void {
    if (engine !== 'claude-code' && engine !== 'fake') throw new Error('La modalità API è disponibile solo con Claude Code.');
    if (engine === 'claude-code' && !this.deps.getApiKey()) throw new Error('Manca la chiave API: inseriscila nelle impostazioni.');
    const runs = this.store.runs().filter((r) => !(r.device_id === this.store.deviceId && r.run_id === excludeRunId));
    const status = computeBudget(this.deps.budgetUsd(), runs.map((r) => ({ billing: r.billing, costUsd: r.cost_usd, maxBudgetUsd: r.max_budget_usd, state: r.state })));
    const check = canStartApiRun(status, maxBudgetUsd);
    if (!check.ok) throw new Error(check.reason);
  }

  // ---------------------------------------------------------------- comandi

  createRun(input: CreateRunInput): string {
    const objective = input.objective.trim();
    if (!objective) throw new Error('Serve un obiettivo.');
    if (!this.deps.adapters[input.engine]) throw new Error(`Motore non disponibile: ${input.engine}`);
    if (!input.cwd) throw new Error('Scegli prima la cartella di lavoro nelle impostazioni.');
    if (input.billing === 'api') this.checkApi(input.engine, input.maxBudgetUsd);

    const runId = newId('run');
    const git = gitInfo(input.cwd);
    this.store.append(
      'run.created',
      {
        title: redactText((input.title?.trim() || objective.split('\n')[0]).slice(0, 80)),
        objective: redactText(objective), engine: input.engine, model: input.model, billing: input.billing,
        maxBudgetUsd: input.billing === 'api' ? input.maxBudgetUsd : null,
        private: !!input.private, cwd: input.cwd, branch: git.branch, commit: git.commit,
        sourceResult: input.sourceResult ?? null,
      },
      runId,
    );
    const prompt = input.contextPreface ? `${objective}\n\n${input.contextPreface}` : objective;
    this.store.append('message.user', { text: redactText(prompt) }, runId);
    if (input.sourceResult)
      this.store.append('link.created', { fromDeviceId: input.sourceResult.deviceId, fromResultId: input.sourceResult.resultId, fromRunId: input.sourceResult.runId }, runId);
    this.pendingStart.set(runId, { resume: false, prompt });
    this.pump();
    return runId;
  }

  /** Messaggio dell'utente: durante un turno va al motore, a esecuzione ferma equivale a una ripresa esplicita. */
  async sendMessage(runId: string, text: string): Promise<void> {
    const run = this.mustOwn(runId);
    const live = this.live.get(runId);
    if (live && ACTIVE_STATES.includes(run.state)) {
      await live.adapter.send(live.handle, { text });
      this.store.append('message.user', { text: redactText(text) }, runId);
      return;
    }
    this.resume(runId, text);
  }

  /** Ripresa: solo su comando esplicito dell'utente. */
  resume(runId: string, text?: string): void {
    const run = this.mustOwn(runId);
    if (run.state === 'queued' || ACTIVE_STATES.includes(run.state) || this.live.has(runId) || this.starting.has(runId))
      throw new Error('L\'esecuzione è già attiva o in coda.');
    if (run.billing === 'api') this.checkApi(run.engine, run.max_budget_usd, runId);
    this.store.append('run.resumed', {}, runId);
    const message = text?.trim() || 'Riprendi da dove ti eri fermato.';
    this.store.append('message.user', { text: redactText(message) }, runId);
    const firstPrompt = this.firstPrompt(runId);
    this.pendingStart.set(runId, run.provider_session_id ? { resume: true, prompt: message } : { resume: false, prompt: text?.trim() ? `${firstPrompt}\n\n${message}` : firstPrompt });
    this.pump();
  }

  private firstPrompt(runId: string): string {
    const first = this.store.runEvents(this.store.deviceId, runId).find((e) => e.type === 'message.user');
    return first ? String(JSON.parse(first.payload).text ?? '') : '';
  }

  async interrupt(runId: string): Promise<void> {
    const run = this.mustOwn(runId);
    const live = this.live.get(runId);
    if (live) {
      live.interruptReason = 'user';
      this.failPending(runId);
      await live.adapter.interrupt(live.handle);
      return;
    }
    if (this.pendingStart.delete(runId) || run.state === 'queued' || ACTIVE_STATES.includes(run.state)) {
      this.store.append('run.interrupted', { reason: 'user' }, runId);
      this.pump();
    }
  }

  /** Risposta dalla coda degli interventi. */
  async answer(requestId: string, decision: Decision): Promise<void> {
    const row = this.store.intervention(requestId);
    if (!row || row.device_id !== this.store.deviceId) throw new Error('intervento sconosciuto');
    if (row.status !== 'open') return;
    const pending = this.pendingAnswers.get(requestId);
    this.store.append(
      'intervention.resolved',
      { requestId, decision: decision.kind, text: decision.kind === 'answer' ? redactText(decision.text) : decision.kind === 'deny' ? decision.message ?? null : null },
      row.run_id,
    );
    if (pending) {
      this.pendingAnswers.delete(requestId);
      pending.resolve(decision);
    }
  }

  /** Rende privata un'esecuzione: da quel momento è esclusa dalla sincronizzazione. Non si torna indietro. */
  setPrivate(runId: string): void {
    const run = this.mustOwn(runId);
    if (run.private) return;
    if (this.live.has(runId) || this.starting.has(runId)) this.deps.results.holdPrivate(runId);
    this.store.append('run.privacy', { private: true }, runId);
  }

  /** Uscita completa dall'app: le esecuzioni vengono interrotte e lo stato salvato. */
  shutdown(): void {
    this.shuttingDown = true;
    for (const runId of this.pendingStart.keys()) this.store.append('run.interrupted', { reason: 'app_exit' }, runId);
    this.pendingStart.clear();
    for (const live of this.live.values()) {
      this.store.append('run.interrupted', { reason: 'app_exit' }, live.runId);
      try { live.adapter.dispose(live.handle); } catch { /* il processo può essere già terminato */ }
      live.unregister?.();
    }
    this.live.clear();
  }

  /** All'avvio nessuna esecuzione riparte da sola: quelle rimaste attive risultano interrotte. */
  recoverOnStartup(): number {
    let n = 0;
    // Un'esecuzione privata chiusa insieme all'app può aver lasciato file non ancora attribuiti: restano suoi.
    const orphan = this.store.runs().find((r) => {
      if (r.device_id !== this.store.deviceId || !r.private) return false;
      const reason = r.state_detail ? JSON.parse(r.state_detail).reason : null;
      return r.state === 'queued' || ACTIVE_STATES.includes(r.state) || (r.state === 'interrupted' && (reason === 'app_exit' || reason === 'app_restart'));
    });
    void this.deps.results.scanOutput(orphan?.run_id ?? null).catch(() => {});
    for (const r of this.store.runs()) {
      if (r.device_id !== this.store.deviceId) continue;
      if (r.state === 'queued' || ACTIVE_STATES.includes(r.state)) {
        this.store.append('run.interrupted', { reason: 'app_restart' }, r.run_id);
        n++;
      }
    }
    return n;
  }

  activeCount(): number {
    return this.live.size + this.starting.size;
  }

  // ---------------------------------------------------------------- coda e avvio

  private pump(): void {
    if (this.shuttingDown) return;
    const max = this.deps.maxConcurrent ?? MAX_CONCURRENT_RUNS;
    for (const [runId, start] of this.pendingStart) {
      if (this.activeCount() >= max) break;
      this.pendingStart.delete(runId);
      this.starting.add(runId);
      void this.launch(runId, start).catch((e) => {
        this.starting.delete(runId);
        this.store.append('error', { message: `Avvio non riuscito: ${e?.message ?? e}`, blocking: true }, runId);
        this.pump();
      });
    }
  }

  private async launch(runId: string, start: { resume: boolean; prompt: string }): Promise<void> {
    const run = this.mustOwn(runId);
    const adapter = this.deps.adapters[run.engine];
    if (!adapter) throw new Error(`Motore non disponibile: ${run.engine}`);
    this.store.append('run.started', {}, runId);
    if (run.private) this.deps.results.holdPrivate(runId);

    const host = this.hostFor(runId);
    const reg = this.deps.registerHost?.(runId, host);
    const tmpDir = join(this.deps.tmpDir, runId);
    mkdirSync(tmpDir, { recursive: true });
    const input: StartInput = {
      runId, cwd: run.cwd, prompt: start.prompt, model: run.model, billing: run.billing,
      maxBudgetUsd: run.billing === 'api' ? remainingCap(run) : null,
      // La chiave API viene consegnata soltanto alle esecuzioni API.
      apiKey: run.billing === 'api' ? this.deps.getApiKey() : null,
      mcp: reg?.endpoint, host, tmpDir,
    };
    let handle: RunHandle;
    try {
      handle = start.resume && run.provider_session_id ? await adapter.resume(run.provider_session_id, input) : await adapter.start(input);
    } catch (e) {
      reg?.unregister();
      throw e;
    }
    const live: Live = { runId, adapter, handle, unregister: reg?.unregister, interruptReason: null };
    this.starting.delete(runId);
    if (this.shuttingDown) {
      adapter.dispose(handle);
      reg?.unregister();
      return;
    }
    this.live.set(runId, live);
    void this.consume(live);
  }

  private hostFor(runId: string): RunToolHost {
    return {
      approve: (req) =>
        new Promise((resolve) => {
          const requestId = newId('req');
          this.pendingAnswers.set(requestId, {
            runId,
            resolve: (d) => resolve(d.kind === 'allow' ? { behavior: 'allow', updatedInput: req.input } : { behavior: 'deny', message: (d.kind === 'deny' && d.message) || 'Permesso negato dall\'utente.' }),
          });
          this.store.append('approval.requested', { requestId, toolName: req.toolName, input: clipDeep(redactDeep(req.input)) }, runId);
        }),
      ask: (question, options) =>
        new Promise((resolve) => {
          const requestId = newId('req');
          this.pendingAnswers.set(requestId, { runId, resolve: (d) => resolve(d.kind === 'answer' ? d.text : 'Nessuna risposta: l\'utente ha chiuso la domanda.') });
          this.store.append('question.asked', { requestId, question: redactText(String(question)), options: options ?? null }, runId);
        }),
      publishResult: (args) => this.deps.results.publish(runId, args),
      searchShared: async (query) => this.store.search(String(query), ['result']),
    };
  }

  private failPending(runId: string): void {
    for (const [id, p] of this.pendingAnswers) {
      if (p.runId !== runId) continue;
      this.pendingAnswers.delete(id);
      p.resolve({ kind: 'deny', message: 'Esecuzione interrotta.' });
    }
  }

  private async consume(live: Live): Promise<void> {
    const { runId, adapter, handle } = live;
    try {
      for await (const ev of adapter.events(handle)) {
        if (this.shuttingDown) return;
        await this.onEngineEvent(live, ev);
      }
    } catch (e: any) {
      if (!this.shuttingDown) this.store.append('error', { message: `Errore del motore: ${e?.message ?? e}`, blocking: true }, runId);
    }
    if (this.shuttingDown) return;
    this.failPending(runId);
    live.unregister?.();
    // Scansione finale: i file scritti da questa esecuzione le vengono attribuiti comunque sia finita.
    try { await this.deps.results.scanOutput(runId); } catch { /* la scansione non deve bloccare la coda */ }
    this.deps.results.releasePrivate(runId);
    this.live.delete(runId);
    const run = this.store.ownRun(runId);
    // Fine del processo senza un esito: è un blocco esplicito, non una ripresa silenziosa.
    if (run && ACTIVE_STATES.includes(run.state)) {
      if (live.interruptReason) this.store.append('run.interrupted', { reason: live.interruptReason }, runId);
      else this.store.append('error', { message: 'Il processo del motore è terminato senza completare il turno.', blocking: true }, runId);
    }
    this.pump();
  }

  private async onEngineEvent(live: Live, ev: EngineEvent): Promise<void> {
    const { runId } = live;
    const store = this.store;
    switch (ev.type) {
      case 'session.started': {
        const run = this.mustOwn(runId);
        store.append('session.started', { providerSessionId: ev.providerSessionId, model: ev.model ?? null, credential: ev.credential ?? null }, runId);
        if (ev.credential && ev.credential !== run.billing) {
          store.append(
            'error',
            {
              message: run.billing === 'subscription'
                ? 'Il motore sta usando una chiave API invece dell\'abbonamento: esecuzione fermata prima di spendere.'
                : 'Il motore sta usando l\'abbonamento invece della chiave API: esecuzione fermata.',
              blocking: true,
            },
            runId,
          );
          live.adapter.dispose(live.handle);
        }
        break;
      }
      case 'message.delta':
        this.deps.onDelta?.(runId, ev.text);
        break;
      case 'message.completed':
        store.append('message.completed', { text: clip(redactText(ev.text)) }, runId);
        break;
      case 'tool.started':
        store.append('tool.started', { toolUseId: ev.toolUseId, name: ev.name, input: clipDeep(redactDeep(ev.input)) }, runId);
        break;
      case 'tool.completed':
        store.append('tool.completed', { toolUseId: ev.toolUseId, ok: ev.ok, output: clip(redactText(ev.output)) }, runId);
        break;
      case 'approval.requested':
        this.pendingAnswers.set(ev.requestId, { runId, resolve: (d) => void live.adapter.answer(live.handle, ev.requestId, d).catch(() => {}) });
        store.append('approval.requested', { requestId: ev.requestId, toolName: ev.toolName, input: clipDeep(redactDeep(ev.input)), reason: ev.reason ?? null }, runId);
        break;
      case 'question.asked':
        this.pendingAnswers.set(ev.requestId, { runId, resolve: (d) => void live.adapter.answer(live.handle, ev.requestId, d).catch(() => {}) });
        store.append('question.asked', { requestId: ev.requestId, question: redactText(ev.question), options: ev.options ?? null }, runId);
        break;
      case 'usage.updated': {
        const run = this.mustOwn(runId);
        store.append(
          'usage.updated',
          { inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, contextTokens: ev.contextTokens ?? null, contextWindow: ev.contextWindow ?? null, costUsd: ev.costUsd, costKind: ev.costKind, billing: run.billing },
          runId,
        );
        break;
      }
      case 'quota.updated':
        this.recordQuota(live.adapter.id, ev.windows);
        break;
      case 'quota.exhausted':
        store.append('quota.exhausted', { message: ev.message, resetsAt: ev.resetsAt ?? null }, runId);
        break;
      case 'error':
        store.append('error', { message: clip(redactText(ev.message)), blocking: ev.blocking }, runId);
        break;
      case 'interrupted':
        store.append('run.interrupted', { reason: live.interruptReason ?? 'user' }, runId);
        break;
      case 'turn.completed': {
        store.append('turn.completed', {}, runId);
        const run = this.mustOwn(runId);
        const git = gitInfo(run.cwd);
        if (git.branch !== run.branch || git.commit !== run.commit_sha) store.append('run.git', git, runId);
        try { await this.deps.results.scanOutput(runId); } catch { /* la scansione non deve fermare l'esecuzione */ }
        break;
      }
      case 'session.ended':
        store.append('session.ended', { code: ev.code }, runId);
        break;
    }
  }

  /** Registra le quote osservate, solo quando cambiano. */
  recordQuota(engine: EngineId, windows: QuotaWindow[]): void {
    const key = JSON.stringify(windows);
    if (this.lastQuota.get(engine) === key) return;
    this.lastQuota.set(engine, key);
    this.store.append('quota.updated', { engine, windows, source: 'observed' }, null);
  }

  private mustOwn(runId: string): RunRow {
    const run = this.store.ownRun(runId);
    if (!run) throw new Error('Esecuzione sconosciuta o non tua: si controllano solo le proprie esecuzioni.');
    return run;
  }
}

/** Tetto residuo di un'esecuzione API: quanto dichiarato all'avvio meno quanto già speso. */
function remainingCap(run: RunRow): number | null {
  if (run.max_budget_usd == null) return null;
  return Math.max(0.01, Math.round((run.max_budget_usd - run.cost_usd) * 100) / 100);
}
