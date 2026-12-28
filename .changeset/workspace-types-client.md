---
'@mastra/client-js': patch
---

Added the types of a Factory workspace's parts: `WorkspaceTreeEntry`, `WorkspaceChangesRepository`, `WorkspaceChangeStatus`, `WorkspacePatchOmission` and `WorkspaceUnavailableReason`. Tree listings now say where the workspace sits in its sandbox (`rootPath`) and which folders are repositories (`repository`).
