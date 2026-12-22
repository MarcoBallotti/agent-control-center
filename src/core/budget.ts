import type { Billing, RunState } from './types';

export interface BudgetRun {
  billing: Billing;
  costUsd: number;
  maxBudgetUsd: number | null;
  state: RunState;
}

export type BudgetLevel = 'ok' | 'warn75' | 'warn90' | 'blocked';

export interface BudgetStatus {
  budgetUsd: number;
  /** Spesa registrata a fine turno dalle esecuzioni API di tutta la stanza. */
  spentUsd: number;
  /** Quota ancora impegnata dalle esecuzioni API attive: tetto dichiarato meno spesa già registrata. */
  reservedUsd: number;
  remainingUsd: number;
  level: BudgetLevel;
}

const HOLDING: RunState[] = ['queued', 'running', 'waiting_user'];

/** Il budget è uno solo per la stanza: si sommano le esecuzioni API proprie e quelle note dell'altra persona. */
export function computeBudget(budgetUsd: number, runs: BudgetRun[]): BudgetStatus {
  let spent = 0;
  let reserved = 0;
  for (const r of runs) {
    if (r.billing !== 'api') continue;
    spent += r.costUsd;
    if (HOLDING.includes(r.state) && r.maxBudgetUsd != null) reserved += Math.max(0, r.maxBudgetUsd - r.costUsd);
  }
  const ratio = budgetUsd > 0 ? spent / budgetUsd : 1;
  const level: BudgetLevel = ratio >= 1 ? 'blocked' : ratio >= 0.9 ? 'warn90' : ratio >= 0.75 ? 'warn75' : 'ok';
  return {
    budgetUsd,
    spentUsd: round(spent),
    reservedUsd: round(reserved),
    remainingUsd: round(Math.max(0, budgetUsd - spent - reserved)),
    level,
  };
}

export function canStartApiRun(status: BudgetStatus, maxBudgetUsd: number | null | undefined): { ok: true } | { ok: false; reason: string } {
  if (status.level === 'blocked') return { ok: false, reason: 'Budget API della stanza esaurito: non si avviano nuove esecuzioni API.' };
  if (maxBudgetUsd == null || !(maxBudgetUsd > 0)) return { ok: false, reason: 'Ogni avvio API deve dichiarare una spesa massima.' };
  if (maxBudgetUsd > status.remainingUsd + 1e-9)
    return { ok: false, reason: `Il tetto di ${maxBudgetUsd.toFixed(2)} $ supera il budget residuo di ${status.remainingUsd.toFixed(2)} $.` };
  return { ok: true };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
