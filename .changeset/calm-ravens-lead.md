---
'@mastra/workstation': patch
---

Mastra Code in the Workstation now acts as the operator of your project's managed agents. Each thread is told how to delegate well: hand a task that fits an agent's role to that agent, write it to stand on its own, follow up in the same thread instead of delegating again, and check with you before work that acts on the outside world. Each thread also starts with a snapshot of the team, every managed agent with its description, model, tools and skills, which stays the same for the thread's whole life, across restarts too. Mastra Code's threads are now kept per project, so each project's threads and memory are its own instead of being shared with every project opened in the same directory. A thread you resume from another project gets the open project's team, and is told where it started.
