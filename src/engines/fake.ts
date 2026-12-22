import { newId } from '../core/ids';
import type { Decision } from '../core/types';
import {
  EventQueue,
  type Capabilities, type EngineAdapter, type EngineEvent, type Model, type Quota, type ResumeInput, type RunHandle, type StartInput, type UserMessage,
} from './types';

/**
 * Motore finto: riproduce flussi di eventi registrati senza consumare quota.
 * Lo scenario si sceglie con il modello. Serve per provare stati, coda e sincronizzazione
 * ed è la base dei test automatici.
 */
export type FakeScenario = 'simple' | 'approval' | 'question' | 'quota' | 'error' | 'long' | 'publish' | 'crash';

const SCENARIOS: FakeScenario[] = ['simple', 'approval', 'question', 'quota', 'error', 'long', 'publish', 'crash'];

interface FakeRun extends RunHandle {
  queue: EventQueue<EngineEvent>;
  answers: Map<string, (d: Decision) => void>;
  interrupted: boolean;
  disposed: boolean;
  input: StartInput;
}

export class FakeEngine implements EngineAdapter {
  readonly id = 'fake' as const;
  /** Millisecondi tra un evento e il successivo. Nei test vale 0. */
  constructor(private stepMs = 400) {}

  private runs = new Map<string, FakeRun>();
  /** Per i test: ambienti con cui sono state avviate le esecuzioni. */
  readonly started: StartInput[] = [];

  async probe() {
    const capabilities: Capabilities = { nativeApprovals: true, interrupt: true, resume: true, quota: true, apiBilling: true, midTurnMessages: false };
    return { version: 'finto-1', authenticated: true, accountKind: 'subscription' as const, capabilities };
  }

  async listModels(): Promise<Model[]> {
    return SCENARIOS.map((s, i) => ({ id: `fake-${s}`, label: `Scenario: ${s}`, isDefault: i === 0 }));
  }

  async readQuota(): Promise<Quota> {
    return { windows: [{ name: 'five_hour', usedPercent: 12, resetsAt: Math.floor(Date.now() / 1000) + 3600 }], observedAt: Date.now() };
  }

  async start(input: StartInput): Promise<RunHandle> {
    return this.launch(input, newId('fakesess'), false);
  }

  async resume(providerSessionId: string, input: ResumeInput): Promise<RunHandle> {
    return this.launch(input, providerSessionId, true);
  }

  private launch(input: StartInput, sessionId: string, resumed: boolean): RunHandle {
    const run: FakeRun = { id: newId('fake'), providerSessionId: sessionId, queue: new EventQueue(), answers: new Map(), interrupted: false, disposed: false, input };
    this.runs.set(run.id, run);
    this.started.push(input);
    const scenario = (resumed ? 'simple' : (input.model.replace(/^fake-/, '') as FakeScenario)) || 'simple';
    void this.play(run, SCENARIOS.includes(scenario) ? scenario : 'simple', resumed).catch((e) => {
      run.queue.push({ type: 'error', message: String(e?.message ?? e), blocking: true });
      this.finish(run, 1);
    });
    return run;
  }

  private async step(run: FakeRun): Promise<boolean> {
    if (this.stepMs > 0) await new Promise((r) => setTimeout(r, this.stepMs));
    else await Promise.resolve();
    return !run.disposed && !run.interrupted;
  }

  private finish(run: FakeRun, code: number | null): void {
    if (run.queue.isEnded) return;
    run.queue.push({ type: 'session.ended', code });
    run.queue.end();
    this.runs.delete(run.id);
  }

  private usage(run: FakeRun, costUsd = 0.01): void {
    run.queue.push({
      type: 'usage.updated', inputTokens: 1200, outputTokens: 300, contextTokens: 1500, contextWindow: 200000,
      costUsd, costKind: run.input.billing === 'api' ? 'observed' : 'estimated',
    });
  }

