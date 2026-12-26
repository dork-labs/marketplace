/**
 * The Linear code adapter: what the `flow` CLI calls to reach Linear (spec
 * `flow-cli-core` §4, adapter contract 1.4.0 "The code realization").
 *
 * The recipes in `SKILL.md` beside this file, as tested code. Every call is
 *
 * ```
 * composio execute <SLUG> --account <secrets.trackerAccount> -d <json>
 * ```
 *
 * through the transport the CLI hands in (no shell). The gotchas the skill
 * records, each verified against `composio` v0.2.31, are built in here:
 *
 * - Reads go through `LINEAR_RUN_QUERY_OR_MUTATION`, whose input key is
 *   `query_or_mutation` (not `query`), and whose result nests under
 *   `.data.data` (two `data`s). A GraphQL failure exits 0 with
 *   `successful: false`, so the envelope is checked, not the exit code.
 * - Every value reaches GraphQL as a variable, never interpolated into the
 *   query text: Composio rejects a query holding a literal `$word` it has no
 *   variable for, and a title or comment may hold one.
 * - A large result spills to a file (`storedInFile: true`, `outputFilePath`)
 *   with no inline data; it is read from that file.
 * - Every issue read goes through `team(id:)`, never a top-level `issues`, and
 *   every identifier is checked against the `<teamKey>-` prefix: one account
 *   reaches every team in the workspace, and another team's items must never
 *   reach a write pass.
 * - Labels arrive as leaf names with their group as a separate `parent`; they
 *   are re-namespaced `parent/name`. A leaf with no group stays bare, so the
 *   audit (GRM-12) can flag it.
 * - `relations` are expensive (the complexity cap is 10 000), so the snapshot
 *   pulls core fields 150 at a time and the relation graph 40 at a time, then
 *   merges them by identifier.
 * - `issueUpdate`'s `labelIds` replaces the whole label set, so the set is
 *   computed from a read taken immediately before the write, every page of it.
 *
 * Inside the tracker-confinement carve-out (`skills/linear-adapter/`), the one
 * place in the plugin a tracker string may live.
 *
 * @module @dorkos/flow/skills/linear-adapter/adapter
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  ConfigError,
  PreconditionError,
  TooManyLabelsError,
  TrackerError,
  type TrackerErrorKind,
} from '../../scripts/errors.ts';
import type {
  AdapterContext,
  BacklogSnapshot,
  ClosedItem,
  CodeAdapter,
  CreatedItem,
  InboxRead,
  ItemComment,
  ItemWithComments,
  PinInfo,
  ProjectInfo,
  StateCategory,
  WorkItem,
  NewItem,
  PositionWrite,
  ViewEntry,
  ViewKind,
  WorkItemProject,
  WorkStateChange,
} from '../../scripts/tracker/types.ts';
import { panelSnapshot } from '../../scripts/tracker/panel-cache.ts';
import { FLOW_TYPES } from '../../scripts/type-labels.ts';
import { labelsAfterChange } from '../../scripts/work-state.ts';

/** The adapter contract version this code targets. */
export const CONTRACT_VERSION = '3.6.0';

/** The Composio slug every read and write goes through. */
export const GRAPHQL_SLUG = 'LINEAR_RUN_QUERY_OR_MUTATION';

/** Issues per page when pulling core fields (cheap). */
export const CORE_PAGE_SIZE = 150;
/** Issues per page when pulling the relation graph (about 230 complexity points each). */
export const RELATION_PAGE_SIZE = 40;
/** Issues per page when pulling closed titles. */
export const CLOSED_PAGE_SIZE = 250;
/** Project ids per projects query. */
const PROJECT_CHUNK = 100;
/**
 * Projects per page when pulling the work order's project fields. Each asks
 * for its labels and both directions of its relations, so the page stays well
 * under Linear's complexity cap of 10 000.
 */
export const PROJECT_INFO_PAGE_SIZE = 25;

/** How many relations each way one project read asks for. A full page may not be all of them. */
const PROJECT_RELATION_PAGE = 10;

/** How many labels one project read asks for. A full page may not be all of them. */
const PROJECT_LABEL_PAGE = 20;
/** How many comments the pin read looks through, and how many history events one page holds. */
const PIN_READ_DEPTH = 50;
/** How many history pages the pin read looks through for who added the label. */
export const PIN_HISTORY_MAX_PAGES = 5;
/** A backstop against a cursor that never ends. */
const MAX_PAGES = 200;

/** The seven work types, from the `type/*` label family: flow's one list. */
const WORK_ITEM_TYPES: readonly string[] = FLOW_TYPES;
/** The four dispositions, from the `agent/*` label family. */
const DISPOSITIONS = ['ready', 'claimed', 'completed', 'needs-input'] as const;

// ---------------------------------------------------------------------------
// The GraphQL documents. Constant text only: every value is a variable.
// ---------------------------------------------------------------------------

/** How many labels one read of an issue asks for. A full page may not be all of them. */
const LABEL_PAGE = 100;
/** How many label pages one item's write may read: 1000 labels, far past any real item. */
export const LABEL_MAX_PAGES = 10;

/** The fields every normalized issue needs, except its project and relations. */
const ISSUE_FIELDS = `id identifier title description priority estimate dueDate createdAt updatedAt
  state { name type } assignee { id } parent { identifier }
  labels(first: ${LABEL_PAGE}) { nodes { id name parent { name } } }`;

/** The typed relation graph of one issue. */
const RELATION_FIELDS = `relations { nodes { type relatedIssue { identifier } } }
  inverseRelations { nodes { type issue { identifier } } }
  children { nodes { identifier } }`;

/** Linear's closed state types. `duplicate` is closed too: flow reads it as canceled. */
const CLOSED_STATE_TYPES: readonly string[] = ['completed', 'canceled', 'duplicate'];

/** Open issues of the team: every state type but the closed ones. */
const OPEN_FILTER = `filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } }`;

/** Snapshot pull 1: core fields of every open issue, paged at {@link CORE_PAGE_SIZE}. */
export const SNAPSHOT_CORE_QUERY = `query FlowSnapshotCore($teamId: String!, $first: Int!, $after: String) {
  team(id: $teamId) {
    issues(first: $first, after: $after, ${OPEN_FILTER}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_FIELDS} url project { id name } }
    }
  }
}`;

/** Snapshot pull 2: the relation graph of every open issue, paged at {@link RELATION_PAGE_SIZE}. */
export const SNAPSHOT_RELATIONS_QUERY = `query FlowSnapshotRelations($teamId: String!, $first: Int!, $after: String) {
  team(id: $teamId) {
    issues(first: $first, after: $after, ${OPEN_FILTER}) {
      pageInfo { hasNextPage endCursor }
      nodes { identifier ${RELATION_FIELDS} }
    }
  }
}`;

/** Panel deltas include closed and archived issues so they can leave the open list. */
export const PANEL_CHANGES_QUERY = `query FlowPanelChanges($teamId: String!, $since: DateTimeOrDuration!, $first: Int!, $after: String) {
  team(id: $teamId) {
    issues(first: $first, after: $after, includeArchived: true, filter: { updatedAt: { gte: $since } }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_FIELDS} ${RELATION_FIELDS} archivedAt url project { id name } }
    }
  }
}`;
export const PANEL_CHANGE_PAGE_SIZE = 10;
export const PANEL_CHANGE_MAX_PAGES = 10;
export const PANEL_BASELINE_MAX_PAGES = 40;

/** Snapshot pull 3: closed issues as titles, paged at {@link CLOSED_PAGE_SIZE}. */
export const SNAPSHOT_CLOSED_QUERY = `query FlowSnapshotClosed($teamId: String!, $first: Int!, $after: String) {
  team(id: $teamId) {
    issues(first: $first, after: $after, filter: { state: { type: { in: ["completed", "canceled", "duplicate"] } } }) {
      pageInfo { hasNextPage endCursor }
      nodes { identifier title state { type } completedAt canceledAt }
    }
  }
}`;

/** The projects the snapshot's items reference, with their status (a direct query returns it). */
export const PROJECTS_QUERY = `query FlowProjects($ids: [ID!]) {
  projects(first: ${PROJECT_CHUNK}, filter: { id: { in: $ids } }) {
    nodes { id name state status { type } lead { id } }
  }
}`;

/**
 * The work order's project layer (contract 3.2.0): every open project of the
 * team, with its status, priority, target date, labels and project relations
 * in both directions, paged at {@link PROJECT_INFO_PAGE_SIZE}.
 */
export const PROJECT_INFO_QUERY = `query FlowProjectInfo($teamId: String!, $first: Int!, $after: String) {
  team(id: $teamId) {
    projects(first: $first, after: $after, filter: { status: { type: { nin: ["completed", "canceled"] } } }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id name slugId description priority targetDate createdAt sortOrder status { type }
        labels(first: ${PROJECT_LABEL_PAGE}) { pageInfo { hasNextPage } nodes { name parent { name } } }
        relations(first: ${PROJECT_RELATION_PAGE}) { pageInfo { hasNextPage } nodes { type anchorType relatedAnchorType project { id } relatedProject { id } } }
        inverseRelations(first: ${PROJECT_RELATION_PAGE}) { pageInfo { hasNextPage } nodes { type anchorType relatedAnchorType project { id } relatedProject { id } } }
      }
    }
  }
}`;

/**
 * What a Linear user's trust is read from: whether they are active, a guest or
 * an app, and whether they belong to the configured team, not only the
 * workspace (DOR-3677). One team by id, so a page of one keeps the query cheap.
 * Needs `$teamId`.
 */
const USER_TRUST_FIELDS =
  'id active guest app teams(first: 1, filter: { id: { eq: $teamId } }) { nodes { id } }';

/**
 * The fields a comment's trust is read from (contract 3.0.0): its author's
 * {@link USER_TRUST_FIELDS}, and whether Linear records that an app wrote
 * the comment (`botActor`). Needs `$teamId`.
 */
export const COMMENT_TRUST_FIELDS = `user { ${USER_TRUST_FIELDS} } botActor { type }`;

/** One page of an issue's history, newest first, for who added the `pin` label. */
const PIN_HISTORY = `pageInfo { hasNextPage endCursor }
      nodes { createdAt actor { name ${USER_TRUST_FIELDS} } botActor { type } addedLabels { name parent { name } } }`;

/**
 * Who pinned an item and why (contract 3.2.0): its history, for the event
 * that added the `pin` label; its creator, for a label it was created with; and
 * its comments, for the latest one starting `pin:`. Each comes with what that
 * person's trust is read from (contract 3.6.0). Read only for items that carry
 * the label.
 */
export const PIN_QUERY = `query FlowPin($id: String!, $teamId: ID!) {
  issue(id: $id) {
    identifier
    createdAt creator { name ${USER_TRUST_FIELDS} } botActor { type }
    history(first: ${PIN_READ_DEPTH}) { ${PIN_HISTORY} }
    comments(first: ${PIN_READ_DEPTH}) { nodes { id body createdAt ${COMMENT_TRUST_FIELDS} } }
  }
}`;

