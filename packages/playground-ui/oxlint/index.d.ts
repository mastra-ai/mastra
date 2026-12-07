declare const plugin: {
  meta: { name: string };
  rules: Record<string, { meta: object; create: (context: unknown) => object }>;
};
export declare const recommended: Record<string, 'error'>;
export declare const copyRules: Record<string, 'error'>;
export declare const pageRules: Record<string, 'error'>;
export declare const spacingRules: Record<string, 'error'>;
export declare const spacingScale: readonly ['0', 'px', '0.5', '1', '1.5', '2', '3', '4', '6', '8', '12', '16'];
export declare const copyRuleExclusions: {
  files: string[];
  rules: Record<string, 'off'>;
};
export default plugin;
