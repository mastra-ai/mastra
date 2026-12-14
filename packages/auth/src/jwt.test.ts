import { createHmac, createSecretKey, KeyObject } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { SignJWT, UnsecuredJWT, decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';

import { MastraJwtAuth } from './jwt';
import { decodeToken, getTokenIssuer, verifyHmac } from './utils';

const SECRET = 'test-secret-key';

function createRequest(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/test', { headers });
}

type HmacAlgorithm = 'HS256' | 'HS384' | 'HS512';

/** Signs an HMAC token the way a typical issuer does: `typ: JWT` header and an `iat` claim. */
async function signToken(
  payload: Record<string, unknown>,
  secret = SECRET,
  options: { algorithm?: HmacAlgorithm; expiresIn?: number; notBefore?: number; keyid?: string } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const token = new SignJWT(payload)
    .setProtectedHeader({ alg: options.algorithm ?? 'HS256', typ: 'JWT', ...(options.keyid && { kid: options.keyid }) })
    .setIssuedAt(now);
  if (options.expiresIn !== undefined) token.setExpirationTime(now + options.expiresIn);
  if (options.notBefore !== undefined) token.setNotBefore(now + options.notBefore);
  return token.sign(new TextEncoder().encode(secret));
}

describe('MastraJwtAuth', () => {
  describe('getCurrentUser', () => {
    it('returns user from valid Bearer token', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ sub: 'user-123', email: 'test@example.com', name: 'Test User' });
      const request = createRequest({ Authorization: `Bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user).toEqual(
        expect.objectContaining({
          id: 'user-123',
          email: 'test@example.com',
          name: 'Test User',
        }),
      );
    });

    it('uses sub claim as id', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ sub: 'from-sub' });
      const request = createRequest({ Authorization: `Bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user?.id).toBe('from-sub');
    });

    it('returns null when no Authorization header', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const request = createRequest();

      const user = await auth.getCurrentUser(request);

      expect(user).toBeNull();
    });

    it('falls back to id claim when sub is missing', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ id: 'from-id-claim', email: 'id@example.com' });
      const request = createRequest({ Authorization: `Bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user?.id).toBe('from-id-claim');
    });

    it('returns null when both sub and id are missing', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ email: 'noone@example.com' });
      const request = createRequest({ Authorization: `Bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user).toBeNull();
    });

    it('accepts case-insensitive Bearer scheme', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ sub: 'user-123' });
      const request = createRequest({ Authorization: `bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user?.id).toBe('user-123');
    });

    it('returns null when Authorization header is not Bearer', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const request = createRequest({ Authorization: 'Basic abc123' });

      const user = await auth.getCurrentUser(request);

      expect(user).toBeNull();
    });

    it('returns null when token is invalid', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const request = createRequest({ Authorization: 'Bearer invalid-token' });

      const user = await auth.getCurrentUser(request);

      expect(user).toBeNull();
    });

    it('returns null when token is signed with wrong secret', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ sub: 'user-123' }, 'wrong-secret');
      const request = createRequest({ Authorization: `Bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user).toBeNull();
    });

    it('returns null when token is expired', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ sub: 'user-123' }, SECRET, { expiresIn: -1 });
      const request = createRequest({ Authorization: `Bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user).toBeNull();
    });

    it('supports custom mapUser function', async () => {
      const auth = new MastraJwtAuth({
        secret: SECRET,
        mapUser: payload => ({
          id: payload.userId as string,
          name: payload.displayName as string,
          email: payload.mail as string,
        }),
      });
      const token = await signToken({ userId: 'custom-id', displayName: 'Custom Name', mail: 'custom@test.com' });
      const request = createRequest({ Authorization: `Bearer ${token}` });

      const user = await auth.getCurrentUser(request);

      expect(user).toEqual(
        expect.objectContaining({
          id: 'custom-id',
          name: 'Custom Name',
          email: 'custom@test.com',
        }),
      );
    });
  });

  describe('toMastraUser', () => {
    it('normalizes the payload through mapUser', () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      expect(auth.toMastraUser({ sub: 'user-1', email: 'a@b.co', picture: 'https://img.test/p.png' })).toEqual({
        id: 'user-1',
        email: 'a@b.co',
        name: undefined,
        avatarUrl: 'https://img.test/p.png',
      });
    });

    it('maps the role claim by default', () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      expect(auth.toMastraUser({ sub: 'user-1', role: 'admin' })).toMatchObject({ id: 'user-1', role: 'admin' });
    });

    it('uses a custom mapUser when provided', () => {
      const auth = new MastraJwtAuth({
        secret: SECRET,
        mapUser: payload => ({ id: `custom-${payload.sub}`, role: 'member' }),
      });
      expect(auth.toMastraUser({ sub: 'u1' })).toEqual({ id: 'custom-u1', role: 'member' });
    });

    it('falls back to shared normalization when mapUser returns null', () => {
      const auth = new MastraJwtAuth({
        secret: SECRET,
        mapUser: () => null,
      });
      expect(auth.toMastraUser({ userId: 'uid-7' })).toEqual({ id: 'uid-7' });
    });
  });

  describe('getUser', () => {
    it('returns null (JWT is stateless)', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const user = await auth.getUser('any-id');
      expect(user).toBeNull();
    });
  });

  describe('authenticateToken', () => {
    it('verifies a valid token', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });
      const token = await signToken({ sub: 'user-123' });

      const payload = await auth.authenticateToken(token);

      expect(payload.sub).toBe('user-123');
    });

    // RBAC and FGA look the user up by `id`; an OIDC access token only carries `sub`.
    it('exposes the subject as the user id when the token has no id claim', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });

      const payload = await auth.authenticateToken(await signToken({ sub: 'user-123' }));

      expect(payload.id).toBe('user-123');
    });

    it('keeps an id claim the token already has', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });

      const payload = await auth.authenticateToken(await signToken({ sub: 'user-123', id: 'custom-id' }));

      expect(payload).toEqual(expect.objectContaining({ sub: 'user-123', id: 'custom-id' }));
    });

    it('adds no id to a token without a subject', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET });

      const payload = await auth.authenticateToken(await signToken({ email: 'a@example.com' }));

      expect(payload.id).toBeUndefined();
    });

    it('enforces the issuer when configured', async () => {
      const auth = new MastraJwtAuth({ secret: SECRET, issuer: 'https://issuer.example' });

      await expect(
        auth.authenticateToken(await signToken({ sub: 'u', iss: 'https://issuer.example' })),
      ).resolves.toEqual(expect.objectContaining({ sub: 'u' }));
      await expect(
        auth.authenticateToken(await signToken({ sub: 'u', iss: 'https://other.example' })),
      ).rejects.toMatchObject({ claim: 'iss' });
      await expect(auth.authenticateToken(await signToken({ sub: 'u' }))).rejects.toMatchObject({ claim: 'iss' });
    });
  });

  describe('construction', () => {
    it('rejects both a secret and a jwksUri', () => {
      expect(() => new MastraJwtAuth({ secret: SECRET, jwksUri: 'http://localhost/jwks' })).toThrow(/either/);
    });

    it('rejects JWT_AUTH_SECRET and JWT_AUTH_JWKS_URI set together', () => {
      vi.stubEnv('JWT_AUTH_SECRET', SECRET);
      vi.stubEnv('JWT_AUTH_JWKS_URI', 'http://localhost/jwks');
      try {
        expect(() => new MastraJwtAuth()).toThrow(/either/);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('JWKS', () => {
    const ISSUER = 'https://issuer.example';
    let server: Server;
    let jwksUri: string;
    let privateKey: CryptoKey;
    let otherPrivateKey: CryptoKey;
    let publicKeyPem: string;
    let jwksRequests = 0;

    beforeAll(async () => {
      const pair = await generateKeyPair('RS256');
      privateKey = pair.privateKey;
      publicKeyPem = KeyObject.from(pair.publicKey).export({ type: 'spki', format: 'pem' }) as string;
      otherPrivateKey = (await generateKeyPair('RS256')).privateKey;
      const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };
      server = createServer((_req, res) => {
        jwksRequests++;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ keys: [jwk] }));
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      jwksUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/jwks.json`;
    });

    afterAll(async () => {
      await new Promise(resolve => server.close(resolve));
    });

    function sign(claims: Record<string, unknown>, key: CryptoKey = privateKey) {
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
        .setIssuer(ISSUER)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(key);
    }

    it('rate-limits JWKS fetches for tokens with unknown key ids', async () => {
      const auth = new MastraJwtAuth({ jwksUri, issuer: ISSUER });
      const before = jwksRequests;
      const tokens = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          new SignJWT({ sub: 'attacker' })
            .setProtectedHeader({ alg: 'RS256', kid: `random-${i}-${Math.random()}` })
            .setIssuer(ISSUER)
            .setExpirationTime('5m')
            .sign(otherPrivateKey),
        ),
      );
      for (const token of tokens) {
        await expect(auth.authenticateToken(token)).rejects.toThrow();
      }
      expect(jwksRequests - before).toBeLessThanOrEqual(10);
    });

    it.each([
      ['an error status', 503, ''],
      ['a body that is not JSON', 200, 'not json'],
      ['a malformed key set', 200, JSON.stringify({ keys: 'nope' })],
      ['a key set with non-object keys', 200, JSON.stringify({ keys: [1] })],
    ])('keeps limiting JWKS fetches while the endpoint returns %s', async (_case, status, body) => {
      let outageRequests = 0;
      const failing = createServer((_req, res) => {
        outageRequests++;
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(body);
      });
      await new Promise<void>(resolve => failing.listen(0, '127.0.0.1', resolve));
      try {
        const auth = new MastraJwtAuth({
          jwksUri: `http://127.0.0.1:${(failing.address() as AddressInfo).port}/.well-known/jwks.json`,
          issuer: ISSUER,
        });
        const token = await sign({ sub: 'user-1' });
        for (let i = 0; i < 30; i++) {
          await expect(auth.authenticateToken(token)).rejects.toThrow();
        }
        expect(outageRequests).toBe(1);
      } finally {
        await new Promise(resolve => failing.close(resolve));
      }
    });

    it('keeps verifying cached keys without refetching', async () => {
      const auth = new MastraJwtAuth({ jwksUri, issuer: ISSUER });
      const before = jwksRequests;
      for (let i = 0; i < 20; i++) {
        await expect(auth.authenticateToken(await sign({ sub: `user-${i}` }))).resolves.toMatchObject({
          sub: `user-${i}`,
        });
      }
      expect(jwksRequests - before).toBe(1);
    });

    it('verifies tokens signed by a key in the JWKS', async () => {
      const auth = new MastraJwtAuth({ jwksUri, issuer: ISSUER });
      const payload = await auth.authenticateToken(await sign({ sub: 'user-1' }));
      expect(payload).toEqual(expect.objectContaining({ sub: 'user-1', iss: ISSUER }));
    });

    it('rejects tokens signed by another key', async () => {
      const auth = new MastraJwtAuth({ jwksUri, issuer: ISSUER });
      await expect(auth.authenticateToken(await sign({ sub: 'user-1' }, otherPrivateKey))).rejects.toThrow(/signature/);
    });

    it('rejects HMAC tokens signed with the public key material (algorithm confusion)', async () => {
      const auth = new MastraJwtAuth({ jwksUri });
      // The attack: HS256 keyed with the public key exactly as the JWKS client hands it to the verifier.
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      const unsigned = `${encode({ alg: 'HS256', typ: 'JWT', kid: 'key-1' })}.${encode({ sub: 'attacker', iat: now, exp: now + 300 })}`;
      const forged = `${unsigned}.${createHmac('sha256', publicKeyPem).update(unsigned).digest('base64url')}`;
      // Sanity check: the signature is a valid HS256 signature keyed with the public key bytes.
      const { payload: forgedPayload } = await jwtVerify(forged, createSecretKey(Buffer.from(publicKeyPem)), {
        algorithms: ['HS256'],
      });
      expect(forgedPayload).toMatchObject({ sub: 'attacker' });
      await expect(auth.authenticateToken(forged)).rejects.toThrow();
    });

    it('rejects tokens from another issuer', async () => {
      const auth = new MastraJwtAuth({ jwksUri, issuer: 'https://someone-else.example' });
      await expect(auth.authenticateToken(await sign({ sub: 'user-1' }))).rejects.toMatchObject({ claim: 'iss' });
    });

    it('advertises the issuer as authorization server', () => {
      expect(new MastraJwtAuth({ jwksUri, issuer: ISSUER }).getOAuthMetadata()).toEqual({
        authorizationServers: [ISSUER],
      });
      expect(new MastraJwtAuth({ jwksUri }).getOAuthMetadata()).toBeUndefined();
    });

    it('checks the token audience for string and array aud claims', async () => {
      const auth = new MastraJwtAuth({ jwksUri, issuer: ISSUER });
      const resource = 'https://api.example.com/api/mcp';

      const single = await auth.authenticateToken(await sign({ sub: 'u', aud: resource }));
      const multiple = await auth.authenticateToken(await sign({ sub: 'u', aud: ['https://other', resource] }));
      const other = await auth.authenticateToken(await sign({ sub: 'u', aud: 'https://other' }));
      const none = await auth.authenticateToken(await sign({ sub: 'u' }));

      expect(auth.verifyAudience(single, resource)).toBe(true);
      expect(auth.verifyAudience(multiple, resource)).toBe(true);
      expect(auth.verifyAudience(other, resource)).toBe(false);
      expect(auth.verifyAudience(none, resource)).toBe(false);
    });
  });
});

