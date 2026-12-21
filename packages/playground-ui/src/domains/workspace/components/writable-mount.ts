/** A mount skills can be installed to, in a workspace made of several filesystems. */
export interface WritableMount {
  path: string;
  displayName?: string;
  icon?: string;
  provider?: string;
  name?: string;
}

export const mountLabel = (mount: WritableMount) =>
  `${mount.displayName ?? mount.name ?? mount.provider ?? 'unknown'} (${mount.path})`;

/** The mount holding `path`, if any. */
export const mountHolding = (mounts: WritableMount[], path: string) =>
  mounts.find(mount => path === mount.path || path.startsWith(`${mount.path}/`));
