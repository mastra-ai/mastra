import { spawn } from '@lydell/node-pty';
import { describe, expect, it } from 'vitest';

function run(file: string, args: string[], options: { cols?: number; rows?: number } = {}) {
  const pty = spawn(file, args, { name: 'xterm-256color', cols: options.cols ?? 80, rows: options.rows ?? 24 });
  let output = '';
  const waiting = new Set<{ text: string; resolve: () => void }>();
  pty.onData(data => {
    output += data;
    for (const wait of waiting) if (output.includes(wait.text)) (waiting.delete(wait), wait.resolve());
  });
  const exited = new Promise<{ exitCode: number; output: string }>(resolve =>
    pty.onExit(({ exitCode }) => resolve({ exitCode, output })),
  );
  const printed = (text: string) =>
    new Promise<void>(resolve => (output.includes(text) ? resolve() : waiting.add({ text, resolve })));
  return { pty, exited, printed };
}

describe('node-pty', () => {
  it('runs a program under a pseudo-terminal and reads what it prints', async () => {
    const { exited } = run('/bin/sh', ['-c', 'printf "hello from a pty\\n"; [ -t 1 ] && echo tty']);
    const { exitCode, output } = await exited;

    expect(exitCode).toBe(0);
    expect(output).toContain('hello from a pty');
    // The program's stdout is a terminal, which is what makes nvim draw.
    expect(output).toContain('tty');
  });

  it('gives the program the size it was started with, and the size it is resized to', async () => {
    const { pty, exited, printed } = run('/bin/sh', ['-c', 'stty size; read line; stty size'], { cols: 100, rows: 30 });
    await printed('30 100');
    pty.resize(120, 40);
    pty.write('\r');
    const { output } = await exited;

    expect(output).toMatch(/30 100[\s\S]*40 120/);
  });
});
