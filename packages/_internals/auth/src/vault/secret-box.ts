/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { webcrypto } from 'node:crypto';

const VERSION = 'v1';
const enc = new TextEncoder();
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

/**
 * AES-256-GCM encryption for secrets at rest. The key is derived with HKDF from a secret of
 * at least 32 characters; output is `v1.<iv>.<ciphertext>`. `aad` binds a ciphertext to its row
 * so it cannot be swapped onto another grant.
 */
export class SecretBox {
  #key: Promise<webcrypto.CryptoKey>;

  constructor(secret: string) {
    if (secret.length < 32) throw new Error('Vault encryption key must be at least 32 characters');
    this.#key = webcrypto.subtle
      .importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
      .then(base =>
        webcrypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('mastra-vault-secrets') },
          base,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        ),
      );
  }

  async seal(plaintext: string, aad: string): Promise<string> {
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const ct = await webcrypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
      await this.#key,
      enc.encode(plaintext),
    );
    return `${VERSION}.${b64(iv)}.${b64(new Uint8Array(ct))}`;
  }

  /** Throws if the ciphertext was tampered with, moved to another row, or sealed with another key. */
  async open(sealed: string, aad: string): Promise<string> {
    const [version, iv, ct] = sealed.split('.');
    if (version !== VERSION || !iv || !ct) throw new Error('Malformed vault ciphertext');
    const pt = await webcrypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(aad) },
      await this.#key,
      unb64(ct),
    );
    return new TextDecoder().decode(pt);
  }
}
