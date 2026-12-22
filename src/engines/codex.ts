import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { newId } from '../core/ids';
import type { Decision, QuotaWindow } from '../core/types';
import { augmentedPath, killTree, resolveBin, runCli, spawnCli } from './spawn';
import {
  EventQueue,
  type Capabilities, type EngineAdapter, type EngineEvent, type Model, type Quota, type ResumeInput, type RunHandle, type StartInput, type UserMessage,
} from './types';

/** Client JSON-RPC su stdio verso `codex app-server` (una riga JSON per messaggio). */
class CodexRpc {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  onNotification: (method: string, params: any) => void = () => {};
  onRequest: (id: number | string, method: string, params: any) => void = () => {};
  onExit: (code: number | null) => void = () => {};
  stderrTail = '';

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method && msg.id !== undefined && msg.id !== null) this.onRequest(msg.id, msg.method, msg.params);
      else if (msg.method) this.onNotification(msg.method, msg.params);
      else if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? 'errore di Codex'));
        else p.resolve(msg.result);
      }
    });
    child.stderr.on('data', (d) => { this.stderrTail = (this.stderrTail + String(d)).slice(-2000); });
    child.stdin.on('error', () => {});
    child.on('error', (e) => this.failAll(e));
    child.on('exit', (code) => {
      this.failAll(new Error('Codex App Server è terminato.'));
      this.onExit(code);
    });
  }

  private failAll(e: Error): void {
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  call<T = any>(method: string, params?: unknown, timeoutMs = 60000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex non ha risposto a ${method}.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  private write(o: unknown): void {
    if (this.child.stdin.writable) this.child.stdin.write(JSON.stringify(o) + '\n');
  }

  async initialize(): Promise<void> {
    await this.call('initialize', { clientInfo: { name: 'centro-controllo-agenti', title: 'Centro di controllo per agenti', version: '0.1.0' }, capabilities: null }, 20000);
    this.notify('initialized');
  }
}

function windowsOf(snapshot: any): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  for (const [key, w] of [['primary', snapshot?.primary], ['secondary', snapshot?.secondary]] as const) {
    if (!w) continue;
    const mins = Number(w.windowDurationMins) || 0;
    out.push({ name: mins === 300 ? 'five_hour' : mins === 10080 ? 'seven_day' : key, usedPercent: Math.round(Number(w.usedPercent) || 0), resetsAt: w.resetsAt ?? null });
  }
  return out;
}

interface PendingRequest {
  rpcId: number | string;
  method: string;
  params: any;
}

interface CodexRun extends RunHandle {
  rpc: CodexRpc;
  queue: EventQueue<EngineEvent>;
  threadId: string | null;
  turnId: string | null;
  requests: Map<string, PendingRequest>;
  interruptRequested: boolean;
  turnDone: boolean;
  usageTotal: { input: number; output: number } | null;
  usageEmitted: { input: number; output: number };
  usageLast: { context: number | null; window: number | null };
  lastWindows: QuotaWindow[];
  lastError: string | null;
}

/**
 * Adattatore di Codex: un processo `codex app-server` su stdio per ogni esecuzione.
 * Nomi dei metodi ricavati dallo schema generato da `codex app-server generate-ts` (versione 0.163.0).
 */
export class CodexEngine implements EngineAdapter {
  readonly id = 'codex' as const;
  private runs = new Map<string, CodexRun>();
  private modelsCache: Model[] | null = null;

  constructor(private baseEnv: () => NodeJS.ProcessEnv = () => process.env) {}

