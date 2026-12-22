import { createHash } from 'node:crypto';
import {
  closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, rmSync, statSync, writeFileSync, appendFileSync,
} from 'node:fs';
import { join } from 'node:path';

/** Archivio per contenuto: ogni file sta in `blobs/<sha256>`. */
export class BlobStore {
  private partDir: string;

  constructor(private dir: string) {
    this.partDir = join(dir, 'partial');
    mkdirSync(this.partDir, { recursive: true });
  }

  pathOf(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('hash non valido');
    return join(this.dir, hash);
  }

  has(hash: string): boolean {
    return existsSync(this.pathOf(hash));
  }

  size(hash: string): number {
    return statSync(this.pathOf(hash)).size;
  }

  putBuffer(buf: Buffer): { hash: string; size: number } {
    const hash = createHash('sha256').update(buf).digest('hex');
    if (!this.has(hash)) writeFileSync(this.pathOf(hash), buf);
    return { hash, size: buf.length };
  }

  async putFile(path: string): Promise<{ hash: string; size: number }> {
    const hash = await hashFile(path);
    if (!this.has(hash)) copyFileSync(path, this.pathOf(hash));
    return { hash, size: statSync(path).size };
  }

  readText(hash: string): string {
    return readFileSync(this.pathOf(hash), 'utf8');
  }

  /** Legge un blocco per l'invio in rete. */
  readChunk(hash: string, offset: number, length: number): Buffer {
    const fd = openSync(this.pathOf(hash), 'r');
    try {
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, offset);
      return buf.subarray(0, n);
    } finally {
      closeSync(fd);
    }
  }

  // --- ricezione a blocchi, con ripresa dal punto di interruzione ---

  private partPath(hash: string): string {
    this.pathOf(hash); // valida
    return join(this.partDir, hash + '.part');
  }

  partialSize(hash: string): number {
    const p = this.partPath(hash);
    return existsSync(p) ? statSync(p).size : 0;
  }

  /** Accoda un blocco solo se prosegue esattamente dal punto raggiunto. */
  appendPartial(hash: string, offset: number, chunk: Buffer): boolean {
    if (offset !== this.partialSize(hash)) return false;
    appendFileSync(this.partPath(hash), chunk);
    return true;
  }

  /** Verifica l'hash del file ricevuto. Se non coincide, il parziale viene scartato. */
  async finalizePartial(hash: string): Promise<boolean> {
    const p = this.partPath(hash);
    if (!existsSync(p)) return false;
    const actual = await hashFile(p);
    if (actual !== hash) {
      rmSync(p, { force: true });
      return false;
    }
    renameSync(p, this.pathOf(hash));
    return true;
  }

  remove(hash: string): void {
    rmSync(this.pathOf(hash), { force: true });
    rmSync(this.partPath(hash), { force: true });
  }
}

export function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}
