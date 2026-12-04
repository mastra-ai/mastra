// @vitest-environment jsdom
import type { GetWorkflowResponse } from '@mastra/client-js';
import { useMastraClient } from '@mastra/react';
import { useWorkflows } from '@mastra/react/hooks/workflows';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SchemaConfigSection } from '../schema-config/schema-config-section';
import type { DatasetSchemas, SchemaConfigSectionProps, SourceSchemas } from '../schema-config/schema-config-section';
import { SchemaConfigSectionSkeleton } from '../schema-config/schema-config-section-trigger';
import { scorerSchemas } from '../schema-config/source-schemas';
import { workflow } from '@/domains/experiments/components/__tests__/fixtures/target-registries';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const workflowSchema = {
  inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
  outputSchema: { type: 'object', properties: { forecast: { type: 'string' } } },
};

const emptySchemas: DatasetSchemas = {
  inputSchema: { type: 'object', properties: {} },
  outputSchema: { type: 'object', properties: {} },
  requestContextSchema: null,
};

function Section({
  onChange,
  ...props
}: Omit<SchemaConfigSectionProps, 'value' | 'onChange'> & { onChange: (schemas: DatasetSchemas) => void }) {
  const [value, setValue] = useState(emptySchemas);
  return (
    <SchemaConfigSection
      {...props}
      defaultOpen
      value={value}
      onChange={update =>
        setValue(current => {
          const next = update(current);
          onChange(next);
          return next;
        })
      }
    />
  );
}

/** The section as a host renders it: the host lists the workflows and loads a workflow's schema on demand. */
function StudioSchemaSection({ onChange }: { onChange: (schemas: DatasetSchemas) => void }) {
  const client = useMastraClient();
  const { data: workflows, isPending } = useWorkflows();
  if (isPending) return <SchemaConfigSectionSkeleton />;
  if (!workflows) return null;
  return (
    <Section
      workflows={workflows}
      onLoadWorkflowSchema={workflowId => client.getWorkflow(workflowId).getSchema()}
      onChange={onChange}
    />
  );
}

const pick = async (select: string, name: string) => {
  fireEvent.click(screen.getByRole('combobox', { name: select }));
  const option = within(await screen.findByRole('listbox')).getByRole('option', { name });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: 'mouse' });
    fireEvent.click(option, { detail: 1 });
  });
};

const pickSource = (source: string) => pick('Import from', source);

const weather: Record<string, GetWorkflowResponse> = { weather: workflow('Weather') };

/** The weather workflow as the server describes it, its schemas serialized with superjson. */
const weatherDetails: GetWorkflowResponse = {
  ...workflow('Weather'),
  inputSchema: JSON.stringify({ json: workflowSchema.inputSchema }),
  outputSchema: JSON.stringify({ json: workflowSchema.outputSchema }),
};
const weatherAndBilling: Record<string, GetWorkflowResponse> = { ...weather, billing: workflow('Billing') };

const billingSchema = {
  inputSchema: { type: 'object', properties: { invoice: { type: 'string' } } },
  outputSchema: { type: 'object', properties: { total: { type: 'number' } } },
};

/** Loads each workflow's schema when the test says so, to settle the loads in any order. */
function deferredSchemaLoads() {
  const loads = new Map<string, PromiseWithResolvers<SourceSchemas>>();
  const load = (workflowId: string) => {
    const pending = loads.get(workflowId) ?? Promise.withResolvers<SourceSchemas>();
    loads.set(workflowId, pending);
    return pending;
  };
  return {
    onLoadWorkflowSchema: (workflowId: string) => load(workflowId).promise,
    resolve: (workflowId: string, schemas: SourceSchemas) => act(async () => load(workflowId).resolve(schemas)),
  };
}

