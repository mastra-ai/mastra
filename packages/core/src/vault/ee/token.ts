/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { webcrypto } from 'node:crypto';
import type { GrantSigner } from './index';

const VERSION = 'v1';
const enc = new TextEncoder();

function b64url(bytes: Uint8Array<ArrayBuffer>): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromB64url(value: string): Uint8Array<ArrayBuffer> {
  const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

/**
 * HMAC-SHA256 signer for self-hosted use. Keep several keys to rotate:
 * signing uses the first, verification accepts any; dropping a key revokes
 * every token it signed and invalidates stored sessions and grants signed
 * with it. Re-sign live records before retiring their key.
 */
export class HmacGrantSigner implements GrantSigner {
  #keys: Map<string, Promise<webcrypto.CryptoKey>>;
  #current: string;

  constructor(keys: { id: string; secret: string }[]) {
    if (!keys.length) throw new Error('HmacGrantSigner needs at least one key');
    if (keys.some(k => !k.id.trim() || k.id.includes('.')) || new Set(keys.map(k => k.id)).size !== keys.length)
      throw new Error('Grant key IDs must be nonempty, unique and contain no dots');
    for (const k of keys) if (k.secret.length < 32) throw new Error(`Grant key ${k.id} must be at least 32 chars`);
    this.#current = keys[0]!.id;
    this.#keys = new Map(
      keys.map(k => [
        k.id,
        crypto.subtle.importKey('raw', enc.encode(k.secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
          'sign',
          'verify',
        ]),
      ]),
    );
  }

  async sign(data: Uint8Array<ArrayBuffer>) {
    const key = await this.#keys.get(this.#current)!;
    return { keyId: this.#current, mac: new Uint8Array<ArrayBuffer>(await crypto.subtle.sign('HMAC', key, data)) };
  }

  async verify(keyId: string, data: Uint8Array<ArrayBuffer>, mac: Uint8Array<ArrayBuffer>) {
    const key = this.#keys.get(keyId);
    if (!key) return false;
    return crypto.subtle.verify('HMAC', await key, mac, data);
  }
}

/**
 * Mints `v1.<kid>.<payload>.<mac>`. The token names only the session; who it
 * acts for and whether it is still allowed is read from storage per request,
 * so revocation is a storage write and tokens never need refreshing.
 */
export async function mintSessionToken(sessionId: string, signer: GrantSigner, claim = 'sid'): Promise<string> {
  if (!sessionId) throw new TypeError('sessionId is required');
  const payload = b64url(enc.encode(JSON.stringify({ [claim]: sessionId })));
  const { keyId, mac } = await signer.sign(enc.encode(`${VERSION}.${payload}`));
  return `${VERSION}.${b64url(enc.encode(keyId))}.${payload}.${b64url(mac)}`;
}

export async function verifySessionToken(
  token: string,
  signer: GrantSigner,
  claim = 'sid',
): Promise<{ ok: true; sessionId: string } | { ok: false; reason: 'malformed' | 'bad_signature' }> {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return { ok: false, reason: 'malformed' };
  const [version, kid, payload, mac] = parts as [string, string, string, string];
  let keyId: string;
  let sessionId: unknown;
  let macBytes: Uint8Array<ArrayBuffer>;
  try {
    keyId = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(fromB64url(kid));
    macBytes = fromB64url(mac);
    sessionId = JSON.parse(new TextDecoder().decode(fromB64url(payload)))[claim];
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!keyId || typeof sessionId !== 'string' || !sessionId) return { ok: false, reason: 'malformed' };
  if (!(await signer.verify(keyId, enc.encode(`${version}.${payload}`), macBytes))) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true, sessionId };
}

// Signed with the ticket, so a session token or stored record can never pass as one.
const TICKET = 'vault-request.v1';

/** Seals `claims` as `<kid>.<payload>.<mac>`. Signed, not encrypted: never put a secret in it. */
export async function signTicket(claims: object, signer: GrantSigner): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(claims)));
  const { keyId, mac } = await signer.sign(enc.encode(`${TICKET}.${payload}`));
  return `${b64url(enc.encode(keyId))}.${payload}.${b64url(mac)}`;
}

/** The claims, or `null` unless `signer` sealed exactly this ticket. */
export async function verifyTicket(ticket: string, signer: GrantSigner): Promise<object | null> {
  const parts = typeof ticket === 'string' ? ticket.split('.') : [];
  if (parts.length !== 3) return null;
  const [kid, payload, mac] = parts as [string, string, string];
  try {
    const keyId = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(fromB64url(kid));
    if (!(await signer.verify(keyId, enc.encode(`${TICKET}.${payload}`), fromB64url(mac)))) return null;
    return JSON.parse(new TextDecoder().decode(fromB64url(payload)));
  } catch {
    return null;
  }
}
