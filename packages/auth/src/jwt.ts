import type { User, IUserProvider } from '@internal/auth';
import { MastraAuthProvider, jwtAudienceIncludes, normalizeMastraUser, withSubjectAsId } from '@internal/auth/provider';
import type { MastraAuthOAuthMetadata, MastraAuthProviderOptions } from '@internal/auth/provider';

import { createRemoteJWKSet, customFetch, errors, jwtVerify } from 'jose';
import type { JWTVerifyGetKey } from 'jose';

import { verifyHmac } from './utils';
import type { JwtPayload } from './utils';

type JwtUser = JwtPayload;

interface MastraJwtAuthOptions extends MastraAuthProviderOptions<JwtUser> {
  /** Shared secret for HMAC-signed tokens. Defaults to `JWT_AUTH_SECRET`. Not used when `jwksUri` is set. */
  secret?: string;
  /**
   * JWKS URL used to verify asymmetrically signed tokens (RS*, PS*, ES*), e.g.
   * `https://auth.example.com/.well-known/jwks.json`. Defaults to `JWT_AUTH_JWKS_URI`.
   */
  jwksUri?: string;
  /**
   * Expected token issuer (`iss`). When set, tokens from other issuers are rejected and the issuer is advertised
   * as the authorization server to MCP clients. Defaults to `JWT_AUTH_ISSUER`.
   */
  issuer?: string;
  mapUser?: (payload: JwtUser) => User | null;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function defaultMapUser(payload: JwtUser): User | null {
  const id = str(payload.sub) || str(payload.id);
  if (!id) {
    return null;
  }
  return {
    id,
    email: str(payload.email),
    name: str(payload.name),
    avatarUrl: str(payload.avatarUrl) || str(payload.avatar_url) || str(payload.picture),
    role: str(payload.role),
  };
}

const JWKS_COOLDOWN_MS = 6_000;

/** Mirrors jose's key set check, so a 200 response jose will reject still counts as a failure. */
async function isJwkSet(response: Response): Promise<boolean> {
  try {
    const body = (await response.json()) as { keys?: unknown } | null;
    return (
      Array.isArray(body?.keys) &&
      body.keys.every((key: unknown) => key !== null && typeof key === 'object' && !Array.isArray(key))
    );
  } catch {
    return false;
  }
}

/**
 * jose only starts its cooldown after a successful fetch, so an unreachable or failing
 * JWKS endpoint would be hit once per request. Refuse to refetch until the cooldown passes.
 */
function failureCooldownFetch(): typeof fetch {
  let failedAt = -Infinity;
  return async (input, init) => {
    if (Date.now() - failedAt < JWKS_COOLDOWN_MS) {
      throw new errors.JOSEError('JWKS endpoint failed recently; waiting before fetching it again');
    }
    try {
      const response = await fetch(input, init);
      if (response.status !== 200 || !(await isJwkSet(response.clone()))) failedAt = Date.now();
      return response;
    } catch (error) {
      failedAt = Date.now();
      throw error;
    }
  };
}

export class MastraJwtAuth extends MastraAuthProvider<JwtUser> implements IUserProvider {
  protected secret: string;
  protected issuer?: string;
  private jwks?: JWTVerifyGetKey;
  private mapUser: (payload: JwtUser) => User | null;

  constructor(options?: MastraJwtAuthOptions) {
    super({ name: options?.name ?? 'jwt' });

    // An explicit option wins over the other kind's env var; two values of the same precedence conflict.
    const secret = options?.secret ?? (options?.jwksUri ? undefined : process.env.JWT_AUTH_SECRET);
    const jwksUri = options?.jwksUri ?? (options?.secret ? undefined : process.env.JWT_AUTH_JWKS_URI);
    if (secret && jwksUri) {
      throw new Error('JWT auth accepts either a secret or a jwksUri, not both');
    }
    this.secret = secret ?? '';

    if (!this.secret && !jwksUri) {
      throw new Error('JWT auth secret is required (or a jwksUri for asymmetric tokens)');
    }

    if (jwksUri) {
      // Cache keys, wait between refetches and time out so tokens with random `kid`s cannot hammer the JWKS endpoint.
      this.jwks = createRemoteJWKSet(new URL(jwksUri), {
        cooldownDuration: JWKS_COOLDOWN_MS,
        timeoutDuration: 10_000,
        [customFetch]: failureCooldownFetch(),
      });
    }
    this.issuer = options?.issuer ?? process.env.JWT_AUTH_ISSUER;
    this.mapUser = options?.mapUser ?? defaultMapUser;
    this.registerOptions(options);
  }

  async authenticateToken(token: string): Promise<JwtUser> {
    const verifyOptions = this.issuer ? { issuer: this.issuer } : {};
    if (!this.jwks) {
      return withSubjectAsId(await verifyHmac(token, this.secret, verifyOptions));
    }
    // The key set only holds public keys, so HMAC tokens can't be passed off as RS*.
    const { payload } = await jwtVerify(token, this.jwks, verifyOptions);
    return withSubjectAsId(payload as JwtUser);
  }

  async authorizeUser(user: JwtUser) {
    return !!user;
  }

  /**
   * Reuse the configured `mapUser` (or its default) to normalize the JWT
   * payload; fall back to the shared normalization when `mapUser` returns
   * null.
   */
  override toMastraUser(payload: JwtUser): User {
    return this.mapUser(payload) ?? normalizeMastraUser(payload);
  }

  getOAuthMetadata(): MastraAuthOAuthMetadata | undefined {
    return this.issuer ? { authorizationServers: [this.issuer] } : undefined;
  }

  verifyAudience(user: JwtUser, audience: string): boolean {
    return jwtAudienceIncludes(user.aud, audience);
  }

  async getCurrentUser(request: Request): Promise<User | null> {
    const authHeader = request.headers.get('authorization');
    const token = authHeader?.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) return null;

    try {
      const payload = await this.authenticateToken(token);
      const allowed = await this.authorizeUser(payload);
      if (!allowed) return null;
      return this.mapUser(payload);
    } catch {
      return null;
    }
  }

  async getUser(_userId: string): Promise<User | null> {
    return null;
  }
}
