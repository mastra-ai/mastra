---
'@mastra/core': patch
---

Fixed Knowledge importer runs failing after the importer added an optional property to a type it already declares in `propertySchemas`. The next run now saves the new definition, with or without a `revision`. Saved items and pages are checked when they are next written, so one record that doesn't fit no longer stops the run.

An older version of the importer can still run afterwards. Optional properties it leaves out stay in the saved schema. A type saved as `sensitive` also stays sensitive. Other changes to an existing type under the same `revision`, such as a new required property, still make the run fail before it imports anything.

Update every process that runs the importer to this version before you add a property. Older versions of `@mastra/core` refuse the saved schema.
