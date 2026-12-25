import { globSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFromFile } from 'vite';
import { describe, expect, test } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

// test-suite.yml runs package tests with `--project 'unit:*'` and `--project 'e2e:packages/*'`. A package
// with no project under those names (Vitest falls back to the package name) is filtered out, so its files
// are selected as affected tests but never run. Extra projects under other names (typecheck:, models:) are
// run by their own jobs or by hand.
const CI_SELECTORS = ['unit:*', 'e2e:packages/*'];

// Same matching as Vitest's --project filter: `*` matches anything, case-insensitive.
const CI_PROJECTS = CI_SELECTORS.map(
  selector =>
    new RegExp(
      `^${selector
        .split('*')
        .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*')}$`,
      'i',
    ),
);
const selectedByCi = (name: unknown) => typeof name === 'string' && CI_PROJECTS.some(pattern => pattern.test(name));

type ProjectConfig = { test?: { name?: unknown; projects?: unknown[] } };

const projectNames = (config: ProjectConfig): unknown[] =>
  config.test?.projects
    ? config.test.projects.map(project => (project as ProjectConfig | undefined)?.test?.name)
    : [config.test?.name];

// Voice packages have no PR job of their own, so each needs a `unit:*` project for its tests without API keys.
const voiceConfigs = globSync('voice/*/vitest.config.ts', { cwd: repoRoot });

const loadProjects = async (configPath: string) => {
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'test' },
    resolve(repoRoot, configPath),
    resolve(repoRoot, dirname(configPath)),
    'silent',
  );
  return projectNames((loaded?.config ?? {}) as ProjectConfig);
};

const publishedPackageConfigs = globSync('packages/*/vitest.config.ts', { cwd: repoRoot }).filter(
  configPath => !JSON.parse(readFileSync(resolve(repoRoot, dirname(configPath), 'package.json'), 'utf8')).private,
);

describe('package Vitest projects', () => {
  test('finds the published package configs', () => {
    expect(publishedPackageConfigs).toContain('packages/platform/vitest.config.ts');
  });

  test('accepts only project names the CI selectors pick', () => {
    expect(selectedByCi('unit:packages/platform')).toBe(true);
    expect(selectedByCi('e2e:packages/rag')).toBe(true);
    expect(selectedByCi('e2e:platform')).toBe(false);
    expect(selectedByCi('models:packages/fastembed')).toBe(false);
    expect(selectedByCi('@mastra/platform')).toBe(false);
  });

  test.each(publishedPackageConfigs)('%s has a project the CI test jobs select', async configPath => {
    const names = await loadProjects(configPath);
    expect(
      names.some(selectedByCi),
      `no project matching ${CI_SELECTORS.join(' or ')} among ${JSON.stringify(names)}`,
    ).toBe(true);
  });

  test.each(voiceConfigs)('%s has a project the unit test jobs select, with tests in it', async configPath => {
    const packageDir = dirname(configPath);
    expect(await loadProjects(configPath)).toContain(`unit:${packageDir}`);
    const tests = globSync('src/**/*.test.ts', { cwd: resolve(repoRoot, packageDir) });
    expect(tests.filter(file => !file.includes('.e2e.'))).not.toEqual([]);
  });
});
