import { Ajv } from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { AssertSupported, Compile } from './validation-runtime.types';

/**
 * Default JSON Schema validation runtime: Ajv, which compiles each schema into a function.
 *
 * Cloudflare Workers forbid that code generation, so bundlers that resolve the `workerd` export
 * condition (Wrangler, the Cloudflare deployer) load `validation-runtime.workerd.ts` instead.
 */
export const assertSupported: AssertSupported = () => {};

export const compile: Compile = (schema, ajvOptions) => {
  const is2020 = typeof schema.$schema === 'string' && schema.$schema.includes('2020-12');
  const AjvClass = is2020 ? Ajv2020 : Ajv;
  const ajv: Ajv = new AjvClass({
    allErrors: true,
    strict: false,
    ...ajvOptions,
  });

  // Ajv ignores `format` (email, uri, date-time, ...) unless the formats are registered,
  // so an invalid value passes validation and Ajv warns about the unknown format.
  addFormats(ajv);

  // addFormats overwrites same-named formats, so reapply the caller's definitions on top.
  for (const [name, format] of Object.entries(ajvOptions?.formats ?? {})) {
    if (format !== undefined) ajv.addFormat(name, format);
  }

  return { validate: ajv.compile(schema), getAjv: () => ajv };
};
