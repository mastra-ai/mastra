/**
 * Options that only the `mastracode` CLI reads: the interactive TUI's and the ACP server's.
 * Headless options live in `@mastra/code-sdk/headless/flags`.
 *
 * Code that reads one of these options takes its name from here, and `mastracode --help`
 * lists every entry, so adding an option here is what makes it show up in the help.
 */

/** One option, as `mastracode --help` lists it. */
export interface CliOption {
  /** Long name without the leading `--`. */
  readonly key: string;
  /** `<...>` placeholder for the option's value; omitted for a switch. */
  readonly placeholder?: string;
  /** One line for `mastracode --help`. */
  readonly help: string;
}

export const TUI_OPTIONS = {
  new: { key: 'new', help: 'Start a new thread instead of resuming the latest one' },
  pack: { key: 'pack', placeholder: '<id>', help: 'Activate a mode pack (headless runs accept it too)' },
  tuiPrompt: {
    key: 'tui-prompt',
    placeholder: '<text>',
    help: 'Send <text> as the first message, also when a thread is resumed',
  },
  tuiInitialPrompt: {
    key: 'tui-initial-prompt',
    placeholder: '<text>',
    help: 'Send <text> as the first message only when a new thread starts',
  },
} as const satisfies Record<string, CliOption>;

export const ACP_OPTIONS = {
  acp: { key: 'acp', help: 'Serve ACP over stdin and stdout, for editors and other ACP clients' },
  dangerousAutoApprove: {
    key: 'dangerous-auto-approve',
    help: 'With --acp, approve tool permission requests without asking the client',
  },
} as const satisfies Record<string, CliOption>;

/** The option as typed on the command line, such as `--acp`. */
export function optionFlag<Key extends string>(option: { readonly key: Key }): `--${Key}` {
  return `--${option.key}`;
}
