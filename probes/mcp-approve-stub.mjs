// Prova: server MCP minimo su stdio che approva ogni richiesta di permesso e la registra su file.
// Uso: node mcp-approve-stub.mjs <file-di-log>
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

const logFile = process.argv[2];
const log = (o) => logFile && appendFileSync(logFile, JSON.stringify(o) + '\n');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ in: msg });
  if (msg.id === undefined) return; // notifica
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'probe', version: '0.0.1' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{
      name: 'approve',
      description: 'Risponde alle richieste di permesso',
      inputSchema: { type: 'object', properties: {
        tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
        required: ['tool_name', 'input'] } }] } });
  } else if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {};
    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text',
      text: JSON.stringify({ behavior: 'allow', updatedInput: args.input ?? {} }) }] } }), 1500);
  } else if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'metodo sconosciuto' } });
  }
});
