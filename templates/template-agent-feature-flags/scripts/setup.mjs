import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fchmodSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { exampleProfiles } from '../src/configs/profiles.ts';

const root = new URL('../', import.meta.url);
const envFile = new URL('.env', root);

function setup() {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run setup with npm run setup.');

  const install = spawnSync(process.execPath, [npm, 'install'], { cwd: root, stdio: 'inherit' });
  if (install.error || install.status !== 0) throw new Error('npm install failed.');

  const envExists = existsSync(envFile);
  const contents = readFileSync(envExists ? envFile : new URL('.env.example', root), 'utf8');
  const values = parseEnv(contents);
  const tokenNames = new Set(Object.values(exampleProfiles).map(({ tokenEnv }) => tokenEnv));
  const missingTokens = [...tokenNames].filter(name => !values[name]?.trim());
  const generated = missingTokens.map(name => `${name}=${randomBytes(32).toString('base64url')}\n`).join('');

  if (!envExists) {
    writeFileSync(envFile, `${contents.trimEnd()}\n\n${generated}`, { flag: 'wx', mode: 0o600 });
  } else if (generated) {
    const fd = openSync(envFile, 'a', 0o600);
    try {
      fchmodSync(fd, 0o600);
      appendFileSync(fd, `\n${generated}`);
    } finally {
      closeSync(fd);
    }
  }

  console.log('Setup complete. Configure OPENAI_API_KEY and POSTHOG_PROJECT_API_KEY in .env, then run npm run dev.');
}

try {
  setup();
} catch (error) {
  console.error(`Setup failed. ${error.message}`);
  process.exitCode = 1;
}
