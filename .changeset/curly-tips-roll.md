---
'@mastra/core': patch
---

Fixed `ToolSearchProcessor` and `SkillSearchProcessor` so they honor `activeTools`. When a caller removes `search_tools`, `load_tool`, `search_skills`, or `load_skill` from the active tool list, the processor now withholds that meta-tool and stops referring to it in system instructions, tool descriptions, search results, and not-found messages. Previously both processors injected every meta-tool and told the model to call them even when `activeTools` had excluded them, so the model was directed at tools it could not use. Already-loaded tools and skills are always preserved.
