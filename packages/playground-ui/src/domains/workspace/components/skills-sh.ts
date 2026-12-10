import { parseSkillSource } from '@mastra/react/hooks/workspace';
import type { SkillsShSkill } from '@mastra/react/hooks/workspace';

/** A query this long or longer searches skills.sh; a shorter one shows the popular skills. */
export const SKILLS_SH_MIN_QUERY_LENGTH = 2;

export const searchesSkillsSh = (query: string) => query.trim().length >= SKILLS_SH_MIN_QUERY_LENGTH;

/** The GitHub repository a skill comes from, if its source names one. */
export const skillRepository = (skill: SkillsShSkill) => parseSkillSource(skill.topSource, skill.name) ?? undefined;

/** Tells listed skills apart: a repository holds one skill of a given name. */
export const skillKey = (skill: SkillsShSkill) => `${skill.topSource}/${skill.name}`;

/** The `owner/repo/skillName` id an installed skill carries when it came from skills.sh. */
export const installedSkillId = (skill: SkillsShSkill) => {
  const repository = skillRepository(skill);
  return repository ? `${repository.owner}/${repository.repo}/${skill.name}` : undefined;
};

/** The skill's page on skills.sh, if its source names a repository. */
export const skillsShUrl = (skill: SkillsShSkill) => {
  const repository = skillRepository(skill);
  return repository ? `https://skills.sh/${repository.owner}/${repository.repo}/${skill.name}` : undefined;
};
