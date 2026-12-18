import type { MastraProject, PlatformConnectLaunch, PlatformOwnedConnections } from '@mastra/platform';
import type { Env } from '../components/screen.js';
import { paint } from '../components/style.js';
import { TextField } from '../components/text-field.js';
import { describeError, safeText } from '../conversation.js';
import { formatTime, wrapLines } from '../format.js';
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

/** Splits a link into whole rows so it can be read and copied at any width. */
function linkLines(url: string, width: number): string[] {
  const size = Math.max(10, width);
  const lines: string[] = [];
  for (let at = 0; at < url.length; at += size) lines.push(url.slice(at, at + size));
  return lines;
}

/**
 * Connections in three scopes: the project's shared connections, the signed-in user's own accounts,
 * and each managed agent's own accounts. Reads never ask for credentials. Connecting, reconnecting and
 * disconnecting happen only on an explicit key, show the sign-in link as text for the user to open,
 * and never repeat a write on their own.
 */
export class Connections extends BrowseScreen {
  #busy = false;
  #notice = '';
  #owned = new Map<string, PlatformOwnedConnections>();

  constructor(
    env: Env,
    private readonly project: MastraProject,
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
    return this.#notice || 'Credentials are never read. Sign-in links are shown, never opened.';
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
          paint('Pick a provider; you get a link to open in your browser to sign in.', { color: this.env.theme.muted }),
          width,
        ),
      open: () => this.#providers(scope),
      openLabel: 'Enter choose provider',
    };
    const link: BrowseRow = {
      id: '+link',
      name: 'Link connection',
      status: 'idle',
      cells: ['+ Link connection'],
      details: [['Scope', scopeName(scope)]],
      more: width =>
        wrapLines(
          paint('Makes an existing organization connection usable in this project. You type its ID.', {
            color: this.env.theme.muted,
          }),
          width,
        ),
      open: () => this.#askLink(),
      openLabel: 'Enter link by ID',
    };
    const actions = scope.kind === 'project' ? [connect, link] : [connect];
    return {
      crumb: scopeName(scope),
      noun: 'accounts',
      empty: 'No accounts.',
      // Connecting, reconnecting or linking deeper in changes the accounts.
      rereadOnReturn: true,
      widths: [18, 7, 11],
      header: ['account', 'app', 'status'],
      load: async (_cursor, signal) => {
        const accounts = await this.#list(scope, signal);
        return {
          rows: [...accounts.map(account => this.#accountRow(scope, account)), ...actions],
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

  #providers(scope: Scope): Level {
    return {
      crumb: 'Connect account',
      noun: 'providers',
      empty: 'No providers can be connected here.',
      widths: [16, 8],
      header: ['app', 'sign-in'],
      load: async (_cursor, signal) => {
        const providers =
          scope.kind === 'project'
            ? (await this.project.connect.listIntegrations()).map(entry => ({
                id: entry.id,
                displayName: entry.displayName ?? null,
                authType: entry.authType ?? null,
              }))
            : await this.#ownedFor(scope).listProviders({ signal });
        return {
          rows: providers.map(provider => ({
            id: provider.id,
            name: clean(provider.displayName ?? provider.id),
            status: 'idle',
            cells: [clean(provider.displayName ?? provider.id), orDash(provider.authType)],
            details: [
              ['Provider', clean(provider.id)],
              ['Sign-in', orDash(provider.authType)],
              ['For', scopeName(scope)],
            ],
            open: () => void this.#connect(scope, provider.id),
            openLabel: 'Enter start connecting',
          })),
        };
      },
    };
  }

  /** Runs one write at a time; keys this section would handle do nothing until it finishes. */
  async #once(start: string, write: () => Promise<void>) {
    if (this.#busy) return;
    this.#busy = true;
    this.#say(start);
    try {
      await write();
    } catch (error) {
      if (!this.disposed) this.#say(`Failed: ${describeError(error)}`);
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

  #showLaunch(scope: Scope, launch: Launch) {
    this.#notice = '';
    this.push({
      crumb: `sign in · ${clean(launch.integrationId)}`,
      noun: 'lines',
      empty: '',
      // Reads only the connection's status; the session is never started again from here.
      load: async (_cursor, signal) => {
        const status = await this.#status(scope, launch.connectionId, signal);
        const { theme } = this.env;
        return {
          poll: status === 'pending',
          lines: width => [
            paint(`Connect ${clean(launch.integrationId)} for ${scopeName(scope)}`, { bold: true }),
            '',
            ...(launch.url
              ? [
                  paint('Open this link in your browser and sign in. Nothing is opened for you.', {
                    color: theme.muted,
                  }),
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
                      : 'The connection is not listed yet. Ctrl+R checks again once you have signed in.',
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
    return (await this.#ownedFor(scope).getStatus(connectionId, { signal })).status;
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

  #askLink() {
    if (this.#busy) return;
    const field = new TextField({
      placeholder: 'connection ID',
      onSubmit: value => {
        this.editor = undefined;
        const id = value.trim();
        if (!id) {
          this.#say('Not linked: no connection ID was typed.');
          return;
        }
        void this.#once(`Linking ${clean(id)} to the project…`, async () => {
          await this.project.connect.linkConnection(id);
          if (this.disposed) return;
          this.#say(`Linked ${clean(id)}; it is now a project connection.`);
          this.refreshCurrent();
        });
      },
    });
    this.editor = {
      label: 'organization connection ID to link',
      field,
      action: 'link',
      help: 'Every agent and deployment in the project can then attach it',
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
