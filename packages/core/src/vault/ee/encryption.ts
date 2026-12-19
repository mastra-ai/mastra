/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { webcrypto } from 'node:crypto';

const enc = new TextEncoder();
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Encrypts Vault grant secrets at rest. Extend it to keep secrets under your own key service
 * (a cloud KMS, an HSM, a secrets manager). `aad` identifies the grant a secret belongs to: bind it
 * into the ciphertext so a sealed value cannot be moved onto another grant, and make `open` throw
 * when it does not match. `open` may also throw when this process is not allowed to decrypt; Vault
 * then denies the request.
 */
export abstract class VaultEncryption {
  abstract seal(plaintext: string, aad: string): Promise<string>;
  abstract open(sealed: string, aad: string): Promise<string>;
  /**
   * Optional self-check (key reachable, permissions granted). Vault runs it once before it first
   * seals or opens a secret; hosts can also call it at startup to fail fast.
   */
  async verify(): Promise<void> {}
}

export interface LocalEncryptionKey {
  id: string;
  /** At least 32 characters. */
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
 * AES-256-GCM with keys you hold, derived with HKDF. The first key seals; any key opens, so rotate
 * by prepending a new key and retire the old one once nothing sealed with it remains. Output is
 * `v2.<keyId>.<iv>.<ciphertext>`.
 */
export class LocalEncryption extends VaultEncryption {
  readonly #keys: { id: string; key: Promise<webcrypto.CryptoKey> }[];

  constructor({ keys }: { keys: readonly LocalEncryptionKey[] }) {
    super();
    if (keys.length === 0) throw new Error('Vault encryption needs at least one key');
    const ids = new Set<string>();
    this.#keys = keys.map(({ id, secret }) => {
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
