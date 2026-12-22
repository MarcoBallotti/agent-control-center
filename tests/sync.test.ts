import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { generateIdentity, bodyHash, signText, signedText } from '../src/core/identity';
import { workspaceIdOf, type WireEvent } from '../src/core/types';
import { connectClient, startHost } from '../src/sync/net';
import { decodePairingCode, encodePairingCode, generateTls } from '../src/sync/pairing';
import { SyncSession } from '../src/sync/session';
import { link, makeDevice, newRun, synced, waitFor, waitState, type Device } from './helpers';

const allEvents = (d: Device, deviceId: string) => d.store.db.prepare('SELECT seq, type, payload, hidden FROM events WHERE device_id = ? ORDER BY seq').all(deviceId) as { seq: number; type: string; payload: string; hidden: number }[];

async function publishOn(d: Device): Promise<string> {
  const runId = newRun(d, 'publish');
  await waitState(d, runId, 'completed');
  return runId;
}

describe('sincronizzazione', () => {
  it('gli eventi arrivano nell\'altro workspace e non si duplicano alla riconnessione', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const r1 = await publishOn(win);
    let l = link(mac, win);
    await synced(mac, win);
    expect(mac.peer?.deviceId).toBe(win.store.deviceId);
    expect(mac.store.run(win.store.deviceId, r1)?.state).toBe('completed');
    const before = allEvents(mac, win.store.deviceId);
    l.disconnect();

    // Eventi prodotti a rete staccata.
    const r2 = await publishOn(win);
    const m1 = newRun(mac, 'simple');
    await waitState(mac, m1, 'completed');
    expect(mac.store.run(win.store.deviceId, r2)).toBeUndefined();

    l = link(mac, win);
    await synced(mac, win);
    const after = allEvents(mac, win.store.deviceId);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.map((e) => e.seq)).toEqual(Array.from({ length: after.length }, (_, i) => i + 1)); // nessun evento mancante, nessun duplicato
    expect(after).toEqual(allEvents(win, win.store.deviceId));
    expect(win.store.run(mac.store.deviceId, m1)?.state).toBe('completed');

    // Rispedire gli stessi eventi non cambia nulla.
    const again = mac.store.ingest(win.store.wireEventsAfter(0, 1000), mac.peer!);
    expect(again.inserted).toHaveLength(0);
    expect(again.duplicates).toBe(after.length);
    l.disconnect();
  });

  it('gli eventi nati durante la connessione arrivano subito', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const l = link(mac, win);
    await synced(mac, win);
    const runId = newRun(win, 'approval');
    await waitState(win, runId, 'waiting_user');
    await waitFor(() => mac.store.run(win.store.deviceId, runId)?.state === 'waiting_user', 3000, 'stato rosso visibile all\'altra persona');
    l.disconnect();
  });

  it('il report e i file allegati si trasferiscono e l\'hash viene verificato', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    writeFileSync(join(win.outputDir, 'grafico.csv'), 'a,b\n1,2\n');
    const runId = await publishOn(win);
    const l = link(mac, win);
    await synced(mac, win);
    const res = mac.store.results().find((r) => r.run_id === runId)!;
    await waitFor(() => mac.blobs.has(res.report_hash), 3000, 'report scaricato');
    expect(mac.blobs.readText(res.report_hash)).toContain('zafferano');
    expect(JSON.parse(res.sources)).toHaveLength(2);
    // Il file della cartella di output arriva insieme al report.
    const f = mac.store.files(win.store.deviceId).find((x) => x.path === 'grafico.csv')!;
    await waitFor(() => mac.blobs.has(f.hash!), 3000, 'file di output scaricato');
    expect(mac.blobs.readText(f.hash!)).toBe('a,b\n1,2\n');
    // Ricerca a testo completo sul report dell'altra persona.
    await waitFor(() => mac.store.search('zafferano', ['result']).length === 1, 3000, 'report indicizzato');
    l.disconnect();
  });

  it('un trasferimento interrotto riprende dal punto raggiunto', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const big = randomBytes(900 * 1024); // più blocchi da 256 KB
    writeFileSync(join(win.outputDir, 'dati.bin'), big);
    await win.results.scanOutput(null);
    const hash = win.store.files(win.store.deviceId)[0].hash!;

    let chunks = 0;
    let l = link(mac, win, { dropAfter: (m) => m.type === 'blob.chunk' && ++chunks === 2 });
    await waitFor(() => !l.isOpen(), 3000, 'interruzione durante il trasferimento');
    expect(mac.blobs.has(hash)).toBe(false);
    const partial = mac.blobs.partialSize(hash);
    expect(partial).toBe(256 * 1024); // il secondo blocco è andato perso

    l = link(mac, win);
    await waitFor(() => mac.blobs.has(hash), 3000, 'trasferimento completato');
    const request = l.sent.find((s) => s.msg.type === 'blob.request')!.msg as any;
    expect(request.offset).toBe(partial);
    expect(readFileSync(mac.blobs.pathOf(hash)).equals(big)).toBe(true);
    l.disconnect();
  });

  it('un file con hash non corrispondente viene scartato', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    writeFileSync(join(win.outputDir, 'nota.txt'), 'contenuto originale');
    await win.results.scanOutput(null);
    const hash = win.store.files(win.store.deviceId)[0].hash!;
    writeFileSync(win.blobs.pathOf(hash), 'contenuto manomesso'); // il contenuto non corrisponde più all'hash dichiarato
    const l = link(mac, win);
    await synced(mac, win);
    await waitFor(() => l.sent.some((s) => s.msg.type === 'blob.chunk'), 3000, 'invio del file');
    await new Promise((r) => setTimeout(r, 100));
    expect(mac.blobs.has(hash)).toBe(false);
    expect(mac.blobs.partialSize(hash)).toBe(0);
    l.disconnect();
  });

  it('file oltre 50 MB: si condividono solo nome, dimensione e hash', async () => {
    const win = makeDevice('win');
    const run = newRun(win, 'simple');
    await waitState(win, run, 'completed');
    const spy = vi.spyOn(win.blobs, 'putFile');
    const path = join(win.outputDir, 'dataset.bin');
    writeFileSync(path, 'x');
    const fs = await import('node:fs');
    fs.truncateSync(path, 51 * 1024 * 1024); // file sparso: nessuna scrittura reale di 51 MB
    await win.results.scanOutput(run);
    const row = win.store.files(win.store.deviceId).find((f) => f.path === 'dataset.bin')!;
    expect(row.hash).toBeNull();
    expect(row.size).toBe(51 * 1024 * 1024);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('sola lettura imposta dal ricevente', () => {
  it('un evento con device_id diverso da quello del mittente viene rifiutato', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const l = link(mac, win);
    await synced(mac, win);
    const before = mac.store.eventCount(mac.store.deviceId);

    // Windows prova a scrivere nel workspace del Mac, firmando con la propria chiave.
    const forged = (deviceId: string, workspace: string): WireEvent => {
      const base = { workspace_id: workspace, run_id: 'run_forged', type: 'run.created' as const, created_at: Date.now(), payload: JSON.stringify({ title: 'intruso', objective: 'x', engine: 'fake', model: 'fake-simple', billing: 'subscription', cwd: '/' }) };
      const seq = 9999;
      return { device_id: deviceId, seq, ...base, sig: signText(win.identity.privateKey, signedText(deviceId, seq, bodyHash(base))) };
    };
    const out1 = mac.store.ingest([forged(mac.store.deviceId, mac.store.workspaceId)], mac.peer!);
    expect(out1.rejected[0].reason).toContain('device_id');
    const out2 = mac.store.ingest([forged(win.store.deviceId, mac.store.workspaceId)], mac.peer!);
    expect(out2.rejected[0].reason).toContain('workspace');
    // Un terzo dispositivo, con una chiave diversa, non può spacciarsi per Windows.
    const stranger = generateIdentity();
    const base = { workspace_id: workspaceIdOf(win.store.deviceId), run_id: null, type: 'workspace.info' as const, created_at: Date.now(), payload: '{"name":"falso"}' };
    const out3 = mac.store.ingest([{ device_id: win.store.deviceId, seq: 9998, ...base, sig: signText(stranger.privateKey, signedText(win.store.deviceId, 9998, bodyHash(base))) }], mac.peer!);
    expect(out3.rejected[0].reason).toContain('firma');

    expect(mac.store.eventCount(mac.store.deviceId)).toBe(before);
    expect(mac.store.run(mac.store.deviceId, 'run_forged')).toBeUndefined();
    expect(mac.store.run(win.store.deviceId, 'run_forged')).toBeUndefined();
    l.disconnect();
  });

  it('nessun messaggio di rete avvia, ferma o comanda un agente', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const running = newRun(mac, 'approval');
    await waitState(mac, running, 'waiting_user');
    const l = link(mac, win);
    await synced(mac, win);
    const createRun = vi.spyOn(mac.runner, 'createRun');
    const started = mac.fake.started.length;
    const eventsBefore = mac.store.eventCount(mac.store.deviceId);
    const request = mac.store.openInterventions()[0].request_id;

    const attempts: any[] = [
      { type: 'run.start', objective: 'fai qualcosa', engine: 'fake' },
      { type: 'run.create', input: { objective: 'x' } },
      { type: 'command', name: 'createRun', args: {} },
      { type: 'run.interrupt', runId: running },
      { type: 'run.resume', runId: running },
      { type: 'answer', requestId: request, decision: { kind: 'allow' } },
      { type: 'intervention.resolved', requestId: request },
      { type: 'rpc', method: 'runner.createRun' },
      'stringa', null, 42, { nessunTipo: true },
    ];
    for (const a of attempts) await l.inject('host', a);
    // Anche dentro un messaggio valido: un evento "di comando" firmato dall'altro resta un dato nel suo workspace.
    win.store.append('intervention.resolved', { requestId: request, decision: 'allow' }, 'run_non_mio');
    await synced(mac, win);
    await new Promise((r) => setTimeout(r, 50));

    expect(createRun).not.toHaveBeenCalled();
    expect(mac.fake.started.length).toBe(started);
    expect(mac.store.eventCount(mac.store.deviceId)).toBe(eventsBefore);
    expect(mac.store.ownRun(running)!.state).toBe('waiting_user');
    expect(mac.store.openInterventions()).toHaveLength(1);
    // La sessione di sincronizzazione non ha alcun accesso al runner.
    expect(Object.values(l.hostSession as any).some((v) => v === mac.runner)).toBe(false);
    expect(JSON.stringify(Object.keys((l.hostSession as any).deps))).not.toContain('runner');
    l.disconnect();
  });

  it('senza password o con password errata non si entra nella stanza', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    newRun(mac, 'simple');
    const l = link(mac, win, { password: 'giusta', clientPassword: 'sbagliata' });
    await waitFor(() => !l.isOpen(), 3000, 'connessione rifiutata');
    expect(mac.peer).toBeNull();
    expect(l.sent.some((s) => s.msg.type === 'events' || s.msg.type === 'cursors')).toBe(false);
    expect(win.store.eventCount(mac.store.deviceId)).toBe(0);
  });

  it('dopo l\'associazione la password non serve più, ma un dispositivo sconosciuto resta fuori', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    let l = link(mac, win);
    await synced(mac, win);
    l.disconnect();
    l = link(mac, win, { clientPassword: null });
    await waitFor(() => l.hostSession.authenticated && l.clientSession.authenticated, 3000, 'riconnessione senza password');
    l.disconnect();
    const intruder = makeDevice('intruso');
    const l2 = link(mac, intruder, { clientPassword: null });
    await waitFor(() => !l2.isOpen(), 3000, 'intruso rifiutato');
    expect(mac.peer?.deviceId).toBe(win.store.deviceId);
  });
});

