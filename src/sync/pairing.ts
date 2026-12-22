import { X509Certificate, randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { generate } from 'selfsigned';

export interface TlsMaterial {
  cert: string;
  key: string;
  fingerprint: string;
}

export const normalizeFingerprint = (fp: string) => fp.replace(/[^0-9a-fA-F]/g, '').toLowerCase();

export function fingerprintOf(certPem: string): string {
  return normalizeFingerprint(new X509Certificate(certPem).fingerprint256);
}

/** Certificato proprio dell'host, valido due anni. L'altra persona lo riconosce dall'impronta nel codice di associazione. */
export async function generateTls(): Promise<TlsMaterial> {
  const notAfter = new Date();
  notAfter.setFullYear(notAfter.getFullYear() + 2);
  const pems = await generate([{ name: 'commonName', value: 'centro-controllo-agenti' }], { keyType: 'ec', curve: 'P-256', algorithm: 'sha256', notAfterDate: notAfter });
  return { cert: pems.cert, key: pems.private, fingerprint: fingerprintOf(pems.cert) };
}

export function localAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

export interface PairingCode {
  addresses: string[];
  port: number;
  fingerprint: string;
}

const PREFIX = 'cca1.';

export function encodePairingCode(c: PairingCode): string {
  return PREFIX + Buffer.from(JSON.stringify({ a: c.addresses, p: c.port, f: c.fingerprint }), 'utf8').toString('base64url');
}

export function decodePairingCode(code: string): PairingCode {
  const trimmed = code.trim();
  if (!trimmed.startsWith(PREFIX)) throw new Error('Codice di associazione non valido.');
  try {
    const o = JSON.parse(Buffer.from(trimmed.slice(PREFIX.length), 'base64url').toString('utf8'));
    const fingerprint = normalizeFingerprint(String(o.f));
    if (!Array.isArray(o.a) || !Number.isInteger(o.p) || fingerprint.length !== 64) throw new Error('campi mancanti');
    return { addresses: o.a.map(String), port: o.p, fingerprint };
  } catch {
    throw new Error('Codice di associazione non valido.');
  }
}

/** Password della stanza: quattro gruppi leggibili, da dettare a voce. */
export function generateRoomPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join('')).join('-');
}
