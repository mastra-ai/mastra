export interface MastraGatewayCredits {
  /** Dollars (1 credit = $1); absent when the platform reports no balance for the pool. */
  remaining?: number;
  unlimited: boolean;
  /**
   * Gateway requests fail until credits are added. The gateway decides it for the key Factory uses, so a key that
   * routes through the organization's own provider keys (BYOK) isn't out of credits at $0.
   */
  outOfCredits: boolean;
  /** Mastra lets only organization admins buy credits. */
  canAddCredits: boolean;
  addCreditsUrl: string;
}
