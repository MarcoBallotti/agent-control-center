// Server MCP dell'app. È un processo separato, avviato dal motore (Claude Code o Codex) su stdio.
// Parla con l'app su 127.0.0.1 con un token valido per una sola esecuzione.
// Non importa nulla dal resto dell'app: deve poter girare con il solo Node.
import { request } from 'node:http';
import { createInterface } from 'node:readline';

const BRIDGE_URL = process.env.CCA_BRIDGE_URL ?? '';
const RUN_TOKEN = process.env.CCA_RUN_TOKEN ?? '';

/** Elenco facoltativo degli strumenti da esporre: con Codex lo strumento `approve` non serve, i permessi passano dal suo protocollo. */
const ENABLED = process.env.CCA_TOOLS ? new Set(process.env.CCA_TOOLS.split(',')) : null;

const ALL_TOOLS = [
  {
    name: 'approve',
    description: 'Strumento interno per le richieste di permesso: le mette nella coda degli interventi e attende la risposta umana. Non chiamarlo direttamente.',
    inputSchema: {
      type: 'object',
      properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
      required: ['tool_name', 'input'],
    },
  },
  {
    name: 'ask_human',
    description: 'Fai una domanda esplicita alla persona che ha avviato questa esecuzione e attendi la risposta. Usalo quando una decisione spetta a lei e non puoi proseguire senza.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'La domanda, completa e autosufficiente.' },
        options: { type: 'array', items: { type: 'string' }, description: 'Risposte possibili, se la scelta è chiusa.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'publish_result',
    description:
      'Pubblica un report come risultato condiviso della stanza: l\'altra persona potrà leggerlo e assegnarlo a un proprio agente. Nasce come proposta, in attesa di conferma umana. Indica sempre le fonti.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string', description: 'Due o tre frasi sul contenuto.' },
        report_markdown: { type: 'string', description: 'Testo completo del report in Markdown. In alternativa a report_path.' },
        report_path: { type: 'string', description: 'Percorso di un file Markdown già scritto nella cartella di lavoro. In alternativa a report_markdown.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Percorsi di file da allegare (grafici, tabelle, notebook), relativi alla cartella di lavoro.' },
        sources: { type: 'array', items: { type: 'string' }, description: 'Fonti usate: URL, percorsi di file, riferimenti.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'search_shared',
    description: 'Ricerca a testo completo tra i risultati condivisi della stanza, propri e dell\'altra persona.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
];

const TOOLS = ALL_TOOLS.filter((t) => !ENABLED || ENABLED.has(t.name));

const INSTRUCTIONS = [
  'Sei avviato dal Centro di controllo per agenti, usato da due persone che collaborano.',
  'Quando hai un report finale o un risultato utile all\'altra persona, pubblicalo con publish_result indicando le fonti.',
  'Se una decisione spetta alla persona, chiedi con ask_human invece di scegliere al posto suo.',
  'Prima di rifare un lavoro, controlla con search_shared se esiste già un risultato condiviso.',
  'Grafici, tabelle e notebook da condividere vanno scritti nella cartella di output del progetto.',
].join(' ');

function callBridge(tool: string, args: unknown): Promise<{ text: string; isError?: boolean }> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ tool, arguments: args ?? {} });
    const req = request(
      BRIDGE_URL + '/call',
      { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${RUN_TOKEN}` } },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (data += d));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch { resolve({ text: `Risposta non valida dall'app (${res.statusCode}).`, isError: true }); }
        });
      },
    );
    req.on('error', (e) => resolve({ text: `L'app non è raggiungibile: ${e.message}`, isError: true }));
    req.end(body);
  });
}

const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || msg.id === null) return; // notifica
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'cca', title: 'Centro di controllo per agenti', version: '0.1.0' },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      if (!TOOLS.some((t) => t.name === name)) return reply({ content: [{ type: 'text', text: `Strumento sconosciuto: ${name}` }], isError: true });
      void callBridge(name, msg.params?.arguments).then((r) => reply({ content: [{ type: 'text', text: r.text }], isError: !!r.isError }));
      return;
    }
    default:
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Metodo non supportato: ${msg.method}` } });
  }
});
