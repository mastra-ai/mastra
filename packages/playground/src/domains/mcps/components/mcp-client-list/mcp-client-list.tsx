import type { StoredMCPServerConfig } from '@mastra/client-js';
import { Button } from '@mastra/playground-ui/components/Button';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerInteractive,
  DrawerTitle,
} from '@mastra/playground-ui/components/Drawer';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Entity, EntityContent, EntityDescription, EntityName } from '@mastra/playground-ui/components/Entity';
import { Section, SubSectionRoot } from '@mastra/playground-ui/components/Section';
import { IconCrossMedium } from '@mastra/playground-ui/icons/central/IconCrossMedium';
import { IconMacbook } from '@mastra/playground-ui/icons/central/IconMacbook';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { McpServerIcon } from '@mastra/playground-ui/icons/McpServerIcon';

import { cn } from '@mastra/playground-ui/utils/cn';
import { hueFillClass, hueForName } from '@mastra/playground-ui/utils/colors';
import { useMemo, useState } from 'react';
import { useWatch } from 'react-hook-form';
import { MCPClientCreateContent } from '../mcp-client-create';
import type { MCPClientFormValues } from '../mcp-client-create';
import { useAgentEditFormContext } from '@/domains/agents/context/agent-edit-form-context';
import { SubSectionHeader } from '@/domains/cms/components/section/section-header';

function mcpClientToFormValues(mcpClient: {
  name: string;
  description?: string;
  servers: Record<string, StoredMCPServerConfig>;
}): MCPClientFormValues {
  const entries = Object.entries(mcpClient.servers ?? {});
  const [serverName, config] = entries[0] ?? ['default', { type: 'http' as const }];

  const serverType = (config as { type?: string }).type === 'stdio' ? ('stdio' as const) : ('http' as const);

  const httpConfig = config as { url?: string; timeout?: number };
  const stdioConfig = config as { command?: string; args?: string[]; env?: Record<string, string> };

  return {
    name: mcpClient.name,
    description: mcpClient.description ?? '',
    serverName,
    serverType,
    url: httpConfig.url ?? '',
    timeout: httpConfig.timeout ?? 30000,
    command: stdioConfig.command ?? '',
    args: Array.isArray(stdioConfig.args) ? stdioConfig.args.join('\n') : '',
    env: stdioConfig.env ? Object.entries(stdioConfig.env).map(([key, value]) => ({ key, value })) : [],
  };
}

