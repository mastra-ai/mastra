import { useState } from 'react';
import type { ReactNode } from 'react';

import type { SettingsScope } from '../preferences/settings-scope';
import { SettingsSubsection } from '../preferences/settings-subsection';

import { catalogGroups, grantSummary } from '../tools/tool-catalog';
import type { CatalogGrantBoard, ToolCatalogState } from '../tools/tool-catalog';
import { ToolCatalogPicker } from '../tools/tool-catalog-picker';

import { useFactorySettingsSlice } from './factory-settings-host';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { ClampedText } from '@/ds/components/ClampedText';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Metadata } from '@/ds/components/Metadata';
import { Notice } from '@/ds/components/Notice';
import { Switch } from '@/ds/components/Switch';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import {
  SettingsContainer,
  SettingsEmptyRow,
  SettingsItem,
  SettingsItemIcon,
  SettingsListHeader,
  SettingsRow,
  SettingsSkeleton,
} from '@/ds/new/settings';

export interface SettingsToolConnection {
  id: string;
  integrationId: string;
  providerName: string;
  logoUrl: string | null;
  accountLabel: string | null;
  status: string;
}

export interface SettingsToolInfo {
  name: string;
  description: string | null;
  requiresApproval: boolean;
  /** The host leaves this tool out of sessions: its name says it deletes or archives. */
  excluded?: 'destructive';
}

interface SettingsToolGroups {
  byIntegration: Map<string, SettingsToolInfo[]>;
  other: SettingsToolInfo[];
}

/** Connect names each tool `<integrationId>_<tool>`, so a tool belongs to the connection its name starts with. */
function groupConnectTools(tools: SettingsToolInfo[], integrationIds: string[]): SettingsToolGroups {
  // Longest id first, so an id that starts another id can't take its tools.
  const ids = [...new Set(integrationIds)].sort((a, b) => b.length - a.length);
  const byIntegration = new Map<string, SettingsToolInfo[]>();
  const other: SettingsToolInfo[] = [];
  for (const tool of tools) {
    const id = ids.find(candidate => tool.name.startsWith(`${candidate}_`));
    if (!id) {
      other.push(tool);
      continue;
    }
    const group = byIntegration.get(id) ?? [];
    group.push(tool);
    byIntegration.set(id, group);
  }
  return { byIntegration, other };
}

export type SettingsToolConnections =
  | { status: 'pending' }
  | { status: 'off'; message: ReactNode }
  | { status: 'error'; onRetry: () => void }
  | { status: 'success'; connections: SettingsToolConnection[] };

export interface SettingsToolList {
  status: 'pending' | 'error' | 'success';
  tools?: SettingsToolInfo[];
  /** Heading for tools from no listed connection. */
  otherLabel: string;
  errorMessage?: string;
  onRetry: () => void;
}

/** Which connections sessions get, when the host lets the user choose them. */
export interface SettingsToolSelection {
  enabledIds: string[];
  onToggle: (connectionId: string, enabled: boolean) => void;
  disabled?: boolean;
  /** Why the last save failed, such as a viewer without permission. */
  errorMessage?: string;
}

/** What the Tools section shows: the project's connections and the tools sessions get from them. */
export interface FactorySettingsTools {
  title: string;
  description: string;
  /** Shown above the list, such as a note that code sets the session tools. */
  notice?: ReactNode;
  connections: SettingsToolConnections;
  toolList: SettingsToolList;
  /** Where connections are managed. */
  manageHref: string;
  /** Label for the manage button. Defaults to "Manage in Platform". */
  manageLabel?: string;
  /** Who the tools apply to. Defaults to the whole deployment. */
  scope?: SettingsScope;
  /** Lets the user turn each connection on or off; without it every listed connection is in use. */
  selection?: SettingsToolSelection;
  /** Every tool sessions get, with the boards whose phases grant them. */
  catalog?: SettingsToolCatalog;
}

/** The session tool catalog, and the boards whose phases may grant its tools. */
export interface SettingsToolCatalog {
  state: ToolCatalogState;
  /** The project's boards; undefined until they load. */
  boards: readonly CatalogGrantBoard[] | undefined;
}

const SECTION_LABEL = 'Mastra Connect';

export function ToolsSection() {
  const tools = useFactorySettingsSlice('tools');
  const { connections } = tools;
  return (
    <>
      {tools.catalog && (
        <SettingsSubsection
          scope={tools.scope ?? 'deployment'}
          title="Session tools"
          description="Every tool Factory gives sessions, and the board phases that grant it. A tool no phase grants is open to every phase."
        >
          <CatalogList
            catalog={tools.catalog}
            connections={connections.status === 'success' ? connections.connections : undefined}
          />
        </SettingsSubsection>
      )}
      <ConnectSubsection tools={tools} />
    </>
  );
}

