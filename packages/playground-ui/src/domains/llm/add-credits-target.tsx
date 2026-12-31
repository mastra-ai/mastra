import type { GatewayCredits } from './gateway-credits-context';

/**
 * What an "Add credits" button does: the host's handler when it buys credits in place, otherwise a link to its page in
 * a new tab. Spread onto a filled `Button` or a `Notice.Button`; a `link` Button is always an `<a>`.
 */
export function addCreditsTarget(credits: GatewayCredits) {
  if (credits.onAddCredits) return { onClick: credits.onAddCredits };
  return { render: <a href={credits.addCreditsUrl} target="_blank" rel="noreferrer" /> };
}
