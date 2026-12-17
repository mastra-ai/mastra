import { mkdirSync, writeFileSync } from 'node:fs';
import { exampleProfiles } from '../src/configs/profiles.ts';

const directory = new URL('../.mastra/', import.meta.url);
const presets = Object.fromEntries(
  Object.entries(exampleProfiles).map(([exampleProfile, { name }]) => [name, { exampleProfile }]),
);

mkdirSync(directory, { recursive: true });
writeFileSync(new URL('request-context-presets.json', directory), JSON.stringify(presets));