function ConnectSubsection({ tools }: { tools: FactorySettingsTools }) {
  const { connections } = tools;
  return (
    <SettingsSubsection scope={tools.scope ?? 'deployment'} title={tools.title} description={tools.description}>
      {tools.notice && (
        <Notice variant="info">
          <Notice.Message>{tools.notice}</Notice.Message>
        </Notice>
      )}
      {connections.status === 'pending' ? (
        <SettingsContainer>
          <SettingsSkeleton variant="item" label="Loading Mastra Connect tools" />
        </SettingsContainer>
      ) : connections.status === 'off' ? (
        <Notice variant="info">
          <Notice.Message>{connections.message}</Notice.Message>
        </Notice>
      ) : connections.status === 'error' ? (
        <SettingsContainer>
          <RetryRow
            label={SECTION_LABEL}
            errorMsg="Couldn't load Mastra Connect tools."
            onRetry={connections.onRetry}
          />
        </SettingsContainer>
      ) : connections.connections.length === 0 ? (
        <SettingsContainer>
          <SettingsEmptyRow action={<ManageLink href={tools.manageHref} label={tools.manageLabel} />}>
            No connections
          </SettingsEmptyRow>
        </SettingsContainer>
      ) : (
        <ConnectionList
          connections={connections.connections}
          toolList={tools.toolList}
          manageHref={tools.manageHref}
          manageLabel={tools.manageLabel}
          selection={tools.selection}
        />
      )}
    </SettingsSubsection>
  );
}

function ConnectionList({
  connections,
  toolList,
  manageHref,
  manageLabel,
  selection,
}: {
  connections: SettingsToolConnection[];
  toolList: SettingsToolList;
  manageHref: string;
  manageLabel?: string;
  selection?: SettingsToolSelection;
}) {
  const groups = toolList.tools
    ? groupConnectTools(
        toolList.tools,
        connections.map(connection => connection.integrationId),
      )
    : undefined;
  const status = toolList.status;

  return (
    <SettingsContainer>
      <SettingsListHeader action={<ManageLink href={manageHref} label={manageLabel} />}>
        {connections.length === 1 ? '1 connection' : `${connections.length} connections`}
      </SettingsListHeader>
      {connections.map(connection => (
        <ToolsDisclosure
          key={connection.id}
          name={connection.providerName}
          media={<ProviderLogo connection={connection} />}
          description={<ConnectionDescription connection={connection} />}
          tools={groups?.byIntegration.get(connection.integrationId) ?? []}
          status={status}
          toggle={
            selection && (
              <Switch
                aria-label={`Select ${switchName(connection, connections)}`}
                checked={selection.enabledIds.includes(connection.id)}
                disabled={selection.disabled}
                onCheckedChange={enabled => selection.onToggle(connection.id, enabled)}
              />
            )
          }
        />
      ))}
      {selection?.errorMessage && <SettingsRow label="Tools" errorMsg={selection.errorMessage} />}
      {groups && groups.other.length > 0 && (
        <ToolsDisclosure
          name={toolList.otherLabel}
          media={
            <SettingsItemIcon>
              <IconCodeBrackets />
            </SettingsItemIcon>
          }
          description="Not from a connection listed here"
          tools={groups.other}
          status={status}
        />
      )}
      {status === 'error' && (
        <RetryRow
          label="Tools"
          errorMsg={toolList.errorMessage ?? "Couldn't list the tools."}
          onRetry={toolList.onRetry}
        />
      )}
    </SettingsContainer>
  );
}

function CatalogList({
  catalog,
  connections,
}: {
  catalog: SettingsToolCatalog;
  /** Unset while the connections load or can't be listed, so Connect tools then share one group. */
  connections: SettingsToolConnection[] | undefined;
}) {
  const { state, boards } = catalog;
  if (state.status === 'pending') {
    return (
      <SettingsContainer>
        <SettingsSkeleton variant="item" label="Loading session tools" />
      </SettingsContainer>
    );
  }
  if (state.status === 'error') {
    return (
      <SettingsContainer>
        <RetryRow label="Session tools" errorMsg="Couldn't load the session tools." onRetry={state.onRetry} />
      </SettingsContainer>
    );
  }
  const groups = catalogGroups(state.tools, {
    // Connect gives sessions only the tools of live connections.
    connections: connections
      ?.filter(connection => connection.status === 'active')
      .map(connection => ({ integrationId: connection.integrationId, name: connection.providerName })),
  });
  return (
    <SettingsContainer>
      {state.problem && <SettingsRow label="Tools" errorMsg={state.problem} />}
      {groups.length === 0 ? (
        <SettingsEmptyRow>No session tools</SettingsEmptyRow>
      ) : (
        <ToolCatalogPicker groups={groups} note={tool => (boards ? grantSummary(tool.id, boards) : undefined)} />
      )}
    </SettingsContainer>
  );
}

