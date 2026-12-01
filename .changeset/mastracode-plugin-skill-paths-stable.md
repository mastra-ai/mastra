---
'@mastra/code-sdk': patch
'mastracode': patch
---

Plugin skills are now listed by plugin name (`plugin:<plugin>/<skill>/SKILL.md`) in the skills catalog, and plugin skill folders are named by plugin in the filesystem instructions, instead of by their install path. A plugin installed per release (for example under `releases/<plugin>/<sha>/`) no longer changes the system prompt on every release, so Anthropic's prompt cache keeps its prefix across releases. Access is unchanged: the folders stay allowed, and the `skill` and `skill_read` tools resolve the listed location to the skill this session loaded. Activating a plugin skill now ends with a `Skill folder:` line naming its folder, so its scripts can still be run; that line lands in the conversation, not the system prompt.

The code agent no longer adds its own skills catalog when the processors you configure already provide one (a skills processor, or on-demand skill discovery), the same rule the Agent's default follows.
