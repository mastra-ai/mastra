---
'@mastra/factory': patch
---

Show who each session belongs to. The Factory now remembers the name and avatar of everyone who signs in, so session rows, the owner filter and audit events name their people even when the auth provider can't look them up (for example Platform auth without a credential that may list the organization's members, or people who left). Sessions people start in the sidebar now lead with their owner's avatar instead of a generic person icon.
