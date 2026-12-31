import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import mastraPlugin from './oxlint-plugin.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when a specifier names a module file', run);
  if (name === 'invalid') return describe('when a specifier names only a directory', run);
  return describe(name, run);
};
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });

const invalid = (code: string, output: string, specifier: string) => ({
  name: `reports ${code}`,
  code,
  output,
  errors: [{ message: new RegExp(`^Import '${specifier.replaceAll('.', '\\.')}' points at a directory`) }],
});

tester.run('no-directory-import', mastraPlugin.rules['no-directory-import'], {
  valid: [
    { name: 'allows ./index', code: "import { a } from './index';" },
    { name: 'allows ../index', code: "import { a } from '../index';" },
    { name: 'allows ../../index', code: "export * from '../../index';" },
    { name: 'allows a sibling file', code: "import { a } from './a';" },
    { name: 'allows a file starting with two dots', code: "import { a } from '..foo';" },
    { name: 'allows a hidden file', code: "import { a } from '.hidden';" },
    { name: 'allows a package', code: "import { useState } from 'react';" },
    { name: 'allows a local export', code: 'const a = 1; export { a };' },
    { name: 'allows a dynamic import of a file', code: "await import('./x');" },
    { name: 'allows a dynamic import of a variable', code: 'await import(name);' },
    { name: 'allows an inline type import of a file', code: "type T = import('../index').Mastra;" },
  ],
  invalid: [
    invalid("import { a } from '.';", "import { a } from './index';", '.'),
    invalid("import { a } from './';", "import { a } from './index';", './'),
    invalid("import { a } from '..';", "import { a } from '../index';", '..'),
    invalid("import { a } from '../';", "import { a } from '../index';", '../'),
    invalid("import { a } from '../..';", "import { a } from '../../index';", '../..'),
    invalid("import { a } from '../../';", "import { a } from '../../index';", '../../'),
    invalid("import { a } from '../../..';", "import { a } from '../../../index';", '../../..'),
    invalid("import { a } from './..';", "import { a } from './../index';", './..'),
    invalid('import { a } from "..";', 'import { a } from "../index";', '..'),
    invalid("import type { T } from '..';", "import type { T } from '../index';", '..'),
    invalid("import '..';", "import '../index';", '..'),
    invalid("export * from '..';", "export * from '../index';", '..'),
    invalid("export { a } from '.';", "export { a } from './index';", '.'),
    invalid("export type { T } from '..';", "export type { T } from '../index';", '..'),
    invalid("await import('..');", "await import('../index');", '..'),
    invalid("type T = typeof import('../..');", "type T = typeof import('../../index');", '../..'),
    invalid("type U = import('.').Foo;", "type U = import('./index').Foo;", '.'),
  ],
});
