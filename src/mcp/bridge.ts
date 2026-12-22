import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpEndpoint, RunToolHost } from '../engines/types';

const MAX_BODY = 20 * 1024 * 1024;

/**
 * Lato app del server MCP: ascolta solo su 127.0.0.1 e accetta soltanto chiamate con il token di un'esecuzione in corso.
 * Ogni token dà accesso ai quattro strumenti di quella sola esecuzione.
 */
export class McpBridge {
  private server: Server | null = null;
  private port = 0;
  private hosts = new Map<string, { runId: string; host: RunToolHost }>();

  /** `command` e `serverScript`: come avviare il processo del server MCP (Electron in modalità Node più lo script compilato). */
  constructor(private launcher: { command: string; serverScript: string }) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.onRequest(req, res));
      server.requestTimeout = 0;
      server.timeout = 0;
      server.headersTimeout = 0;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
        resolve();
      });
    });
  }

  stop(): void {
    this.server?.closeAllConnections?.();
    this.server?.close();
    this.server = null;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  register(runId: string, host: RunToolHost): { endpoint: McpEndpoint; unregister: () => void; token: string } {
    const token = randomBytes(24).toString('hex');
    this.hosts.set(token, { runId, host });
    return {
      token,
      endpoint: {
        command: this.launcher.command,
        args: [this.launcher.serverScript],
        env: { ELECTRON_RUN_AS_NODE: '1', CCA_BRIDGE_URL: this.url, CCA_RUN_TOKEN: token },
      },
      unregister: () => this.hosts.delete(token),
    };
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: { text: string; isError?: boolean }) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/call') return reply(404, { text: 'non trovato', isError: true });
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const entry = this.hosts.get(token);
    if (!entry) return reply(401, { text: 'Token dell\'esecuzione non valido o scaduto.', isError: true });

    let raw = '';
    try {
      raw = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY) reject(new Error('richiesta troppo grande'));
          else chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
      });
    } catch (e: any) {
      return reply(413, { text: String(e?.message ?? e), isError: true });
    }

    let tool = '';
    let args: any = {};
    try {
      const body = JSON.parse(raw);
      tool = String(body.tool ?? '');
      args = body.arguments ?? {};
    } catch {
      return reply(400, { text: 'richiesta non valida', isError: true });
    }

    try {
      const { host } = entry;
      switch (tool) {
        case 'approve': {
          const decision = await host.approve({ toolName: String(args.tool_name ?? ''), input: args.input ?? {}, toolUseId: args.tool_use_id });
          // Formato atteso da Claude Code per --permission-prompt-tool.
          return reply(200, { text: JSON.stringify(decision) });
        }
        case 'ask_human': {
          const answer = await host.ask(String(args.question ?? ''), Array.isArray(args.options) ? args.options.map(String) : undefined);
          return reply(200, { text: answer });
        }
        case 'publish_result': {
          const r = await host.publishResult(args);
          const skipped = r.skipped.length ? ` File non condivisi perché esclusi, ignorati da git o fuori dalla cartella di lavoro: ${r.skipped.join(', ')}.` : '';
          return reply(200, { text: `Risultato pubblicato come proposta (${r.resultId}). Resta in attesa di conferma umana.${skipped}` });
        }
        case 'search_shared': {
          const hits = await host.searchShared(String(args.query ?? ''));
          if (hits.length === 0) return reply(200, { text: 'Nessun risultato condiviso corrisponde alla ricerca.' });
          return reply(200, { text: hits.map((h) => `- ${h.title} [${h.refId}] — ${h.snippet}`).join('\n') });
        }
        default:
          return reply(200, { text: `Strumento sconosciuto: ${tool}`, isError: true });
      }
    } catch (e: any) {
      return reply(200, { text: `Errore: ${e?.message ?? e}`, isError: true });
    }
  }
}
