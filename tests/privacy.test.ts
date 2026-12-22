import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isExcludedPath } from '../src/core/exclusions';
import { redactText, REDACTED } from '../src/core/redact';
import { link, makeDevice, newRun, synced, waitFor, waitState } from './helpers';

describe('esclusioni', () => {
  it('.env, chiavi e cartelle di credenziali non sono mai condivisibili', () => {
    for (const p of ['.env', '.env.local', 'config/.env.production', 'chiave.pem', 'server.key', 'id_rsa', 'id_ed25519.pub', '.ssh/config', '.aws/credentials', 'credentials.json', 'sub/credentials/file.txt', 'secrets.yaml', '.npmrc', 'cert.p12', '../fuori.txt', 'service-account-prod.json'])
      expect(isExcludedPath(p), p).toBe(true);
    for (const p of ['report.md', 'output/grafico.png', 'dati/tabella.csv', 'notebook.ipynb', 'environment.yml', 'keynote.txt']) expect(isExcludedPath(p), p).toBe(false);
  });

  it('i file esclusi e quelli ignorati da git non entrano nei dati inviati', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    spawnSync('git', ['init', '-q'], { cwd: win.workDir });
    writeFileSync(join(win.workDir, '.gitignore'), 'output/ignorato.txt\n');
    writeFileSync(join(win.outputDir, 'ok.txt'), 'pubblico');
    writeFileSync(join(win.outputDir, '.env'), 'API_KEY=supersegreta');
    writeFileSync(join(win.outputDir, 'chiave.pem'), 'PRIVATA');
    writeFileSync(join(win.outputDir, 'ignorato.txt'), 'ignorato da git');
    mkdirSync(join(win.outputDir, 'credentials'));
    writeFileSync(join(win.outputDir, 'credentials', 'token.txt'), 'tokensegreto');
    const scan = await win.results.scanOutput(null);
    expect(scan.added).toBe(1);

    // Anche chiedendoli esplicitamente come allegati, non partono.
    const runId = newRun(win, 'simple');
    await waitState(win, runId, 'completed');
    const published = await win.results.publish(runId, { title: 'Con allegati', report_markdown: '# r', files: ['output/ok.txt', 'output/.env', 'output/chiave.pem', 'output/ignorato.txt', 'output/credentials/token.txt', '/etc/hosts'] });
    expect(published.skipped).toHaveLength(5);

    const l = link(mac, win);
    await synced(mac, win);
    await waitFor(() => mac.store.referencedBlobs(win.store.deviceId).every((h) => mac.blobs.has(h)), 3000, 'file scaricati');
    const wire = JSON.stringify(l.sent);
    for (const secret of ['supersegreta', 'PRIVATA', 'ignorato da git', 'tokensegreto', '.env', 'chiave.pem', 'ignorato.txt']) expect(wire).not.toContain(Buffer.from(secret).toString('base64').slice(0, 12));
    for (const name of ['.env', 'chiave.pem', 'ignorato.txt', 'token.txt']) expect(wire.includes(`"path":"${name}"`) || wire.includes(`/${name}\\"`)).toBe(false);
    const shared = mac.store.files(win.store.deviceId).map((f) => f.path);
    expect(shared).toContain('ok.txt');
    expect(shared.filter((p) => !p.startsWith('reports/'))).toEqual(['ok.txt']);
    // Un blob non condiviso non viene servito nemmeno su richiesta diretta.
    const secretBlob = win.blobs.putBuffer(Buffer.from('non condiviso'));
    await l.inject('client', { type: 'blob.request', hash: secretBlob.hash, offset: 0 });
    await waitFor(() => l.sent.some((s) => s.msg.type === 'blob.missing' && (s.msg as any).hash === secretBlob.hash), 3000, 'richiesta rifiutata');
    l.disconnect();
  });
});

describe('esecuzioni private', () => {
  it('un\'esecuzione privata non lascia il computer: viaggiano solo segnaposto', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const priv = newRun(win, 'publish', { private: true, objective: 'analisi riservata cliente Rossi' });
    const pub = newRun(win, 'simple', { objective: 'lavoro condivisibile' });
    await waitState(win, priv, 'completed');
    await waitState(win, pub, 'completed');
    const l = link(mac, win);
    await synced(mac, win);
    const wire = JSON.stringify(l.sent);
    expect(wire).not.toContain('riservata');
    expect(wire).not.toContain('Rossi');
    expect(wire).not.toContain(priv);
    expect(wire).toContain('lavoro condivisibile');
    expect(mac.store.run(win.store.deviceId, priv)).toBeUndefined();
    expect(mac.store.run(win.store.deviceId, pub)?.state).toBe('completed');
    expect(mac.store.results().filter((r) => r.device_id === win.store.deviceId)).toHaveLength(0);
    // La sequenza resta continua: i segnaposto non contengono nulla.
    const hidden = mac.store.db.prepare('SELECT COUNT(*) AS n FROM events WHERE device_id = ? AND hidden = 1').get(win.store.deviceId) as { n: number };
    expect(hidden.n).toBeGreaterThan(3);
    expect(mac.store.maxSeq(win.store.deviceId)).toBe(win.store.maxSeq(win.store.deviceId));
    // Il report dell'esecuzione privata non viene servito.
    const report = win.store.results()[0].report_hash;
    await l.inject('client', { type: 'blob.request', hash: report, offset: 0 });
    await waitFor(() => l.sent.some((s) => s.msg.type === 'blob.missing'), 3000, 'report privato non servito');
    l.disconnect();
  });

  it('rendere privata un\'esecuzione già condivisa la cancella dall\'altro computer', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const runId = newRun(win, 'publish', { objective: 'bozza da ritirare' });
    await waitState(win, runId, 'completed');
    const l = link(mac, win);
    await synced(mac, win);
    expect(mac.store.run(win.store.deviceId, runId)).toBeDefined();
    expect(mac.store.results()).toHaveLength(1);
    win.runner.setPrivate(runId);
    await synced(mac, win);
    expect(mac.store.run(win.store.deviceId, runId)).toBeUndefined();
    expect(mac.store.results()).toHaveLength(0);
    expect(mac.store.search('bozza')).toHaveLength(0);
    const leftovers = mac.store.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE device_id = ? AND payload LIKE '%bozza%'`).get(win.store.deviceId) as { n: number };
    expect(leftovers.n).toBe(0);
    l.disconnect();
  });
});

describe('rimozione dei segreti dalle conversazioni', () => {
  it('riconosce i formati più comuni', () => {
    const samples = [
      'sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'AKIAIOSFODNN7EXAMPLE',
      'xoxb-1234567890-abcdefghijkl',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----',
    ];
    for (const s of samples) expect(redactText(`prima ${s} dopo`)).toBe(`prima ${REDACTED} dopo`);
    expect(redactText('API_KEY=abc123def456')).toBe(`API_KEY=${REDACTED}`);
    expect(redactText('password: "hunter2hunter2"')).toContain(REDACTED);
    expect(redactText('testo normale senza segreti')).toBe('testo normale senza segreti');
  });

  it('i segreti non entrano nel registro, quindi non possono essere inviati', async () => {
    const d = makeDevice('a');
    const runId = newRun(d, 'simple', { objective: 'usa la chiave sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345 per il test' });
    await waitState(d, runId, 'completed');
    const dump = JSON.stringify(d.store.db.prepare('SELECT payload FROM events').all());
    expect(dump).not.toContain('sk-ant-api03');
    expect(dump).toContain(REDACTED);
  });
});
