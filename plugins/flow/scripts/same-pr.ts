/**
 * The same-PR filing guard `flow create` applies: a review finding is fixed in
 * its pull request or noted as a `## Left out` line in its body, and only a
 * Must that pull request can't fix is filed. A new item that cites a pull
 * request an open item filed within the last day already cites is refused,
 * unless it is a Must.
 *
 * Pure: the verb hands in the text, the open items and the clock.
 *
 * @module @dorkos/flow/same-pr
 */

import { AGENT_FROM_OUTSIDE } from './work-state.ts';

/** How far back an open item counts as filed from the same pull request. */
export const SAME_PR_WINDOW_MS = 24 * 60 * 60 * 1000;

/** One pull request a text cites: its number, and its repo when the text names one. */
export interface PrRef {
  /** `owner/name`, lowercased, or `null` for a bare `#123`. */
  repo: string | null;
  /** The pull request number. */
  number: number;
}

/** Fenced code blocks and inline code spans: a `#123` inside them is code, not a citation. */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/** A pull request URL: `github.com/<owner>/<name>/pull/<n>`. */
const PR_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)/gi;

/** An explicit `PR #123` or `PR#123`. */
const PR_WORD = /\bPR\s?#([1-9]\d*)\b/gi;

/**
 * A short reference with a repo: `owner/name#123`. A GitHub owner is letters,
 * digits and hyphens; a name with a file extension is a path with a line
 * anchor (`docs/x.md#12`), not a repo.
 */
const REPO_REF = /(?<![\w./-])([A-Za-z0-9-]+\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*?)#([1-9]\d*)\b/g;

/** A file extension at the end of a `REPO_REF` name: the match is a path, not a repo. */
const FILE_EXTENSION = /\.[A-Za-z0-9]{1,5}$/;

/**
 * A bare `#123` (three digits or more, no leading zero): not part of a word,
 * a path, a URL anchor or an HTML entity (`&#123;`). Shorter numbers are too
 * often a step, a list item or a colour.
 */
const BARE_REF = /(?<![\w/&#-])#([1-9]\d{2,})\b/g;

/**
 * Every pull request a text cites, each once.
 *
 * GitHub numbers issues and pull requests from one counter, so a bare `#123`
 * is read as a pull request: in an item filed from a review, it is one.
 *
 * @param text - A title or description.
 * @returns The references, in order of first appearance.
 */
export function prRefs(text: string): PrRef[] {
  const found = new Map<string, PrRef>();
  const add = (repo: string | null, number: string) => {
    const ref = { repo: repo === null ? null : repo.toLowerCase(), number: Number(number) };
    found.set(`${ref.repo ?? ''}#${ref.number}`, ref);
  };
  // Each pass blanks what it read, so a later pass never reads it again.
  let rest = text.replace(CODE, ' ');
  rest = rest.replace(PR_URL, (_, repo: string, n: string) => (add(repo, n), ' '));
  rest = rest.replace(PR_WORD, (_, n: string) => (add(null, n), ' '));
  rest = rest.replace(REPO_REF, (whole: string, repo: string, n: string) => {
    if (FILE_EXTENSION.test(repo)) return whole;
    add(repo, n);
    return ' ';
  });
  for (const match of rest.matchAll(BARE_REF)) add(null, match[1]);
  return [...found.values()];
}

/** Whether two references can name the same pull request: same number, and no repo that differs. */
function sameRef(a: PrRef, b: PrRef): boolean {
  return a.number === b.number && (a.repo === null || b.repo === null || a.repo === b.repo);
}

/** How a reference reads in a message. */
export function refText(ref: PrRef): string {
  return `${ref.repo ?? ''}#${ref.number}`;
}

/** An open item filed from the same pull request as the new one. */
export interface SamePrMatch {
  /** The open item. */
  identifier: string;
  /** Its title. */
  title: string;
  /** The pull request both cite. */
  pr: string;
}

/** What the guard reads of each open item. */
export interface SamePrCandidate {
  identifier: string;
  title: string;
  description?: string;
  createdAt?: string;
  parent?: string | null;
  labels?: readonly string[];
}

/**
 * The open items filed within {@link SAME_PR_WINDOW_MS} that cite a pull
 * request the new item cites, newest first.
 *
 * Left out: an item with no readable creation date (the guard never refuses
 * on a date it cannot read); an item captured from outside the team (its
 * capture tag names an outside issue, and it is no parent for follow-ups);
 * and, when the new item has a `parent`, that parent and its other children,
 * which are already the one-parent shape the rule asks for.
 *
 * @param text - The new item's title and description.
 * @param open - The open items.
 * @param now - The clock's reading.
 * @param parent - The new item's `--parent`, when given.
 * @returns The matches.
 */
export function samePrMatches(
  text: string,
  open: readonly SamePrCandidate[],
  now: Date,
  parent?: string
): SamePrMatch[] {
  const refs = prRefs(text);
  if (refs.length === 0) return [];
  const since = now.getTime() - SAME_PR_WINDOW_MS;
  const family = parent?.toUpperCase();
  const matches: (SamePrMatch & { at: number })[] = [];
  for (const item of open) {
    if (item.labels?.includes(AGENT_FROM_OUTSIDE)) continue;
    if (
      family !== undefined &&
      (item.identifier.toUpperCase() === family || item.parent?.toUpperCase() === family)
    ) {
      continue;
    }
    const at = item.createdAt === undefined ? Number.NaN : Date.parse(item.createdAt);
    if (!(at >= since)) continue;
    const theirs = prRefs(`${item.title}\n${item.description ?? ''}`);
    const shared = refs.find((ref) => theirs.some((other) => sameRef(ref, other)));
    if (shared === undefined) continue;
    matches.push({ identifier: item.identifier, title: item.title, pr: refText(shared), at });
  }
  return matches.sort((a, b) => b.at - a.at).map(({ at: _at, ...match }) => match);
}
