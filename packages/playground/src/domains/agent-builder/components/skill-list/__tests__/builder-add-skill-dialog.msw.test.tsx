import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuilderAddSkillDialog } from '../builder-add-skill-dialog';
import { popularSkills, wrappedInstructions } from './fixtures/builder-registry';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const REGISTRY_URL = `${BASE_URL}/api/editor/builder/registries/skills-sh`;

const renderDialog = () =>
  render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <BuilderAddSkillDialog open onOpenChange={vi.fn()} registryId="skills-sh" registryLabel="skills.sh" />
        </TooltipProvider>
      </QueryClientProvider>
    </MastraReactProvider>,
  );

afterEach(() => cleanup());

describe('BuilderAddSkillDialog', () => {
  describe('when the picked skill is wrapped at a column width', () => {
    beforeEach(() => {
      server.use(
        http.get(`${REGISTRY_URL}/popular`, () => HttpResponse.json(popularSkills)),
        http.get(`${REGISTRY_URL}/preview`, () => HttpResponse.json(wrappedInstructions)),
      );
    });

    it('reads a wrapped paragraph as one line', async () => {
      renderDialog();

      fireEvent.click(await screen.findByRole('button', { name: /code-review/ }));
      const paragraph = await screen.findByText(/Read the whole diff before/);

      expect(paragraph.textContent).toMatch(/before\s+writing a comment\./);
      expect(paragraph.querySelector('br')).toBeNull();
    });
  });
});
