import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';

const run = (...args: string[]) => spawnSync('node', ['src/cli.ts', ...args], { encoding: 'utf8' });

const dir = mkdtempSync(join(tmpdir(), 'estorm-'));
afterAll(() => rmSync(dir, { recursive: true }));

let fixtures = 0;
function fixture(text: string): string {
  const file = join(dir, `board-${++fixtures}.estorm`);
  writeFileSync(file, text);
  return file;
}

describe('cli', () => {
  it('renders next to the input', () => {
    const file = fixture('A: Do -> Done');
    const { status } = run('render', file);
    expect(status).toBe(0);
    expect(readFileSync(file.replace(/\.estorm$/, '.svg'), 'utf8')).toMatch(/^<svg/);
  });

  it('renders to stdout', () => {
    const { status, stdout } = run('render', fixture('A: Do -> Done'), '-o', '-');
    expect(status).toBe(0);
    expect(stdout).toMatch(/^<svg/);
  });

  it('renders in the theme asked for', () => {
    const { status, stdout } = run('render', fixture('A: Do -> Done'), '--theme', 'dark', '-o', '-');
    expect(status).toBe(0);
    expect(stdout).toContain('fill="#1a1b1e"');
  });

  it('renders without the legend', () => {
    const { status, stdout } = run('render', fixture('A: Do -> Done'), '--no-legend', '-o', '-');
    expect(status).toBe(0);
    expect(stdout).not.toContain('class="legend"');
  });

  it('rejects unknown themes', () => {
    const { status, stderr } = run('render', fixture('A: Do -> Done'), '--theme', 'sepia');
    expect(status).toBe(2);
    expect(stderr).toContain('invalid theme: sepia');
  });

  it('reports an output it cannot write, and renders the other files', () => {
    const blocked = fixture('A: Do -> Done');
    mkdirSync(blocked.replace(/\.estorm$/, '.svg'));
    const other = fixture('B: Go -> Gone');
    const { status, stderr } = run('render', blocked, other);
    expect(status).toBe(1);
    expect(stderr).toContain(`${blocked.replace(/\.estorm$/, '.svg')}: is a directory`);
    expect(readFileSync(other.replace(/\.estorm$/, '.svg'), 'utf8')).toMatch(/^<svg/);
  });

  it('renders the timeline next to the input', () => {
    const file = fixture('A: Do -> Done');
    const { status } = run('render', '--timeline', file);
    expect(status).toBe(0);
    expect(readFileSync(file.replace(/\.estorm$/, '.timeline.svg'), 'utf8')).toMatch(/^<svg/);
  });

  it('reports errors as file:line: message', () => {
    const file = fixture('A: Do -> Done\n  then Oops');
    const { status, stderr } = run('check', file);
    expect(status).toBe(1);
    expect(stderr.trim()).toBe(`${file}:2: chain must end with an event`);
  });

  it('reports every error in a file', () => {
    const file = fixture('A: ->\nB: Do -> Done\n  then Oops');
    const { status, stderr } = run('check', file);
    expect(status).toBe(1);
    expect(stderr).toBe(`${file}:1: empty item in chain\n${file}:3: chain must end with an event\n`);
  });

  it('lints errors and warnings together, by line', () => {
    const file = fixture('A: Do -> Doing\nB: ->\nC: Go -> Going');
    const { status, stderr } = run('lint', file);
    expect(status).toBe(1);
    expect(stderr).toBe(
      [
        `${file}:1: event should be in the past tense: Doing`,
        `${file}:2: empty item in chain`,
        `${file}:3: event should be in the past tense: Going`,
        '',
      ].join('\n'),
    );
  });

  it('lints clean boards without output', () => {
    const { status, stderr } = run('lint', fixture('A: Do -> Done'));
    expect(status).toBe(0);
    expect(stderr).toBe('');
  });

  it('reports lint warnings and parse errors as file:line: message', () => {
    const [warned, broken] = [fixture('A: Do -> Doing'), fixture('A: Do -> (Oops)')];
    const { status, stderr } = run('lint', warned, broken);
    expect(status).toBe(1);
    expect(stderr).toBe(
      `${warned}:1: event should be in the past tense: Doing\n${broken}:1: chain must end with an event, got (Oops)\n`,
    );
  });

  it('reports errors as JSON on stdout, with codes and hints', () => {
    const file = fixture('A: Do -> Done\n  then Oops');
    const { status, stdout, stderr } = run('check', '--format', 'json', file);
    expect(status).toBe(1);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual([
      {
        file,
        line: 2,
        severity: 'error',
        code: 'chain-without-event',
        message: 'chain must end with an event',
        hint: expect.stringContaining('then Send receipt -> [Email] -> ReceiptSent'),
      },
    ]);
  });

  it('lints as JSON: errors and warnings across files, by line within each', () => {
    const [warned, broken] = [fixture('A: Do -> Doing\nB: ->'), fixture('C: Go -> (Oops)')];
    const { status, stdout } = run('lint', '--format', 'json', warned, broken);
    expect(status).toBe(1);
    expect(JSON.parse(stdout).map((d: Record<string, unknown>) => [d.file, d.line, d.severity, d.code])).toEqual([
      [warned, 1, 'warning', 'past-tense'],
      [warned, 2, 'error', 'empty-chain-item'],
      [broken, 1, 'error', 'chain-without-event'],
    ]);
  });

  it('prints an empty JSON array for clean boards', () => {
    const { status, stdout } = run('lint', '--format', 'json', fixture('A: Do -> Done'));
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual([]);
  });

  it('reports unreadable files in JSON without a line', () => {
    const { status, stdout } = run('check', '--format', 'json', 'nope.estorm');
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toEqual([
      { file: 'nope.estorm', severity: 'error', code: 'unreadable', message: 'no such file' },
    ]);
  });

  it('rejects unknown formats, and --format outside check and lint', () => {
    const file = fixture('A: Do -> Done');
    expect(run('check', '--format', 'xml', file)).toMatchObject({
      status: 2,
      stderr: expect.stringContaining('invalid format: xml'),
    });
    expect(run('render', '--format', 'json', file)).toMatchObject({
      status: 2,
      stderr: expect.stringContaining('--format works with check and lint only'),
    });
  });

  it('prints the guide', () => {
    const { status, stdout } = run('guide');
    expect(status).toBe(0);
    expect(stdout).toBe(readFileSync('GUIDE.md', 'utf8'));
  });

  it('summarises to stdout', () => {
    const { status, stdout } = run('summary', fixture('A: Do -> Done'));
    expect(status).toBe(0);
    expect(stdout).toContain('## Actors\n\nCommands each actor or schedule issues.\n\n- A: Do\n');
  });

  it('heads each summary with its file when there are several', () => {
    const [a, b] = [fixture('Started'), fixture('Stopped')];
    const { status, stdout } = run('summary', a, b);
    expect(status).toBe(0);
    expect(stdout).toContain(`# ${a}\n\n## Events`);
    expect(stdout).toContain(`\n\n# ${b}\n\n## Events`);
  });

  it('reports missing files', () => {
    const { status, stderr } = run('check', 'nope.estorm');
    expect(status).toBe(1);
    expect(stderr.trim()).toBe('nope.estorm: no such file');
  });

  it('reports directories', () => {
    const { status, stderr } = run('check', 'examples');
    expect(status).toBe(1);
    expect(stderr.trim()).toBe('examples: is a directory');
  });

  it('rejects ports out of range', () => {
    const { status, stderr } = run('serve', 'examples/hotel.estorm', '-p', '70000');
    expect(status).toBe(2);
    expect(stderr).toContain('invalid port: 70000');
  });

  // An address of this machine that isn't loopback, if it has one.
  const lanAddress = Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === 'IPv4' && !a.internal)?.address;

  /** Runs F against `estorm serve` on a free port, stopping the server after. */
  async function serving(f: (port: number) => Promise<void>): Promise<void> {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });
    const child = spawn('node', ['src/cli.ts', 'serve', 'examples/hotel.estorm', '-p', String(port)]);
    try {
      await new Promise((resolve) => child.stderr.once('data', resolve));
      await f(port);
    } finally {
      child.kill();
    }
  }

  it.skipIf(lanAddress === undefined)('serves the preview on loopback only', () =>
    serving(async (port) => {
      expect((await fetch(`http://127.0.0.1:${port}/board`)).status).toBe(200);
      await expect(fetch(`http://${lanAddress}:${port}/`)).rejects.toThrow();
    }),
  );

  it('serves the file and the options for the preview page to draw', () =>
    serving(async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/board`);
      expect(await res.json()).toEqual({
        name: 'hotel.estorm',
        text: readFileSync('examples/hotel.estorm', 'utf8'),
        theme: 'auto',
        legend: true,
      });
    }));

  it('serves only requests for localhost, not for a domain pointed at it', () =>
    serving(async (port) => {
      const status = (host: string) =>
        new Promise<number | undefined>((resolve, reject) =>
          get({ host: '127.0.0.1', port, path: '/board', headers: { host } }, (res) =>
            resolve(res.resume().statusCode),
          ).on('error', reject),
        );
      expect(await status(`localhost:${port}`)).toBe(200);
      expect(await status(`127.0.0.1:${port}`)).toBe(200);
      expect(await status(`attacker.example:${port}`)).toBe(403);
      expect(await status(`localhost.attacker.example:${port}`)).toBe(403);
    }));

  it('ignores the query string when serving', () =>
    serving(async (port) => {
      // The page itself is built by npm run build, which tests don't need.
      expect((await fetch(`http://127.0.0.1:${port}/?from=bookmark`)).status).not.toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/board?t=1`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/nope?x`)).status).toBe(404);
    }));

  it('explains usage errors', () => {
    const { status, stderr } = run('frobnicate');
    expect(status).toBe(2);
    expect(stderr).toContain('unknown command: frobnicate');
    expect(stderr).toContain('Usage:');
  });

  it('prints the version', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(run('--version').stdout.trim()).toBe(pkg.version);
  });
});
