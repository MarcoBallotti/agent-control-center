import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export interface Cipher {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
}

/**
 * Segreti dell'app (identità del dispositivo, chiave TLS, password della stanza, chiave API).
 * Sono cifrati con il portachiavi di sistema tramite `safeStorage` di Electron
 * (Portachiavi su macOS, DPAPI su Windows) e non entrano mai nel registro degli eventi.
 */
export class SecretStore {
  private data: Record<string, string> = {};

  constructor(private file: string, private cipher: Cipher) {
    if (existsSync(file)) {
      try { this.data = JSON.parse(readFileSync(file, 'utf8')); } catch { this.data = {}; }
    }
  }

  get protected(): boolean {
    return this.cipher.available();
  }

  get(key: string): string | null {
    const v = this.data[key];
    if (!v) return null;
    try {
      if (v.startsWith('enc:')) return this.cipher.decrypt(Buffer.from(v.slice(4), 'base64'));
      if (v.startsWith('raw:')) return Buffer.from(v.slice(4), 'base64').toString('utf8');
    } catch {
      return null;
    }
    return null;
  }

  set(key: string, value: string | null): void {
    if (value === null) delete this.data[key];
    else if (this.cipher.available()) this.data[key] = 'enc:' + this.cipher.encrypt(value).toString('base64');
    else this.data[key] = 'raw:' + Buffer.from(value, 'utf8').toString('base64');
    writeFileSync(this.file, JSON.stringify(this.data), { encoding: 'utf8', mode: 0o600 });
  }
}
