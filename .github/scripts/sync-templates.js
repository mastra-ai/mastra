import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// Local runs can keep their settings in a .env file; CI passes them as environment variables.
if (fs.existsSync('.env')) {
  process.loadEnvFile();
}

// Configuration
const TEMPLATES_DIR = path.join(process.cwd(), 'templates');
const ORGANIZATION = process.env.ORGANIZATION;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const USERNAME = process.env.USERNAME;
const EMAIL = process.env.EMAIL;
const GITHUB_API_URL = process.env.GITHUB_API_URL || 'https://api.github.com';
// 'sync' (default): push template code to repositories that already exist. Needs only contents: write.
// 'create': create missing template repositories and refresh descriptions. Needs administration: write,
// so it only runs from the manually dispatched job in sync-templates.yml.
const MODE = process.env.MODE || 'sync';

// Only these directories are template repositories. Keep in sync with the list step in sync-templates.yml.
const TEMPLATE_NAME = /^(template-[a-z0-9-]+|weather-agent)$/;

// Validate required environment variables
const requiredEnvVars = { ORGANIZATION, GITHUB_TOKEN, USERNAME, EMAIL };
for (const [name, value] of Object.entries(requiredEnvVars)) {
  if (!value) {
    console.error(`Error: Required environment variable ${name} is not set`);
    process.exit(1);
  }
}
if (MODE !== 'sync' && MODE !== 'create') {
  console.error(`Error: MODE must be 'sync' or 'create', got '${MODE}'`);
  process.exit(1);
}

async function github(method, apiPath, body) {
  const response = await fetch(`${GITHUB_API_URL}${apiPath}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return response;
}

async function expectOk(response, action) {
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`${action} failed: HTTP ${response.status} ${text}`);
  }
}

async function main() {
  const allDirs = fs
    .readdirSync(TEMPLATES_DIR)
    .filter(file => fs.statSync(path.join(TEMPLATES_DIR, file)).isDirectory());

  const templateDirs = [];
  for (const dir of allDirs) {
    if (TEMPLATE_NAME.test(dir)) {
      templateDirs.push(dir);
    } else {
      console.log(`::warning::Skipping templates/${dir}: not a template-* directory or weather-agent`);
    }
  }

  console.log(`Found ${templateDirs.length} templates: ${templateDirs.join(', ')}`);

  const failed = [];
  for (const templateName of templateDirs) {
    try {
      //pick description text from package.json
      const packageJsonFile = fs.readFileSync(path.join(TEMPLATES_DIR, templateName, 'package.json'), 'utf-8');
      const packageJson = JSON.parse(packageJsonFile);
      const description = packageJson.description || '';
      console.log(`Description for ${templateName}: ${description}`);
      await processTemplate(templateName, description);
    } catch (error) {
      // Keep going so one broken template doesn't hold back the others, but fail the run at the end.
      // Git command errors include the clone URL, so keep the token out of the log.
      const message = String(error.message).replaceAll(GITHUB_TOKEN, '***');
      console.log(`::error::Failed to process template ${templateName}: ${message}`);
      failed.push(templateName);
    }
  }

  if (failed.length > 0) {
    console.error(`${failed.length} template(s) failed: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
}

async function processTemplate(templateName, description) {
  console.log(`Processing template: ${templateName} (mode: ${MODE})`);

  const repoExists = await checkRepoExists(templateName);

  if (MODE === 'create') {
    if (repoExists) {
      // Existing repositories get their code from the sync job; only the description needs admin rights.
      await updateRepoDescription(templateName, description);
    } else {
      console.log(`Repository ${templateName} does not exist, creating...`);
      await createNewRepo(templateName, description);
    }
  } else if (repoExists) {
    console.log(`Repository ${templateName} exists, updating...`);
    pushToRepo(templateName);
  } else {
    // The sync token cannot create repositories. Surface it as an annotation instead of failing every other template.
    console.log(
      `::warning::Template repository ${ORGANIZATION}/${templateName} does not exist. Run the "Sync Template Repositories" workflow manually with "create-repositories" enabled to create it.`,
    );
  }
}

async function checkRepoExists(repoName) {
  const response = await github('GET', `/repos/${ORGANIZATION}/${repoName}`);
  if (response.status === 404) {
    return false;
  }
  await expectOk(response, `Checking ${ORGANIZATION}/${repoName}`);
  return true;
}

async function createNewRepo(repoName, description) {
  const response = await github('POST', `/orgs/${ORGANIZATION}/repos`, {
    name: repoName,
    description: description || `Template repository for ${repoName}`,
    is_template: true, // Make it a template repository
    auto_init: false,
  });
  await expectOk(response, `Creating ${ORGANIZATION}/${repoName}`);

  console.log(`Created new repository: ${repoName}`);

  // Push template code to the new repository
  pushToRepo(repoName);
}

async function updateRepoDescription(repoName, description) {
  console.log(`Updating ${repoName} description`);
  // Updating repository settings requires administration: write
  const response = await github('PATCH', `/repos/${ORGANIZATION}/${repoName}`, {
    description: description || `Template repository for ${repoName}`,
  });
  await expectOk(response, `Updating ${ORGANIZATION}/${repoName} description`);

  console.log(`Updated ${repoName} description`);
}

function git(args, cwd) {
  execFileSync('git', args, { stdio: 'inherit', cwd });
}

function pushToRepo(repoName) {
  console.log(`Pushing to repo: ${repoName}`);
  const templatePath = path.join(TEMPLATES_DIR, repoName);
  const tempRoot = path.join(process.cwd(), '.temp');
  const tempDir = path.join(tempRoot, repoName);

  try {
    console.log(`Creating temp directory: ${tempRoot}`);
    fs.mkdirSync(tempRoot, { recursive: true });

    console.log(`Cloning repo into temp directory: ${tempRoot}`);
    git(['clone', `https://x-access-token:${GITHUB_TOKEN}@github.com/${ORGANIZATION}/${repoName}.git`], tempRoot);
    git(['config', 'user.name', USERNAME], tempDir);
    git(['config', 'user.email', EMAIL], tempDir);

    // A newly created repository has no commits, so there is no main branch to check out yet.
    const hasMain = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], {
      cwd: tempDir,
    });
    if (hasMain.status === 0) {
      git(['checkout', 'main'], tempDir);
    } else {
      console.log(`No main branch on the remote yet, creating it`);
      git(['checkout', '-b', 'main'], tempDir);
    }

    // Replace everything except .git with the template's content
    for (const fileOrDir of fs.readdirSync(tempDir)) {
      if (fileOrDir !== '.git') {
        fs.rmSync(path.join(tempDir, fileOrDir), { recursive: true, force: true });
      }
    }

    console.log(`Copying template content to temp directory: ${tempDir}`);
    fs.cpSync(templatePath, tempDir, { recursive: true });

    git(['add', '-A'], tempDir);

    // Exit code 0 means nothing is staged. Anything other than 0 or 1 is a git error.
    const diff = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: tempDir });
    if (diff.status === 0) {
      console.log(`No changes for ${repoName}, skipping`);
      return;
    }
    if (diff.status !== 1) {
      throw new Error(`git diff --cached failed with status ${diff.status}`);
    }

    git(['commit', '-m', 'Update template from monorepo (main)', '--no-verify'], tempDir);
    git(['push', 'origin', 'main'], tempDir);

    console.log(`Successfully pushed template to ${repoName}`);
  } finally {
    console.log(`Cleaning up temp directory: ${tempRoot}`);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('Unhandled error:', error);
  process.exit(1);
});
