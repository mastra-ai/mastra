export type CopyLabels = { idle: string; copied: string; failed: string };

/**
 * What a control that copies says, before and after: "Copy session URL", "Session URL copied", "Couldn’t copy session
 * URL". `label` names what's copied, in lowercase unless it starts with a name ("session URL", "MCP endpoint URL").
 * Without one it's "Copy", "Copied", "Couldn’t copy".
 */
export function copyLabels(label?: string): CopyLabels {
  if (!label) return { idle: 'Copy', copied: 'Copied', failed: 'Couldn’t copy' };
  return {
    idle: `Copy ${label}`,
    copied: `${label.charAt(0).toUpperCase()}${label.slice(1)} copied`,
    failed: `Couldn’t copy ${label}`,
  };
}
