# Mastra Code TUI e2e runner

Mastra Code scenarios live in `e2e/tui/` and run through the zero-subprocess Vitest runner.

## Run all scenarios

```bash
pnpm --filter ./mastracode/tui run e2e:test -- --reporter=dot
```

The runner constructs Mastra Code in-process, injects a `pi-tui` terminal backed by `@xterm/headless`, and runs four static Vitest shard files in one CI job. It does not launch the `mastracode` CLI, `tsx` scenario entrypoints, worker threads, or Mastra Code subprocesses.

Failed runs keep their per-scenario temp directories under `mastracode/tui/.tmp-mc-e2e-vitest/` until cleanup runs; inspect that directory when debugging a failed scenario.

## Smoke test

Run the default smoke scenarios (`startup`, `automated-chat`, and `modal-and-shell`):

```bash
pnpm --filter ./mastracode/tui run e2e:smoke
```

## Focused scenario runs

Run one or more scenarios through the single-wrapper Vitest config:

```bash
MC_E2E_VITEST_SCENARIOS=startup,automated-chat pnpm --filter ./mastracode/tui exec vitest run --config e2e/vitest.config.ts --reporter=dot
```

List available scenarios:

```bash
pnpm --filter ./mastracode/tui run e2e:list
```

Use focused runs for scenario development, then run `e2e:test` before shipping runner changes.

## Run against a built executable

Set `MC_E2E_BINARY` to run the same scenarios against a real executable instead of the in-process app. The runner starts the command in a pseudo-terminal, renders its output with `@xterm/headless`, and gives it the same AIMock server, seeded settings, isolated home and environment as an in-process run.

```bash
# The Node build (run `pnpm build:mastracode` first)
MC_E2E_BINARY="node dist/cli.js" pnpm --filter ./mastracode/tui run e2e:smoke

# The experimental standalone executable (run `pnpm --filter ./mastracode/tui build:standalone` first)
MC_E2E_BINARY=dist-standalone/mastracode pnpm --filter ./mastracode/tui run e2e:smoke
```

The value is split on whitespace into a command and its arguments, so paths with spaces are not supported. Parts that contain a path separator and exist relative to the directory the runner starts in (`mastracode/tui` for the commands above) are made absolute.

Scenarios that define `inProcessApp` construct the app themselves, so they are skipped in this mode. `runtime.stopApp` sends the process `SIGTERM` and waits for it to exit.

A build run from the workspace is not a global install, so the runner points npm at a temporary prefix that links the package owning the command. The app then treats the build as installed with `npm install -g`, whichever package manager started the runner.

Run the Node build first when a scenario fails against the standalone executable. A failure on both points at the scenario or the PTY backend; a failure on the standalone executable alone points at the executable.

The standalone executable builds for the host it is built on, macOS or Linux, and needs a Bun with `bun build --aot` (set `BUN` to its path). `dist-standalone/` holds the executable and the files it loads from beside itself, so move the directory as a whole.
