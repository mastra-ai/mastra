import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const skillsDir = join(__dirname, '..', '..', 'factory-skills');
const readSkill = (skill: string) => readFileSync(join(skillsDir, skill, 'SKILL.md'), 'utf8');

// A chat thread following a card only hears what the card's session reports to it; the run-end
// backstop says "finished." with no link, so the skills that open change requests must report the URL.
describe.each(['factory-build', 'factory-self-review'])('%s change request hand-off', skill => {
  const content = readSkill(skill);

  it("reports the change request's full URL to whoever follows the card", () => {
    expect(content).toContain("change request's full URL");
    expect(content).toContain('to whoever follows the card with `factory_message_origin` (status `done`)');
  });
});
