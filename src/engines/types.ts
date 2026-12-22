import type { Billing, Decision, EngineId, QuotaWindow, SearchHit } from '../core/types';

export interface Capabilities {
  /** Il motore chiede i permessi dentro il proprio protocollo (altrimenti passano dallo strumento MCP `approve`). */
  nativeApprovals: boolean;
  interrupt: boolean;
  resume: boolean;
  quota: boolean;
  apiBilling: boolean;
  /** Si può inviare un messaggio mentre un turno è in corso. */
  midTurnMessages: boolean;
}

export interface Model {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface Quota {
  windows: QuotaWindow[];
  observedAt: number;
}

/** Come il motore raggiunge il server MCP dell'app. */
export interface McpEndpoint {
  /** Eseguibile con cui avviare lo script (Electron in modalità Node, oppure node). */
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface PublishArgs {
  title: string;
  summary?: string;
  report_markdown?: string;
  report_path?: string;
  files?: string[];
  sources?: string[];
}

/** Servizi che l'app offre a un'esecuzione: sono gli stessi quattro strumenti esposti via MCP. */
export interface RunToolHost {
  approve(req: { toolName: string; input: unknown; toolUseId?: string }): Promise<{ behavior: 'allow'; updatedInput: unknown } | { behavior: 'deny'; message: string }>;
  ask(question: string, options?: string[]): Promise<string>;
  publishResult(args: PublishArgs): Promise<{ resultId: string; skipped: string[] }>;
  searchShared(query: string): Promise<SearchHit[]>;
}

export interface StartInput {
  runId: string;
  cwd: string;
  prompt: string;
  model: string;
  billing: Billing;
  maxBudgetUsd?: number | null;
  /** Presente solo per le esecuzioni API. */
  apiKey?: string | null;
  mcp?: McpEndpoint;
  host?: RunToolHost;
  /** Cartella per i file temporanei dell'esecuzione (configurazione MCP). */
  tmpDir: string;
}

export type ResumeInput = StartInput;

export interface UserMessage {
  text: string;
}

export interface RunHandle {
  id: string;
  providerSessionId: string | null;
}

export type EngineEvent =
  | { type: 'session.started'; providerSessionId: string; model?: string; credential?: Billing }
  | { type: 'message.delta'; text: string }
  | { type: 'message.completed'; text: string }
  | { type: 'tool.started'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool.completed'; toolUseId: string; ok: boolean; output: string }
  | { type: 'approval.requested'; requestId: string; toolName: string; input: unknown; reason?: string }
  | { type: 'question.asked'; requestId: string; question: string; options?: string[] }
  | { type: 'usage.updated'; inputTokens: number; outputTokens: number; contextTokens?: number | null; contextWindow?: number | null; costUsd: number; costKind: 'observed' | 'estimated' | 'unavailable' }
  | { type: 'quota.updated'; windows: QuotaWindow[] }
  | { type: 'quota.exhausted'; resetsAt?: number | null; message: string }
  | { type: 'error'; message: string; blocking: boolean }
  | { type: 'turn.completed' }
  | { type: 'interrupted' }
  | { type: 'session.ended'; code: number | null };

/** Contratto comune dei motori (sezione 6 del piano), con `dispose` per l'uscita dell'app. */
export interface EngineAdapter {
  id: EngineId;
  probe(): Promise<{ version: string; authenticated: boolean; accountKind: 'subscription' | 'api' | 'unknown'; capabilities: Capabilities }>;
  listModels(): Promise<Model[]>;
  start(input: StartInput): Promise<RunHandle>;
  send(run: RunHandle, message: UserMessage): Promise<void>;
  interrupt(run: RunHandle): Promise<void>;
  resume(providerSessionId: string, input: ResumeInput): Promise<RunHandle>;
  answer(run: RunHandle, requestId: string, decision: Decision): Promise<void>;
  readQuota(): Promise<Quota | 'unavailable'>;
  events(run: RunHandle): AsyncIterable<EngineEvent>;
  /** Termina subito il processo dell'esecuzione. */
  dispose(run: RunHandle): void;
}

/** Coda asincrona con cui un adattatore espone i propri eventi. */
export class EventQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  get isEnded(): boolean {
    return this.ended;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}
