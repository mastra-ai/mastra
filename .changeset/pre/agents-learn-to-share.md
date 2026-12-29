---
'@mastra/mssql': patch
---

Fixed the SQL Server store losing an agent's `visibility` when the agents table was created by an older version, and `list({ visibility })` returning every agent.

On the next start, the store adds two nullable columns, `visibility` and `favoriteCount`, to an existing `mastra_agents` table that lacks them. Stored agents are kept and stay without a visibility. Servers that start at the same time can do this safely.

If your database user cannot alter tables, have an admin run this before you upgrade. Replace `dbo` with your `schemaName` if you set one:

```sql
ALTER TABLE [dbo].[mastra_agents] ADD [visibility] NVARCHAR(400) NULL, [favoriteCount] INT NULL;
```
