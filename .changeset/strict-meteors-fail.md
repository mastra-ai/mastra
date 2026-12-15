---
'mastra': minor
---

Added `mastra workstation` to open Mastra Workstation, a full-screen terminal workspace for Mastra Platform projects, using saved CLI credentials or a signed user-session token. Run `mastra auth login`, then `mastra workstation`. When the Workstation creates a Gateway key for itself, the CLI keeps one key per project under `~/.mastra` so later launches reuse it, and when you switch organizations inside the Workstation, the saved login remembers the choice for the next launch.
