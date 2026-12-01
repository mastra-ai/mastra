---
'@mastra/factory': minor
---

Skill pages in Factory now show the files of every skill, not only skills the project created. Built-in skills and skills from the `factory-skills/` folder or `MastraFactory({ skills })` list their `references/`, `scripts/`, and `assets/` files, with files that can't be edited (binary files, or files outside those folders) shown by name and size.

Admins can edit those files too. Saving a file change gives the project its own copy of the skill's files, and the skill's page says that changes to the original's files won't show up until the skill is reverted. Files that can't be edited keep coming from the original.
