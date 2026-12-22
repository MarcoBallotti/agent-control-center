import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import { bodyHash, signText, signedText, verifyText } from './identity';
import { reduceRunState, type RunStateInfo } from './state';
import {
  workspaceIdOf,
  type EventType, type FileRow, type Identity, type InterventionRow, type LinkRow, type PeerInfo,
  type QuotaInfo, type ResultRow, type RunRow, type SearchHit, type StoredEvent, type WireEvent,
} from './types';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  device_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  run_id TEXT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  body_hash TEXT NOT NULL,
  sig TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS events_run ON events (device_id, run_id, seq);

CREATE TABLE IF NOT EXISTS devices (device_id TEXT PRIMARY KEY, name TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT NOT NULL, device_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  title TEXT NOT NULL, objective TEXT NOT NULL, engine TEXT NOT NULL, model TEXT NOT NULL,
  billing TEXT NOT NULL, max_budget_usd REAL, private INTEGER NOT NULL DEFAULT 0,
  cwd TEXT NOT NULL, branch TEXT, commit_sha TEXT,
  state TEXT NOT NULL, state_detail TEXT, provider_session_id TEXT, credential TEXT,
  created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0, cost_kind TEXT NOT NULL DEFAULT 'unavailable',
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER, context_window INTEGER,
  pending_interventions INTEGER NOT NULL DEFAULT 0, source_result TEXT,
  PRIMARY KEY (device_id, run_id)
);

