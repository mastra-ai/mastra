import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { getGlobalMcpPath } from '@mastra/code-sdk/mcp/config';

const usage = 'Usage: mastracode mcp add --transport http <name> <url>\nAdds a server to ~/.mastracode/mcp.json.\n';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function addServer(path: string, name: string, url: string): Promise<string | undefined> {
  let filePath: string;
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    const directory = dirname(path);
    // Resolve aliases to the same target before locking, but leave dangling links untouched.
    if (entry) {
      filePath = realpathSync(path);
    } else {
      mkdirSync(directory, { recursive: true });
      filePath = join(realpathSync(directory), basename(path));
    }
  } catch {
    return `Cannot read ${path} or prepare it for writing.`;
  }

  const lockPath = `${filePath}.lock`;
  const deadline = performance.now() + 2_000;
  for (;;) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if (!isObject(error) || error.code !== 'EEXIST') return `Cannot lock ${path} for writing.`;
      if (performance.now() >= deadline) {
        return `Timed out waiting for ${path} to be unlocked. If no add command is running, check for a leftover lock at ${lockPath}.`;
      }
      await delay(25);
    }
  }

  try {
    return writeServer(path, filePath, name, url);
  } finally {
    rmdirSync(lockPath);
  }
}

function writeServer(path: string, filePath: string, name: string, url: string): string | undefined {
  let content: string | undefined;
  let mode = 0o600;
  try {
    if (lstatSync(filePath, { throwIfNoEntry: false })) {
      content = readFileSync(filePath, 'utf8');
      mode = statSync(filePath).mode & 0o777;
    }
  } catch {
    return `Cannot read ${path}.`;
  }

  let config: unknown = {};
  if (content !== undefined) {
    try {
      config = JSON.parse(content);
    } catch {
      return `${path} must contain valid JSON.`;
    }
  }
  if (!isObject(config)) return `${path} must contain a JSON object.`;
  const servers = Object.hasOwn(config, 'mcpServers') ? config.mcpServers : {};
  if (!isObject(servers)) return `mcpServers must be an object in ${path}.`;
  if (Object.hasOwn(servers, name)) return `MCP server "${name}" already exists in ${path}.`;

  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify({ ...config, mcpServers: { ...servers, [name]: { url } } }, null, 2)}\n`,
      {
        flag: 'wx',
        mode,
      },
    );
    if (content !== undefined) chmodSync(temporary, mode);
    renameSync(temporary, filePath);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Preserve the original write error.
    }
    const code = isObject(error) && typeof error.code === 'string' ? ` (${error.code})` : '';
    return `Cannot write ${path}${code}.`;
  }
}

function invalid(message: string): number {
  process.stderr.write(`${message}\n${usage}`);
  return 1;
}

export async function runMcpCommand(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || (args.length === 1 && (command === '--help' || command === '-h'))) {
    process.stdout.write(usage);
    return 0;
  }
  if (command !== 'add') return invalid('Unknown MCP subcommand.');

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { transport: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch {
    return invalid('Invalid options for mcp add.');
  }
  if (parsed.values.help) {
    process.stdout.write(usage);
    return 0;
  }
  if (parsed.values.transport !== 'http') return invalid('Specify --transport http.');
  const [name, url] = parsed.positionals;
  if (parsed.positionals.length !== 2 || !name || !url) return invalid('Expected a server name and URL.');
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(name)) return invalid('Invalid MCP server name.');
  if (!/^https?:\/\//i.test(url) || !URL.parse(url)?.hostname)
    return invalid('Expected an absolute HTTP or HTTPS URL.');

  const path = getGlobalMcpPath();
  const error = await addServer(path, name, url);
  if (error) {
    process.stderr.write(`${error}\n`);
    return 1;
  }
  process.stdout.write(`Added MCP server "${name}" to ${path}.\n`);
  return 0;
}
