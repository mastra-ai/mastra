import ms from 'ms';

// `ms` is a dependency of this package only. The app doesn't install it, so with pnpm it only resolves from here.
export const formatDuration = (value: string): string => ms(ms(value), { long: true });
