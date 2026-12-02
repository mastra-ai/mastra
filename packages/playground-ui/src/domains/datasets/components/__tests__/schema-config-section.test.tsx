// @vitest-environment jsdom
import type { GetWorkflowResponse } from '@mastra/client-js';
import { useWorkflows } from '@mastra/react/hooks/workflows';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SchemaConfigSection, SchemaConfigSectionSkeleton } from '../schema-config/schema-config-section';
import type { DatasetSchemas, SchemaConfigSectionProps } from '../schema-config/schema-config-section';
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
      onChange={next => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

/** The section as a host renders it: the host lists the workflows and loads a workflow's schema on demand. */
function StudioSchemaSection({ onChange }: { onChange: (schemas: DatasetSchemas) => void }) {
  const { data: workflows, isLoading } = useWorkflows();
  if (isLoading || !workflows) return <SchemaConfigSectionSkeleton />;
  return (
    <Section
      workflows={workflows}
      onLoadWorkflowSchema={async workflowId => {
        const response = await fetch(`${TEST_BASE_URL}/api/workflows/${workflowId}/schema`);
        return response.json();
      }}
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
        http.get(`${TEST_BASE_URL}/api/workflows/weather/schema`, () => HttpResponse.json(workflowSchema)),
      );
      const onChange = vi.fn<(schemas: DatasetSchemas) => void>();
      renderWithProviders(<StudioSchemaSection onChange={onChange} />);

      await screen.findByRole('combobox', { name: 'Import from' });
      await pickSource('Workflow');
      await pick('Workflow', 'Weather');

      await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining(workflowSchema)));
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
