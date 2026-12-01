---
'@mastra/factory': minor
'@mastra/client-js': patch
'@mastra/react': patch
'@mastra/playground-ui': patch
---

Skills created in the Factory UI can now bundle files next to their `SKILL.md`. Add references, scripts, or templates on the skill's page under `references/`, `scripts/`, or `assets/`, and agents read them with the skill like the files of a skill folder.

`factory.saveSkill(name, content, files)` in `@mastra/client-js` and `useFactorySkillEditMutation` in `@mastra/react` accept the files map, and the shared skill editor in `@mastra/playground-ui` takes host-owned fields as children with `dirty` and `problem` props.

```ts
await factory.saveSkill('release-notes', skillMarkdown, {
  'references/style.md': 'Use short sentences.',
  'scripts/tag.sh': 'git tag "v$1"',
});
```

Leave out `files` to keep the skill's current files, or pass `{}` to remove them.
