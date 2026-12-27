import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect } from 'vitest';
import { applyRelease, planRelease } from '../src/release.ts';

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

/** A real, throwaway git repository. No mocks: the check shells out to git. */
export class Repo {
  readonly root: string;

  constructor() {
    this.root = mkdtempSync(path.join(tmpdir(), 'schema-check-bump-'));
    scratchDirs.push(this.root);
    this.git('init', '-q', '-b', 'main');
  }

  git(...args: string[]): string {
    // CI has no git identity, and a merge needs one as much as a commit does.
    const as = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    return execFileSync('git', ['-C', this.root, ...as, ...args], { encoding: 'utf8' }).trim();
  }

  /** Write files (objects become JSON). */
  write(files: Record<string, unknown>): this {
    for (const [rel, contents] of Object.entries(files)) {
      const abs = path.join(this.root, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(
        abs,
        typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2),
        'utf8'
      );
    }
    return this;
  }

  /** Write `.claude-plugin/marketplace.json` listing each `name -> dir` entry. */
  marketplace(entries: Record<string, string>): this {
    return this.write({
      '.claude-plugin/marketplace.json': {
        name: 'fixture',
        plugins: Object.entries(entries).map(([name, dir]) => ({
          name,
          source: `./plugins/${dir}`,
        })),
      },
    });
  }

  /** A plugin directory with a plugin.json (and optional version) plus a README. */
  plugin(dir: string, version: string | null, name = dir): this {
    return this.write({
      [`plugins/${dir}/.claude-plugin/plugin.json`]:
        version === null ? { name } : { name, version },
      [`plugins/${dir}/README.md`]: `# ${name}\n`,
    });
  }

  /** A change note in `plugins/<dir>/changelog/unreleased/`. */
  note(dir: string, file: string, bump = 'patch', body = '- A change.'): this {
    return this.write({
      [`plugins/${dir}/changelog/unreleased/${file}`]: `---\nbump: ${bump}\n---\n\n${body}\n`,
    });
  }

  /** Run the real release over the working tree. */
  release(): this {
    const plan = planRelease(this.root);
    expect(plan.problems).toEqual([]);
    applyRelease(this.root, plan);
    return this;
  }

  remove(rel: string): this {
    rmSync(path.join(this.root, rel), { recursive: true, force: true });
    return this;
  }

  move(from: string, to: string): this {
    this.git('mv', from, to);
    return this;
  }

  commit(message = 'change'): string {
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', message);
    return this.git('rev-parse', 'HEAD');
  }
}
