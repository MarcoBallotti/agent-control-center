import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { newId } from '../core/ids';
import type { Decision, QuotaWindow } from '../core/types';
import { augmentedPath, killTree, resolveBin, runCli, spawnCli } from './spawn';
import {
  EventQueue,
  type Capabilities, type EngineAdapter, type EngineEvent, type Model, type Quota, type ResumeInput, type RunHandle, type StartInput, type UserMessage,
} from './types';

/** Variabili che non devono mai arrivare a un'esecuzione: credenziali e stato di una sessione Claude ospite. */
const STRIP = /^(ANTHROPIC_.*|CLAUDE_CODE_.*|CLAUDE_AGENT_SDK_.*|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_PREVIEW_.*)$/;

/**
 * Ambiente del processo `claude`.
 * Un'esecuzione con abbonamento parte ripulita da ogni chiave: se `ANTHROPIC_API_KEY` fosse presente,
 * Claude Code la userebbe al posto dell'abbonamento e la spesa finirebbe sull'API senza che nessuno l'abbia chiesto.
 * La chiave arriva soltanto alle esecuzioni API.
 */
export function buildClaudeEnv(base: NodeJS.ProcessEnv, opts: { billing: 'subscription' | 'api'; apiKey?: string | null }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || STRIP.test(k)) continue;
    env[k] = v;
  }
  env.PATH = augmentedPath(base);
  // Un'approvazione può restare in attesa a lungo: lo strumento MCP non deve scadere.
  env.MCP_TOOL_TIMEOUT = String(24 * 60 * 60 * 1000);
  if (opts.billing === 'api') {
    if (!opts.apiKey) throw new Error('Esecuzione API senza chiave.');
    env.ANTHROPIC_API_KEY = opts.apiKey;
  }
  return env;
}

export function buildClaudeArgs(input: StartInput, mcpConfigPath: string | null, resumeId: string | null): string[] {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
  if (input.model && input.model !== 'default') args.push('--model', input.model);
  // Gli strumenti dell'app (domanda, pubblicazione, ricerca) non passano dalla coda delle approvazioni:
  // ogni altro permesso sì, tramite lo strumento `approve`.
  if (mcpConfigPath)
    args.push('--mcp-config', mcpConfigPath, '--permission-prompt-tool', 'mcp__cca__approve', '--allowedTools', 'mcp__cca__ask_human,mcp__cca__publish_result,mcp__cca__search_shared');
  if (resumeId) args.push('--resume', resumeId);
  if (input.billing === 'api' && input.maxBudgetUsd && input.maxBudgetUsd > 0) args.push('--max-budget-usd', input.maxBudgetUsd.toFixed(2));
  return args;
}

interface ClaudeRun extends RunHandle {
  child: ChildProcessWithoutNullStreams;
  queue: EventQueue<EngineEvent>;
  interruptRequested: boolean;
  sawResult: boolean;
  lastTotalCost: number;
  credential: 'subscription' | 'api' | null;
  lastRate: { status?: string; resetsAt?: number | null } | null;
  stderrTail: string;
  killTimer: NodeJS.Timeout | null;
  stdinClosed: boolean;
}

/**
 * Adattatore di Claude Code: pilota il CLI ufficiale con `claude -p` e `stream-json` in ingresso e in uscita.
 * Protocollo verificato il 10 novembre 2026 con la versione 2.1.322 (vedi probes/claude-stream-probe.mjs).
 */
export class ClaudeCodeEngine implements EngineAdapter {
  readonly id = 'claude-code' as const;
  private runs = new Map<string, ClaudeRun>();
  private lastQuota: Quota | null = null;

  constructor(private baseEnv: () => NodeJS.ProcessEnv = () => process.env) {}

  private bin(): string {
    const b = resolveBin('claude', this.baseEnv());
    if (!b) throw new Error('Claude Code non trovato nel PATH.');
    return b;
  }

  async probe() {
    const capabilities: Capabilities = { nativeApprovals: false, interrupt: true, resume: true, quota: true, apiBilling: true, midTurnMessages: true };
    const bin = resolveBin('claude', this.baseEnv());
    if (!bin) return { version: 'non installato', authenticated: false, accountKind: 'unknown' as const, capabilities };
    const env = buildClaudeEnv(this.baseEnv(), { billing: 'subscription' });
    const v = runCli(bin, ['--version'], env);
    let authenticated = false;
    let accountKind: 'subscription' | 'api' | 'unknown' = 'unknown';
    try {
      const s = JSON.parse(runCli(bin, ['auth', 'status'], env).stdout);
      authenticated = !!s.loggedIn;
      accountKind = s.authMethod === 'claude.ai' ? 'subscription' : s.loggedIn ? 'api' : 'unknown';
    } catch {
      /* versioni senza `auth status`: resta sconosciuto */
    }
    return { version: v.stdout.trim().split(' ')[0] || 'sconosciuta', authenticated, accountKind, capabilities };
  }

