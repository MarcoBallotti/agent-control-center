// Forma dei dati scambiati tra processo principale e interfaccia (solo tipi).
import type { BudgetStatus } from './budget';
import type { Capabilities, Model } from '../engines/types';
import type { SyncStatus } from '../sync/protocol';
import type { Billing, Decision, EngineId, FileRow, InterventionRow, LinkRow, QuotaInfo, ResultRow, RunRow, SearchHit, StoredEvent } from './types';

export interface PublicSettings {
  name: string;
  workDir: string;
  outputDir: string;
  role: 'host' | 'client';
  port: number;
  budgetUsd: number;
  notifications: boolean;
  /** Client: dati dell'ultima associazione, per ricollegarsi. */
  hostAddresses: string[];
  hostPort: number | null;
  hostFingerprint: string | null;
  autoConnect: boolean;
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  version: string;
  authenticated: boolean;
  accountKind: 'subscription' | 'api' | 'unknown';
  capabilities: Capabilities;
  models: Model[];
}

export interface PairingInfo {
  code: string;
  password: string;
  addresses: string[];
  port: number;
  fingerprint: string;
}

export interface Snapshot {
  me: { deviceId: string; name: string };
  peer: { deviceId: string; name: string } | null;
  settings: PublicSettings;
  configured: boolean;
  runs: RunRow[];
  interventions: InterventionRow[];
  results: (ResultRow & { reportAvailable: boolean })[];
  links: LinkRow[];
  files: (FileRow & { available: boolean })[];
  budget: BudgetStatus;
  quotas: (QuotaInfo & { deviceId: string })[];
  sync: SyncStatus;
  pairing: PairingInfo | null;
  engines: EngineInfo[];
  hasApiKey: boolean;
  platform: string;
  version: string;
}

export interface NewRunArgs {
  objective: string;
  engine: EngineId;
  model: string;
  billing: Billing;
  maxBudgetUsd?: number | null;
  private?: boolean;
}

export interface UseResultArgs extends NewRunArgs {
  fromDeviceId: string;
  resultId: string;
  files: string[];
}

/** Comandi disponibili all'interfaccia. Non esiste alcun comando che agisca sul workspace dell'altra persona. */
export interface CcaApi {
  snapshot(): Snapshot;
  runEvents(deviceId: string, runId: string): StoredEvent[];
  reportText(deviceId: string, resultId: string): string | null;
  search(query: string): SearchHit[];
  createRun(args: NewRunArgs): string;
  useResult(args: UseResultArgs): string;
  sendMessage(runId: string, text: string): void;
  resumeRun(runId: string, text?: string): void;
  interruptRun(runId: string): void;
  answer(requestId: string, decision: Decision): void;
  setPrivate(runId: string): void;
  confirmResult(resultId: string): void;
  updateSettings(patch: Partial<PublicSettings>): void;
  chooseDirectory(title: string): string | null;
  setApiKey(key: string): void;
  clearApiKey(): void;
  startHosting(): void;
  stopNetwork(): void;
  connectToHost(args: { code: string; password: string; address?: string }): void;
  refreshEngines(): void;
  openFile(deviceId: string, hash: string, name: string): void;
  exportReports(): { dir: string; count: number };
}

export type CcaMethod = keyof CcaApi;

export const CCA_METHODS: CcaMethod[] = [
  'snapshot', 'runEvents', 'reportText', 'search', 'createRun', 'useResult', 'sendMessage', 'resumeRun', 'interruptRun', 'answer', 'setPrivate',
  'confirmResult', 'updateSettings', 'chooseDirectory', 'setApiKey', 'clearApiKey', 'startHosting', 'stopNetwork', 'connectToHost', 'refreshEngines',
  'openFile', 'exportReports',
];
