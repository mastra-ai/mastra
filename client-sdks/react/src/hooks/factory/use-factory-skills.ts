import type { FactorySkillInfo, FactorySkillsResponse } from '@mastra/client-js';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';

/** The skills catalog with the project's edits, and whether the caller may edit them. */
export function useFactorySkillsQuery(factoryProjectId: string | undefined) {
  const factory = useFactory(factoryProjectId);
  return useQuery<FactorySkillsResponse>({
    queryKey: factoryKeys.skills(factoryProjectId),
    queryFn: factory ? ({ signal }) => factory.skills({ signal }) : skipToken,
  });
}

function upsertSkill(skills: FactorySkillInfo[], skill: FactorySkillInfo): FactorySkillInfo[] {
  return skills.some(other => other.name === skill.name)
    ? skills.map(other => (other.name === skill.name ? skill : other))
    : [...skills, skill];
}

// A deleted skill stays cached until the refetch: dropping it first flashes its still-open page as not found.
function useApplySkillWrite(factoryProjectId: string) {
  const queryClient = useQueryClient();
  return (skill: FactorySkillInfo | undefined) => {
    if (skill) {
      queryClient.setQueryData<FactorySkillsResponse>(
        factoryKeys.skills(factoryProjectId),
        (catalog: FactorySkillsResponse | undefined) =>
          catalog && { ...catalog, skills: upsertSkill(catalog.skills, skill) },
      );
    }
    void queryClient.invalidateQueries({ queryKey: factoryKeys.skills(factoryProjectId) });
    void queryClient.invalidateQueries({ queryKey: factoryKeys.boardCatalog(factoryProjectId) });
  };
}

/**
 * Save (`content`) or revert (`content: null`) a project's edit of one skill. For a skill the project created,
 * saving updates it, `files` replaces its other files, and `content: null` deletes it.
 */
export function useFactorySkillEditMutation(factoryProjectId: string) {
  const factory = useFactory(factoryProjectId);
  const applyWrite = useApplySkillWrite(factoryProjectId);
  return useMutation({
    mutationFn: ({ name, content, files }: { name: string; content: string | null; files?: Record<string, string> }) =>
      content === null ? factory.revertSkill(name) : factory.saveSkill(name, content, files),
    onSuccess: applyWrite,
  });
}

/** Creates a skill for one Factory project. */
export function useFactorySkillCreateMutation(factoryProjectId: string) {
  const factory = useFactory(factoryProjectId);
  const applyWrite = useApplySkillWrite(factoryProjectId);
  return useMutation({
    mutationFn: (body: { name: string; content: string }) => factory.createSkill(body),
    onSuccess: applyWrite,
  });
}