describe('trasporto reale: WebSocket su TLS', () => {
  it('associazione con impronta e password, scambio di eventi, riconnessione', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    await publishOn(win);
    const tls = await generateTls();
    const password = 'abcd-efgh-jkmn-pqrs';
    const sessions: SyncSession[] = [];
    const make = (d: Device, role: 'host' | 'client') => (t: any) => {
      const s = new SyncSession({
        store: d.store, blobs: d.blobs, identity: d.identity, name: d.name, role, tlsFingerprint: tls.fingerprint,
        getPeer: () => d.peer, setPeer: (p) => { d.peer = p; }, roomPassword: password,
        onBlob: (h) => d.store.indexReport(h, d.blobs.readText(h)),
      }, t);
      sessions.push(s);
      d.store.on('event', () => s.notifyLocalEvent());
      return s;
    };
    const host = await startHost({ port: 0, host: '127.0.0.1', tls, makeSession: make(mac, 'host') });
    const code = decodePairingCode(encodePairingCode({ addresses: ['127.0.0.1'], port: host.port, fingerprint: tls.fingerprint }));
    const client = connectClient({ addresses: code.addresses, port: code.port, fingerprint: code.fingerprint, makeSession: make(win, 'client'), retryMs: 100 });
    try {
      await synced(mac, win);
      const res = mac.store.results()[0];
      await waitFor(() => mac.blobs.has(res.report_hash), 5000, 'report via TLS');

      // Si stacca la rete e si riattacca: il client si ricollega da solo, senza duplicati.
      host.dropConnection();
      const m = newRun(mac, 'simple');
      await waitState(mac, m, 'completed');
      await waitFor(() => win.store.run(mac.store.deviceId, m)?.state === 'completed', 5000, 'evento dopo la riconnessione');
      const seqs = (win.store.db.prepare('SELECT seq FROM events WHERE device_id = ? ORDER BY seq').all(mac.store.deviceId) as { seq: number }[]).map((r) => r.seq);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    } finally {
      client.close();
      await host.close();
    }
  });

  it('un certificato con impronta diversa viene rifiutato prima di inviare qualsiasi dato', async () => {
    const mac = makeDevice('mac');
    const win = makeDevice('win');
    const tls = await generateTls();
    const other = await generateTls();
    let created = 0;
    const host = await startHost({
      port: 0, host: '127.0.0.1', tls,
      makeSession: (t) => new SyncSession({ store: mac.store, blobs: mac.blobs, identity: mac.identity, name: 'mac', role: 'host', tlsFingerprint: tls.fingerprint, getPeer: () => mac.peer, setPeer: (p) => { mac.peer = p; }, roomPassword: 'x' }, t),
    });
    const states: string[] = [];
    const client = connectClient({
      addresses: ['127.0.0.1'], port: host.port, fingerprint: other.fingerprint, retryMs: 10_000,
      makeSession: (t) => { created++; return new SyncSession({ store: win.store, blobs: win.blobs, identity: win.identity, name: 'win', role: 'client', tlsFingerprint: other.fingerprint, getPeer: () => win.peer, setPeer: (p) => { win.peer = p; }, roomPassword: 'x' }, t); },
      onState: (s, d) => states.push(`${s}:${d ?? ''}`),
    });
    try {
      await waitFor(() => states.some((s) => s.startsWith('error:') && s.includes('impronta')), 5000, 'impronta rifiutata');
      expect(created).toBe(0);
      expect(mac.peer).toBeNull();
    } finally {
      client.close();
      await host.close();
    }
  });
});

export { existsSync };
