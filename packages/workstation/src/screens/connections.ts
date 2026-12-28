import { MastraPlatformError } from '@mastra/platform';
import type { MastraProject, PlatformConnectLaunch, PlatformOwnedConnections } from '@mastra/platform';
import type { Env } from '../components/screen.js';
import { paint } from '../components/style.js';
import { TextField } from '../components/text-field.js';
import { describeError, safeText, statusOf } from '../conversation.js';
import { formatTime, wrapLines } from '../format.js';
import { accountsPanel } from './browse-charts.js';
import type { Linked } from './browse-charts.js';
import { BrowseScreen } from './browse.js';
import type { BrowseRow, Level } from './browse.js';
import { clean, orDash } from './infrastructure.js';

type Scope = { kind: 'project' } | { kind: 'me' } | { kind: 'agent'; agentId: string; agentName: string };

/** One account in a scope, whichever service listed it. */
interface Account {
  id: string;
  integrationId: string;
  status: string;
  label: string | null;
  connectedAt?: string | null;
}

/** A link the user opens in a browser to finish connecting, and how to read its outcome. */
interface Launch {
  connectionId: string;
  integrationId: string;
  url: string | null;
  expiresAt?: string;
  replaces?: string;
}

/** How an account's status reads on the accounts panel. */
const linked = (account: Account): Linked => ({
  app: clean(account.integrationId),
  health:
    account.status === 'active'
      ? 'good'
      : account.status === 'pending'
        ? 'waiting'
        : account.status === 'needs_reauth'
          ? 'attention'
          : 'broken',
  connectedAt: account.connectedAt,
});

const scopeName = (scope: Scope) =>
  scope.kind === 'project' ? 'Project' : scope.kind === 'me' ? 'Me' : `Agent · ${clean(scope.agentName)}`;

const scopeKey = (scope: Scope) => (scope.kind === 'agent' ? `agent:${scope.agentId}` : scope.kind);

/** Item status for the bullet colour. */
const tone = (status: string) =>
  status === 'active'
    ? 'ready'
    : status === 'pending'
      ? 'queued'
      : status === 'needs_reauth'
        ? 'paused'
        : ['error', 'expired', 'failed', 'revoked'].includes(status)
          ? 'failed'
          : clean(status);

/** Fits the list's status column; the detail pane spells it out. */
const shortStatus = (status: string) =>
  status === 'needs_reauth' ? 'reauthorize' : status === 'pending' ? 'signing in' : clean(status);
const statusText = (status: string) =>
  status === 'needs_reauth' ? 'needs reauthorization' : status === 'pending' ? 'waiting for sign-in' : clean(status);

/**
 * Only a web address is shown as a link to open; anything else (a `javascript:` URL, terminal escapes)
 * is refused rather than printed.
 */
function webLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return null;
    return safeText(parsed.toString()) === parsed.toString() ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The Platform asks for a recent sign-in before a connection changes, however fresh the session's
 * token; a CLI login from days ago is refused with a 403 that says so.
 */
const needsRecentSignIn = (error: unknown) => statusOf(error) === 403 && /sign in again/i.test(describeError(error));

/** Splits a link into whole rows so it can be read and copied at any width. */
function linkLines(url: string, width: number): string[] {
  const size = Math.max(10, width);
  const lines: string[] = [];
  for (let at = 0; at < url.length; at += size) lines.push(url.slice(at, at + size));
  return lines;
}

/**
 * Connections in three scopes: the project's shared connections, the signed-in user's own accounts,
 * and each managed agent's own accounts. Reads never ask for credentials. Connecting starts from a
 * provider search; for the project, an account the organization already has can be linked instead of
 * signing in again. Connecting, reconnecting, linking and disconnecting happen only on an explicit key,
 * open the sign-in in the browser when the launcher can (the link is shown too), and never repeat a
 * write on their own.
 */
export class Connections extends BrowseScreen {
  #busy = false;
  #notice = '';
  #owned = new Map<string, PlatformOwnedConnections>();

