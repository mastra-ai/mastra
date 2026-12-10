declare const plugin: {
  meta: { name: string };
  rules: Record<string, { meta: object; create: (context: unknown) => object }>;
};
/** Every rule on, off in tests and partly in stories. Pass it to `extends` in an oxlint config. */
export declare const recommended: {
  jsPlugins: string[];
  rules: Record<string, 'error'>;
  overrides: { files: string[]; rules: Record<string, 'off'> }[];
};
export { spacingScale } from './spacing-scale.js';
export default plugin;
