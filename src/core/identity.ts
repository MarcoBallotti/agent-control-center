import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import type { Identity } from './types';

export function generateIdentity(): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' });
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' });
  return {
    deviceId: deviceIdOf(pub.toString('base64')),
    publicKey: pub.toString('base64'),
    privateKey: priv.toString('base64'),
  };
}

/** L'identificativo del dispositivo deriva dalla chiave pubblica: non si può dichiararne uno altrui. */
export function deviceIdOf(publicKeyB64: string): string {
  return 'dev_' + createHash('sha256').update(Buffer.from(publicKeyB64, 'base64')).digest('hex').slice(0, 20);
}

export function signText(privateKeyB64: string, text: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKeyB64, 'base64'), type: 'pkcs8', format: 'der' });
  return sign(null, Buffer.from(text, 'utf8'), key).toString('base64');
}

export function verifyText(publicKeyB64: string, text: string, sigB64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), type: 'spki', format: 'der' });
    return verify(null, Buffer.from(text, 'utf8'), key, Buffer.from(sigB64, 'base64'));
  } catch {
    return false;
  }
}

export function bodyHash(e: { workspace_id: string; run_id: string | null; type: string; created_at: number; payload: string }): string {
  return createHash('sha256')
    .update([e.workspace_id, e.run_id ?? '', e.type, String(e.created_at), e.payload].join('\n'), 'utf8')
    .digest('hex');
}

export const signedText = (deviceId: string, seq: number, hash: string) => `${deviceId}:${seq}:${hash}`;
