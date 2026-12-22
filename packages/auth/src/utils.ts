import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import type { JWTVerifyOptions } from 'jose';

export interface JwtPayload {
  [key: string]: any;
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  jti?: string;
}

/** The algorithms a shared secret may verify. Asymmetric and unsigned tokens are never accepted with a secret. */
const HMAC_ALGORITHMS = ['HS256', 'HS384', 'HS512'];

export async function decodeToken(accessToken: string) {
  try {
    return {
      header: decodeProtectedHeader(accessToken),
      payload: decodeJwt(accessToken) as JwtPayload,
      signature: accessToken.split('.')[2] ?? '',
    };
  } catch {
    return null;
  }
}

export function getTokenIssuer(decoded: JwtPayload | null) {
  if (!decoded) throw new Error('Invalid token');
  if (!decoded.payload || typeof decoded.payload !== 'object') throw new Error('Invalid token payload');
  if (!decoded.payload.iss) throw new Error('Invalid token header');
  return decoded.payload.iss;
}

export async function verifyHmac(accessToken: string, secret: string, options?: JWTVerifyOptions): Promise<JwtPayload> {
  if (!(await decodeToken(accessToken))) throw new Error('Invalid token');

  const { payload } = await jwtVerify(accessToken, new TextEncoder().encode(secret), {
    ...options,
    algorithms: HMAC_ALGORITHMS,
  });
  return payload;
}

export async function verifyJwks(accessToken: string, jwksUri: string): Promise<JwtPayload> {
  if (!(await decodeToken(accessToken))) throw new Error('Invalid token');

  const { payload } = await jwtVerify(accessToken, createRemoteJWKSet(new URL(jwksUri)));
  return payload;
}