  async listModels(): Promise<Model[]> {
    return [
      { id: 'default', label: 'Predefinito del CLI', isDefault: true },
      { id: 'fable', label: 'Fable' },
      { id: 'opus', label: 'Opus' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'haiku', label: 'Haiku' },
    ];
  }

  /** Le quote arrivano dal flusso delle esecuzioni (`rate_limit_event`): non esiste una lettura a richiesta. */
  async readQuota(): Promise<Quota | 'unavailable'> {
    return this.lastQuota ?? 'unavailable';
  }

  start(input: StartInput): Promise<RunHandle> {
    return this.launch(input, null);
  }

  resume(providerSessionId: string, input: ResumeInput): Promise<RunHandle> {
    return this.launch(input, providerSessionId);
  }

  private async launch(input: StartInput, resumeId: string | null): Promise<RunHandle> {
    let mcpConfigPath: string | null = null;
    if (input.mcp) {
      mcpConfigPath = join(input.tmpDir, 'mcp.json');
      writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { cca: { command: input.mcp.command, args: input.mcp.args, env: input.mcp.env } } }), 'utf8');
    }
    const env = buildClaudeEnv(this.baseEnv(), { billing: input.billing, apiKey: input.apiKey });
    const child = spawnCli(this.bin(), buildClaudeArgs(input, mcpConfigPath, resumeId), { cwd: input.cwd, env });
    const run: ClaudeRun = {
      id: newId('claude'), providerSessionId: resumeId, child, queue: new EventQueue(), interruptRequested: false, sawResult: false,
      lastTotalCost: 0, credential: null, lastRate: null, stderrTail: '', killTimer: null, stdinClosed: false,
    };
    this.runs.set(run.id, run);

    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      try { this.onLine(run, ev); } catch (e: any) { run.queue.push({ type: 'error', message: `Evento non interpretabile: ${e?.message ?? e}`, blocking: false }); }
    });
    child.stderr.on('data', (d) => { run.stderrTail = (run.stderrTail + String(d)).slice(-2000); });
    child.stdin.on('error', () => {});
    child.on('error', (e) => {
      run.queue.push({ type: 'error', message: `Impossibile avviare Claude Code: ${e.message}`, blocking: true });
      this.end(run, null);
    });
    child.on('exit', (code) => {
      if (run.interruptRequested && !run.sawResult) run.queue.push({ type: 'interrupted' });
      else if (!run.sawResult && code !== 0) run.queue.push({ type: 'error', message: run.stderrTail.trim() || `Claude Code è terminato con codice ${code}.`, blocking: true });
      this.end(run, code);
    });

    this.write(run, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: input.prompt }] } });
    return run;
  }

  private end(run: ClaudeRun, code: number | null): void {
    if (run.killTimer) clearTimeout(run.killTimer);
    if (run.queue.isEnded) return;
    run.queue.push({ type: 'session.ended', code });
    run.queue.end();
    this.runs.delete(run.id);
  }

  private write(run: ClaudeRun, obj: unknown): void {
    if (run.stdinClosed || !run.child.stdin.writable) throw new Error('La sessione non accetta più messaggi.');
    run.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  private closeStdin(run: ClaudeRun): void {
    if (run.stdinClosed) return;
    run.stdinClosed = true;
    try { run.child.stdin.end(); } catch { /* già chiuso */ }
  }

  private onLine(run: ClaudeRun, ev: any): void {
    const q = run.queue;
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init' && ev.session_id) {
          const first = run.credential === null;
          run.providerSessionId = ev.session_id;
          run.credential = ev.apiKeySource && ev.apiKeySource !== 'none' ? 'api' : 'subscription';
          if (first) q.push({ type: 'session.started', providerSessionId: ev.session_id, model: ev.model, credential: run.credential });
        }
        return;
      case 'assistant': {
        if (ev.parent_tool_use_id) return; // sottoagenti nativi: attivi ma invisibili, il consumo è nell'esecuzione madre
        for (const block of ev.message?.content ?? []) {
          if (block.type === 'text' && block.text?.trim()) q.push({ type: 'message.completed', text: block.text });
          else if (block.type === 'tool_use') q.push({ type: 'tool.started', toolUseId: block.id, name: block.name, input: block.input });
        }
        return;
      }
      case 'user': {
        if (ev.parent_tool_use_id) return;
        const content = ev.message?.content;
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (block.type !== 'tool_result') continue;
          const out = typeof block.content === 'string' ? block.content : (block.content ?? []).map((c: any) => c.text ?? `[${c.type}]`).join('\n');
          q.push({ type: 'tool.completed', toolUseId: block.tool_use_id, ok: !block.is_error, output: out });
        }
        return;
      }
      case 'rate_limit_event': {
        const info = ev.rate_limit_info ?? {};
        run.lastRate = { status: info.status, resetsAt: info.resetsAt ?? null };
        const windows: QuotaWindow[] = Object.entries(info.unifiedWindows ?? {}).map(([name, w]: [string, any]) => ({
          name, usedPercent: Math.round((Number(w.utilization) || 0) * 100), resetsAt: w.resetsAt ?? null,
        }));
        if (windows.length === 0 && info.rateLimitType)
          windows.push({ name: info.rateLimitType, usedPercent: Math.round((Number(info.utilization) || 0) * 100), resetsAt: info.resetsAt ?? null });
        if (windows.length) {
          this.lastQuota = { windows, observedAt: Date.now() };
          q.push({ type: 'quota.updated', windows });
        }
        return;
      }
      case 'result':
        return this.onResult(run, ev);
    }
  }

  private onResult(run: ClaudeRun, ev: any): void {
    const q = run.queue;
    run.sawResult = true;
    const u = ev.usage ?? {};
    const since = ev.model_usage_since_last_result;
    const total = Number(ev.total_cost_usd) || 0;
    const delta = since && typeof since === 'object'
      ? Object.values(since).reduce((s: number, m: any) => s + (Number(m?.costUSD) || 0), 0)
      : Math.max(0, total - run.lastTotalCost);
    run.lastTotalCost = total;
    const lastIter = Array.isArray(u.iterations) && u.iterations.length ? u.iterations[u.iterations.length - 1] : u;
    const ctx = (Number(lastIter.input_tokens) || 0) + (Number(lastIter.cache_read_input_tokens) || 0) + (Number(lastIter.cache_creation_input_tokens) || 0) + (Number(lastIter.output_tokens) || 0);
    const window = Object.values(ev.modelUsage ?? {}).map((m: any) => Number(m?.contextWindow) || 0).find((n) => n > 0) ?? null;
    q.push({
      type: 'usage.updated',
      inputTokens: (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0),
      outputTokens: Number(u.output_tokens) || 0,
      contextTokens: ctx || null, contextWindow: window, costUsd: delta,
      // Con la chiave API il costo è quello che verrà addebitato; con l'abbonamento è solo l'equivalente a listino.
      costKind: run.credential === 'api' ? 'observed' : 'estimated',
    });

    const moreQueued = Number(ev.queued_turn_count) > 0;
    const text = String(ev.result ?? (Array.isArray(ev.errors) ? ev.errors.join('; ') : '') ?? '');
    if (run.interruptRequested || /^aborted/.test(String(ev.terminal_reason ?? ''))) {
      q.push({ type: 'interrupted' });
    } else if (ev.is_error) {
      const limited = ev.api_error_status === 429 || run.lastRate?.status === 'rejected' || /usage limit|rate limit|limit reached|out of (extra )?usage/i.test(text);
      if (ev.subtype === 'error_max_budget_usd') q.push({ type: 'error', message: 'Tetto di spesa dell\'esecuzione raggiunto.', blocking: true });
      else if (limited) q.push({ type: 'quota.exhausted', resetsAt: run.lastRate?.resetsAt ?? null, message: text || 'Quota esaurita.' });
      else q.push({ type: 'error', message: text || `Il turno è terminato con un errore (${ev.subtype ?? 'sconosciuto'}).`, blocking: true });
    } else if (!moreQueued) {
      q.push({ type: 'turn.completed' });
    }
    // Il turno è chiuso: il processo termina e ogni ripresa passa da un comando esplicito con --resume.
    if (!moreQueued || ev.is_error || run.interruptRequested) this.closeStdin(run);
    else run.sawResult = false;
  }

  async send(run: RunHandle, message: UserMessage): Promise<void> {
    const r = this.runs.get(run.id);
    if (!r) throw new Error('Sessione terminata.');
    this.write(r, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: message.text }] } });
  }

  async interrupt(run: RunHandle): Promise<void> {
    const r = this.runs.get(run.id);
    if (!r) return;
    r.interruptRequested = true;
    try { this.write(r, { type: 'control_request', request_id: newId('int'), request: { subtype: 'interrupt' } }); } catch { /* stdin già chiuso */ }
    // Se il CLI non chiude il turno entro pochi secondi, il processo viene terminato.
    r.killTimer = setTimeout(() => killTree(r.child.pid), 5000);
  }

  /** Con Claude Code i permessi passano dallo strumento MCP `approve`, non da questo canale. */
  async answer(_run: RunHandle, _requestId: string, _decision: Decision): Promise<void> {
    throw new Error('Claude Code riceve le risposte tramite lo strumento MCP di approvazione.');
  }

  events(run: RunHandle): AsyncIterable<EngineEvent> {
    return (run as ClaudeRun).queue;
  }

  dispose(run: RunHandle): void {
    const r = this.runs.get(run.id);
    if (!r) return;
    killTree(r.child.pid);
    r.queue.end();
    this.runs.delete(run.id);
  }
}
