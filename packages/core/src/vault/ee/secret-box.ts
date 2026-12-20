/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { webcrypto } from 'node:crypto';

const enc = new TextEncoder();
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface SecretBoxKey {
  id: string;
  secret: string;
}

function deriveKey(secret: string) {
  return webcrypto.subtle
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

/**
 * AES-256-GCM encryption for secrets at rest. Keys are derived with HKDF from secrets of at least
 * 32 characters. The first key seals; any key opens, so a key can be rotated by prepending a new
 * one and re-sealing. Output is `v2.<keyId>.<iv>.<ciphertext>`; `aad` binds a ciphertext to its
 * row so it cannot be swapped onto another grant.
 */
export class SecretBox {
  readonly #keys: { id: string; key: Promise<webcrypto.CryptoKey> }[];

  constructor(keys: string | readonly SecretBoxKey[]) {
    const ring = typeof keys === 'string' ? [{ id: 'default', secret: keys }] : keys;
    if (ring.length === 0) throw new Error('Vault encryption needs at least one key');
    const ids = new Set<string>();
    this.#keys = ring.map(({ id, secret }) => {
      if (!KEY_ID.test(id) || ids.has(id)) throw new Error('Vault encryption key ids must be unique and URL-safe');
      if (secret.length < 32) throw new Error('Vault encryption key must be at least 32 characters');
      ids.add(id);
      return { id, key: deriveKey(secret) };
    });
  }

  /** Id of the key new ciphertexts are sealed with. */
  get currentKeyId() {
    return this.#keys[0]!.id;
  }

  async seal(plaintext: string, aad: string): Promise<string> {
    const { id, key } = this.#keys[0]!;
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const ct = await webcrypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
      await key,
      enc.encode(plaintext),
    );
    return `v2.${id}.${b64(iv)}.${b64(new Uint8Array(ct))}`;
  }

  /** Throws if the ciphertext was tampered with, moved to another row, or sealed with an unknown key. */
  async open(sealed: string, aad: string): Promise<string> {
    const parts = sealed.split('.');
    if (parts[0] !== 'v2' || parts.length !== 4 || !parts[2] || !parts[3])
      throw new Error('Malformed vault ciphertext');
    const entry = this.#keys.find(k => k.id === parts[1]);
    if (!entry) throw new Error('Vault ciphertext was sealed with an unknown key');
    const pt = await webcrypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(parts[2]), additionalData: enc.encode(aad) },
      await entry.key,
      unb64(parts[3]),
    );
    return new TextDecoder().decode(pt);
  }
}