  private async play(run: FakeRun, scenario: FakeScenario, resumed: boolean): Promise<void> {
    const q = run.queue;
    const emit = (e: EngineEvent) => q.push(e);
    emit({ type: 'session.started', providerSessionId: run.providerSessionId!, model: run.input.model, credential: run.input.billing });
    if (!(await this.step(run))) return this.aborted(run);

    if (resumed) {
      emit({ type: 'message.completed', text: `Ripreso. Ultimo messaggio ricevuto: ${run.input.prompt}` });
    } else if (scenario === 'simple') {
      emit({ type: 'message.delta', text: 'Sto ' });
      emit({ type: 'message.delta', text: 'lavorando…' });
      if (!(await this.step(run))) return this.aborted(run);
      emit({ type: 'tool.started', toolUseId: 't1', name: 'Read', input: { file_path: 'README.md' } });
      emit({ type: 'tool.completed', toolUseId: 't1', ok: true, output: 'contenuto del file' });
      emit({ type: 'message.completed', text: `Fatto: ${run.input.prompt}` });
    } else if (scenario === 'approval') {
      const requestId = newId('req');
      emit({ type: 'tool.started', toolUseId: 't1', name: 'Bash', input: { command: 'echo ciao' } });
      emit({ type: 'approval.requested', requestId, toolName: 'Bash', input: { command: 'echo ciao' } });
      const d = await new Promise<Decision>((resolve) => run.answers.set(requestId, resolve));
      if (run.disposed || run.interrupted) return this.aborted(run);
      if (d.kind === 'allow') {
        emit({ type: 'tool.completed', toolUseId: 't1', ok: true, output: 'ciao' });
        emit({ type: 'message.completed', text: 'Comando eseguito dopo l\'approvazione.' });
      } else {
        emit({ type: 'tool.completed', toolUseId: 't1', ok: false, output: 'permesso negato' });
        emit({ type: 'message.completed', text: 'Permesso negato: mi fermo qui.' });
      }
    } else if (scenario === 'question') {
      const requestId = newId('req');
      emit({ type: 'question.asked', requestId, question: 'Quale dataset uso?', options: ['A', 'B'] });
      const d = await new Promise<Decision>((resolve) => run.answers.set(requestId, resolve));
      if (run.disposed || run.interrupted) return this.aborted(run);
      emit({ type: 'message.completed', text: `Uso: ${d.kind === 'answer' ? d.text : '(nessuna risposta)'}` });
    } else if (scenario === 'quota') {
      emit({ type: 'message.completed', text: 'Inizio il lavoro…' });
      emit({ type: 'quota.exhausted', resetsAt: Math.floor(Date.now() / 1000) + 3600, message: 'Limite di utilizzo raggiunto.' });
      return this.finish(run, 1);
    } else if (scenario === 'error') {
      emit({ type: 'error', message: 'Errore simulato del motore.', blocking: true });
      return this.finish(run, 1);
    } else if (scenario === 'crash') {
      emit({ type: 'message.completed', text: 'Sto per terminare in modo anomalo.' });
      return this.finish(run, 137);
    } else if (scenario === 'long') {
      for (let i = 0; i < 200; i++) {
        emit({ type: 'message.delta', text: `passo ${i + 1} ` });
        if (!(await this.step(run))) return this.aborted(run);
        if (this.stepMs === 0) await new Promise((r) => setTimeout(r, 5));
      }
      emit({ type: 'message.completed', text: 'Lavoro lungo completato.' });
    } else if (scenario === 'publish') {
      emit({ type: 'message.completed', text: 'Preparo il report.' });
      const res = await run.input.host?.publishResult({
        title: `Report: ${run.input.prompt.slice(0, 40)}`,
        summary: 'Report di prova prodotto dal motore finto.',
        report_markdown: `# Report di prova\n\nObiettivo: ${run.input.prompt}\n\n## Esito\n\nTutto regolare. Parola chiave: zafferano.\n`,
        sources: ['https://example.com/fonte-1', 'https://example.com/fonte-2'],
      });
      emit({ type: 'message.completed', text: `Report pubblicato (${res?.resultId ?? 'nessun host'}).` });
    }

    this.usage(run);
    emit({ type: 'turn.completed' });
    this.finish(run, 0);
  }

  private aborted(run: FakeRun): void {
    if (run.disposed) return;
    run.queue.push({ type: 'interrupted' });
    this.finish(run, 0);
  }

  async send(): Promise<void> {
    throw new Error('Il motore finto non accetta messaggi durante un turno.');
  }

  async interrupt(run: RunHandle): Promise<void> {
    const r = this.runs.get(run.id);
    if (!r) return;
    r.interrupted = true;
    for (const resolve of r.answers.values()) resolve({ kind: 'deny' });
    r.answers.clear();
  }

  async answer(run: RunHandle, requestId: string, decision: Decision): Promise<void> {
    const r = this.runs.get(run.id);
    const resolve = r?.answers.get(requestId);
    if (!resolve) throw new Error('richiesta sconosciuta');
    r!.answers.delete(requestId);
    resolve(decision);
  }

  events(run: RunHandle): AsyncIterable<EngineEvent> {
    return (run as FakeRun).queue;
  }

  dispose(run: RunHandle): void {
    const r = this.runs.get(run.id);
    if (!r) return;
    r.disposed = true;
    for (const resolve of r.answers.values()) resolve({ kind: 'deny' });
    r.queue.end();
    this.runs.delete(run.id);
  }
}

export type { UserMessage };
