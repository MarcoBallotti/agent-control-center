import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, normalize } from 'node:path';

const isWin = process.platform === 'win32';

/** Cartelle in cui i CLI si installano di solito: un'app avviata dal Finder non eredita il PATH della shell. */
function extraDirs(): string[] {
  const home = homedir();
  return isWin
    ? [join(home, '.local', 'bin'), join(home, 'AppData', 'Roaming', 'npm'), join(home, 'AppData', 'Local', 'Programs', 'claude'), join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links')]
    : [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin')];
}

export function augmentedPath(env: NodeJS.ProcessEnv = process.env): string {
  const current = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const d of extraDirs()) if (!current.includes(d)) current.push(d);
  return current.join(delimiter);
}

/** Cerca un eseguibile nel PATH, tenendo conto delle estensioni di Windows. */
export function resolveBin(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of augmentedPath(env).split(delimiter)) {
    for (const ext of exts) {
      const p = join(dir, name + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

// Regole di quoting per cmd.exe, necessarie quando il CLI è un file .cmd (installazioni npm su Windows).
const META = /([()\][%!^"`<>&|;, *?])/g;
const escapeCommand = (c: string) => c.replace(META, '^$1');
function escapeArg(arg: string): string {
  let a = `${arg}`.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  a = `"${a}"`;
  return a.replace(META, '^$1');
}

export interface CliSpawn {
  cwd?: string;
  env: Record<string, string>;
}

export function spawnCli(bin: string, args: string[], opts: CliSpawn): ChildProcessWithoutNullStreams {
  if (isWin && /\.(cmd|bat)$/i.test(bin)) {
    const line = [escapeCommand(normalize(bin)), ...args.map(escapeArg)].join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd: opts.cwd, env: opts.env, windowsVerbatimArguments: true, windowsHide: true, stdio: 'pipe' });
  }
  return spawn(bin, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: 'pipe' });
}

export function runCli(bin: string, args: string[], env: Record<string, string>, timeoutMs = 15000): { ok: boolean; stdout: string; stderr: string } {
  const useShell = isWin && /\.(cmd|bat)$/i.test(bin);
  const r = spawnSync(useShell ? `"${bin}"` : bin, args, { env, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, shell: useShell });
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Termina un processo e, su Windows, anche i suoi figli. */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (isWin) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    else process.kill(pid, 'SIGTERM');
  } catch {
    /* già terminato */
  }
}