  private env(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.baseEnv())) if (v !== undefined) env[k] = v;
    env.PATH = augmentedPath(this.baseEnv());
    return env;
  }

  private bin(): string {
    const b = resolveBin('codex', this.baseEnv());
    if (!b) throw new Error('Codex non trovato nel PATH.');
    return b;
  }

  /** Apre un App Server di servizio per una sola lettura (account, limiti, modelli) e lo chiude. */
  private async oneShot<T>(fn: (rpc: CodexRpc) => Promise<T>): Promise<T> {
    const child = spawnCli(this.bin(), ['app-server'], { env: this.env() });
    const rpc = new CodexRpc(child);
    try {
      await rpc.initialize();
      return await fn(rpc);
    } finally {
      killTree(child.pid);
    }
  }

  async probe() {
    const capabilities: Capabilities = { nativeApprovals: true, interrupt: true, resume: true, quota: true, apiBilling: false, midTurnMessages: false };
    const bin = resolveBin('codex', this.baseEnv());
    if (!bin) return { version: 'non installato', authenticated: false, accountKind: 'unknown' as const, capabilities };
    const version = runCli(bin, ['--version'], this.env()).stdout.trim().split(/\s+/).pop() || 'sconosciuta';
    try {
      const acc = await this.oneShot((rpc) => rpc.call('account/read', { refreshToken: false }, 15000));
      const type = acc?.account?.type;
      return { version, authenticated: !!acc?.account, accountKind: type === 'chatgpt' ? ('subscription' as const) : type === 'apiKey' ? ('api' as const) : ('unknown' as const), capabilities };
    } catch {
      return { version, authenticated: false, accountKind: 'unknown' as const, capabilities };
    }
  }

  async listModels(): Promise<Model[]> {
    if (this.modelsCache) return this.modelsCache;
    try {
      const res = await this.oneShot((rpc) => rpc.call('model/list', {}, 15000));
      const models: Model[] = (res?.data ?? []).filter((m: any) => !m.hidden).map((m: any) => ({ id: m.id, label: m.displayName || m.id, isDefault: !!m.isDefault }));
      if (models.length) this.modelsCache = models;
      return models.length ? models : [{ id: 'default', label: 'Predefinito di Codex', isDefault: true }];
    } catch {
      return [{ id: 'default', label: 'Predefinito di Codex', isDefault: true }];
    }
  }

  async readQuota(): Promise<Quota | 'unavailable'> {
    try {
      const res = await this.oneShot((rpc) => rpc.call('account/rateLimits/read', undefined, 15000));
      const windows = windowsOf(res?.rateLimits);
      return windows.length ? { windows, observedAt: Date.now() } : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  start(input: StartInput): Promise<RunHandle> {
    return this.launch(input, null);
  }

  resume(providerSessionId: string, input: ResumeInput): Promise<RunHandle> {
    return this.launch(input, providerSessionId);
  }

  private async launch(input: StartInput, resumeThreadId: string | null): Promise<RunHandle> {
    const child = spawnCli(this.bin(), ['app-server'], { cwd: input.cwd, env: this.env() });
    const rpc = new CodexRpc(child);
    const run: CodexRun = {
      id: newId('codex'), providerSessionId: resumeThreadId, rpc, queue: new EventQueue(), threadId: resumeThreadId, turnId: null, requests: new Map(),
      interruptRequested: false, turnDone: false, usageTotal: null, usageEmitted: { input: 0, output: 0 }, usageLast: { context: null, window: null }, lastWindows: [], lastError: null,
    };
    this.runs.set(run.id, run);
    rpc.onNotification = (m, p) => this.onNotification(run, m, p);
    rpc.onRequest = (id, m, p) => this.onServerRequest(run, id, m, p);
    rpc.onExit = (code) => {
      if (!run.turnDone) {
        if (run.interruptRequested) run.queue.push({ type: 'interrupted' });
        else run.queue.push({ type: 'error', message: rpc.stderrTail.trim() || `Codex App Server è terminato con codice ${code}.`, blocking: true });
      }
      if (!run.queue.isEnded) {
        run.queue.push({ type: 'session.ended', code });
        run.queue.end();
      }
      this.runs.delete(run.id);
    };

    try {
      await rpc.initialize();
      const common = {
        cwd: input.cwd,
        model: input.model && input.model !== 'default' ? input.model : null,
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
        // Il server MCP dell'app si registra solo per questo thread: la configurazione dell'utente non viene toccata.
        config: input.mcp ? { 'mcp_servers.cca': { command: input.mcp.command, args: input.mcp.args, env: { ...input.mcp.env, CCA_TOOLS: 'ask_human,publish_result,search_shared' } } } : null,
      };
      const res = resumeThreadId ? await rpc.call('thread/resume', { threadId: resumeThreadId, ...common }) : await rpc.call('thread/start', common);
      run.threadId = res.thread.id;
      run.providerSessionId = res.thread.id;
      run.queue.push({ type: 'session.started', providerSessionId: res.thread.id, model: res.model, credential: 'subscription' });
      void rpc.call('account/rateLimits/read', undefined, 15000).then((r) => this.pushQuota(run, r?.rateLimits)).catch(() => {});
      const turn = await rpc.call('turn/start', { threadId: run.threadId, input: [{ type: 'text', text: input.prompt, text_elements: [] }] });
      run.turnId = turn?.turn?.id ?? run.turnId;
    } catch (e) {
      killTree(child.pid);
      this.runs.delete(run.id);
      throw e;
    }
    return run;
  }

  private pushQuota(run: CodexRun, snapshot: any): void {
    const windows = windowsOf(snapshot);
    if (!windows.length) return;
    run.lastWindows = windows;
    run.queue.push({ type: 'quota.updated', windows });
  }

  private onNotification(run: CodexRun, method: string, p: any): void {
    const q = run.queue;
    switch (method) {
      case 'turn/started':
        run.turnId = p?.turn?.id ?? run.turnId;
        return;
      case 'item/agentMessage/delta':
        if (typeof p?.delta === 'string') q.push({ type: 'message.delta', text: p.delta });
        return;
      case 'item/started': {
        const it = p?.item;
        if (it?.type === 'commandExecution') q.push({ type: 'tool.started', toolUseId: it.id, name: 'Comando', input: { command: it.command, cwd: it.cwd } });
        else if (it?.type === 'fileChange') q.push({ type: 'tool.started', toolUseId: it.id, name: 'Modifica file', input: { files: (it.changes ?? []).map((c: any) => c.path) } });
        else if (it?.type === 'mcpToolCall') q.push({ type: 'tool.started', toolUseId: it.id, name: `${it.server}.${it.tool}`, input: it.arguments });
        else if (it?.type === 'webSearch') q.push({ type: 'tool.started', toolUseId: it.id, name: 'Ricerca web', input: { query: it.query ?? null } });
        return;
      }
      case 'item/completed': {
        const it = p?.item;
        if (it?.type === 'agentMessage' && it.text?.trim()) q.push({ type: 'message.completed', text: it.text });
        else if (it?.type === 'commandExecution') q.push({ type: 'tool.completed', toolUseId: it.id, ok: it.exitCode === 0, output: String(it.aggregatedOutput ?? '') });
        else if (it?.type === 'fileChange') q.push({ type: 'tool.completed', toolUseId: it.id, ok: it.status === 'completed', output: (it.changes ?? []).map((c: any) => c.path).join('\n') });
        else if (it?.type === 'mcpToolCall') q.push({ type: 'tool.completed', toolUseId: it.id, ok: !it.error, output: it.error ? String(it.error.message ?? 'errore') : JSON.stringify(it.result?.content ?? null) });
        else if (it?.type === 'webSearch') q.push({ type: 'tool.completed', toolUseId: it.id, ok: true, output: '' });
        return;
      }
      case 'thread/tokenUsage/updated': {
        const t = p?.tokenUsage;
        if (!t) return;
        run.usageTotal = { input: Number(t.total?.inputTokens) || 0, output: Number(t.total?.outputTokens) || 0 };
        run.usageLast = { context: Number(t.last?.totalTokens) || null, window: t.modelContextWindow ?? null };
        return;
      }
      case 'account/rateLimits/updated':
        return this.pushQuota(run, p?.rateLimits);
      case 'error':
        if (!p?.willRetry) run.lastError = p?.error?.message ?? null;
        return;
      case 'turn/completed': {
        const turn = p?.turn;
        run.turnDone = true;
        if (run.usageTotal) {
          q.push({
            type: 'usage.updated',
            inputTokens: Math.max(0, run.usageTotal.input - run.usageEmitted.input),
            outputTokens: Math.max(0, run.usageTotal.output - run.usageEmitted.output),
            contextTokens: run.usageLast.context, contextWindow: run.usageLast.window,
            // Codex con abbonamento non riporta un costo: il consumo si legge dalle quote.
            costUsd: 0, costKind: 'unavailable',
          });
          run.usageEmitted = { ...run.usageTotal };
        }
        if (turn?.status === 'completed') q.push({ type: 'turn.completed' });
        else if (turn?.status === 'interrupted' || run.interruptRequested) q.push({ type: 'interrupted' });
        else {
          const info = turn?.error?.codexErrorInfo;
          const message = turn?.error?.message ?? run.lastError ?? 'Il turno è fallito.';
          if (info === 'usageLimitExceeded') {
            const reset = run.lastWindows.filter((w) => w.usedPercent >= 100).map((w) => w.resetsAt).find((r) => r) ?? null;
            q.push({ type: 'quota.exhausted', resetsAt: reset, message });
          } else q.push({ type: 'error', message, blocking: true });
        }
        // Turno chiuso: il processo termina, la ripresa passa da thread/resume su comando esplicito.
        killTree(run.rpc.child.pid);
        return;
      }
    }
  }

  private onServerRequest(run: CodexRun, rpcId: number | string, method: string, p: any): void {
    const q = run.queue;
    const requestId = newId('req');
    const remember = () => run.requests.set(requestId, { rpcId, method, params: p });
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'execCommandApproval':
        remember();
        q.push({ type: 'approval.requested', requestId, toolName: 'Comando', input: { command: p?.command ?? null, cwd: p?.cwd ?? null }, reason: p?.reason ?? undefined });
        return;
      case 'item/fileChange/requestApproval':
      case 'applyPatchApproval':
        remember();
        q.push({ type: 'approval.requested', requestId, toolName: 'Modifica file', input: { grantRoot: p?.grantRoot ?? null, files: p?.fileChanges ? Object.keys(p.fileChanges) : null }, reason: p?.reason ?? undefined });
        return;
      case 'item/permissions/requestApproval':
        remember();
        q.push({ type: 'approval.requested', requestId, toolName: 'Permessi aggiuntivi', input: p?.permissions ?? {}, reason: p?.reason ?? undefined });
        return;
      case 'mcpServer/elicitation/request':
        // Gli strumenti del server dell'app non richiedono una seconda conferma; quelli di altri server sì.
        if (p?.serverName === 'cca') return run.rpc.respond(rpcId, { action: 'accept', content: null, _meta: null });
        remember();
        q.push({ type: 'approval.requested', requestId, toolName: `Server MCP ${p?.serverName ?? ''}`, input: { message: p?.message ?? null }, reason: p?.message ?? undefined });
        return;
      case 'item/tool/requestUserInput': {
        const first = p?.questions?.[0];
        remember();
        q.push({ type: 'question.asked', requestId, question: (p?.questions ?? []).map((x: any) => x.question).join('\n') || 'Domanda dell\'agente', options: first?.options?.map((o: any) => o.label) });
        return;
      }
      default:
        // Richieste che l'app non gestisce (token, attestazioni, strumenti dinamici): si risponde con un errore esplicito.
        run.rpc.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Richiesta non supportata: ${method}` } }) + '\n');
    }
  }

  async answer(run: RunHandle, requestId: string, decision: Decision): Promise<void> {
    const r = this.runs.get(run.id);
    const req = r?.requests.get(requestId);
    if (!r || !req) throw new Error('richiesta sconosciuta');
    r.requests.delete(requestId);
    const allow = decision.kind === 'allow';
    switch (req.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return r.rpc.respond(req.rpcId, { decision: allow ? 'accept' : 'decline' });
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return r.rpc.respond(req.rpcId, { decision: allow ? 'approved' : { denied: { rejection: (decision.kind === 'deny' && decision.message) || 'Negato dall\'utente.' } } });
      case 'item/permissions/requestApproval':
        return r.rpc.respond(req.rpcId, { permissions: allow ? req.params?.permissions ?? {} : {}, scope: 'turn' });
      case 'mcpServer/elicitation/request':
        return r.rpc.respond(req.rpcId, { action: allow ? 'accept' : 'decline', content: null, _meta: null });
      case 'item/tool/requestUserInput': {
        const text = decision.kind === 'answer' ? decision.text : '';
        const answers: Record<string, { answers: string[] }> = {};
        for (const question of req.params?.questions ?? []) answers[question.id] = { answers: [text] };
        return r.rpc.respond(req.rpcId, { answers });
      }
    }
  }

  async send(_run: RunHandle, _message: UserMessage): Promise<void> {
    throw new Error('Con Codex i messaggi si inviano a turno concluso.');
  }

  async interrupt(run: RunHandle): Promise<void> {
    const r = this.runs.get(run.id);
    if (!r) return;
    r.interruptRequested = true;
    if (r.threadId && r.turnId) await r.rpc.call('turn/interrupt', { threadId: r.threadId, turnId: r.turnId }, 5000).catch(() => {});
    setTimeout(() => { if (this.runs.has(r.id)) killTree(r.rpc.child.pid); }, 5000);
  }

  events(run: RunHandle): AsyncIterable<EngineEvent> {
    return (run as CodexRun).queue;
  }

  dispose(run: RunHandle): void {
    const r = this.runs.get(run.id);
    if (!r) return;
    r.rpc.onExit = () => {};
    killTree(r.rpc.child.pid);
    r.queue.end();
    this.runs.delete(run.id);
  }
}