/** The next page of {@link PIN_QUERY}'s history, when the newest events don't add the label. */
export const PIN_HISTORY_QUERY = `query FlowPinHistory($id: String!, $teamId: ID!, $after: String!) {
  issue(id: $id) { history(first: ${PIN_READ_DEPTH}, after: $after) { ${PIN_HISTORY} } }
}`;

/** One issue, fully normalized, with its team for the scope check. */
const ITEM_FIELDS = `${ISSUE_FIELDS} ${RELATION_FIELDS}
  team { id key }
  project { id name state status { type } lead { id } }`;

/** One issue by id or identifier. */
export const ITEM_QUERY = `query FlowItem($id: String!) {
  issue(id: $id) { ${ITEM_FIELDS} }
}`;

/** One issue with its latest comments (Linear returns them newest first). */
export const ITEM_WITH_COMMENTS_QUERY = `query FlowItemComments($id: String!, $comments: Int!, $teamId: ID!) {
  issue(id: $id) {
    ${ITEM_FIELDS}
    comments(first: $comments, orderBy: createdAt) { nodes { id body createdAt ${COMMENT_TRUST_FIELDS} } }
  }
}`;

/** How many comments one inbox page reads, and how many pages one read may take. */
export const INBOX_PAGE_SIZE = 50;
export const INBOX_MAX_PAGES = 20;

/** The window a first inbox read covers, with no watermark (an ISO-8601 duration). */
export const INBOX_COLD_START = '-P1D';

/**
 * The team's comments made after `$since`, with the author's account flags and
 * the issue each is on. One filtered connection, paged, so no comment in the
 * window is skipped. No relation graph: the inbox decides on labels and
 * assignee only. Linear gives no mention list here, so `mentions` is `[]`: on
 * Linear, a comment addresses flow with a `/flow` or `@flow` token.
 */
export const INBOX_QUERY = `query FlowInbox($teamId: ID!, $since: DateTimeOrDuration!, $first: Int!, $after: String) {
  comments(first: $first, after: $after, orderBy: createdAt, filter: { createdAt: { gt: $since }, issue: { team: { id: { eq: $teamId } } } }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id body createdAt ${COMMENT_TRUST_FIELDS}
      issue {
        ${ISSUE_FIELDS}
        team { id key }
        project { id name state status { type } lead { id } }
      }
    }
  }
}`;

/** The read `applyWorkState` takes immediately before its write. */
export const WRITE_READ_QUERY = `query FlowWriteRead($id: String!, $teamId: String!) {
  issue(id: $id) {
    id identifier team { id key } state { id type }
    issueLabels: labels(first: ${LABEL_PAGE}) { nodes { id name parent { name } } }
  }
  team(id: $teamId) {
    teamLabels: labels(first: 250) { nodes { id name isGroup parent { name } } }
    states(first: 100) { nodes { id name type position } }
  }
}`;

/**
 * Every label of one issue, paged. `applyWorkState` reads it when the
 * write-read's label page came back full, which may not be all of them: the
 * write replaces the whole set, so a short read would strip the rest.
 */
export const ISSUE_LABELS_QUERY = `query FlowIssueLabels($id: String!, $first: Int!, $after: String) {
  issue(id: $id) {
    id identifier team { id key }
    pagedLabels: labels(first: $first, after: $after) { pageInfo { hasNextPage endCursor } nodes { id name parent { name } } }
  }
}`;

/** The read `comment` takes to confirm the item is the team's before posting. */
export const COMMENT_TARGET_QUERY = `query FlowCommentTarget($id: String!) {
  issue(id: $id) { id identifier team { id key } }
}`;

/** The one write `applyWorkState` sends: labels and state together. */
export const ISSUE_UPDATE_MUTATION = `mutation FlowApplyWorkState($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success }
}`;

/** A comment, body as a variable. */
export const COMMENT_MUTATION = `mutation FlowComment($issueId: String!, $body: String!) {
  commentCreate(input: { issueId: $issueId, body: $body }) { success }
}`;

/**
 * The read `createItem` takes before it writes: the team's labels. The
 * connection carries an alias, because Composio renames a field asked for
 * twice (labels_1, labels_2), and a missing connection must be a failed read,
 * never "the team has no labels".
 */
export const CREATE_READ_QUERY = `query FlowCreateRead($teamId: String!) {
  team(id: $teamId) {
    createLabels: labels(first: 250) { nodes { id name isGroup parent { name } } }
  }
}`;

/** One of the team's projects by exact name (a filtered read: no page limit to miss it). */
export const CREATE_PROJECT_QUERY = `query FlowCreateProject($teamId: String!, $name: String!) {
  team(id: $teamId) {
    createProjects: projects(first: 2, filter: { name: { eq: $name } }) { nodes { id name } }
  }
}`;

/** One of the team's projects by id. */
export const CREATE_PROJECT_BY_ID_QUERY = `query FlowCreateProjectById($teamId: String!, $id: ID!) {
  team(id: $teamId) {
    createProjects: projects(first: 2, filter: { id: { eq: $id } }) { nodes { id name } }
  }
}`;

/** The one write `createItem` sends. Its input carries a client-chosen `id`. */
export const CREATE_ITEM_MUTATION = `mutation FlowCreateItem($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier url } }
}`;

/** The read after a create that did not answer: did the issue with that id land? */
export const CREATED_READ_QUERY = `query FlowCreatedRead($id: String!) {
  issue(id: $id) { id identifier url archivedAt state { type } team { id key } }
}`;

/** How many closed or archived items one key may pass over before a create gives up. */
const KEY_CHAIN_MAX = 20;

/** A UUID, for telling a project id from a project name. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The issue id a create sends: derived from the team and the idempotency key
 * when there is one (the same key in the same team always names the same
 * issue, so Linear refuses a second insert with "already exists"), else
 * random. Linear takes a client-supplied UUID on `issueCreate` (recorded
 * 2026-09-26). Issue ids are unique across ALL of Linear, so the team id is in
 * the hash: a short human key such as `export-csv` in another team or another
 * workspace must never name this team's issue.
 *
 * @param key - The idempotency key (or its chained form), if any.
 * @param teamId - The configured team's Linear id.
 * @returns A version-4-shaped UUID.
 */