describe('SchemaConfigSection', () => {
  describe('when the host has the workflows', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderWithProviders(<Section workflows={weather} onLoadWorkflowSchema={vi.fn()} onChange={vi.fn()} />);

      expect(screen.getByText('Input Schema')).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when the user imports the agent schemas', () => {
    it('fills the enabled empty schemas with them', async () => {
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(<Section workflows={weather} onLoadWorkflowSchema={vi.fn()} onChange={onChange} />);

      await pickSource('Agent');

      await waitFor(() => expect(onChange).toHaveBeenCalled());
      const [schemas] = onChange.mock.lastCall ?? [];
      expect(schemas?.inputSchema).toHaveProperty('anyOf');
      expect(schemas?.outputSchema).toHaveProperty('properties.text');
    });
  });

  describe('when the user imports a workflow schema', () => {
    it('asks the host for it and fills the enabled schemas', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json(weather)),
        http.get(`${TEST_BASE_URL}/api/workflows/weather`, () => HttpResponse.json(weatherDetails)),
      );
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(<StudioSchemaSection onChange={onChange} />);

      await screen.findByRole('combobox', { name: 'Import from' });
      await pickSource('Workflow');
      await pick('Workflow', 'Weather');

      await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining(workflowSchema)));
    });
  });

  describe('when the user picks another workflow while the first one loads', () => {
    it('imports only the workflow picked last', async () => {
      const loads = deferredSchemaLoads();
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(
        <Section workflows={weatherAndBilling} onLoadWorkflowSchema={loads.onLoadWorkflowSchema} onChange={onChange} />,
      );

      // After an earlier import, each workflow import overwrites the schemas.
      await pickSource('Agent');
      await pickSource('Workflow');
      await pick('Workflow', 'Weather');
      await pick('Workflow', 'Billing');
      await loads.resolve('billing', billingSchema);
      await loads.resolve('weather', workflowSchema);

      expect(onChange.mock.lastCall?.[0]).toEqual(expect.objectContaining(billingSchema));
      expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining(workflowSchema));
      expect(screen.queryByRole('status', { name: 'Loading schema' })).toBeNull();
    });

    it('keeps loading the last pick when the first one settles', async () => {
      const loads = deferredSchemaLoads();
      renderWithProviders(
        <Section workflows={weatherAndBilling} onLoadWorkflowSchema={loads.onLoadWorkflowSchema} onChange={vi.fn()} />,
      );

      await pickSource('Workflow');
      await pick('Workflow', 'Weather');
      await pick('Workflow', 'Billing');
      await loads.resolve('weather', workflowSchema);

      expect(screen.getByRole('status', { name: 'Loading schema' })).toBeTruthy();
    });
  });

  describe('when the user imports from another source while a workflow loads', () => {
    it('keeps the other source schemas', async () => {
      const loads = deferredSchemaLoads();
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(
        <Section workflows={weather} onLoadWorkflowSchema={loads.onLoadWorkflowSchema} onChange={onChange} />,
      );

      await pickSource('Agent');
      await pickSource('Workflow');
      await pick('Workflow', 'Weather');
      await pickSource('Scorer');
      await loads.resolve('weather', workflowSchema);

      expect(onChange.mock.lastCall?.[0]).toEqual(expect.objectContaining(scorerSchemas('agent')));
      expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining(workflowSchema));
    });
  });

  describe('when the user edits the schemas while a workflow loads', () => {
    it('keeps the edits beside the imported schemas', async () => {
      const loads = deferredSchemaLoads();
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(
        <Section workflows={weather} onLoadWorkflowSchema={loads.onLoadWorkflowSchema} onChange={onChange} />,
      );

      await pickSource('Workflow');
      await pick('Workflow', 'Weather');
      fireEvent.click(screen.getByRole('switch', { name: 'Request Context Schema' }));
      await loads.resolve('weather', workflowSchema);

      expect(onChange.mock.lastCall?.[0]).toEqual({
        ...workflowSchema,
        requestContextSchema: { type: 'object', properties: {} },
      });
    });

    it('keeps an edit to a schema the earlier import filled, and imports the untouched one', async () => {
      const loads = deferredSchemaLoads();
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(
        <Section workflows={weather} onLoadWorkflowSchema={loads.onLoadWorkflowSchema} onChange={onChange} />,
      );

      await pickSource('Agent');
      await pickSource('Workflow');
      await pick('Workflow', 'Weather');
      // Turning the input schema off and on again resets it to an empty one.
      fireEvent.click(screen.getByRole('switch', { name: 'Input Schema' }));
      fireEvent.click(screen.getByRole('switch', { name: 'Input Schema' }));
      await loads.resolve('weather', workflowSchema);

      expect(onChange.mock.lastCall?.[0]).toEqual({
        inputSchema: { type: 'object', properties: {} },
        outputSchema: workflowSchema.outputSchema,
        requestContextSchema: null,
      });
    });
  });

  describe('when the workflow schema fails to load', () => {
    it('says so and leaves the schemas as they were', async () => {
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(
        <Section
          workflows={weather}
          onLoadWorkflowSchema={() => Promise.reject(new Error('Workflow gone'))}
          onChange={onChange}
        />,
      );

      await pickSource('Workflow');
      await pick('Workflow', 'Weather');

      expect(await screen.findByText('Could not load the workflow schema.')).toBeTruthy();
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  describe('when the host is still loading the workflows', () => {
    it('shows the collapsed section, disabled', () => {
      renderWithProviders(<SchemaConfigSectionSkeleton />);

      expect(screen.getByRole<HTMLButtonElement>('button', { name: /Schema Configuration/ }).disabled).toBe(true);
    });
  });
});
