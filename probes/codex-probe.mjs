// Prove 3–5 della sezione 3: Codex App Server su stdio.
// Legge soltanto account, limiti e modelli: non avvia turni e non consuma quota.
// Uso: node probes/codex-probe.mjs
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32' });
let nextId = 1;
const pending = new Map();
createInterface({ input: child.stdout }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  else if (msg.method) console.log('  notifica:', msg.method);
});
child.stderr.on('data', (d) => process.env.DEBUG && console.error(String(d)));
const call = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 20000);
  pending.set(id, (m) => { clearTimeout(t); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const redact = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'email' || k === 'accountId') && x ? '<omesso>' : x));

try {
  const init = await call('initialize', { clientInfo: { name: 'cca-probe', title: 'Centro di controllo (prova)', version: '0.0.1' }, capabilities: null });
  console.log('initialize:', JSON.stringify(init.result ?? init.error).slice(0, 300));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');
  const acc = await call('account/read', { refreshToken: false });
  console.log('account/read:', JSON.stringify(redact(acc.result ?? acc.error)));
  const rl = await call('account/rateLimits/read', undefined);
  console.log('account/rateLimits/read:', JSON.stringify(redact(rl.result ?? rl.error)).slice(0, 1200));
  const models = await call('model/list', {});
  console.log('model/list:', (models.result?.data ?? []).filter((m) => !m.hidden).map((m) => `${m.id}${m.isDefault ? '*' : ''}`).join(', ') || JSON.stringify(models.error));
} catch (e) {
  console.error('ERRORE', e.message);
} finally {
  child.kill();
}