export function createIdFor(key: string | undefined, teamId: string): string {
  if (key === undefined) return randomUUID();
  const hex = createHash('sha256').update(`flow:create:${teamId}:${key}`).digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The account the adapter acts as. */
export const VIEWER_QUERY = `query FlowViewer { viewer { id name } }`;

/** Resolve the team id from its key. */
export const TEAM_BY_KEY_QUERY = `query FlowTeamByKey($key: String!) {
  teams(filter: { key: { eq: $key } }) { nodes { id key } }
}`;

/** Resolve the team key from its id. */
export const TEAM_BY_ID_QUERY = `query FlowTeamById($teamId: String!) {
  team(id: $teamId) { id key }
}`;

/** Entries per page of a saved view (no relations, so cheap). */
export const VIEW_PAGE_SIZE = 100;

/**
 * A saved issue view in its manual order (contract 3.4.0). A custom view has
 * no order of its own: its Manual order is `Issue.sortOrder` ascending, the
 * workspace-wide position every manually ordered list shares (introspected
 * and read 2026-11-23). `modelName` tells an issue view from a project view.
 */
export const VIEW_ISSUES_QUERY = `query FlowViewIssues($id: String!, $first: Int!, $after: String) {
  customView(id: $id) {
    modelName
    issues(first: $first, after: $after, sort: [{ manual: { order: Ascending } }]) {
      pageInfo { hasNextPage endCursor }
      nodes { id identifier title sortOrder }
    }
  }
}`;

/** A saved project view in its manual order: `Project.sortOrder` ascending (contract 3.4.0). */
export const VIEW_PROJECTS_QUERY = `query FlowViewProjects($id: String!, $first: Int!, $after: String) {
  customView(id: $id) {
    modelName
    projects(first: $first, after: $after, sort: [{ manual: { order: Ascending } }]) {
      pageInfo { hasNextPage endCursor }
      nodes { id name sortOrder }
    }
  }
}`;

/** Project ids per page of {@link TEAM_PROJECTS_QUERY}. */
export const TEAM_PROJECTS_PAGE_SIZE = 250;

/**
 * Every project of the team, any status: the only projects a project view
 * entry or a project position write may name. `Project.sortOrder` is shared
 * by the whole workspace, so a write to another team's project would renumber
 * it in that team's lists too.
 */
export const TEAM_PROJECTS_QUERY = `query FlowTeamProjects($teamId: String!, $first: Int!, $after: String) {
  team(id: $teamId) {
    projects(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id }
    }
  }
}`;

/** One issue's position, and nothing else (contract 3.4.0). */
export const ISSUE_POSITION_MUTATION = `mutation FlowIssuePosition($id: String!, $sortOrder: Float!) {
  issueUpdate(id: $id, input: { sortOrder: $sortOrder }) { success }
}`;

/**
 * One project's position, and nothing else (contract 3.4.0). Linear reads a
 * `sortOrder` of exactly 0 as "append", so flow never sends 0.
 */
export const PROJECT_POSITION_MUTATION = `mutation FlowProjectPosition($id: String!, $sortOrder: Float!) {
  projectUpdate(id: $id, input: { sortOrder: $sortOrder }) { success }
}`;

// ---------------------------------------------------------------------------
// Response shapes (only the fields read).
// ---------------------------------------------------------------------------

/** A label on an issue, as Linear returns it: a leaf plus its group. */
interface RawLabel {
  id: string;
  name: string;
  isGroup?: boolean;
  parent?: { name: string } | null;
}

/** An issue node from {@link SNAPSHOT_CORE_QUERY} or {@link ITEM_QUERY}. */
interface RawIssue {
  id: string;
  identifier: string;
  title?: string | null;
  description?: string | null;
  priority?: number | null;
  estimate?: number | null;
  dueDate?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  state?: { name?: string | null; type?: string | null } | null;
  assignee?: { id?: string | null } | null;
  parent?: { identifier?: string | null } | null;
  labels?: { nodes?: RawLabel[] | null } | null;
  project?: RawProject | null;
  team?: { id?: string | null; key?: string | null } | null;
  comments?: { nodes?: RawComment[] | null } | null;
  /** The issue's web address (snapshot pull 1 only), which names the workspace. */
  url?: string | null;
  archivedAt?: string | null;
}

/** An issue node's relation graph. */
interface RawRelations {
  identifier: string;
  relations?: { nodes?: { type?: string; relatedIssue?: { identifier?: string } | null }[] } | null;
  inverseRelations?: { nodes?: { type?: string; issue?: { identifier?: string } | null }[] } | null;
  children?: { nodes?: { identifier?: string }[] } | null;
}

/** A project node. */
interface RawProject {
  id: string;
  name?: string | null;
  state?: string | null;
  status?: { type?: string | null } | null;
  lead?: { id?: string | null } | null;
}

/** One project relation, as Linear returns it from either side. */
interface RawProjectRelation {
  type?: string | null;
  anchorType?: string | null;
  relatedAnchorType?: string | null;
  project?: { id?: string | null } | null;
  relatedProject?: { id?: string | null } | null;
}

/** A project node from {@link PROJECT_INFO_QUERY}. */
export interface RawProjectInfo {
  id: string;
  name?: string | null;
  slugId?: string | null;
  description?: string | null;
  priority?: number | null;
  targetDate?: string | null;
  createdAt?: string | null;
  sortOrder?: number | null;
  status?: { type?: string | null } | null;
  labels?: { nodes?: RawLabel[] | null; pageInfo?: RawNestedPage | null } | null;
  relations?: { nodes?: RawProjectRelation[] | null; pageInfo?: RawNestedPage | null } | null;
  inverseRelations?: {
    nodes?: RawProjectRelation[] | null;
    pageInfo?: RawNestedPage | null;
  } | null;
}

/** Whether a nested list on a project node had more than one read returned. */
interface RawNestedPage {
  hasNextPage?: boolean | null;
}

/** What {@link PIN_QUERY} returns for one issue. */
export interface RawPinRead {
  identifier?: string | null;
  createdAt?: string | null;
  creator?: RawNamedUser | null;
  botActor?: { type?: string | null } | null;
  history?: RawPage<RawPinEvent> | null;
  comments?: { nodes?: RawComment[] | null } | null;
}

/** One history event of {@link PIN_QUERY}. */
interface RawPinEvent {
  createdAt?: string | null;
  actor?: RawNamedUser | null;
  botActor?: { type?: string | null } | null;
  addedLabels?: RawLabel[] | null;
}

/** A user with their display name. */
type RawNamedUser = RawUser & { name?: string | null };

/** A user, with what their trust is read from ({@link USER_TRUST_FIELDS}). */
interface RawUser {
  id?: string | null;
  active?: boolean | null;
  guest?: boolean | null;
  app?: boolean | null;
  teams?: { nodes?: ({ id?: string | null } | null)[] | null } | null;
}

/** A comment node. */
interface RawComment {
  id: string;
  body?: string | null;
  createdAt?: string | null;
  user?: RawUser | null;
  botActor?: { type?: string | null } | null;
}

/**
 * Whether Linear's own account record says a comment's author is a member of
 * the workspace: a user that is active, not a guest and not an app. A comment
 * with no user (an integration's, or one synced in from Slack or email) and
 * any field Linear left out read as not trusted.
 *
 * @param user - The comment's `user` node.
 * @returns `true` only for an active, non-guest, non-app user with an id.
 */
export function isMemberUser(user: RawComment['user']): boolean {
  return (
    typeof user?.id === 'string' &&
    user.id !== '' &&
    user.active === true &&
    user.guest === false &&
    user.app === false
  );
}

/**
 * Whether a comment's author is trusted (contract 3.0.0): a workspace member
 * by {@link isMemberUser} who is also on the configured team (DOR-3677), with
 * no app recorded as its writer. When Linear records an app, the comment
 * carries a `botActor` and is not trusted. An app or agent using a member's
 * login or API key may leave no such record, and then reads as the member (see
 * `adapters/SPEC.md`). A `botActor` field Linear left out reads as not trusted.
 *
 * @param node - The comment node, read with {@link COMMENT_TRUST_FIELDS}.
 * @param teamId - The configured team's Linear id.
 * @returns `true` only for a comment from a team member's account with no app recorded.
 */
export function isTrustedComment(
  node: Pick<RawComment, 'user' | 'botActor'>,
  teamId: string
): boolean {
  return (
    isMemberUser(node.user) &&
    (node.user?.teams?.nodes ?? []).some((team) => team?.id === teamId) &&
    node.botActor === null
  );
}

/** A page of a connection. */
interface RawPage<T> {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
  nodes?: T[] | null;
}

/** One entry of a saved view, issue or project. */
interface RawViewNode {
  id?: string;
  identifier?: string;
  title?: string;
  name?: string;
  sortOrder?: number;
}

/** What {@link VIEW_ISSUES_QUERY} and {@link VIEW_PROJECTS_QUERY} return. */
interface RawView {
  modelName?: string;
  issues?: RawPage<RawViewNode> | null;
  projects?: RawPage<RawViewNode> | null;
}

/** What {@link WRITE_READ_QUERY} returns. */
interface WriteReadResponse {
  issue?: (RawIssue & { issueLabels?: RawPage<RawLabel> | null }) | null;
  team?: {
    teamLabels?: RawPage<RawLabel> | null;
    states?: RawPage<{ id: string; name?: string; type: string; position: number }> | null;
  } | null;
}

/** What {@link ISSUE_LABELS_QUERY} returns. */
interface IssueLabelsResponse {
  issue?: (RawIssue & { pagedLabels?: RawPage<RawLabel> | null }) | null;
}

/** The configured team, resolved. */
interface Team {
  id: string;
  key: string;
}

// ---------------------------------------------------------------------------
// Pure normalization (exported for tests).
// ---------------------------------------------------------------------------

/**
 * Map a Linear state type to a flow state category: the five categories map to
 * themselves, `triage` (the un-triaged holding state) to `backlog`,
 * `duplicate` (closed as a duplicate) to `canceled`, and any other type to
 * `null`, which flow cannot represent.
 *
 * @param type - Linear's `state.type`.
 * @returns The category, or `null`.
 */
export function stateCategoryOf(type: unknown): StateCategory | null {
  switch (type) {
    case 'triage':
    case 'backlog':
      return 'backlog';
    case 'unstarted':
    case 'started':
    case 'completed':
    case 'canceled':
      return type;
    case 'duplicate':
      return 'canceled';
    default:
      return null;
  }
}

/**
 * Map a Linear project status to a flow state category. `planned` is not
 * started yet (`unstarted`); `paused` is open but not active (`backlog`).
 *
 * @param project - The project node.
 * @returns The category, or `undefined` when Linear gives none.
 */
export function projectCategoryOf(project: RawProject): StateCategory | undefined {
  switch (project.status?.type ?? project.state) {
    case 'backlog':
    case 'paused':
      return 'backlog';
    case 'planned':
      return 'unstarted';
    case 'started':
      return 'started';
    case 'completed':
      return 'completed';
    case 'canceled':
      return 'canceled';
    default:
      return undefined;
  }
}

/**
 * Re-namespace a label: a grouped leaf becomes `group/leaf`; a leaf with no
 * group stays bare.
 *
 * @param label - The label as Linear returns it.
 * @returns The generic label string.
 */
export function namespacedLabel(label: RawLabel): string {
  const group = label.parent?.name;
  return group ? `${group}/${label.name}` : label.name;
}

/**
 * Normalize a project node.
 *
 * @param project - The project node.
 * @returns The generic project.
 */
export function normalizeProject(project: RawProject): WorkItemProject {
  const out: WorkItemProject = { id: project.id, name: project.name ?? '' };
  const category = projectCategoryOf(project);
  if (category !== undefined) out.stateCategory = category;
  if (project.lead?.id) out.lead = project.lead.id;
  return out;
}

/**
 * Normalize an issue's relation graph into identifiers.
 *
 * @param raw - The relation fields, or `undefined` when none were read.
 * @returns The generic relations (empty arrays when unknown).
 */
export function normalizeRelations(
  raw: RawRelations | RawIssue | undefined
): WorkItem['relations'] {
  const relations: WorkItem['relations'] = {
    blocks: [],
    blockedBy: [],
    children: [],
    relatedTo: [],
  };
  const add = (list: string[], id: string | undefined) => {
    if (id && !list.includes(id)) list.push(id);
  };
  const graph = raw as RawRelations | undefined;
  for (const edge of graph?.relations?.nodes ?? []) {
    const other = edge.relatedIssue?.identifier;
    if (edge.type === 'blocks') add(relations.blocks, other);
    else if (edge.type === 'related') add(relations.relatedTo, other);
    else if (edge.type === 'duplicate' && other) relations.duplicateOf = other;
  }
  for (const edge of graph?.inverseRelations?.nodes ?? []) {
    const other = edge.issue?.identifier;
    if (edge.type === 'blocks') add(relations.blockedBy, other);
    else if (edge.type === 'related') add(relations.relatedTo, other);
  }
  for (const child of graph?.children?.nodes ?? []) add(relations.children, child.identifier);
  return relations;
}

/**
 * Normalize one issue into a {@link WorkItem}.
 *
 * @param node - The issue's core fields.
 * @param relations - Its relation graph, when read.
 * @param project - Its project, normalized, when known.
 * @returns The item, or `null` when its state type is one flow does not know.
 */
export function normalizeIssue(
  node: RawIssue,
  relations: RawRelations | RawIssue | undefined,
  project: WorkItemProject | undefined
): WorkItem | null {
  const category = stateCategoryOf(node.state?.type);
  if (category === null) return null;
  const labels = [...new Set((node.labels?.nodes ?? []).map(namespacedLabel))];
  const typeLeaf = labels
    .filter((label) => label.startsWith('type/'))
    .map((label) => label.slice('type/'.length))
    .find((leaf): leaf is WorkItem['type'] => WORK_ITEM_TYPES.includes(leaf));
  const disposition = labels
    .filter((label) => label.startsWith('agent/'))
    .map((label) => label.slice('agent/'.length))
    .find((leaf): leaf is NonNullable<WorkItem['agentDisposition']> =>
      (DISPOSITIONS as readonly string[]).includes(leaf)
    );

  const item: WorkItem = {
    id: node.id,
    identifier: node.identifier,
    title: node.title ?? '',
    description: node.description ?? '',
    // WorkItem.type is required; an item with no type/* label reads as a task,
    // and the audit (GRM-1) reports the missing label from `labels`.
    type: typeLeaf ?? 'task',
    stateCategory: category,
    stateName: node.state?.name ?? '',
    parent: node.parent?.identifier ?? null,
    relations: normalizeRelations(relations),
    labels,
  };
  const priority = node.priority;
  if (
    typeof priority === 'number' &&
    Number.isInteger(priority) &&
    priority >= 0 &&
    priority <= 4
  ) {
    item.priority = priority as WorkItem['priority'];
  }
  if (typeof node.estimate === 'number' && Number.isFinite(node.estimate) && node.estimate >= 0) {
    item.size = node.estimate;
  }
  if (project !== undefined) item.project = project;
  if (node.assignee?.id) item.assignee = node.assignee.id;
  if (disposition !== undefined) item.agentDisposition = disposition;
  if (typeof node.createdAt === 'string') item.createdAt = node.createdAt;
  if (typeof node.updatedAt === 'string') item.updatedAt = node.updatedAt;
  if (typeof node.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(node.dueDate)) {
    item.dueDate = node.dueDate;
  }
  // Triage folds into `backlog` above; the work order still needs to see it.
  if (node.state?.type === 'triage') item.triage = true;
  return item;
}

/** Linear project status types the work order knows. */
const PROJECT_STATUSES = new Set<string>([
  'started',
  'planned',
  'paused',
  'backlog',
  'completed',
  'canceled',
]);

/**
 * The ids of the projects a project waits on, from its relations in both
 * directions. Linear records a dependency with an anchor on each side; the
 * side anchored at its `end` must finish before the side anchored at its
 * `start` begins, so the `start` side waits on the `end` side. Any other
 * relation (or anchors that do not say who waits) is not a dependency.
 *
 * @param node - The project node.
 * @returns The blocking project ids, sorted, without repeats.
 */
export function projectBlockers(node: RawProjectInfo): string[] {
  const out = new Set<string>();
  const edges = [...(node.relations?.nodes ?? []), ...(node.inverseRelations?.nodes ?? [])];
  for (const edge of edges) {
    if (edge?.type !== 'dependency') continue;
    const own = edge.project?.id;
    const related = edge.relatedProject?.id;
    if (!own || !related) continue;
    let blocker: string | undefined;
    let waiter: string | undefined;
    if (edge.anchorType === 'end' && edge.relatedAnchorType === 'start') {
      blocker = own;
      waiter = related;
    } else if (edge.anchorType === 'start' && edge.relatedAnchorType === 'end') {
      blocker = related;
      waiter = own;
    }
    if (waiter === node.id && blocker !== undefined && blocker !== node.id) out.add(blocker);
  }
  return [...out].sort();
}

/**
 * Normalize a project node into the work order's {@link ProjectInfo}, or
 * `null` when Linear gives no status flow knows.
 *
 * @param node - The project node.
 * @returns The project, or `null`.
 */
export function normalizeProjectInfo(node: RawProjectInfo): ProjectInfo | null {
  const status = node.status?.type;
  if (typeof status !== 'string' || !PROJECT_STATUSES.has(status)) return null;
  const out: ProjectInfo = {
    id: node.id,
    name: node.name ?? '',
    slugId: node.slugId ?? node.id,
    statusType: status as ProjectInfo['statusType'],
    labels: [...new Set((node.labels?.nodes ?? []).map(namespacedLabel))],
    blockedBy: projectBlockers(node),
  };
  const p = node.priority;
  if (typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 4) {
    out.priority = p as NonNullable<ProjectInfo['priority']>;
  }
  if (typeof node.targetDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(node.targetDate)) {
    out.targetDate = node.targetDate;
  }
  if (typeof node.createdAt === 'string') out.createdAt = node.createdAt;
  if (typeof node.sortOrder === 'number' && Number.isFinite(node.sortOrder)) {
    out.sortOrder = node.sortOrder;
  }
  const pinReason = projectPinReason(node.description);
  if (pinReason !== undefined) out.pinReason = pinReason;
  return out;
}

/**
 * Why a project is pinned: the rest of the first line of its description that
 * starts with `pin:`, the same marker an issue's pin comment uses.
 *
 * @param description - The project's description.
 * @returns The reason, or `undefined` when no line gives one.
 */
export function projectPinReason(description: string | null | undefined): string | undefined {
  if (typeof description !== 'string') return undefined;
  const line = description.split(/\r?\n/).find((text) => /^\s*pin:/i.test(text));
  const reason = line?.replace(/^\s*pin:/i, '').trim();
  return reason === undefined || reason === '' ? undefined : reason;
}

/** The bare label the work order reads as a pin. */
const PIN_LABEL = 'pin';

/** Whether a history event added the bare `pin` label. */
function addsPin(event: RawPinEvent | null | undefined): boolean {
  return (event?.addedLabels ?? []).some((label) => namespacedLabel(label) === PIN_LABEL);
}

/**
 * Read who pinned an item and why: the latest history event that added the
 * bare `pin` label (its actor and time, and whether it was added from a team
 * member's account, by them or by an app or agent working for them, with no app
 * recorded as adding it), and the latest team member's comment whose text
 * starts with `pin:` (the rest of its first line is the reason). Both are
 * trusted by {@link isTrustedComment}'s rule.
 *
 * With no such event in the whole history, the item was created with the
 * label, so its creator set it. With more history than was read, nobody is
 * known to have set it, so the pin is not trusted.
 *
 * @param read - The issue as {@link PIN_QUERY} returns it.
 * @param teamId - The configured team's Linear id.
 * @returns The pin record.
 */
export function pinInfoOf(read: RawPinRead | null | undefined, teamId: string): PinInfo {
  const pin: PinInfo = {};
  const added = (read?.history?.nodes ?? [])
    .filter(addsPin)
    .filter((event) => typeof event.createdAt === 'string')
    .sort((a, b) => (b.createdAt as string).localeCompare(a.createdAt as string))[0];
  if (added !== undefined) {
    if (added.actor?.id) pin.actor = added.actor.id;
    if (added.actor?.name) pin.actorName = added.actor.name;
    pin.at = added.createdAt as string;
    pin.actorIsTrusted = isTrustedComment({ user: added.actor, botActor: added.botActor }, teamId);
  } else if (read?.history?.pageInfo?.hasNextPage === true) {
    pin.actorIsTrusted = false;
  } else if (read?.creator !== undefined) {
    if (read.creator?.id) pin.actor = read.creator.id;
    if (read.creator?.name) pin.actorName = read.creator.name;
    if (read.createdAt) pin.at = read.createdAt;
    pin.actorIsTrusted = isTrustedComment({ user: read.creator, botActor: read.botActor }, teamId);
  }
  const comment = (read?.comments?.nodes ?? [])
    .filter(
      (node) =>
        typeof node?.body === 'string' &&
        /^\s*pin:/i.test(node.body) &&
        isTrustedComment(node, teamId)
    )
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
  if (comment !== undefined) {
    const reason = (comment.body as string)
      .replace(/^\s*pin:/i, '')
      .split('\n')[0]
      .trim();
    if (reason !== '') pin.reason = reason;
  }
  return pin;
}

// ---------------------------------------------------------------------------
// The adapter.
// ---------------------------------------------------------------------------

/**
 * The team's page in Linear, from any issue's address
 * (`https://linear.app/<workspace>/issue/KEY-1/…` gives
 * `https://linear.app/<workspace>/team/KEY`), or `null` when no issue has one.
 *
 * @param nodes - The snapshot's issues.
 * @param key - The team key.
 * @returns The team's address, or `null`.
 */
export function teamUrl(nodes: readonly { url?: string | null }[], key: string): string | null {
  for (const node of nodes) {
    const match = /^(https:\/\/linear\.app\/[^/]+)\/issue\//.exec(node.url ?? '');
    if (match !== null) return `${match[1]}/team/${encodeURIComponent(key)}`;
  }
  return null;
}

/**
 * Words a refused or expired sign-in leaves in Composio's or Linear's answer: an
 * HTTP 401 or 403, Linear's `AUTHENTICATION_ERROR`, or a connection Composio
 * says is expired, revoked or inactive.
 */
const AUTH_FAILURE =
  /\b(?:401|403)\b|unauthori[sz]ed|forbidden|authenticat(?:e|ion)[_ ](?:error|failed|required)|not authenticated|re-?authenticate|invalid (?:api[_ ]key|token|credentials?)|(?:token|credentials?|connection|connected account)[^.]{0,40}\b(?:expired|revoked|inactive|disabled|not active)\b|no (?:active )?connected account/i;

/**
 * Whether a failure's words say the sign-in is gone (`auth`), which only a
 * person can fix, or anything else (`unreachable`), which a retry fixes.
 *
 * @param detail - The failure's text (stderr, Composio's error, Linear's error).
 * @returns The kind.
 */
export function trackerErrorKind(detail: string): TrackerErrorKind {
  if (/RATELIMITED|RATE_LIMIT|rate[ -]?limit|\b429\b/i.test(detail)) return 'rate-limited';
  return AUTH_FAILURE.test(detail) ? 'auth' : 'unreachable';
}

/** Reset times from known response fields and headers, converted without retaining the response. */
export function retryAtOf(value: unknown, now = Date.now(), depth = 0): string | undefined {
  if (depth > 8) return undefined;
  if (value === null || typeof value !== 'object') return undefined;
  const body = value as Record<string, unknown>;
  const headers = Object.fromEntries(
    Object.entries(
      body.headers && typeof body.headers === 'object'
        ? (body.headers as Record<string, unknown>)
        : {}
    ).map(([key, value]) => [key.toLowerCase(), value])
  );
  const times: number[] = [];
  for (const key of [
    'resetAt',
    'retryAt',
    'reset',
    'x-ratelimit-requests-reset',
    'x-ratelimit-complexity-reset',
    'x-ratelimit-endpoint-requests-reset',
  ]) {
    const raw = body[key] ?? headers[key];
    const numeric =
      typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw))
        ? Number(raw)
        : NaN;
    const parsed = Number.isFinite(numeric)
      ? numeric < 1e12
        ? numeric * 1000
        : numeric
      : typeof raw === 'string'
        ? Date.parse(raw)
        : NaN;
    if (Number.isFinite(parsed)) times.push(parsed);
  }
  const retry = body.retryAfter ?? headers['retry-after'] ?? headers['Retry-After'];
  if (typeof retry === 'number' || (typeof retry === 'string' && /^\d+(?:\.\d+)?$/.test(retry)))
    times.push(now + Number(retry) * 1000);
  else if (typeof retry === 'string' && Number.isFinite(Date.parse(retry)))
    times.push(Date.parse(retry));
  for (const key of ['error', 'response', 'extensions', 'data']) {
    if (body[key] && typeof body[key] === 'object' && body[key] !== value) {
      const nested = retryAtOf(body[key], now, depth + 1);
      if (nested) times.push(Date.parse(nested));
    }
  }
  if (Array.isArray(body.errors))
    for (const error of body.errors.slice(0, 100)) {
      const nested = retryAtOf(error, now, depth + 1);
      if (nested) times.push(Date.parse(nested));
    }
  const future = times.filter((n) => n > now && n <= 8.64e15);
  return future.length ? new Date(Math.max(...future)).toISOString() : undefined;
}

