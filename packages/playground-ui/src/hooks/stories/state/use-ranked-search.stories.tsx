import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { HookDemo } from '../../../../.storybook/fixtures/hooks/hook-demo';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { useRankedSearch } from '@/hooks/use-ranked-search';

const projects = [
  { name: 'Mothership', slug: 'acme/mothership' },
  { name: 'Billing', slug: 'acme/billing' },
  { name: 'Shipyard', slug: 'acme/shipyard' },
  { name: 'Relationship CRM', slug: 'acme/crm' },
];

function RankedSearchDemo() {
  const [query, setQuery] = useState('ship');
  const results = useRankedSearch(
    projects,
    query,
    project => project.name,
    project => [project.slug],
  );
  return (
    <HookDemo>
      <Field>
        <FieldLabel>Search projects</FieldLabel>
        <Input value={query} onChange={event => setQuery(event.target.value)} />
      </Field>
      <ol className="flex flex-col gap-1">
        {results.map(project => (
          <li key={project.slug}>
            <Txt>
              {project.name}{' '}
              <Txt as="span" tone="muted">
                {project.slug}
              </Txt>
            </Txt>
          </li>
        ))}
      </ol>
    </HookDemo>
  );
}

const meta = {
  title: 'Hooks/useRankedSearch',
  component: RankedSearchDemo,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'Lists the items that answer a search, best match first: `ship` lists Shipyard before Mothership. Import from `@mastra/playground-ui/hooks/use-ranked-search`; for a list the user sorts, use `filterBySearch` from `@mastra/playground-ui/lib/search`.',
      },
    },
  },
} satisfies Meta<typeof RankedSearchDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
