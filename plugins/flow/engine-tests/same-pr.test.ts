/**
 * The same-PR guard's reading of pull request references and its one-day
 * window (DOR-4546's one-parent rule).
 */

import { describe, expect, it } from 'vitest';

import { prRefs, samePrMatches } from '../scripts/same-pr.ts';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const HOURS_AGO = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();

describe('prRefs', () => {
  it('reads URLs, owner/name#n and bare #n, each once', () => {
    const text =
      'From Security on #3590 (https://github.com/dork-labs/dorkos/pull/3601), ' +
      'see dork-labs/marketplace#126 and PR #3590 again.';
    expect(prRefs(text)).toEqual([
      { repo: 'dork-labs/dorkos', number: 3601 },
      { repo: null, number: 3590 },
      { repo: 'dork-labs/marketplace', number: 126 },
    ]);
  });

  it('ignores anchors, entities, headings, ids, code, colours and short numbers', () => {
    const text =
      'docs/x.md#12 a/b.py#120 README.MD#140 &#123; ## 450 DOR-4546 step #1 page#330 ' +
      'colour #000 list #12 `#4567`\n```\nsee #5678\n```';
    expect(prRefs(text)).toEqual([]);
  });

  it('reads PR#n and PR #n, with or without a space', () => {
    expect(prRefs('Seen on PR#3590 and pr #42.')).toEqual([
      { repo: null, number: 3590 },
      { repo: null, number: 42 },
    ]);
  });
});

describe('samePrMatches', () => {
  const item = (identifier: string, description: string, createdAt?: string) => ({
    identifier,
    title: `Title of ${identifier}`,
    description,
    ...(createdAt === undefined ? {} : { createdAt }),
  });

  it('matches an item filed in the last day that cites the same PR, newest first', () => {
    const open = [
      item('FAKE-1', 'Should from the review of #3590.', HOURS_AGO(20)),
      item('FAKE-2', 'Also from https://github.com/dork-labs/dorkos/pull/3590', HOURS_AGO(2)),
    ];
    expect(samePrMatches('Another finding on #3590', open, NOW)).toEqual([
      { identifier: 'FAKE-2', title: 'Title of FAKE-2', pr: '#3590' },
      { identifier: 'FAKE-1', title: 'Title of FAKE-1', pr: '#3590' },
    ]);
  });

  it('leaves out older items, undated items, other PRs and other repos', () => {
    const open = [
      item('FAKE-1', 'From #3590.', HOURS_AGO(25)),
      item('FAKE-2', 'From #3590.'),
      item('FAKE-3', 'From #3591.', HOURS_AGO(1)),
      item('FAKE-4', 'From dork-labs/marketplace#3590.', HOURS_AGO(1)),
    ];
    expect(samePrMatches('From dork-labs/dorkos#3590', open, NOW)).toEqual([]);
    expect(samePrMatches('No pull request cited here', open, NOW)).toEqual([]);
  });

  it('leaves out outside captures, and a child’s parent and siblings', () => {
    const recent = HOURS_AGO(1);
    const open = [
      { ...item('FAKE-1', 'From #3590.', recent), labels: ['agent/from-outside'] },
      { ...item('FAKE-2', 'Epic for #3590.', recent), parent: null },
      { ...item('FAKE-3', 'Step one of #3590.', recent), parent: 'FAKE-2' },
      { ...item('FAKE-4', 'Unrelated, also #3590.', recent), parent: null },
    ];
    expect(samePrMatches('Step two of #3590', open, NOW, 'fake-2')).toEqual([
      { identifier: 'FAKE-4', title: 'Title of FAKE-4', pr: '#3590' },
    ]);
  });
});
