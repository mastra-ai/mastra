// The two modules the app provides. A plain `require` stays as it is in the bundle; an `import`
// would go through interop helpers that copy the app's objects.
export const plugin = require('@opencode/plugin');
export const ui = require('@opencode/ui');