  constructor(
    env: Env,
    private readonly project: MastraProject,
    /** Opens a sign-in link in the user's browser; without it the link is only shown. */
    private readonly openUrl?: (url: string) => void,
  ) {
    super(env, {
      crumb: 'Connect',
      noun: 'scopes',
      empty: 'No scopes.',
      widths: [24, 8],
      load: async () => ({ rows: await this.#scopes() }),
    });
  }

  protected note(): string {
    return (
      this.#notice ||
      (this.openUrl
        ? 'Credentials are never read. Sign-in opens in your browser; its link is shown too.'
        : 'Credentials are never read. Sign-in links are shown, never opened.')
    );
  }

  override handleKey(data: string): boolean {
    // While a write runs, the view stays where it started so its result (a sign-in link) lands on
    // the scope it belongs to. The shell's keys still leave the section.
    if (this.#busy) return true;
    // A result stays on screen until the next key.
    if (this.#notice && !this.editor) this.#notice = '';
    return super.handleKey(data);
  }

  #say(text: string) {
    this.#notice = text;
    this.changed();
  }

  #ownedFor(scope: Exclude<Scope, { kind: 'project' }>): PlatformOwnedConnections {
    const key = scopeKey(scope);
    let owned = this.#owned.get(key);
    if (!owned) {
      owned = scope.kind === 'me' ? this.project.getUserConnections() : this.project.getAgentConnections(scope.agentId);
      this.#owned.set(key, owned);
    }
    return owned;
  }

  async #scopes(): Promise<BrowseRow[]> {
    const rows = [
      this.#scopeRow(
        { kind: 'project' },
        'Shared by the whole project; agents use them once attached in their configuration.',
      ),
      this.#scopeRow(
        { kind: 'me' },
        'Accounts you connected for yourself. Needs a signed-in Platform user; a project token cannot act as one.',
      ),
    ];
    try {
      const agents = await this.project.listAgents();
      for (const [agentId, agent] of Object.entries(agents))
        rows.push(
          this.#scopeRow(
            { kind: 'agent', agentId, agentName: agent.name },
            'Accounts this agent uses as itself, managed by anyone who can manage the agent. Separate from project connections it attaches.',
          ),
        );
    } catch (error) {
      this.#notice = `Agents could not be listed: ${describeError(error)}`;
    }
    return rows;
  }

  #scopeRow(scope: Scope, about: string): BrowseRow {
    return {
      id: scopeKey(scope),
      name: scopeName(scope),
      status: 'ready',
      cells: [scopeName(scope), scope.kind === 'agent' ? 'agent' : scope.kind],
      details: [
        ['Scope', scopeName(scope)],
        ...(scope.kind === 'agent' ? ([['Agent ID', clean(scope.agentId)]] as [string, string][]) : []),
      ],
      more: width => wrapLines(paint(about, { color: this.env.theme.muted }), width),
      open: () => this.#accounts(scope),
      openLabel: 'Enter accounts',
    };
  }

  async #list(scope: Scope, signal: AbortSignal): Promise<Account[]> {
    if (scope.kind === 'project')
      return (await this.project.connect.listConnections())
        .filter(row => !row.resourceId)
        .map(row => ({
          id: row.id,
          integrationId: row.integrationId,
          status: row.status,
          label: row.accountLabel ?? null,
          connectedAt: row.connectedAt ?? null,
        }));
    return (await this.#ownedFor(scope).listConnections({ signal })).map(row => ({
      id: row.id,
      integrationId: row.integrationId,
      status: row.status,
      label: row.accountLabel,
    }));
  }

  #accounts(scope: Scope): Level {
    const connect: BrowseRow = {
      id: '+connect',
      name: 'Connect account',
      status: 'idle',
      cells: ['+ Connect account'],
      details: [['Scope', scopeName(scope)]],
      more: width =>
        wrapLines(
          paint(
            scope.kind === 'project'
              ? 'Search the providers, then link an account the organization already has or sign in to a new one.'
              : 'Search the providers, then sign in to a new account in your browser.',
            { color: this.env.theme.muted },
          ),
          width,
        ),
      open: () => this.#providers(scope),
      openLabel: 'Enter choose provider',
    };
    let shown: Account[] = [];
    return {
      crumb: scopeName(scope),
      noun: 'accounts',
      empty: 'No accounts.',
      // Connecting, reconnecting or linking deeper in changes the accounts.
      rereadOnReturn: true,
      widths: [18, 7, 11],
      header: ['account', 'app', 'status'],
      panel: (_rows, width, theme) => accountsPanel(shown.map(linked), width, theme),
      load: async (_cursor, signal) => {
        const accounts = await this.#list(scope, signal);
        shown = accounts;
        return {
          rows: [...accounts.map(account => this.#accountRow(scope, account)), connect],
          total: accounts.length,
          ...(scope.kind === 'agent' && {
            note: 'The agent’s own accounts. Project connections it uses are attached in its configuration (Ctrl+E on the agent).',
          }),
        };
      },
      keys: [
        {
          key: 'c',
          label: 'c reconnect',
          applies: row => !row.id.startsWith('+'),
          run: row => void this.#reconnect(scope, row!.id),
        },
        {
          key: 'x',
          label: 'x disconnect',
          applies: row => !row.id.startsWith('+'),
          run: row => this.#confirmDisconnect(scope, row!.id),
        },
      ],
    };
  }

  #accountRow(scope: Scope, account: Account): BrowseRow {
    return {
      id: account.id,
      name: clean(account.label ?? account.id),
      status: tone(account.status),
      cells: [clean(account.label ?? account.id), clean(account.integrationId), shortStatus(account.status)],
      details: [
        ['ID', clean(account.id)],
        ['Provider', clean(account.integrationId)],
        ['Status', statusText(account.status)],
        ['Account', orDash(account.label)],
        ['Scope', scopeName(scope)],
        ...(account.connectedAt
          ? ([['Connected', `${formatTime(account.connectedAt)} UTC`]] as [string, string][])
          : []),
      ],
      ...(account.status === 'needs_reauth' && {
        more: (width: number) =>
          wrapLines(
            paint('Sign in again with c to keep using this account.', { color: this.env.theme.warning }),
            width,
          ),
      }),
    };
  }

  /**
   * The providers to connect, filtered as you type. For the project, each names how many of the
   * organization's accounts for it are not linked here yet; choosing one with such accounts offers
   * them before a new sign-in, as Mastra Platform does.
   */
  #providers(scope: Scope): Level {
    const project = scope.kind === 'project';
    return {
      crumb: 'Connect account',
      noun: 'providers',
      empty: 'No providers can be connected here.',
      search: 'providers',
      widths: project ? [16, 8, 9] : [16, 8],
      header: project ? ['app', 'sign-in', 'existing'] : ['app', 'sign-in'],
      load: async (_cursor, signal) => {
        const [providers, linkable] = await Promise.all([
          project
            ? this.project.connect.listIntegrations().then(entries =>
                entries.map(entry => ({
                  id: entry.id,
                  displayName: entry.displayName ?? null,
                  authType: entry.authType ?? null,
                })),
              )
            : this.#ownedFor(scope).listProviders({ signal }),
          project ? this.#linkable() : Promise.resolve(new Map<string, Account[]>()),
        ]);
        return {
          rows: providers.map(provider => {
            const name = clean(provider.displayName ?? provider.id);
            const accounts = linkable.get(provider.id) ?? [];
            return {
              id: provider.id,
              name,
              status: 'idle',
              cells: [
                name,
                orDash(provider.authType),
                ...(project ? [accounts.length ? `${accounts.length} to link` : ''] : []),
              ],
              details: [
                ['Provider', clean(provider.id)],
                ['Sign-in', orDash(provider.authType)],
                ['For', scopeName(scope)],
                ...(project
                  ? ([['Existing', accounts.length ? `${accounts.length} not linked yet` : 'none']] as [
                      string,
                      string,
                    ][])
                  : []),
              ],
              ...(accounts.length
                ? {
                    open: () => this.#provider(scope, { id: provider.id, name }, accounts),
                    openLabel: 'Enter link or connect',
                  }
                : {
                    open: () => void this.#connect(scope, provider.id),
                    openLabel: this.openUrl ? 'Enter sign in (opens browser)' : 'Enter start connecting',
                  }),
            };
          }),
        };
      },
    };
  }

  /** The organization's usable shared accounts not linked to the project, by provider. */
  async #linkable(): Promise<Map<string, Account[]>> {
    const [organization, project] = await Promise.all([
      this.project.connect.listOrganizationConnections(),
      this.project.connect.listConnections(),
    ]);
    const linked = new Set(project.map(row => row.id));
    const byProvider = new Map<string, Account[]>();
    for (const row of organization) {
      if (linked.has(row.id) || row.status !== 'active') continue;
      const accounts = byProvider.get(row.integrationId) ?? [];
      accounts.push({
        id: row.id,
        integrationId: row.integrationId,
        status: row.status,
        label: row.accountLabel ?? null,
        connectedAt: row.connectedAt ?? null,
      });
      byProvider.set(row.integrationId, accounts);
    }
    return byProvider;
  }

  /** One provider for the project: link an account the organization already has, or sign in to a new one. */
  #provider(scope: Scope, provider: { id: string; name: string }, accounts: Account[]): Level {
    return {
      crumb: provider.name,
      noun: 'accounts',
      empty: '',
      widths: [24, 8],
      header: ['account', 'status'],
      load: async () => ({
        note: `The organization already has ${accounts.length === 1 ? 'this account' : 'these accounts'}; linking one shares it with the project.`,
        total: accounts.length,
        rows: [
          ...accounts.map(
            (account): BrowseRow => ({
              id: account.id,
              name: clean(account.label ?? account.id),
              status: tone(account.status),
              cells: [clean(account.label ?? account.id), shortStatus(account.status)],
              details: [
                ['ID', clean(account.id)],
                ['Provider', clean(account.integrationId)],
                ['Status', statusText(account.status)],
                ['Account', orDash(account.label)],
                ...(account.connectedAt
                  ? ([['Connected', `${formatTime(account.connectedAt)} UTC`]] as [string, string][])
                  : []),
              ],
              open: () => void this.#link(scope, account),
              openLabel: 'Enter link to project',
            }),
          ),
          {
            id: '+new',
            name: `New ${provider.name} account`,
            status: 'idle',
            cells: [`+ New ${provider.name} account`],
            details: [['Provider', clean(provider.id)]],
            open: () => void this.#connect(scope, provider.id),
            openLabel: this.openUrl ? 'Enter sign in (opens browser)' : 'Enter start connecting',
          },
        ],
      }),
    };
  }

  async #link(scope: Scope, account: Account) {
    const name = clean(account.label ?? account.id);
    await this.#once(`Linking ${name} to the project…`, async () => {
      await this.project.connect.linkConnection(account.id);
      if (this.disposed) return;
      this.reset([this.#accounts(scope)]);
      this.#say(`Linked ${name} (${clean(account.integrationId)}); it is now a project connection.`);
    });
  }

  /** Runs one write at a time; keys this section would handle do nothing until it finishes. */
  async #once(start: string, write: () => Promise<void>) {
    if (this.#busy) return;
    this.#busy = true;
    this.#say(start);
    try {
      await write();
    } catch (error) {
      if (this.disposed) return;
      this.#say(
        needsRecentSignIn(error)
          ? 'The Platform wants a recent sign-in before connections change: Ctrl+K › Sign in, then try again.'
          : `Failed: ${describeError(error)}`,
      );
    } finally {
      this.#busy = false;
    }
  }

  async #connect(scope: Scope, provider: string) {
    await this.#once(`Starting a ${clean(provider)} connection for ${scopeName(scope)}…`, async () => {
      const launch =
        scope.kind === 'project'
          ? await this.project.connect.createConnectSession(provider)
          : await this.#ownedFor(scope).connect(provider);
      if (this.disposed) return;
      this.#showLaunch(scope, this.#launchOf(launch));
    });
  }

  async #reconnect(scope: Scope, connectionId: string) {
    await this.#once(`Starting to reconnect ${clean(connectionId)}…`, async () => {
      if (scope.kind === 'project') {
        const launch = await this.project.connect.createReconnectSession(connectionId);
        if (this.disposed) return;
        this.#showLaunch(scope, this.#launchOf(launch));
      } else {
        const launch = await this.#ownedFor(scope).reconnect(connectionId);
        if (this.disposed) return;
        this.#showLaunch(scope, { ...this.#launchOf(launch), replaces: connectionId });
      }
    });
  }

  #launchOf(
    launch:
      | PlatformConnectLaunch
      | { connectionId: string; integrationId: string; connectUrl?: string | null; expiresAt?: string | null },
  ): Launch {
    const url = 'launchUrl' in launch ? launch.launchUrl : launch.connectUrl;
    return {
      connectionId: launch.connectionId,
      integrationId: launch.integrationId,
      url: webLink(url),
      ...(launch.expiresAt && { expiresAt: launch.expiresAt }),
    };
  }

  /** Opens the link in the browser; the outcome is shown on the sign-in page. */
  #openLink(url: string): { opened: true } | { opened: false; error?: string } {
    if (!this.openUrl) return { opened: false };
    try {
      this.openUrl(url);
      return { opened: true };
    } catch (error) {
      return { opened: false, error: describeError(error) };
    }
  }

  #showLaunch(scope: Scope, launch: Launch) {
    this.#notice = '';
    let browser = launch.url ? this.#openLink(launch.url) : ({ opened: false } as const);
    const url = launch.url;
    this.push({
      crumb: `sign in · ${clean(launch.integrationId)}`,
      noun: 'lines',
      empty: '',
      keys:
        url && this.openUrl
          ? [
              {
                key: 'o',
                label: 'o open in browser',
                always: true,
                run: () => {
                  browser = this.#openLink(url);
                  this.refreshCurrent();
                },
              },
            ]
          : [],
      // Reads only the connection's status; the session is never started again from here.
      load: async (_cursor, signal) => {
        const status = await this.#status(scope, launch.connectionId, signal);
        const { theme } = this.env;
        return {
          // A new connection may not be listed until the provider handshake lands; keep checking.
          poll: status === 'pending' || status === undefined,
          lines: width => [
            paint(`Connect ${clean(launch.integrationId)} for ${scopeName(scope)}`, { bold: true }),
            '',
            ...(launch.url
              ? [
                  ...wrapLines(
                    browser.opened
                      ? paint('Opened in your browser; finish signing in there. If it did not open, use this link:', {
                          color: theme.muted,
                        })
                      : 'error' in browser && browser.error
                        ? paint(`Could not open a browser (${clean(browser.error)}). Open this link and sign in:`, {
                            color: theme.warning,
                          })
                        : paint('Open this link in your browser and sign in. Nothing is opened for you.', {
                            color: theme.muted,
                          }),
                    width,
                  ),
                  '',
                  ...linkLines(launch.url, width).map(line => paint(line, { color: theme.accent })),
                  '',
                  ...(launch.expiresAt
                    ? [paint(`The link expires ${formatTime(launch.expiresAt)} UTC.`, { color: theme.muted })]
                    : []),
                ]
              : [
                  paint(
                    'The Platform returned no link that can be opened here. Finish connecting in Mastra Platform.',
                    { color: theme.warning },
                  ),
                ]),
            '',
            `Connection ${clean(launch.connectionId)} · ${statusText(status ?? 'not listed')}`,
            ...wrapLines(
              paint(
                status === 'active'
                  ? 'Connected. Esc goes back to the accounts.'
                  : status === 'pending'
                    ? 'Waiting for you to finish in the browser; checked every few seconds, or Ctrl+R now.'
                    : status
                      ? 'Not connected. Start again from the provider list if the link expired.'
                      : 'The connection is not listed yet; checked every few seconds, or Ctrl+R now.',
                { color: status === 'active' ? theme.success : theme.muted },
              ),
              width,
            ),
            ...(launch.replaces && status === 'active'
              ? [
                  '',
                  ...wrapLines(
                    paint(
                      `This is a new account; the old one (${clean(launch.replaces)}) stays until you disconnect it with x.`,
                      { color: theme.warning },
                    ),
                    width,
                  ),
                ]
              : []),
          ],
        };
      },
    });
  }

  async #status(scope: Scope, connectionId: string, signal: AbortSignal): Promise<string | undefined> {
    if (scope.kind === 'project')
      return (await this.project.connect.listConnections()).find(row => row.id === connectionId)?.status;
    try {
      return (await this.#ownedFor(scope).getStatus(connectionId, { signal })).status;
    } catch (error) {
      // The Platform answers 404 for a connection it doesn't list yet, as well as an unknown one.
      if (error instanceof MastraPlatformError && error.status === 404) return undefined;
      throw error;
    }
  }

  #confirmDisconnect(scope: Scope, connectionId: string) {
    if (this.#busy) return;
    const field = new TextField({
      placeholder: connectionId,
      onSubmit: value => {
        this.editor = undefined;
        if (value.trim() !== connectionId) {
          this.#say(`Not disconnected: you typed something other than ${clean(connectionId)}.`);
          return;
        }
        void this.#disconnect(scope, connectionId);
      },
    });
    this.editor = {
      label: `type ${clean(connectionId)} to disconnect`,
      field,
      action: 'disconnect',
      help:
        scope.kind === 'project'
          ? 'Removes this shared account for every agent and deployment in the project'
          : `Removes this account from ${scopeName(scope)}`,
    };
    this.changed();
  }

  async #disconnect(scope: Scope, connectionId: string) {
    await this.#once(`Disconnecting ${clean(connectionId)}…`, async () => {
      if (scope.kind === 'project') await this.project.connect.disconnect(connectionId);
      else await this.#ownedFor(scope).disconnect(connectionId);
      if (this.disposed) return;
      this.#say(`Disconnected ${clean(connectionId)} from ${scopeName(scope)}.`);
      this.refreshCurrent();
    });
  }
}