/** Only shipped constant queries may use the read route. Never infer permission from arbitrary text. */
export function readDocument(query: string): string {
  const reads = [
    SNAPSHOT_CORE_QUERY,
    SNAPSHOT_RELATIONS_QUERY,
    SNAPSHOT_CLOSED_QUERY,
    PANEL_CHANGES_QUERY,
    PROJECTS_QUERY,
    PROJECT_INFO_QUERY,
    PIN_QUERY,
    PIN_HISTORY_QUERY,
    ITEM_QUERY,
    ITEM_WITH_COMMENTS_QUERY,
    INBOX_QUERY,
    WRITE_READ_QUERY,
    ISSUE_LABELS_QUERY,
    COMMENT_TARGET_QUERY,
    CREATE_READ_QUERY,
    CREATE_PROJECT_QUERY,
    CREATE_PROJECT_BY_ID_QUERY,
    CREATED_READ_QUERY,
    VIEWER_QUERY,
    TEAM_BY_KEY_QUERY,
    TEAM_BY_ID_QUERY,
    VIEW_ISSUES_QUERY,
    VIEW_PROJECTS_QUERY,
    TEAM_PROJECTS_QUERY,
  ];
  if (!reads.includes(query) || !/^query\s/.test(query))
    throw new ConfigError('The tracker read route accepts only shipped queries.');
  return query;
}

