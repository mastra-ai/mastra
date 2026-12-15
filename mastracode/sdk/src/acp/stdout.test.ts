import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// A real child process is the only honest way to check stdio framing: the unit suite mocks the ACP
// transport, so it can neither observe a stray `console.info` line on stdout nor prove that the
// process-global redirect is restored once the server returns. The child imports the source files
// directly (via tsx) so the assertions run against this checkout, not a stale built artifact.

const packageDir = fileURLToPath(new URL('../..', import.meta.url));
const serverSourceUrl = new URL('./server.ts', import.meta.url).href;
const indexSourceUrl = new URL('./index.ts', import.meta.url).href;

const TAGS = {
  info: 'ACP_STDOUT_DIAG_INFO',
  log: 'ACP_STDOUT_DIAG_LOG',
  warn: 'ACP_STDOUT_DIAG_WARN',
  rawOut: 'ACP_STDOUT_DIAG_RAW_OUT',
  rawErr: 'ACP_STDOUT_DIAG_RAW_ERR',
} as const;
const RESTORED_MARKER = 'ACP_STDOUT_DIAG_RESTORED';
const RESTORE_FAILED_MARKER = 'ACP_STDOUT_DIAG_RESTORE_FAILED';
const INITIALIZE_ID = 1;
const CHILD_TIMEOUT_MS = 90_000;

function childScript(mode: 'direct' | 'main'): string {
  // In `direct` mode the server owns stdout through `runAcpServer` alone; in `main` mode it goes
  // through the CLI entry point (`acpMain`), which is what `mastracode --acp` delegates to.
  return `import { runAcpServer } from ${JSON.stringify(serverSourceUrl)};
import { acpMain } from ${JSON.stringify(indexSourceUrl)};

const TAGS = ${JSON.stringify(TAGS)};
const originalStdoutWrite = process.stdout.write;
const originalConsoleLog = console.log;

const run = ${JSON.stringify(mode)} === 'direct'
  ? runAcpServer(async () => ({ controller: {}, session: {}, modes: [] }))
  : acpMain();

// Emitted while the server is active. Every one of these must reach stderr; none may reach stdout,
// where a strict ACP client expects one JSON-RPC frame per line.
console.info(TAGS.info);
console.log(TAGS.log);
console.warn(TAGS.warn);
process.stdout.write(TAGS.rawOut + '\\n');
process.stderr.write(TAGS.rawErr + '\\n');

await run;

const restored = process.stdout.write === originalStdoutWrite && console.log === originalConsoleLog;
process.stderr.write((restored ? ${JSON.stringify(RESTORED_MARKER)} : ${JSON.stringify(
    RESTORE_FAILED_MARKER,
  )}) + '\\n');
process.exit(restored ? 0 : 1);
`;
}

function initializeFrame(): string {
  return `${JSON.stringify({
    jsonrpc: '2.0',
    id: INITIALIZE_ID,
    method: 'initialize',
    params: { protocolVersion: 1, clientCapabilities: {} },
  })}\n`;
}

function hasInitializeResponse(stdout: string): boolean {
  return stdout.split('\n').some(line => {
    if (!line.trim()) return false;
    try {
      const parsed = JSON.parse(line) as { id?: number; result?: unknown };
      return parsed.id === INITIALIZE_ID && parsed.result !== undefined;
    } catch {
      return false;
    }
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, describeState: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms\n${describeState()}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

interface ChildRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runServerChild(mode: 'direct' | 'main'): Promise<ChildRun> {
  const dir = mkdtempSync(join(tmpdir(), 'acp-stdout-'));
  const scriptPath = join(dir, 'child.mjs');
  writeFileSync(scriptPath, childScript(mode));

  const child = spawn(process.execPath, ['--import', 'tsx', scriptPath], {
    cwd: packageDir,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let exited = false;
  const done = new Promise<number | null>(resolve =>
    child.once('exit', code => {
      exited = true;
      resolve(code);
    }),
  );
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });

  const state = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
  try {
    // Keep stdin open until the server has answered `initialize`, then close it so the server sees
    // EOF and unwinds through its cleanup path.
    child.stdin.write(initializeFrame());
    await waitUntil(
      () => hasInitializeResponse(stdout) || exited,
      CHILD_TIMEOUT_MS,
      () => `initialize was never answered\n${state()}`,
    );
    child.stdin.end();
    await waitUntil(
      () => exited,
      CHILD_TIMEOUT_MS,
      () => `child never exited\n${state()}`,
    );
    return { code: await done, stdout, stderr };
  } finally {
    if (!exited) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.each([
  { label: 'direct runAcpServer', mode: 'direct' as const },
  { label: 'acpMain CLI entry point', mode: 'main' as const },
])('$label keeps stdout to newline-delimited JSON-RPC', ({ mode }) => {
  it(
    'sends diagnostics to stderr and restores the original writers on exit',
    async () => {
      const { code, stdout, stderr } = await runServerChild(mode);
      const lines = stdout.split('\n').filter(line => line.trim() !== '');

      const unparsable = lines.filter(line => {
        try {
          JSON.parse(line);
          return false;
        } catch {
          return true;
        }
      });
      expect(unparsable).toEqual([]);

      const responses = lines
        .map(line => JSON.parse(line) as unknown)
        .filter(
          (message): message is { id: number; result: unknown } =>
            typeof message === 'object' &&
            message !== null &&
            (message as { id?: number }).id === INITIALIZE_ID &&
            (message as { result?: unknown }).result !== undefined,
        );
      expect(responses).toHaveLength(1);

      for (const tag of Object.values(TAGS)) {
        expect(stdout).not.toContain(tag);
        expect(stderr).toContain(tag);
      }
      expect(stderr).toContain(RESTORED_MARKER);
      expect(stderr).not.toContain(RESTORE_FAILED_MARKER);
      expect(code).toBe(0);
    },
    CHILD_TIMEOUT_MS,
  );
});
