import { createCentralIcon } from './central/create-central-icon';

const PIE_RADIUS = 3.375;
const PIE_CIRCUMFERENCE = 2 * Math.PI * PIE_RADIUS;

// A ring with a pie inside it, filled clockwise from twelve o'clock. A stroke as wide as the pie's
// diameter draws the wedge, so the dash length is the share of the circle that is done.
const progressPie = (progress: number) => () => (
  <>
    <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
    <circle
      cx="12"
      cy="12"
      r={PIE_RADIUS}
      stroke="currentColor"
      strokeWidth={PIE_RADIUS * 2}
      strokeDasharray={`${progress * PIE_CIRCUMFERENCE} ${PIE_CIRCUMFERENCE}`}
      transform="rotate(-90 12 12)"
    />
  </>
);

/** A ring a quarter filled: work that has started. */
export const ProgressQuarterIcon = createCentralIcon('ProgressQuarterIcon', progressPie(0.25));

/** A ring half filled: work under way. */
export const ProgressHalfIcon = createCentralIcon('ProgressHalfIcon', progressPie(0.5));