/**
 * Strip terminal color codes, collapse whitespace, cut to a readable length and
 * hide the account handle.
 */
function cleanMessage(text: string, secrets: readonly string[]): string {
  let out = text
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Composio appends a long "EXPLANATION" of how to fix a query; the message before it is the error.
  out = out.split(' | EXPLANATION:')[0];
  for (const secret of secrets) if (secret) out = out.split(secret).join('<trackerAccount>');
  return out.length > 400 ? `${out.slice(0, 400)}…` : out;
}

/**
 * Refuse an issue that is missing or belongs to another team; flow acts only
 * on its own team's items.
 *
 * @param issue - The issue as read, or null.
 * @param identifier - What the caller asked for, for the message.
 * @param team - The configured team.
 * @returns The issue.
 * @throws {PreconditionError} When missing or foreign.
 */
function ownIssue<T extends RawIssue>(
  issue: T | null | undefined,
  identifier: string,
  team: Team
): T {
  if (issue === null || issue === undefined) {
    throw new PreconditionError(`${identifier} was not found in Linear`);
  }
  if (issue.team?.id !== team.id || !issue.identifier.startsWith(`${team.key}-`)) {
    throw new PreconditionError(
      `${issue.identifier} belongs to another Linear team, not ${team.key}; flow only acts on its own team`
    );
  }
  return issue;
}

/**
 * Build the Linear code adapter.
 *
 * @param ctx - The CLI's context: config, secrets, transport and warning sink.
 * @returns The adapter.
 * @throws {ConfigError} When `secrets.trackerAccount` is not set.
 */
