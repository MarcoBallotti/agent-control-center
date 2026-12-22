// Prova 2 della sezione 3: protocollo stream-json di Claude Code.
// Verifica: più messaggi nella stessa sessione, approvazione tramite strumento MCP,
// interruzione, ripresa con --resume, costo riportato, evento delle quote.
// Uso: node probes/claude-stream-probe.mjs [cartella-di-lavoro]
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cwd = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'cca-probe-'));
const approveLog = join(cwd, 'approve.log');
const mcpConfig = join(cwd, 'mcp.json');
writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { probe: {
  command: process.execPath, args: [join(here, 'mcp-approve-stub.mjs'), approveLog] } } }));

// Ambiente ripulito: niente chiave API, niente variabili di una sessione Claude ospite.
const env = {};
for (const k of ['HOME', 'USER', 'PATH', 'LANG', 'TMPDIR', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'ComSpec', 'PATHEXT'])
  if (process.env[k]) env[k] = process.env[k];

function start(extraArgs = []) {
  const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--model', 'haiku', '--mcp-config', mcpConfig, '--strict-mcp-config',
    '--permission-prompt-tool', 'mcp__probe__approve', ...extraArgs],
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32' });
  const events = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    let ev; try { ev = JSON.parse(line); } catch { console.log('  [non JSON]', line.slice(0, 200)); return; }
    events.push(ev);
    const brief = ev.type === 'assistant'
      ? ev.message.content.map((c) => c.type === 'text' ? `text:${c.text.slice(0, 80)}` : c.type === 'tool_use' ? `tool_use:${c.name}` : c.type).join(' | ')
      : ev.type === 'result' ? `${ev.subtype} is_error=${ev.is_error} cost=${ev.total_cost_usd} terminal=${ev.terminal_reason} result=${JSON.stringify(ev.result)?.slice(0, 100)}`
      : ev.type === 'system' ? ev.subtype
      : ev.type === 'control_response' ? JSON.stringify(ev.response).slice(0, 200)
      : ev.type === 'rate_limit_event' ? JSON.stringify(ev.rate_limit_info.unifiedWindows ?? ev.rate_limit_info).slice(0, 200)
      : '';
    console.log(`  <- ${ev.type} ${brief}`);
    for (const w of [...waiters]) if (w.pred(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev); }
  });
  child.stderr.on('data', (d) => console.log('  [stderr]', String(d).slice(0, 300)));
  const exited = new Promise((r) => child.on('exit', (code, sig) => { console.log(`  processo terminato code=${code} sig=${sig}`); r(code); }));
  return {
    child, events, exited,
    send: (o) => child.stdin.write(JSON.stringify(o) + '\n'),
    user: (text) => child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n'),
    wait: (pred, ms = 120000) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), ms);
      waiters.push({ pred, resolve: (v) => { clearTimeout(t); resolve(v); } });
    }),
  };
}

const out = {};
console.log('cartella:', cwd);

console.log('\n1) primo messaggio: scrittura di un file, serve un permesso');
const p = start();
p.user('Crea il file prova.txt con il contenuto "ciao" usando lo strumento Write. Poi rispondi solo: fatto');
const init = await p.wait((e) => e.type === 'system' && e.subtype === 'init');
out.sessionId = init.session_id; out.apiKeySource = init.apiKeySource; out.version = init.claude_code_version;
const r1 = await p.wait((e) => e.type === 'result');
out.approvalAsked = existsSync(approveLog) && readFileSync(approveLog, 'utf8').includes('"tools/call"');
out.fileWritten = existsSync(join(cwd, 'prova.txt'));
out.cost1 = r1.total_cost_usd;

console.log('\n2) secondo messaggio nella stessa sessione');
p.user('Come si chiama il file che hai creato? Rispondi con il solo nome.');
const r2 = await p.wait((e) => e.type === 'result');
out.secondTurn = r2.result; out.cost2 = r2.total_cost_usd;

console.log('\n3) interruzione durante un turno');
p.user('Esegui con Bash il comando: sleep 60. Poi rispondi: finito');
await p.wait((e) => e.type === 'assistant' && e.message.content.some((c) => c.type === 'tool_use'));
await new Promise((r) => setTimeout(r, 3000));
p.send({ type: 'control_request', request_id: 'int-1', request: { subtype: 'interrupt' } });
const t0 = Date.now();
const r3 = await p.wait((e) => e.type === 'result');
out.interrupt = { subtype: r3.subtype, is_error: r3.is_error, terminal_reason: r3.terminal_reason, ms: Date.now() - t0 };

console.log('\n4) dopo l\'interruzione la sessione accetta ancora messaggi');
p.user('Rispondi solo: ancora qui');
const r4 = await p.wait((e) => e.type === 'result');
out.afterInterrupt = r4.result;
p.child.stdin.end();
await p.exited;

console.log('\n5) ripresa con --resume in un nuovo processo');
const q = start(['--resume', out.sessionId]);
q.user('Come si chiama il file che hai creato all\'inizio? Rispondi con il solo nome.');
const init2 = await q.wait((e) => e.type === 'system' && e.subtype === 'init');
const r5 = await q.wait((e) => e.type === 'result');
out.resume = { sameSession: init2.session_id === out.sessionId, answer: r5.result, costInNewProcess: r5.total_cost_usd };
q.child.stdin.end();
await q.exited;

out.rateLimitEvents = [...p.events, ...q.events].filter((e) => e.type === 'rate_limit_event').length;
console.log('\nESITO');
console.log(JSON.stringify(out, null, 2));