CREATE TABLE IF NOT EXISTS interventions (
  request_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL,
  payload TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS results (
  result_id TEXT NOT NULL, device_id TEXT NOT NULL, run_id TEXT NOT NULL, title TEXT NOT NULL,
  summary TEXT, report_hash TEXT NOT NULL, report_name TEXT NOT NULL, files TEXT NOT NULL,
  sources TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, confirmed_at INTEGER,
  PRIMARY KEY (device_id, result_id)
);

CREATE TABLE IF NOT EXISTS links (
  to_device_id TEXT NOT NULL, to_run_id TEXT NOT NULL, from_device_id TEXT NOT NULL,
  from_result_id TEXT NOT NULL, from_run_id TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (to_device_id, to_run_id, from_device_id, from_result_id)
);

CREATE TABLE IF NOT EXISTS files (
  device_id TEXT NOT NULL, path TEXT NOT NULL, hash TEXT, size INTEGER NOT NULL, run_id TEXT,
  created_at INTEGER NOT NULL, PRIMARY KEY (device_id, path)
);

CREATE TABLE IF NOT EXISTS quotas (
  device_id TEXT NOT NULL, engine TEXT NOT NULL, info TEXT NOT NULL, PRIMARY KEY (device_id, engine)
);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  kind UNINDEXED, device_id UNINDEXED, run_id UNINDEXED, ref_id UNINDEXED, title, body,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

export interface IngestOutcome {
  inserted: StoredEvent[];
  duplicates: number;
  rejected: { seq: number; reason: string }[];
}

/**
 * Registro di eventi in sola aggiunta e tabelle derivate.
 * Un solo scrittore per workspace: `append` scrive soltanto con l'identità locale,
 * `ingest` accetta soltanto eventi firmati dall'altro dispositivo e li mette nel suo workspace.
 */
export class Store extends EventEmitter {
  readonly db: Database.Database;
  readonly deviceId: string;
  readonly workspaceId: string;

  constructor(dbPath: string, private identity: Identity) {
    super();
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.exec(SCHEMA);
    this.deviceId = identity.deviceId;
    this.workspaceId = workspaceIdOf(identity.deviceId);
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- scrittura locale

  append(type: EventType, payload: unknown, runId: string | null = null): StoredEvent {
    const tx = this.db.transaction(() => {
      const seq = this.maxSeq(this.deviceId) + 1;
      const base = {
        device_id: this.deviceId,
        seq,
        workspace_id: this.workspaceId,
        run_id: runId,
        type,
        payload: JSON.stringify(payload ?? {}),
        created_at: Date.now(),
      };
      const hash = bodyHash(base);
      const ev: StoredEvent = { ...base, body_hash: hash, sig: signText(this.identity.privateKey, signedText(this.deviceId, seq, hash)), hidden: 0 };
      this.insert(ev);
      this.project(ev, false);
      return ev;
    });
    const ev = tx();
    this.emit('event', ev, { remote: false });
    return ev;
  }

  // ---------------------------------------------------------------- ricezione dalla rete

  ingest(wire: WireEvent[], peer: PeerInfo): IngestOutcome {
    const out: IngestOutcome = { inserted: [], duplicates: 0, rejected: [] };
    const expectedWs = workspaceIdOf(peer.deviceId);
    const tx = this.db.transaction(() => {
      for (const w of wire) {
        const seq = (w as any)?.seq;
        if (!w || typeof w !== 'object' || !Number.isInteger(seq) || seq <= 0) {
          out.rejected.push({ seq: Number(seq) || 0, reason: 'evento malformato' });
          continue;
        }
        if (w.device_id !== peer.deviceId || w.device_id === this.deviceId) {
          out.rejected.push({ seq, reason: 'device_id diverso da quello del mittente' });
          continue;
        }
        let ev: StoredEvent;
        if (w.hidden) {
          if (typeof w.body_hash !== 'string' || !verifyText(peer.publicKey, signedText(w.device_id, seq, w.body_hash), w.sig)) {
            out.rejected.push({ seq, reason: 'firma non valida' });
            continue;
          }
          ev = { device_id: w.device_id, seq, workspace_id: expectedWs, run_id: null, type: 'hidden', payload: '{}', created_at: 0, body_hash: w.body_hash, sig: w.sig, hidden: 1 };
        } else {
          if (w.workspace_id !== expectedWs) {
            out.rejected.push({ seq, reason: 'workspace diverso da quello del mittente' });
            continue;
          }
          if (typeof w.payload !== 'string' || typeof w.type !== 'string' || typeof w.created_at !== 'number') {
            out.rejected.push({ seq, reason: 'evento malformato' });
            continue;
          }
          try { JSON.parse(w.payload); } catch { out.rejected.push({ seq, reason: 'payload non valido' }); continue; }
          const hash = bodyHash(w);
          if (!verifyText(peer.publicKey, signedText(w.device_id, seq, hash), w.sig)) {
            out.rejected.push({ seq, reason: 'firma non valida' });
            continue;
          }
          ev = { device_id: w.device_id, seq, workspace_id: w.workspace_id, run_id: w.run_id ?? null, type: w.type, payload: w.payload, created_at: w.created_at, body_hash: hash, sig: w.sig, hidden: 0 };
        }
        if (this.insert(ev)) {
          if (!ev.hidden) this.project(ev, true);
          out.inserted.push(ev);
        } else out.duplicates++;
      }
    });
    tx();
    for (const ev of out.inserted) this.emit('event', ev, { remote: true });
    return out;
  }

  private insert(ev: StoredEvent): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO events (device_id, seq, workspace_id, run_id, type, payload, created_at, body_hash, sig, hidden)
         VALUES (@device_id, @seq, @workspace_id, @run_id, @type, @payload, @created_at, @body_hash, @sig, @hidden)`,
      )
      .run(ev);
    return r.changes === 1;
  }

  // ---------------------------------------------------------------- invio in rete

  maxSeq(deviceId: string): number {
    const r = this.db.prepare('SELECT MAX(seq) AS m FROM events WHERE device_id = ?').get(deviceId) as { m: number | null };
    return r.m ?? 0;
  }

  /** Eventi locali successivi a `afterSeq`, nella forma di rete. Quelli delle esecuzioni private diventano segnaposto. */
  wireEventsAfter(afterSeq: number, limit = 200): WireEvent[] {
    const rows = this.db
      .prepare(
        `SELECT e.*, COALESCE(r.private, 0) AS run_private
         FROM events e LEFT JOIN runs r ON r.device_id = e.device_id AND r.run_id = e.run_id
         WHERE e.device_id = ? AND e.seq > ? ORDER BY e.seq LIMIT ?`,
      )
      .all(this.deviceId, afterSeq, limit) as (StoredEvent & { run_private: number })[];
    return rows.map((e) => {
      if (e.run_private && e.type !== 'run.privacy')
        return { device_id: e.device_id, seq: e.seq, hidden: true as const, body_hash: e.body_hash, sig: e.sig };
      return { device_id: e.device_id, seq: e.seq, workspace_id: e.workspace_id, run_id: e.run_id, type: e.type, payload: e.payload, created_at: e.created_at, sig: e.sig };
    });
  }

  /** Un blob si può inviare solo se compare in un risultato o in un file condiviso di un'esecuzione non privata. */
  isBlobShareable(hash: string): boolean {
    const privateRun = `SELECT 1 FROM runs r WHERE r.device_id = x.device_id AND r.run_id = x.run_id AND r.private = 1`;
    const inResult = this.db
      .prepare(
        `SELECT 1 FROM results x WHERE x.device_id = ? AND NOT EXISTS (${privateRun})
         AND (x.report_hash = ? OR EXISTS (SELECT 1 FROM json_each(x.files) f WHERE json_extract(f.value, '$.hash') = ?)) LIMIT 1`,
      )
      .get(this.deviceId, hash, hash);
    if (inResult) return true;
    return !!this.db
      .prepare(`SELECT 1 FROM files x WHERE x.device_id = ? AND x.hash = ? AND NOT EXISTS (${privateRun}) LIMIT 1`)
      .get(this.deviceId, hash);
  }

  /** Hash a cui fanno riferimento i risultati e i file dell'altra persona. */
  referencedBlobs(deviceId: string): string[] {
    const set = new Set<string>();
    for (const r of this.db.prepare('SELECT report_hash, files FROM results WHERE device_id = ?').all(deviceId) as ResultRow[]) {
      set.add(r.report_hash);
      for (const f of JSON.parse(r.files) as { hash: string | null }[]) if (f.hash) set.add(f.hash);
    }
    for (const f of this.db.prepare('SELECT hash FROM files WHERE device_id = ? AND hash IS NOT NULL').all(deviceId) as { hash: string }[]) set.add(f.hash);
    return [...set];
  }

  // ---------------------------------------------------------------- tabelle derivate

  private project(ev: StoredEvent, remote: boolean): void {
    const p = JSON.parse(ev.payload);
    const db = this.db;
    switch (ev.type) {
      case 'workspace.info':
        db.prepare('INSERT INTO devices (device_id, name) VALUES (?, ?) ON CONFLICT(device_id) DO UPDATE SET name = excluded.name').run(ev.device_id, String(p.name ?? ''));
        break;
      case 'run.created':
        db.prepare(
          `INSERT OR IGNORE INTO runs (run_id, device_id, workspace_id, title, objective, engine, model, billing, max_budget_usd, private, cwd, branch, commit_sha, state, created_at, last_activity_at, source_result)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        ).run(
          ev.run_id, ev.device_id, ev.workspace_id, String(p.title ?? ''), String(p.objective ?? ''), String(p.engine ?? ''), String(p.model ?? ''),
          p.billing === 'api' ? 'api' : 'subscription', p.maxBudgetUsd ?? null, p.private ? 1 : 0, String(p.cwd ?? ''), p.branch ?? null, p.commit ?? null,
          ev.created_at, ev.created_at, p.sourceResult ? JSON.stringify(p.sourceResult) : null,
        );
        break;
      case 'session.started':
        db.prepare('UPDATE runs SET provider_session_id = COALESCE(?, provider_session_id), credential = COALESCE(?, credential), model = COALESCE(?, model) WHERE device_id = ? AND run_id = ?')
          .run(p.providerSessionId ?? null, p.credential ?? null, p.model ?? null, ev.device_id, ev.run_id);
        break;
      case 'run.git':
        db.prepare('UPDATE runs SET branch = ?, commit_sha = ? WHERE device_id = ? AND run_id = ?').run(p.branch ?? null, p.commit ?? null, ev.device_id, ev.run_id);
        break;
      case 'usage.updated':
        db.prepare(
          `UPDATE runs SET cost_usd = cost_usd + ?, cost_kind = ?, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
             context_tokens = COALESCE(?, context_tokens), context_window = COALESCE(?, context_window) WHERE device_id = ? AND run_id = ?`,
        ).run(Number(p.costUsd) || 0, p.costKind ?? 'unavailable', Number(p.inputTokens) || 0, Number(p.outputTokens) || 0, p.contextTokens ?? null, p.contextWindow ?? null, ev.device_id, ev.run_id);
        break;
      case 'approval.requested':
      case 'question.asked':
        db.prepare(`INSERT OR IGNORE INTO interventions (request_id, device_id, run_id, kind, payload, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)`)
          .run(String(p.requestId), ev.device_id, ev.run_id, ev.type === 'approval.requested' ? 'approval' : 'question', ev.payload, ev.created_at);
        break;
      case 'intervention.resolved':
        db.prepare(`UPDATE interventions SET status = 'resolved', resolved_at = ? WHERE request_id = ? AND device_id = ?`).run(ev.created_at, String(p.requestId), ev.device_id);
        break;
      case 'result.published':
        db.prepare(
          `INSERT OR IGNORE INTO results (result_id, device_id, run_id, title, summary, report_hash, report_name, files, sources, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`,
        ).run(String(p.resultId), ev.device_id, ev.run_id, String(p.title ?? ''), p.summary ?? null, String(p.reportHash), String(p.reportName ?? 'report.md'), JSON.stringify(p.files ?? []), JSON.stringify(p.sources ?? []), ev.created_at);
        this.ftsPut('result', ev.device_id, ev.run_id, String(p.resultId), String(p.title ?? ''), [p.summary ?? '', p.reportText ?? ''].join('\n'));
        break;
      case 'result.confirmed':
        db.prepare(`UPDATE results SET status = 'confirmed', confirmed_at = ? WHERE device_id = ? AND result_id = ?`).run(ev.created_at, ev.device_id, String(p.resultId));
        break;
      case 'file.added':
        db.prepare(
          `INSERT INTO files (device_id, path, hash, size, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(device_id, path) DO UPDATE SET hash = excluded.hash, size = excluded.size, run_id = excluded.run_id, created_at = excluded.created_at`,
        ).run(ev.device_id, String(p.path), p.hash ?? null, Number(p.size) || 0, ev.run_id, ev.created_at);
        break;
      case 'link.created':
        db.prepare('INSERT OR IGNORE INTO links (to_device_id, to_run_id, from_device_id, from_result_id, from_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(ev.device_id, ev.run_id, String(p.fromDeviceId), String(p.fromResultId), p.fromRunId ?? null, ev.created_at);
        break;
      case 'quota.updated':
        db.prepare('INSERT INTO quotas (device_id, engine, info) VALUES (?, ?, ?) ON CONFLICT(device_id, engine) DO UPDATE SET info = excluded.info')
          .run(ev.device_id, String(p.engine), JSON.stringify({ ...p, observedAt: ev.created_at }));
        break;
      case 'message.user':
      case 'message.completed':
        if (ev.run_id && typeof p.text === 'string' && p.text.trim())
          this.ftsPut('message', ev.device_id, ev.run_id, `${ev.device_id}:${ev.seq}`, ev.type === 'message.user' ? 'Messaggio' : 'Risposta', p.text);
        break;
      case 'run.privacy':
        if (p.private) {
          db.prepare('UPDATE runs SET private = 1 WHERE device_id = ? AND run_id = ?').run(ev.device_id, ev.run_id);
          if (remote) this.purgeRemoteRun(ev.device_id, ev.run_id!);
        }
        break;
    }

    if (ev.run_id && ev.type !== 'run.privacy') {
      const row = db.prepare('SELECT state, state_detail, pending_interventions FROM runs WHERE device_id = ? AND run_id = ?').get(ev.device_id, ev.run_id) as
        | { state: RunStateInfo['state']; state_detail: string | null; pending_interventions: number }
        | undefined;
      if (row) {
        const prev: RunStateInfo = { state: row.state, pending: row.pending_interventions, detail: row.state_detail ? JSON.parse(row.state_detail) : null };
        const next = reduceRunState(prev, ev.type, p);
        db.prepare('UPDATE runs SET state = ?, state_detail = ?, pending_interventions = ?, last_activity_at = ? WHERE device_id = ? AND run_id = ?')
          .run(next.state, next.detail ? JSON.stringify(next.detail) : null, next.pending, ev.created_at, ev.device_id, ev.run_id);
        // Gli interventi rimasti aperti non hanno più senso se l'esecuzione ha lasciato l'attesa.
        if (next.state !== 'waiting_user' && prev.state === 'waiting_user' && next.pending === 0)
          db.prepare(`UPDATE interventions SET status = 'resolved', resolved_at = ? WHERE device_id = ? AND run_id = ? AND status = 'open'`).run(ev.created_at, ev.device_id, ev.run_id);
      }
    }
  }

  /** L'altra persona ha reso privata un'esecuzione già condivisa: qui se ne cancella ogni traccia. */
  private purgeRemoteRun(deviceId: string, runId: string): void {
    const db = this.db;
    db.prepare(`UPDATE events SET type = 'hidden', payload = '{}', hidden = 1, run_id = NULL WHERE device_id = ? AND run_id = ? AND type != 'run.privacy'`).run(deviceId, runId);
    for (const t of ['runs', 'interventions', 'results', 'files']) db.prepare(`DELETE FROM ${t} WHERE device_id = ? AND run_id = ?`).run(deviceId, runId);
    db.prepare('DELETE FROM links WHERE (to_device_id = ? AND to_run_id = ?)').run(deviceId, runId);
    db.prepare('DELETE FROM search_fts WHERE device_id = ? AND run_id = ?').run(deviceId, runId);
  }

  private ftsPut(kind: string, deviceId: string, runId: string | null, refId: string, title: string, body: string): void {
    this.db.prepare('DELETE FROM search_fts WHERE kind = ? AND device_id = ? AND ref_id = ?').run(kind, deviceId, refId);
    this.db.prepare('INSERT INTO search_fts (kind, device_id, run_id, ref_id, title, body) VALUES (?, ?, ?, ?, ?, ?)').run(kind, deviceId, runId, refId, title, body);
  }

  /** Indicizza il testo di un report quando il suo contenuto diventa disponibile (subito in locale, dopo il trasferimento per l'altra persona). */
  indexReport(reportHash: string, text: string): void {
    const rows = this.db.prepare('SELECT * FROM results WHERE report_hash = ?').all(reportHash) as ResultRow[];
    for (const r of rows) this.ftsPut('result', r.device_id, r.run_id, r.result_id, r.title, [r.summary ?? '', text].join('\n'));
  }

  // ---------------------------------------------------------------- letture

  deviceName(deviceId: string): string | null {
    const r = this.db.prepare('SELECT name FROM devices WHERE device_id = ?').get(deviceId) as { name: string } | undefined;
    return r?.name ?? null;
  }

  runs(): RunRow[] {
    return this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all() as RunRow[];
  }

  run(deviceId: string, runId: string): RunRow | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE device_id = ? AND run_id = ?').get(deviceId, runId) as RunRow | undefined;
  }

  ownRun(runId: string): RunRow | undefined {
    return this.run(this.deviceId, runId);
  }

  runEvents(deviceId: string, runId: string): StoredEvent[] {
    return this.db.prepare('SELECT * FROM events WHERE device_id = ? AND run_id = ? ORDER BY seq').all(deviceId, runId) as StoredEvent[];
  }

  eventCount(deviceId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE device_id = ?').get(deviceId) as { n: number }).n;
  }

  openInterventions(): InterventionRow[] {
    return this.db.prepare(`SELECT * FROM interventions WHERE status = 'open' AND device_id = ? ORDER BY created_at`).all(this.deviceId) as InterventionRow[];
  }

  intervention(requestId: string): InterventionRow | undefined {
    return this.db.prepare('SELECT * FROM interventions WHERE request_id = ?').get(requestId) as InterventionRow | undefined;
  }

  results(): ResultRow[] {
    return this.db.prepare('SELECT * FROM results ORDER BY created_at DESC').all() as ResultRow[];
  }

  result(deviceId: string, resultId: string): ResultRow | undefined {
    return this.db.prepare('SELECT * FROM results WHERE device_id = ? AND result_id = ?').get(deviceId, resultId) as ResultRow | undefined;
  }

  links(): LinkRow[] {
    return this.db.prepare('SELECT * FROM links ORDER BY created_at').all() as LinkRow[];
  }

  files(deviceId: string): FileRow[] {
    return this.db.prepare('SELECT * FROM files WHERE device_id = ? ORDER BY created_at DESC').all(deviceId) as FileRow[];
  }

  file(deviceId: string, path: string): FileRow | undefined {
    return this.db.prepare('SELECT * FROM files WHERE device_id = ? AND path = ?').get(deviceId, path) as FileRow | undefined;
  }

  quotas(): (QuotaInfo & { deviceId: string })[] {
    return (this.db.prepare('SELECT device_id, info FROM quotas').all() as { device_id: string; info: string }[]).map((r) => ({ ...JSON.parse(r.info), deviceId: r.device_id }));
  }

  /** Ricerca a testo completo. `kinds` limita ai risultati condivisi o alle conversazioni. */
  search(query: string, kinds: ('message' | 'result')[] = ['result', 'message'], limit = 20): SearchHit[] {
    const terms = query.split(/\s+/).map((t) => t.replace(/["*^:()]/g, '')).filter(Boolean);
    if (terms.length === 0) return [];
    const match = terms.map((t) => `"${t}"*`).join(' ');
    const rows = this.db
      .prepare(
        `SELECT kind, device_id, run_id, ref_id, title, snippet(search_fts, 5, '«', '»', ' … ', 24) AS snip
         FROM search_fts WHERE search_fts MATCH ? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY rank LIMIT ?`,
      )
      .all(match, ...kinds, limit) as { kind: 'message' | 'result'; device_id: string; run_id: string | null; ref_id: string; title: string; snip: string }[];
    return rows.map((r) => ({ kind: r.kind, deviceId: r.device_id, runId: r.run_id, refId: r.ref_id, title: r.title, snippet: r.snip }));
  }
}