describe('token helpers', () => {
  it('verifies tokens signed with a short shared secret', async () => {
    await expect(verifyHmac(await signToken({ sub: 'u' }, 'x'), 'x')).resolves.toMatchObject({ sub: 'u' });
  });

  it.each(['HS384', 'HS512'] as const)('verifies %s tokens with a shared secret', async algorithm => {
    await expect(verifyHmac(await signToken({ sub: 'u' }, SECRET, { algorithm }), SECRET)).resolves.toMatchObject({
      sub: 'u',
    });
  });

  it('rejects unsigned tokens', async () => {
    const unsigned = new UnsecuredJWT({ sub: 'u' }).setIssuedAt().encode();
    await expect(verifyHmac(unsigned, SECRET)).rejects.toThrow();
  });

  it('rejects tokens that are not valid yet', async () => {
    await expect(verifyHmac(await signToken({ sub: 'u' }, SECRET, { notBefore: 60 }), SECRET)).rejects.toThrow();
  });

  it('decodes a token into header, payload and signature without verifying it', async () => {
    const token = await signToken({ sub: 'u', iss: 'https://issuer.example' }, 'another-secret', { keyid: 'key-1' });

    const decoded = await decodeToken(token);

    expect(decoded).toEqual({
      header: decodeProtectedHeader(token),
      payload: decodeJwt(token),
      signature: token.split('.')[2],
    });
    expect(decoded?.header).toMatchObject({ alg: 'HS256', typ: 'JWT', kid: 'key-1' });
    expect(getTokenIssuer(decoded)).toBe('https://issuer.example');
  });

  it('returns null for something that is not a token', async () => {
    await expect(decodeToken('not-a-token')).resolves.toBeNull();
    await expect(verifyHmac('not-a-token', SECRET)).rejects.toThrow('Invalid token');
  });
});
