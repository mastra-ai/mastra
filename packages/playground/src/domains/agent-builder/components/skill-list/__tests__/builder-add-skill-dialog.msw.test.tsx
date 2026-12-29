import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuilderAddSkillDialog } from '../builder-add-skill-dialog';
import { popularSkills, skillFileWithFrontmatter } from './fixtures/builder-registry';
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
  describe('when the picked skill keeps its frontmatter', () => {
    beforeEach(() => {
      server.use(
        http.get(`${REGISTRY_URL}/popular`, () => HttpResponse.json(popularSkills)),
        http.get(`${REGISTRY_URL}/preview`, () => HttpResponse.json(skillFileWithFrontmatter)),
      );
    });

    it('sets the fields apart from the instructions, never as a heading', async () => {
      renderDialog();

      fireEvent.click(await screen.findByRole('button', { name: /code-review/ }));
      const frontmatter = await screen.findByTestId('workspace-frontmatter');

      expect(frontmatter.textContent).toContain('description: Review a pull request before it merges.');
      expect(within(screen.getByRole('dialog')).queryByRole('heading', { name: /description:/ })).toBeNull();
    });
  });
});