export function createAdapter(ctx: AdapterContext): CodeAdapter {
  const account = ctx.secrets.trackerAccount;
  if (account === undefined || account === '') {
    throw new ConfigError(
      'the Linear adapter needs secrets.trackerAccount (the Composio account flow acts as); set it in .agents/flow/config.local.json or FLOW_TRACKER_ACCOUNT'
    );
  }
  const { transport, warn } = ctx;
  const configuredTeam = ctx.config.connection.team;
  let panelDeadline = 0;
  let responseRetryAt: string | undefined;

  /** Run one Composio slug and return its (possibly spilled) envelope's `data`. */
  async function execute(slug: string, input: Record<string, unknown>): Promise<unknown> {
    if (panelDeadline > 0 && Date.now() >= panelDeadline)
      throw new TrackerError('Panel read reached its time budget.', { kind: 'read-limit' });
    const result = await transport.run(
      'composio',
      ['execute', slug, '--account', account as string, '-d', JSON.stringify(input)],
      panelDeadline > 0 ? { timeoutMs: 15_000 } : undefined
    );
    if (result.code !== 0) {
      let metadata: unknown;
      try {
        metadata = JSON.parse(result.stdout);
      } catch {
        /* Some transports return only stderr. */
      }
      const detail = result.stderr || result.stdout;
      throw new TrackerError(
        `composio ${slug} failed (exit ${result.code}): ${cleanMessage(detail, [account as string])}`,
        { kind: trackerErrorKind(detail), retryAt: retryAtOf(metadata) }
      );
    }
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    } catch {
      throw new TrackerError(`composio ${slug} did not answer with JSON`);
    }
    if (envelope.storedInFile === true) {
      const file = envelope.outputFilePath;
      if (typeof file !== 'string') {
        throw new TrackerError(`composio ${slug} spilled its answer to a file but named none`);
      }
      try {
        envelope = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      } catch (error) {
        throw new TrackerError(
          `composio ${slug} spilled its answer to ${file}, which could not be read: ${(error as Error).message}`
        );
      }
    }
    responseRetryAt = retryAtOf(envelope);
    if (envelope.successful !== true) {
      const detail =
        typeof envelope.error === 'string' ? envelope.error : JSON.stringify(envelope.error ?? {});
      throw new TrackerError(
        `Linear refused the request: ${cleanMessage(detail, [account as string])}`,
        { kind: trackerErrorKind(detail), retryAt: retryAtOf(envelope) }
      );
    }
    return envelope.data;
  }

  /**
   * Run one GraphQL document with variables and return `.data.data`, typed by
   * the caller as the shape its document selects (every field optional, since
   * Linear may leave any of them null).
   */
  async function graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    mutation = false
  ): Promise<T> {
    if (!mutation) readDocument(query);
    else if (
      ![
        ISSUE_UPDATE_MUTATION,
        COMMENT_MUTATION,
        CREATE_ITEM_MUTATION,
        ISSUE_POSITION_MUTATION,
        PROJECT_POSITION_MUTATION,
      ].includes(query)
    )
      throw new ConfigError('Unknown tracker mutation.');
    const data = (await execute(GRAPHQL_SLUG, { query_or_mutation: query, variables })) as {
      data?: unknown;
      errors?: unknown;
    } | null;
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      const first = data.errors[0] as {
        message?: unknown;
        extensions?: { code?: unknown; [key: string]: unknown };
      };
      const message = String(first?.message ?? 'unknown');
      const code = data.errors.map((error) => JSON.stringify(error)).join(' ');
      const resetTimes = [responseRetryAt, ...data.errors.map((error) => retryAtOf(error))].filter(
        (v): v is string => typeof v === 'string'
      );
      const retryAt = resetTimes.length
        ? new Date(Math.max(...resetTimes.map(Date.parse))).toISOString()
        : undefined;
      throw new TrackerError(
        `Linear returned an error: ${cleanMessage(message, [account as string])}`,
        { kind: trackerErrorKind(`${code} ${message}`), retryAt }
      );
    }
    if (
      data === null ||
      typeof data !== 'object' ||
      data.data === null ||
      typeof data.data !== 'object'
    ) {
      throw new TrackerError('Linear returned no data');
    }
    return data.data as T;
  }

  /**
   * The issue a create with this id made, whether it is still open, or `null`
   * when none landed. Linear's "Entity not found" is the null answer; any other
   * failure throws. An archived issue is still readable by id, and counts as
   * closed.
   */
  async function createdIssue(
    id: string,
    own: Team
  ): Promise<(CreatedItem & { open: boolean }) | null> {
    let data: {
      issue?: {
        id?: string;
        identifier?: string;
        url?: string;
        archivedAt?: string | null;
        state?: { type?: string | null } | null;
        team?: RawIssue['team'];
      } | null;
    };
    try {
      data = await graphql(CREATED_READ_QUERY, { id });
    } catch (error) {
      if (error instanceof TrackerError && /Entity not found/.test(error.message)) return null;
      throw error;
    }
    const issue = data.issue;
    if (!issue?.id || !issue.identifier || !issue.url) return null;
    ownIssue(issue as RawIssue, issue.identifier, own);
    const type = issue.state?.type;
    const open = !issue.archivedAt && type !== 'completed' && type !== 'canceled';
    return { id: issue.id, identifier: issue.identifier, url: issue.url, open };
  }

  let teamPromise: Promise<Team> | undefined;
  /** The configured team, with its id resolved from its key (or the reverse). */
  function team(): Promise<Team> {
    teamPromise ??= (async () => {
      const { id, key } = configuredTeam;
      if (id && key) return { id, key };
      if (id) {
        const data = await graphql<{ team?: { key?: string } | null }>(TEAM_BY_ID_QUERY, {
          teamId: id,
        });
        if (!data.team?.key)
          throw new ConfigError(`no Linear team has the id in connection.team.id`);
        return { id, key: data.team.key };
      }
      if (key) {
        const data = await graphql<{ teams?: RawPage<Team> | null }>(TEAM_BY_KEY_QUERY, { key });
        const found = data.teams?.nodes ?? [];
        const match = found.find((node) => node.key === key);
        if (match === undefined) {
          throw new ConfigError(
            `no Linear team with the key ${key} is visible to the configured account; check connection.team.key`
          );
        }
        return { id: match.id, key };
      }
      throw new ConfigError(
        'connection.team.key is not set, so flow does not know which Linear team to read; run /flow:init'
      );
    })();
    return teamPromise;
  }

  let teamProjectsPromise: Promise<ReadonlySet<string>> | undefined;

  /** The ids of every project of the team, any status; read once per adapter. */
  function teamProjects(): Promise<ReadonlySet<string>> {
    teamProjectsPromise ??= (async () => {
      const { id: teamId } = await team();
      const ids = new Set<string>();
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data: { team?: { projects?: RawPage<{ id?: string }> | null } | null } =
          await graphql(TEAM_PROJECTS_QUERY, { teamId, first: TEAM_PROJECTS_PAGE_SIZE, after });
        const connection = data.team?.projects;
        if (connection === undefined || connection === null) {
          throw new TrackerError('Linear returned no team projects; check connection.team.id');
        }
        for (const node of connection.nodes ?? []) {
          if (typeof node.id === 'string') ids.add(node.id);
        }
        if (connection.pageInfo?.hasNextPage !== true) return ids;
        after = connection.pageInfo.endCursor ?? null;
        if (after === null)
          throw new TrackerError('Linear said there was another page but gave no cursor');
      }
      throw new TrackerError(
        `the team has more than ${MAX_PAGES} pages of projects; flow stopped reading`
      );
    })();
    // A failed read is not kept: the next call tries again.
    teamProjectsPromise.catch(() => {
      teamProjectsPromise = undefined;
    });
    return teamProjectsPromise;
  }

  /** Pull every page of a team-scoped issue connection. */
  async function paginate<T>(
    query: string,
    teamId: string,
    first: number,
    maxPages = MAX_PAGES
  ): Promise<T[]> {
    const nodes: T[] = [];
    let after: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const data: { team?: { issues?: RawPage<T> | null } | null } = await graphql(query, {
        teamId,
        first,
        after,
      });
      const connection: RawPage<T> | null | undefined = data.team?.issues;
      if (connection === undefined || connection === null) {
        throw new TrackerError('Linear returned no team; check connection.team.id');
      }
      if (
        maxPages !== MAX_PAGES &&
        (!Array.isArray(connection.nodes) ||
          connection.nodes.length > first ||
          typeof connection.pageInfo?.hasNextPage !== 'boolean')
      )
        throw new TrackerError('Incomplete panel baseline page.');
      nodes.push(...(connection.nodes ?? []));
      if (connection.pageInfo?.hasNextPage !== true) return nodes;
      after = connection.pageInfo.endCursor ?? null;
      if (after === null)
        throw new TrackerError('Linear said there was another page but gave no cursor');
    }
    if (maxPages === MAX_PAGES)
      throw new TrackerError(`the backlog is larger than ${MAX_PAGES} pages; flow stopped reading`);
    throw new TrackerError('The panel read reached its page limit; keeping the previous list.', {
      kind: 'read-limit',
    });
  }

  /** Drop every node whose identifier is not the team's, warning once. */
  function inTeam<T extends { identifier: string }>(nodes: T[], key: string, what: string): T[] {
    const prefix = `${key}-`;
    const foreign = nodes.filter((node) => !node.identifier.startsWith(prefix));
    if (foreign.length > 0) {
      warn(
        `Linear returned ${foreign.length} ${what} from outside team ${key} (${foreign.map((node) => node.identifier).join(', ')}); flow left them out`
      );
    }
    return nodes.filter((node) => node.identifier.startsWith(prefix));
  }

  /** The projects with these ids, normalized. */
  async function projects(ids: string[]): Promise<Map<string, WorkItemProject>> {
    const out = new Map<string, WorkItemProject>();
    for (let start = 0; start < ids.length; start += PROJECT_CHUNK) {
      const data = await graphql<{ projects?: RawPage<RawProject> | null }>(PROJECTS_QUERY, {
        ids: ids.slice(start, start + PROJECT_CHUNK),
      });
      for (const node of data.projects?.nodes ?? []) {
        out.set(node.id, normalizeProject(node));
      }
    }
    return out;
  }

  /**
   * Run a read of one issue, turning Linear's "Entity not found" into the
   * missing-item precondition (exit 5) rather than a tracker failure (exit 4).
   */
  async function readOne<T>(
    query: string,
    variables: Record<string, unknown>,
    identifier: string
  ): Promise<T> {
    try {
      return await graphql<T>(query, variables);
    } catch (error) {
      if (error instanceof TrackerError && /Entity not found/.test(error.message)) {
        throw new PreconditionError(`${identifier} was not found in Linear`);
      }
      throw error;
    }
  }

  /**
   * Every label of one issue, read a page at a time until Linear says there
   * are no more. Anything short of that is a failed read, never the set: the
   * caller writes it back whole.
   */
  async function issueLabelsPaged(
    issueId: string,
    identifier: string,
    own: Team
  ): Promise<RawLabel[]> {
    const labels: RawLabel[] = [];
    let after: string | null = null;
    for (let page = 0; page < LABEL_MAX_PAGES; page += 1) {
      const data: IssueLabelsResponse = await readOne<IssueLabelsResponse>(
        ISSUE_LABELS_QUERY,
        { id: issueId, first: LABEL_PAGE, after },
        identifier
      );
      const issue = ownIssue(data.issue, identifier, own);
      if (issue.identifier !== identifier) {
        throw new TrackerError(
          `Linear answered for ${issue.identifier}, not ${identifier}, so flow wrote nothing. Run it again.`
        );
      }
      const connection = issue.pagedLabels;
      if (
        !Array.isArray(connection?.nodes) ||
        typeof connection.pageInfo?.hasNextPage !== 'boolean'
      ) {
        throw new TrackerError(
          `Linear did not give all of ${identifier}'s labels, so flow wrote nothing. Run it again.`
        );
      }
      labels.push(...connection.nodes);
      if (!connection.pageInfo.hasNextPage) return labels;
      const cursor: string | null = connection.pageInfo.endCursor ?? null;
      if (!cursor || cursor === after) {
        throw new TrackerError(
          `Linear said ${identifier} has more labels but gave no next page, so flow wrote nothing. Run it again.`
        );
      }
      after = cursor;
    }
    throw new TrackerError(
      `${identifier} has more than ${(LABEL_MAX_PAGES * LABEL_PAGE).toLocaleString('en-US')} labels, more than flow reads, so it wrote nothing. Remove some in Linear.`
    );
  }

  /** Read one issue, refusing one that is missing or outside the team. */
  async function readIssue(identifier: string, comments?: number): Promise<RawIssue> {
    const { id: teamId, key } = await team();
    const data = await readOne<{ issue?: RawIssue | null }>(
      comments !== undefined && comments > 0 ? ITEM_WITH_COMMENTS_QUERY : ITEM_QUERY,
      comments !== undefined && comments > 0
        ? { id: identifier, comments, teamId }
        : { id: identifier },
      identifier
    );
    return ownIssue(data.issue, identifier, { id: teamId, key });
  }

  /**
   * One pinned issue's {@link PIN_QUERY} read, with its history read back until
   * an event adds the label, it ends, or {@link PIN_HISTORY_MAX_PAGES} is reached.
   */
  async function readPin(id: string, teamId: string): Promise<RawPinRead | null | undefined> {
    const { issue } = await graphql<{ issue?: RawPinRead | null }>(PIN_QUERY, { id, teamId });
    if (!issue) return issue;
    let history = issue.history;
    const nodes = [...(history?.nodes ?? [])];
    for (let page = 1; page < PIN_HISTORY_MAX_PAGES; page += 1) {
      const after = history?.pageInfo?.hasNextPage === true ? history.pageInfo.endCursor : null;
      if (nodes.some(addsPin) || !after) break;
      const more = await graphql<{ issue?: Pick<RawPinRead, 'history'> | null }>(
        PIN_HISTORY_QUERY,
        { id, teamId, after }
      );
      history = more.issue?.history;
      if (!history) throw new TrackerError('Linear did not give the rest of its history');
      nodes.push(...(history.nodes ?? []));
    }
    return { ...issue, history: { ...history, nodes } };
  }

  async function backlogSnapshot(
    opts: { includeClosed?: boolean } = {},
    maxPages = MAX_PAGES
  ): Promise<BacklogSnapshot> {
    const { id: teamId, key } = await team();
    const core = inTeam(
      await paginate<RawIssue>(SNAPSHOT_CORE_QUERY, teamId, CORE_PAGE_SIZE, maxPages),
      key,
      'open items'
    );
    const graph = new Map(
      (
        await paginate<RawRelations>(SNAPSHOT_RELATIONS_QUERY, teamId, RELATION_PAGE_SIZE, maxPages)
      ).map((node) => [node.identifier, node])
    );

    const unrepresentable = core.filter((node) => stateCategoryOf(node.state?.type) === null);
    if (unrepresentable.length > 0) {
      warn(
        `${unrepresentable.map((node) => node.identifier).join(', ')} ${unrepresentable.length === 1 ? 'is' : 'are'} in a Linear state flow cannot represent (${[...new Set(unrepresentable.map((node) => node.state?.type))].join(', ')}); a groom should move ${unrepresentable.length === 1 ? 'it' : 'them'} to a canceled or open state`
      );
    }
    const open = core.filter(
      (node) =>
        stateCategoryOf(node.state?.type) !== null &&
        !CLOSED_STATE_TYPES.includes(node.state?.type ?? '')
    );
    const projectIds = [
      ...new Set(open.flatMap((node) => (node.project?.id ? [node.project.id] : []))),
    ];
    if (maxPages !== MAX_PAGES && projectIds.length > 1000)
      throw new TrackerError('Too many projects for a panel read.', { kind: 'read-limit' });
    const projectMap = await projects(projectIds);

    const items = open.flatMap((node) => {
      const project = node.project?.id
        ? (projectMap.get(node.project.id) ?? {
            id: node.project.id,
            name: node.project.name ?? '',
          })
        : undefined;
      const item = normalizeIssue(node, graph.get(node.identifier), project);
      return item === null ? [] : [item];
    });

    // The work order's reads: every open project's fields, and who pinned each
    // pinned item. A panel read (a bounded maxPages) is display-only and skips
    // them. They are extras: a failure leaves the field out with a warning and
    // never fails the snapshot, which v1 dispatch, the audit and the drain need.
    let projectInfo: ProjectInfo[] | undefined;
    if (maxPages === MAX_PAGES) {
      try {
        projectInfo = await projectInfoOf(teamId);
      } catch (error) {
        warn(
          `Linear project fields could not be read (${error instanceof Error ? error.message : String(error)}); projects rank by status alone`
        );
      }
      for (const item of items) {
        if (!item.labels.includes(PIN_LABEL)) continue;
        try {
          item.pin = pinInfoOf(await readPin(item.id, teamId), teamId);
        } catch (error) {
          warn(
            `who pinned ${item.identifier} could not be read (${error instanceof Error ? error.message : String(error)}); its pin shows no reason`
          );
        }
      }
    }

    let closed: ClosedItem[] = [];
    if (opts.includeClosed) {
      const nodes = inTeam(
        await paginate<{
          identifier: string;
          title?: string;
          state?: { type?: string };
          completedAt?: string | null;
          canceledAt?: string | null;
        }>(SNAPSHOT_CLOSED_QUERY, teamId, CLOSED_PAGE_SIZE),
        key,
        'closed items'
      );
      closed = nodes.flatMap((node) => {
        const category = node.state?.type;
        if (category !== 'completed' && category !== 'canceled') return [];
        const closedAt = category === 'completed' ? node.completedAt : node.canceledAt;
        return [
          {
            identifier: node.identifier,
            title: node.title ?? '',
            stateCategory: category,
            ...(typeof closedAt === 'string' && closedAt !== '' ? { closedAt } : {}),
          },
        ];
      });
    }

    return {
      v: 1,
      tracker: ctx.config.tracker,
      team: { key, id: teamId, url: teamUrl(core, key) },
      fetchedAt: new Date().toISOString(),
      items,
      closed,
      projects: projectIds.flatMap((id) => {
        const project = projectMap.get(id);
        return project === undefined ? [] : [project];
      }),
      ...(projectInfo === undefined ? {} : { projectInfo }),
    };
  }

  /** Every open project of the team, with the work order's fields. */
  async function projectInfoOf(teamId: string): Promise<ProjectInfo[]> {
    const out: ProjectInfo[] = [];
    /** Projects whose relations or labels had more than one read returns: some are missing. */
    const truncated: string[] = [];
    const done = (): ProjectInfo[] => {
      if (truncated.length > 0) {
        warn(
          `Linear has more relations or labels for ${truncated.sort().join(', ')} than flow reads (${PROJECT_RELATION_PAGE} relations each way, ${PROJECT_LABEL_PAGE} labels), so a project dependency or label may be missing`
        );
      }
      return out;
    };
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data: { team?: { projects?: RawPage<RawProjectInfo> | null } | null } = await graphql(
        PROJECT_INFO_QUERY,
        { teamId, first: PROJECT_INFO_PAGE_SIZE, after }
      );
      const connection = data.team?.projects;
      if (connection === undefined || connection === null) {
        throw new TrackerError('Linear returned no team projects; check connection.team.id');
      }
      for (const node of connection.nodes ?? []) {
        const project = normalizeProjectInfo(node);
        if (project === null) continue;
        out.push(project);
        if (
          node.relations?.pageInfo?.hasNextPage === true ||
          node.inverseRelations?.pageInfo?.hasNextPage === true ||
          node.labels?.pageInfo?.hasNextPage === true
        ) {
          truncated.push(project.name || project.id);
        }
      }
      if (connection.pageInfo?.hasNextPage !== true) return done();
      after = connection.pageInfo.endCursor ?? null;
      if (after === null)
        throw new TrackerError('Linear said there was another page but gave no cursor');
    }
    throw new TrackerError(
      `the team has more than ${MAX_PAGES} pages of projects; flow stopped reading`
    );
  }

  async function getItem(
    identifier: string,
    opts: { comments?: number } = {}
  ): Promise<ItemWithComments> {
    const issue = await readIssue(identifier, opts.comments);
    // A verb decides from this one item whether it still waits, and that can
    // drop a person's answer, so labels it was not told are a failed read, not
    // "no labels". The snapshot stays lenient: it drops nothing.
    const labelNodes = issue.labels?.nodes;
    if (!Array.isArray(labelNodes)) {
      throw new TrackerError(`Linear did not give all of ${issue.identifier}'s labels`);
    }
    if (labelNodes.length >= LABEL_PAGE) {
      throw new TooManyLabelsError(
        `${issue.identifier} has ${LABEL_PAGE} or more labels, more than flow can read from Linear. Remove some in Linear so flow can work it`
      );
    }
    const item = normalizeIssue(
      issue,
      issue,
      issue.project?.id ? normalizeProject(issue.project) : undefined
    );
    if (item === null) {
      throw new PreconditionError(
        `${issue.identifier} is in Linear's ${issue.state?.type ?? 'unknown'} state, which flow cannot represent; move it to a canceled or open state`
      );
    }
    if (opts.comments !== undefined && opts.comments > 0) {
      const { id: teamId } = await team();
      const comments: ItemComment[] = (issue.comments?.nodes ?? []).map((node) => ({
        id: node.id,
        author: node.user?.id ?? '',
        authorIsTrusted: isTrustedComment(node, teamId),
        body: node.body ?? '',
        createdAt: node.createdAt ?? '',
      }));
      comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { ...item, comments };
    }
    return item;
  }

  return {
    // A Linear workspace's issues are readable by its members only.
    visibility: 'private',
    capabilities: [
      'getCurrentUser',
      'getBacklogSnapshot',
      'getItem',
      'applyWorkState',
      'comment',
      'createItem',
      'getInbox',
      'getViewOrder',
      'setPositions',
    ],

    async getCurrentUser() {
      const data = await graphql<{ viewer?: { id?: string; name?: string } | null }>(
        VIEWER_QUERY,
        {}
      );
      const viewer = data.viewer;
      if (!viewer?.id) throw new TrackerError('Linear did not say which account flow acts as');
      return viewer.name ? { id: viewer.id, name: viewer.name } : { id: viewer.id };
    },

    getBacklogSnapshot: backlogSnapshot,
    async getPanelSnapshot(cacheDir: string): Promise<BacklogSnapshot> {
      panelDeadline = Date.now() + 150_000;
      let own: Team;
      try {
        return await panelSnapshot({
          dir: cacheDir,
          account: account as string,
          team: JSON.stringify(configuredTeam),
          resolveTeam: async () => {
            own = await team();
            return own.id;
          },
          now: Date.now,
          refresh: async (previous, since) => {
            own =
              previous?.team.id && previous.team.key
                ? { id: previous.team.id, key: previous.team.key }
                : await team();
            if (previous === null || since === null) {
              const baseline = await backlogSnapshot({}, PANEL_BASELINE_MAX_PAGES);
              const viewer = await graphql<{ viewer?: { id?: string } }>(VIEWER_QUERY, {});
              if (!viewer.viewer?.id)
                throw new TrackerError('No account identity for panel ranking.');
              return { ...baseline, panelAgentId: viewer.viewer.id };
            }
            const changes: (RawIssue & RawRelations)[] = [];
            let after: string | null = null;
            for (let page = 0; ; page++) {
              if (page === PANEL_CHANGE_MAX_PAGES)
                throw new TrackerError(
                  'Too many changed items for a panel read; keeping the previous list.',
                  { kind: 'read-limit' }
                );
              const data: { team?: { issues?: RawPage<RawIssue & RawRelations> | null } | null } =
                await graphql(PANEL_CHANGES_QUERY, {
                  teamId: own.id,
                  since,
                  first: PANEL_CHANGE_PAGE_SIZE,
                  after,
                });
              const connection = data.team?.issues;
              if (
                !connection ||
                !Array.isArray(connection.nodes) ||
                connection.nodes.length > PANEL_CHANGE_PAGE_SIZE ||
                typeof connection.pageInfo?.hasNextPage !== 'boolean'
              )
                throw new TrackerError('Incomplete panel change page.');
              changes.push(...inTeam(connection.nodes, own.key, 'changed items'));
              if (!connection.pageInfo.hasNextPage) break;
              const cursor: string | null = connection.pageInfo.endCursor ?? null;
              if (!cursor || cursor === after)
                throw new TrackerError('Invalid panel change cursor.');
              after = cursor;
            }
            const items = new Map(previous.items.map((item) => [item.identifier, item]));
            for (const node of changes) {
              if (
                !node.state?.type ||
                !Array.isArray(node.labels?.nodes) ||
                node.labels.nodes.length >= LABEL_PAGE
              )
                throw new TrackerError('Incomplete panel item.');
              if (node.archivedAt || CLOSED_STATE_TYPES.includes(node.state.type))
                items.delete(node.identifier);
              else {
                const item = normalizeIssue(
                  node,
                  node,
                  node.project?.id ? normalizeProject(node.project) : undefined
                );
                if (item) items.set(item.identifier, item);
                else items.delete(node.identifier);
              }
            }
            const ids = [
              ...new Set(
                [...items.values()].flatMap((item) => (item.project ? [item.project.id] : []))
              ),
            ];
            if (ids.length > 1000)
              throw new TrackerError('Too many projects for a panel read.', { kind: 'read-limit' });
            const projectMap = await projects(ids);
            for (const [id, item] of items)
              if (item.project && projectMap.has(item.project.id))
                items.set(id, { ...item, project: projectMap.get(item.project.id) });
            return {
              ...previous,
              fetchedAt: new Date().toISOString(),
              items: [...items.values()],
              projects: [...projectMap.values()],
              closed: [],
            };
          },
        });
      } finally {
        panelDeadline = 0;
      }
    },

    getItem,
    async getPanelItem(cacheDir, identifier) {
      panelDeadline = Date.now() + 150_000;
      try {
        const snapshot = await panelSnapshot({
          dir: cacheDir,
          account: account as string,
          team: `${JSON.stringify(configuredTeam)}:item:${identifier}`,
          resolveTeam: async () => `${(await team()).id}:item:${identifier}`,
          now: Date.now,
          refresh: async () => ({
            v: 1,
            tracker: ctx.config.tracker,
            team: await team(),
            fetchedAt: new Date().toISOString(),
            items: await (async () => {
              try {
                return [await getItem(identifier)];
              } catch (error) {
                if (error instanceof PreconditionError) return [];
                throw error;
              }
            })(),
            closed: [],
            projects: [],
          }),
        });
        return snapshot.items[0];
      } finally {
        panelDeadline = 0;
      }
    },

    async getInbox(opts = {}): Promise<InboxRead[]> {
      const { id: teamId, key } = await team();
      const since = opts.since ?? INBOX_COLD_START;
      const nodes: (RawComment & { issue?: RawIssue | null })[] = [];
      let after: string | null = null;
      for (let page = 0; ; page += 1) {
        if (page === INBOX_MAX_PAGES) {
          throw new TrackerError(
            `more than ${INBOX_MAX_PAGES * INBOX_PAGE_SIZE} new comments since ${since}; flow read none rather than lose some. Run flow inbox --skip-to <a time> to move past the ones you will not act on`
          );
        }
        const data: {
          comments?: RawPage<RawComment & { issue?: RawIssue | null }> | null;
        } = await graphql(INBOX_QUERY, { teamId, since, first: INBOX_PAGE_SIZE, after });
        const connection = data.comments;
        if (connection === undefined || connection === null) {
          throw new TrackerError('Linear returned no comments connection');
        }
        nodes.push(...(connection.nodes ?? []));
        if (connection.pageInfo?.hasNextPage !== true) break;
        after = connection.pageInfo.endCursor ?? null;
        if (after === null) {
          throw new TrackerError('Linear said there was another page but gave no cursor');
        }
      }
      const reads: InboxRead[] = [];
      const items = new Map<string, WorkItem | null>();
      const onTeam = inTeam(
        nodes.flatMap((node) =>
          node.issue ? [{ identifier: node.issue.identifier, node, issue: node.issue }] : []
        ),
        key,
        'comments on items'
      );
      for (const { node, issue } of onTeam) {
        if (issue.team?.id !== teamId) continue;
        if (!items.has(issue.identifier)) {
          items.set(
            issue.identifier,
            normalizeIssue(
              issue,
              undefined,
              issue.project?.id ? normalizeProject(issue.project) : undefined
            )
          );
        }
        const item = items.get(issue.identifier);
        if (item === null || item === undefined) continue;
        reads.push({
          item,
          itemId: item.identifier,
          occurredAt: node.createdAt ?? '',
          comment: {
            id: node.id,
            author: node.user?.id ?? '',
            // Parsed here from Linear's own account record, never relayed.
            authorIsTrusted: isTrustedComment(node, teamId),
            mentions: [],
            body: node.body ?? '',
          },
        });
      }
      return reads.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    },

    async applyWorkState(item: WorkItem, change: WorkStateChange) {
      const { id: teamId, key } = await team();
      const data = await readOne<WriteReadResponse>(
        WRITE_READ_QUERY,
        { id: item.id || item.identifier, teamId },
        item.identifier
      );
      const issue = ownIssue(data.issue, item.identifier, { id: teamId, key });

      // The label set comes from this read, never from `item`. A missing
      // connection is a failed read, never an empty set: written back as
      // labelIds it would strip every label. (Both label connections carry an
      // alias: Composio renames a field asked for twice to labels_1/labels_2.)
      const firstLabels = issue.issueLabels?.nodes;
      const teamLabelNodes = data.team?.teamLabels?.nodes;
      if (!Array.isArray(firstLabels) || !Array.isArray(teamLabelNodes)) {
        throw new TrackerError(
          `Linear's answer for ${issue.identifier} had no label list, so flow wrote nothing. Run it again.`
        );
      }
      // A full page may not be all of them (DOR-5759): read every page, so the
      // write keeps the labels past the first.
      const issueLabels =
        firstLabels.length >= LABEL_PAGE
          ? await issueLabelsPaged(issue.id, issue.identifier, { id: teamId, key })
          : firstLabels;
      const current = new Map<string, string>();
      for (const label of issueLabels) current.set(namespacedLabel(label), label.id);

      const teamLabels = new Map<string, string>();
      for (const label of teamLabelNodes) {
        if (label.isGroup) continue;
        if (!teamLabels.has(namespacedLabel(label)))
          teamLabels.set(namespacedLabel(label), label.id);
      }
      // An optional label the team lacks is skipped, never refused.
      const optional = new Set(change.optionalLabels ?? []);
      const next = labelsAfterChange([...current.keys()], change).filter(
        (name) => !optional.has(name) || current.has(name) || teamLabels.has(name)
      );
      const labelIds = next.map((name) => {
        const id = current.get(name) ?? teamLabels.get(name);
        if (id === undefined) {
          throw new TrackerError(
            `Linear team ${key} has no "${name}" label; create it in Linear (flow never creates labels)`
          );
        }
        return id;
      });

      const input: { labelIds: string[]; stateId?: string } = { labelIds };
      if (
        change.stateCategory !== undefined &&
        stateCategoryOf(issue.state?.type) !== change.stateCategory
      ) {
        const states = [...(data.team?.states?.nodes ?? [])]
          .filter((state) => state.type === change.stateCategory)
          .sort((a, b) => a.position - b.position);
        if (states.length === 0) {
          throw new TrackerError(
            `Linear team ${key} has no ${change.stateCategory} state to move ${issue.identifier} to`
          );
        }
        input.stateId = states[0].id;
      }

      const unchangedLabels =
        next.length === current.size && next.every((name) => current.has(name));
      if (unchangedLabels && input.stateId === undefined) return;

      const result = await graphql<{ issueUpdate?: { success?: boolean } | null }>(
        ISSUE_UPDATE_MUTATION,
        { id: issue.id, input },
        true
      );
      if (result.issueUpdate?.success !== true) {
        throw new TrackerError(`Linear did not confirm the update to ${issue.identifier}`);
      }
    },

    async comment(item: WorkItem, body: string) {
      const target = await readOne<{ issue?: RawIssue | null }>(
        COMMENT_TARGET_QUERY,
        { id: item.id || item.identifier },
        item.identifier
      );
      const issue = ownIssue(target.issue, item.identifier, await team());
      const result = await graphql<{ commentCreate?: { success?: boolean } | null }>(
        COMMENT_MUTATION,
        { issueId: issue.id, body },
        true
      );
      if (result.commentCreate?.success !== true) {
        throw new TrackerError(`Linear did not confirm the comment on ${item.identifier}`);
      }
    },

    async createItem(spec: NewItem): Promise<CreatedItem> {
      // Linear's estimate is a number of points on every scale it offers, so a
      // t-shirt size has nowhere to go: refuse it before any call. Whether the
      // number is on the team's scale is not checked here; Linear may refuse it.
      if (
        spec.size !== undefined &&
        !(typeof spec.size === 'number' && Number.isInteger(spec.size) && spec.size >= 0)
      ) {
        throw new PreconditionError(
          `a Linear estimate is a whole number of points (the tracker may refuse a value off its scale), not "${spec.size}"`
        );
      }
      const { id: teamId, key } = await team();
      // agent/from-outside is the one exception: it marks an item captured from
      // outside the team, which keeps it from being readied unattended.
      const agent = spec.labels.find(
        (label) => label.startsWith('agent/') && label !== 'agent/from-outside'
      );
      if (agent !== undefined) {
        throw new PreconditionError(
          `a new item never carries an agent/* label ("${agent}"); readiness is triage's decision`
        );
      }
      const data = await graphql<{ team?: { createLabels?: RawPage<RawLabel> | null } | null }>(
        CREATE_READ_QUERY,
        { teamId }
      );
      const labelNodes = data.team?.createLabels?.nodes;
      if (!Array.isArray(labelNodes)) {
        throw new TrackerError(
          `Linear's answer for team ${key} carried no label list; flow created nothing`
        );
      }
      const teamLabels = new Map<string, RawLabel>();
      for (const label of labelNodes) {
        if (label.isGroup) continue;
        if (!teamLabels.has(namespacedLabel(label))) teamLabels.set(namespacedLabel(label), label);
      }
      const groups = new Map<string, string>();
      // An optional label (the bare type label `type/task` implies) is written
      // only when the team has it; any other unknown label is refused.
      const optional = (spec.optionalLabels ?? []).filter(
        (name) => teamLabels.has(name) && !spec.labels.includes(name)
      );
      const labelIds = [...new Set([...spec.labels, ...optional])].map((name) => {
        const label = teamLabels.get(name);
        if (label === undefined) {
          throw new TrackerError(
            `Linear team ${key} has no "${name}" label; create it in Linear (flow never creates labels)`
          );
        }
        // Linear applies one label per group (recorded: "labelIds not exclusive child labels").
        const group = label.parent?.name;
        if (group !== undefined) {
          const other = groups.get(group);
          if (other !== undefined) {
            throw new TrackerError(
              `"${other}" and "${name}" are both in Linear's ${group} group, and an item takes one label per group; flow created nothing`
            );
          }
          groups.set(group, name);
        }
        return label.id;
      });

      const input: Record<string, unknown> = {
        teamId,
        title: spec.title,
        description: spec.description,
        labelIds,
      };
      if (spec.project !== undefined) {
        const byId = UUID.test(spec.project);
        const found = await graphql<{
          team?: { createProjects?: RawPage<{ id: string; name: string }> | null } | null;
        }>(
          byId ? CREATE_PROJECT_BY_ID_QUERY : CREATE_PROJECT_QUERY,
          byId ? { teamId, id: spec.project } : { teamId, name: spec.project }
        );
        const project = found.team?.createProjects?.nodes?.[0];
        if (project === undefined) {
          throw new PreconditionError(`Linear team ${key} has no project "${spec.project}"`);
        }
        input.projectId = project.id;
      }
      if (spec.parent !== undefined) {
        input.parentId = (await readIssue(spec.parent)).id;
      }
      if (spec.priority !== undefined) input.priority = spec.priority;
      if (spec.size !== undefined) input.estimate = spec.size;

      // A key names one OPEN item. When the item a key made is closed or
      // archived, the create moves on to the key chained with its identifier,
      // so a returning failure gets a new item, and two runs at once still
      // derive the same next id and land on one.
      let chain = spec.key;
      let result: {
        issueCreate?: {
          success?: boolean;
          issue?: { id?: string; identifier?: string; url?: string } | null;
        } | null;
      } | null = null;
      for (let step = 0; result === null; step += 1) {
        const id = createIdFor(chain, teamId);
        try {
          result = await graphql(CREATE_ITEM_MUTATION, { input: { ...input, id } }, true);
        } catch (error) {
          let landed: (CreatedItem & { open: boolean }) | null;
          try {
            landed = await createdIssue(id, { id: teamId, key });
          } catch (readError) {
            // Report the create's own failure; the check after it failed too.
            throw new TrackerError(
              `${(error as Error).message} (and checking whether the item landed failed: ${(readError as Error).message})`
            );
          }
          if (landed === null) throw error;
          const { open, ...item } = landed;
          if (open) return item;
          if (chain === undefined || step >= KEY_CHAIN_MAX) throw error;
          chain = `${chain}:${landed.identifier}`;
        }
      }
      const created = result.issueCreate?.issue;
      if (
        result.issueCreate?.success !== true ||
        typeof created?.id !== 'string' ||
        typeof created.identifier !== 'string' ||
        typeof created.url !== 'string'
      ) {
        throw new TrackerError(`Linear did not confirm the new item "${spec.title}"`);
      }
      return { id: created.id, identifier: created.identifier, url: created.url };
    },

    async getViewOrder(kind: ViewKind, viewId: string): Promise<ViewEntry[]> {
      const own = await team();
      const ownProjects = kind === 'projects' ? await teamProjects() : undefined;
      const query = kind === 'issues' ? VIEW_ISSUES_QUERY : VIEW_PROJECTS_QUERY;
      const model = kind === 'issues' ? 'Issue' : 'Project';
      const entries: ViewEntry[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data: { customView?: RawView | null } = await graphql(query, {
          id: viewId,
          first: VIEW_PAGE_SIZE,
          after,
        });
        const view = data.customView;
        if (view === undefined || view === null) {
          throw new ConfigError(
            `no Linear view has the id ${viewId}; set order.views.${kind} to a custom view's id`
          );
        }
        if (view.modelName !== model) {
          throw new ConfigError(
            `the Linear view ${viewId} lists ${String(view.modelName)} items, not ${model.toLowerCase()}s; check order.views.${kind}`
          );
        }
        const connection = kind === 'issues' ? view.issues : view.projects;
        if (connection === undefined || connection === null || !Array.isArray(connection.nodes)) {
          throw new TrackerError(`Linear returned no ${kind} for the view ${viewId}`);
        }
        for (const node of connection.nodes) {
          const key = kind === 'issues' ? node.identifier : node.id;
          if (typeof node.id !== 'string' || typeof key !== 'string') {
            throw new TrackerError(
              `Linear returned a ${model.toLowerCase()} with no id in ${viewId}`
            );
          }
          if (typeof node.sortOrder !== 'number') {
            throw new TrackerError(`Linear returned ${key} with no sortOrder in ${viewId}`);
          }
          if (kind === 'issues' && !key.startsWith(`${own.key}-`)) {
            warn(
              `the view ${viewId} shows ${key}, which is not in team ${own.key}; flow leaves it alone`
            );
            continue;
          }
          if (ownProjects !== undefined && !ownProjects.has(key)) {
            warn(
              `the view ${viewId} shows the project ${node.name ?? key} (${key}), which is not one of team ${own.key}'s projects; flow leaves it alone`
            );
            continue;
          }
          const name = (kind === 'issues' ? node.title : node.name) ?? key;
          entries.push({ id: node.id, key, name, position: node.sortOrder });
        }
        if (connection.pageInfo?.hasNextPage !== true) return entries;
        after = connection.pageInfo.endCursor ?? null;
        if (after === null)
          throw new TrackerError('Linear said there was another page but gave no cursor');
      }
      throw new TrackerError(
        `the view ${viewId} is larger than ${MAX_PAGES} pages; flow stopped reading`
      );
    },

    async setPositions(writes: readonly PositionWrite[]): Promise<void> {
      const own = await team();
      const ownProjects = writes.some((write) => write.kind === 'projects')
        ? await teamProjects()
        : undefined;
      for (const write of writes) {
        if (write.kind === 'issues' && !write.key.startsWith(`${own.key}-`)) {
          throw new PreconditionError(
            `${write.key} belongs to another team, not ${own.key}; flow only acts on its own team`
          );
        }
        // A project is written by its id, so the check is on that id.
        if (write.kind === 'projects' && !ownProjects?.has(write.id)) {
          throw new PreconditionError(
            `the project ${write.id} is not one of team ${own.key}'s projects; flow only acts on its own team`
          );
        }
        if (write.position === 0 || !Number.isFinite(write.position)) {
          throw new PreconditionError(`refusing position ${write.position} for ${write.key}`);
        }
      }
      for (const write of writes) {
        const mutation =
          write.kind === 'issues' ? ISSUE_POSITION_MUTATION : PROJECT_POSITION_MUTATION;
        // An issue is written by its identifier (Linear's id: takes one), the
        // very value the team check above read, so no other id slips through.
        const id = write.kind === 'issues' ? write.key : write.id;
        const result = await graphql<{
          issueUpdate?: { success?: boolean } | null;
          projectUpdate?: { success?: boolean } | null;
        }>(mutation, { id, sortOrder: write.position }, true);
        const answer = write.kind === 'issues' ? result.issueUpdate : result.projectUpdate;
        if (answer?.success !== true) {
          throw new TrackerError(`Linear did not confirm the position of ${write.key}`);
        }
      }
    },
  };
}
