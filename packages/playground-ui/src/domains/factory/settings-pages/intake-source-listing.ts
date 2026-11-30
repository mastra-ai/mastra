/** Connected and unavailable sources render their own card; an available one sits in a plain settings container. */
export type IntakeSourceListing = 'connected' | 'unavailable' | 'available';

export function intakeSourceListing(connected: boolean, unavailable: boolean): IntakeSourceListing {
  if (connected) return 'connected';
  if (unavailable) return 'unavailable';
  return 'available';
}
