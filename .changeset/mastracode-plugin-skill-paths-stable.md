---
'@mastra/code-sdk': patch
'mastracode': patch
---

Plugin skills are now listed by plugin name (`plugin:<plugin>/<skill>/SKILL.md`) in the skills catalog, and plugin skill folders are named by plugin in the filesystem instructions, instead of by their install path. A plugin installed per release (for example under `releases/<plugin>/<sha>/`) no longer changes the system prompt on every release, so Anthropic's prompt cache keeps its prefix across releases. Access is unchanged: the folders stay allowed, and the `skill` and `skill_read` tools resolve the listed location to the skill this session loaded.
