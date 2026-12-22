// Tipi condivisi tra processo principale, motori, sincronizzazione e interfaccia.

export type EngineId = 'claude-code' | 'codex' | 'fake';
export type Billing = 'subscription' | 'api';

export type RunState =
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'quota_exhausted'
  | 'error'
  | 'interrupted'
  | 'completed';

export const ACTIVE_STATES: RunState[] = ['running', 'waiting_user'];
export const RED_STATES: RunState[] = ['waiting_user', 'quota_exhausted', 'error'];

/** Tipi di evento scritti nel registro. */
export type EventType =
  | 'workspace.info'
  | 'run.created'
  | 'run.started'
  | 'run.resumed'
  | 'run.interrupted'
  | 'run.privacy'
  | 'run.git'
  | 'session.started'
  | 'session.ended'
  | 'message.user'
  | 'message.completed'
  | 'tool.started'
  | 'tool.completed'
  | 'approval.requested'
  | 'question.asked'
  | 'intervention.resolved'
  | 'usage.updated'
  | 'quota.updated'
  | 'quota.exhausted'
  | 'error'
  | 'turn.completed'
  | 'result.published'
  | 'result.confirmed'
  | 'file.added'
  | 'link.created'
  | 'hidden';

/** Riga del registro. `payload` è la stringa JSON esatta su cui è calcolata la firma. */
export interface StoredEvent {
  device_id: string;
  seq: number;
  workspace_id: string;
  run_id: string | null;
  type: EventType;
  payload: string;
  created_at: number;
  body_hash: string;
  sig: string;
  hidden: 0 | 1;
}

/** Forma in cui un evento viaggia in rete. Un evento nascosto porta solo hash e firma. */
export type WireEvent =
  | { device_id: string; seq: number; hidden: true; body_hash: string; sig: string }
  | {
      device_id: string;
      seq: number;
      hidden?: false;
      workspace_id: string;
      run_id: string | null;
      type: EventType;
      payload: string;
      created_at: number;
      sig: string;
    };

export interface RunRow {
  run_id: string;
  device_id: string;
  workspace_id: string;
  title: string;
  objective: string;
  engine: EngineId;
  model: string;
  billing: Billing;
  max_budget_usd: number | null;
  private: 0 | 1;
  cwd: string;
  branch: string | null;
  commit_sha: string | null;
  state: RunState;
  state_detail: string | null; // JSON: { message?, resetsAt?, reason? }
  provider_session_id: string | null;
  credential: string | null; // 'subscription' | 'api' come osservato dal motore
  created_at: number;
  last_activity_at: number;
  cost_usd: number;
  cost_kind: 'observed' | 'estimated' | 'unavailable';
  input_tokens: number;
  output_tokens: number;
  context_tokens: number | null;
  context_window: number | null;
  pending_interventions: number;
  source_result: string | null; // JSON: { deviceId, resultId, runId }
}

export interface InterventionRow {
  request_id: string;
  device_id: string;
  run_id: string;
  kind: 'approval' | 'question';
  payload: string;
  status: 'open' | 'resolved';
  created_at: number;
  resolved_at: number | null;
}

export interface ResultFile {
  path: string;
  size: number;
  /** null quando il file supera il limite di condivisione: viaggiano solo nome, dimensione e hash dichiarato. */
  hash: string | null;
  declaredHash?: string;
}

export interface ResultRow {
  result_id: string;
  device_id: string;
  run_id: string;
  title: string;
  summary: string | null;
  report_hash: string;
  report_name: string;
  files: string; // JSON ResultFile[]
  sources: string; // JSON string[]
  status: 'proposed' | 'confirmed';
  created_at: number;
  confirmed_at: number | null;
}

export interface LinkRow {
  to_device_id: string;
  to_run_id: string;
  from_device_id: string;
  from_result_id: string;
  from_run_id: string | null;
  created_at: number;
}

export interface FileRow {
  device_id: string;
  path: string;
  hash: string | null;
  size: number;
  run_id: string | null;
  created_at: number;
}

export interface QuotaWindow {
  name: string; // 'five_hour' | 'seven_day' | 'primary' | 'secondary' ...
  usedPercent: number;
  resetsAt: number | null; // secondi epoch
}

export interface QuotaInfo {
  engine: EngineId;
  windows: QuotaWindow[];
  observedAt: number;
  source: 'observed';
}

export type Decision =
  | { kind: 'allow' }
  | { kind: 'deny'; message?: string }
  | { kind: 'answer'; text: string };

export interface SearchHit {
  kind: 'message' | 'result';
  deviceId: string;
  runId: string | null;
  refId: string;
  title: string;
  snippet: string;
}

export interface Identity {
  deviceId: string;
  publicKey: string; // SPKI DER in base64
  privateKey: string; // PKCS8 DER in base64
}

export interface PeerInfo {
  deviceId: string;
  publicKey: string;
  name: string;
}

export const workspaceIdOf = (deviceId: string) => `ws_${deviceId}`;

/** Limite oltre il quale un file viene condiviso solo come nome, dimensione e hash. */
export const MAX_SHARED_FILE_BYTES = 50 * 1024 * 1024;
export const ROOM_BUDGET_USD_DEFAULT = 20;
export const MAX_CONCURRENT_RUNS = 2;