export function MCPClientList() {
  const { form, readOnly } = useAgentEditFormContext();
  const mcpClients = useWatch({ control: form.control, name: 'mcpClients' }) ?? [];
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [viewIndex, setViewIndex] = useState<number | null>(null);

  const viewingClient = viewIndex !== null ? mcpClients[viewIndex] : null;
  const isViewingPersisted = Boolean(viewingClient?.id);
  const viewFormValues = useMemo(() => (viewingClient ? mcpClientToFormValues(viewingClient) : null), [viewingClient]);

  const handleAdd = (config: {
    name: string;
    description?: string;
    servers: Record<string, StoredMCPServerConfig>;
    selectedTools: Record<string, { description?: string }>;
  }) => {
    const current = form.getValues('mcpClients') ?? [];
    form.setValue('mcpClients', [...current, config], { shouldDirty: true });

    if (Object.keys(config.selectedTools).length > 0) {
      const currentTools = form.getValues('tools') ?? {};
      const next = { ...currentTools };
      for (const [name, toolConfig] of Object.entries(config.selectedTools)) {
        next[name] = { description: toolConfig.description };
      }
      form.setValue('tools', next, { shouldDirty: true });
    }

    setIsCreateOpen(false);
  };

  const handleUpdate = (config: {
    name: string;
    description?: string;
    servers: Record<string, StoredMCPServerConfig>;
    selectedTools: Record<string, { description?: string }>;
  }) => {
    if (viewIndex === null) return;
    const current = form.getValues('mcpClients') ?? [];
    const oldClient = current[viewIndex];

    const currentTools = form.getValues('tools') ?? {};
    const next = { ...currentTools };

    // Remove old MCP tools
    for (const name of Object.keys(oldClient?.selectedTools ?? {})) {
      delete next[name];
    }
    // Add new MCP tools
    for (const [name, toolConfig] of Object.entries(config.selectedTools)) {
      next[name] = { description: toolConfig.description };
    }
    form.setValue('tools', next, { shouldDirty: true });

    const updated = [...current];
    updated[viewIndex] = { ...updated[viewIndex], ...config };
    form.setValue('mcpClients', updated, { shouldDirty: true });
    setViewIndex(null);
  };

  const handleRemove = (index: number) => {
    const current = form.getValues('mcpClients') ?? [];
    const removed = current[index];

    if (removed?.selectedTools) {
      const currentTools = form.getValues('tools') ?? {};
      const next = { ...currentTools };
      for (const name of Object.keys(removed.selectedTools)) {
        delete next[name];
      }
      form.setValue('tools', next, { shouldDirty: true });
    }

    // Track persisted clients for deletion on save
    if (removed?.id) {
      const toDelete = form.getValues('mcpClientsToDelete') ?? [];
      form.setValue('mcpClientsToDelete', [...toDelete, removed.id], { shouldDirty: true });
    }

    form.setValue(
      'mcpClients',
      current.filter((_, i) => i !== index),
      { shouldDirty: true },
    );
  };

  return (
    <>
      <SubSectionRoot>
        <Section.Header>
          <SubSectionHeader title="MCP Clients" icon={<IconMacbook />} />

          {!readOnly && (
            <Button variant="ghost" size="sm" onClick={() => setIsCreateOpen(true)} icon={<IconPlusMedium />}>
              Add MCP client
            </Button>
          )}
        </Section.Header>

        {mcpClients.length === 0 && (
          <EmptyState
            framed
            titleSlot="No MCP clients configured yet."
            descriptionSlot="Add one to get started."
            actionSlot={
              <Button size="sm" onClick={() => setIsCreateOpen(true)} icon={<IconPlusMedium />}>
                Add MCP client
              </Button>
            }
          />
        )}

        {mcpClients.length > 0 && (
          <div className="flex flex-col gap-1">
            {mcpClients.map((mcpClient, index) => {
              const serverCount = Object.keys(mcpClient.servers ?? {}).length;

              return (
                <Entity
                  key={mcpClient.id ?? `pending-${index}`}
                  surface="nested"
                  align="center"
                  onClick={() => setViewIndex(index)}
                >
                  <div
                    className={cn(
                      'flex size-11 shrink-0 items-center justify-center rounded-lg uppercase shadow-inset',
                      hueFillClass(hueForName(mcpClient.name)),
                    )}
                  >
                    <Icon>
                      <McpServerIcon />
                    </Icon>
                  </div>

                  <EntityContent>
                    <EntityName>{mcpClient.name}</EntityName>
                    <EntityDescription>
                      {mcpClient.description || `${serverCount} server${serverCount !== 1 ? 's' : ''} configured`}
                    </EntityDescription>
                  </EntityContent>

                  {!readOnly && (
                    <Button
                      size="sm"
                      onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                        e.stopPropagation();
                        handleRemove(index);
                      }}
                      icon={<IconCrossMedium />}
                    >
                      Remove
                    </Button>
                  )}
                </Entity>
              );
            })}
          </div>
        )}
      </SubSectionRoot>

      <Drawer
        side="right"
        variant="floating"
        overlay="visible"
        size="xl"
        open={isCreateOpen}
        onOpenChange={open => {
          if (!open) setIsCreateOpen(false);
        }}
      >
        <DrawerContent>
          <DrawerHeader divided>
            <DrawerTitle>Create a new MCP Client</DrawerTitle>
            <DrawerDescription>Configure an MCP client with server connection details.</DrawerDescription>
          </DrawerHeader>
          <DrawerInteractive className="min-h-0 flex-1">
            <MCPClientCreateContent onAdd={handleAdd} />
          </DrawerInteractive>
        </DrawerContent>
      </Drawer>

      <Drawer
        side="right"
        variant="floating"
        overlay="visible"
        size="xl"
        open={viewIndex !== null}
        onOpenChange={open => {
          if (!open) setViewIndex(null);
        }}
      >
        <DrawerContent>
          <DrawerHeader divided>
            <DrawerTitle>{viewingClient?.name ?? 'MCP Client'}</DrawerTitle>
            <DrawerDescription>
              {isViewingPersisted ? 'View MCP client configuration.' : 'Edit MCP client configuration.'}
            </DrawerDescription>
          </DrawerHeader>
          <DrawerInteractive className="min-h-0 flex-1">
            {viewFormValues && (
              <MCPClientCreateContent
                readOnly={isViewingPersisted}
                initialValues={viewFormValues}
                initialSelectedTools={viewingClient?.selectedTools}
                onAdd={readOnly ? undefined : handleUpdate}
                submitLabel={isViewingPersisted ? 'Update tool selection' : 'Update MCP Client'}
              />
            )}
          </DrawerInteractive>
        </DrawerContent>
      </Drawer>
    </>
  );
}
