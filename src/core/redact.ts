// Rimozione dei segreti riconoscibili dalle conversazioni.
// È un filtro al meglio possibile, non una garanzia: l'interruttore «privata» resta la protezione vera.

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

const ASSIGNMENT =
  /((?:api[_-]?key|secret|token|password|passwd|pwd|authorization|client[_-]?secret|access[_-]?key)[A-Za-z0-9_]*\s*["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi;

export const REDACTED = '[segreto rimosso]';

export function redactText(text: string): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, REDACTED);
  out = out.replace(ASSIGNMENT, (_m, prefix: string) => prefix + REDACTED);
  return out;
}

/** Applica la rimozione a tutte le stringhe di un valore JSON. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
