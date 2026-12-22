import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

// File che non vengono mai condivisi, a prescindere da dove si trovano.

const EXCLUDED_DIRS = new Set([
  '.git', '.ssh', '.aws', '.gnupg', '.azure', '.gcloud', '.kube', '.docker',
  'node_modules', 'credentials', '.credentials', 'secrets', '.secrets', '.venv', '__pycache__',
]);

const EXCLUDED_NAMES: RegExp[] = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|netrc|pypirc|htpasswd)$/i,
  /^credentials(\..*)?$/i,
  /^secrets?(\..*)?$/i,
  /^service[-_]?account.*\.json$/i,
  /token.*\.json$/i,
];

export function isExcludedPath(relPath: string): boolean {
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  if (parts.some((p) => p === '..')) return true;
  for (const dir of parts.slice(0, -1)) if (EXCLUDED_DIRS.has(dir.toLowerCase())) return true;
  const name = basename(relPath);
  return EXCLUDED_NAMES.some((re) => re.test(name));
}

/**
 * Restituisce l'insieme dei percorsi ignorati da git tra quelli indicati.
 * Fuori da un repository, o se git non è disponibile, nessun percorso risulta ignorato.
 */
export function gitIgnored(cwd: string, absPaths: string[]): Set<string> {
  if (absPaths.length === 0) return new Set();
  try {
    const r = spawnSync('git', ['check-ignore', '--stdin', '-z'], {
      cwd,
      input: absPaths.join('\0') + '\0',
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0 && r.status !== 1) return new Set();
    return new Set((r.stdout ?? '').split('\0').filter(Boolean));
  } catch {
    return new Set();
  }
}
