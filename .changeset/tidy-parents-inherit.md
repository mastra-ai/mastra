---
'@mastra/factory': minor
---

Factory projects can now inherit their environment from another project. A project that names a parent boots, builds and reads with the parent's repositories, sandbox settings, setup command, working directory and variables under its own: its own repositories replace the parent's whole set, its own settings and variables win by name, and it keeps its own setup command and working directory where it set them. Inheritance follows one hop; a parent that no longer exists, is the project itself, or belongs to another organization is refused, so a project can never boot against an environment it did not name.

The environment a project's page reads now reports those inherited values, so what it shows is what a session boots. Writes stay with the project: its own settings, links and variables are what change, and a link belonging to the parent cannot be edited through the child.