function RetryRow({ label, errorMsg, onRetry }: { label: string; errorMsg: string; onRetry: () => void }) {
  return (
    <SettingsRow label={label} errorMsg={errorMsg}>
      <Button size="sm" icon={<IconArrowRotateCounterClockwise />} onClick={onRetry}>
        Retry
      </Button>
    </SettingsRow>
  );
}

function ManageLink({ href, label = 'Manage in Platform' }: { href: string; label?: string }) {
  return (
    <Button size="sm" iconEnd={<IconSquareArrowTopRight />} render={<a href={href} target="_blank" rel="noreferrer" />}>
      {label}
    </Button>
  );
}

function toolCount(count: number): string {
  return count === 1 ? '1 tool' : `${count} tools`;
}

/** A connection (or the tools from no connection) with its tools behind a "N tools" toggle. */
function ToolsDisclosure({
  name,
  media,
  description,
  tools,
  status,
  toggle,
}: {
  name: string;
  media: ReactNode;
  description: ReactNode;
  tools: SettingsToolInfo[];
  status: 'pending' | 'error' | 'success';
  toggle?: ReactNode;
}) {
  const offered = tools.filter(tool => !tool.excluded).length;
  return (
    <Collapsible>
      <SettingsItem media={media} title={name} description={description}>
        {status === 'pending' ? (
          <Txt as="span" variant="meta" tone="muted">
            Loading tools…
          </Txt>
        ) : status === 'error' ? null : tools.length === 0 ? (
          <Txt as="span" variant="meta" tone="muted">
            No tools
          </Txt>
        ) : (
          <CollapsibleTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                iconEnd={<DisclosureChevron />}
                aria-label={`${name}: ${toolCount(offered)}`}
              >
                {toolCount(offered)}
              </Button>
            }
          />
        )}
        {toggle}
      </SettingsItem>
      <CollapsibleContent gap="list">
        <div className="flex gap-3">
          <span aria-hidden className="w-avatar-md shrink-0" />
          <ToolList tools={tools} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolList({ tools }: { tools: SettingsToolInfo[] }) {
  // The tools sessions get first, then the ones Factory leaves out.
  const ordered = [...tools.filter(tool => !tool.excluded), ...tools.filter(tool => tool.excluded)];
  return (
    <ul className="flex min-w-0 flex-1 flex-col gap-3">
      {ordered.map(tool => (
        <li key={tool.name} className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Txt as="span" font="mono" variant="meta" wrap="anywhere" className="min-w-0">
              {tool.name}
            </Txt>
            {tool.requiresApproval && (
              <Badge size="xs" variant="warning" emphasis="subtle">
                Needs approval
              </Badge>
            )}
            {tool.excluded && <Badge size="xs">Left out: deletes or archives</Badge>}
          </div>
          {tool.description && (
            <ClampedText variant="meta" tone="muted" lines={2}>
              {tool.description}
            </ClampedText>
          )}
        </li>
      ))}
    </ul>
  );
}

function statusLabel(status: string): string | undefined {
  if (status === 'active') return undefined;
  if (status === 'needs_reauth') return 'Needs reconnecting';
  return 'Unavailable';
}

function ConnectionDescription({ connection }: { connection: SettingsToolConnection }) {
  const status = statusLabel(connection.status);
  if (!status) return connection.accountLabel ?? undefined;
  return (
    <Metadata>
      {connection.accountLabel && <Metadata.Item>{connection.accountLabel}</Metadata.Item>}
      <Metadata.Item tone="destructive">{status}</Metadata.Item>
    </Metadata>
  );
}

function ProviderLogo({ connection }: { connection: SettingsToolConnection }) {
  const [failedSrc, setFailedSrc] = useState<string>();
  const { logoUrl, providerName } = connection;
  return (
    <SettingsItemIcon>
      {logoUrl && failedSrc !== logoUrl ? (
        <img src={logoUrl} alt="" className="size-4 shrink-0 object-contain" onError={() => setFailedSrc(logoUrl)} />
      ) : (
        <Txt as="span" variant="column">
          {providerName.charAt(0).toUpperCase()}
        </Txt>
      )}
    </SettingsItemIcon>
  );
}

type NamedConnection = { id: string; providerName: string; accountLabel: string | null };

/** A connection's switch name: provider and account, plus the connection id when that still repeats. */
function switchName(connection: NamedConnection, all: NamedConnection[]): string {
  const base = (c: NamedConnection) => (c.accountLabel ? `${c.providerName} (${c.accountLabel})` : c.providerName);
  const name = base(connection);
  return all.filter(other => base(other) === name).length > 1 ? `${name} – ${connection.id}` : name;
}
