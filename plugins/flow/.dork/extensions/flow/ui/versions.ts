/**
 * The app's version beside each project's flow commands (DOR-3539).
 *
 * Flow's app runs once, for all agents; each agent's project can have its own
 * copy of flow's commands, on another version. The two always carry these
 * names: **the app** (Flow's screens in DorkOS) and **flow's commands** (the
 * CLI in a project). A row names the commands' version only when it differs,
 * so the common case stays clean; a project's settings always show both.
 *
 * @module @dorkos/flow/extension/ui/versions
 */

import type { FlowModel, FlowProject } from '../lib/model.ts';
import type { ClientApi } from '../lib/host-types.ts';
import { SR_ONLY } from './page-parts.ts';
import { LINK, MUTED } from './parts.ts';
import { h, type Node, type Style } from './react.ts';

/** Marketplace → Installed, where an update happens. */
export const INSTALLED_FLOW_ROUTE = '/marketplace?view=installed';

/** A muted line in DorkOS's small text size. */
const SMALL: Style = { ...MUTED, fontSize: '12px' };

/** The app's version line at the foot of Flow home. */
export function appVersionText(appVersion: string): string {
  return `App v${appVersion} · shared by all agents`;
}

/** A project row's meta item when its commands differ from the app. */
export function commandsMetaText(commands: string): string {
  return `Commands v${commands}`;
}

/** What a project row's meta item says in full, as a tooltip and to a screen reader. */
export function commandsDetailText(commands: string, appVersion: string): string {
  return `This project's flow commands are on v${commands}. The app is on v${appVersion}.`;
}

/**
 * The project's commands version when it differs from the app's, else `null`.
 * A version either side can't read says nothing.
 *
 * @param project - The project.
 * @param appVersion - The app's version.
 */
export function differingCommands(project: FlowProject, appVersion: string | null): string | null {
  const commands = project.version.flow;
  if (commands === null || appVersion === null || commands === appVersion) return null;
  return commands;
}

/**
 * Which update matches the two, by which side is older, or `null` when they
 * match or either can't be compared.
 *
 * @param commands - The project's commands version.
 * @param appVersion - The app's version.
 */
export function updateStepText(commands: string, appVersion: string): string | null {
  const order = compareVersions(commands, appVersion);
  if (order === null || order === 0) return null;
  return order < 0
    ? 'Update Flow for this agent to match the app.'
    : 'Update Flow for all agents to match.';
}

/** Compare two `x.y.z` versions; `null` when either isn't one. */
function compareVersions(a: string, b: string): number | null {
  const parse = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const pa = parse(a);
  const pb = parse(b);
  if (pa === null || pb === null) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

/** A project row's ` · Commands v…` meta item, only when it differs from the app. */
export function CommandsMeta(props: { project: FlowProject; appVersion: string | null }): Node {
  const commands = differingCommands(props.project, props.appVersion);
  if (commands === null || props.appVersion === null) return null;
  const detail = commandsDetailText(commands, props.appVersion);
  return h(
    'span',
    { style: { ...SMALL, whiteSpace: 'nowrap' }, title: detail },
    h('span', { 'aria-hidden': true }, ` · ${commandsMetaText(commands)}`),
    h('span', { style: SR_ONLY }, ` ${detail}`)
  );
}

/** The app's version, once, quietly, at the foot of Flow home. */
export function AppVersionFoot(props: { model: Pick<FlowModel, 'appVersion'> }): Node {
  if (props.model.appVersion === null) return null;
  return h(
    'p',
    { 'data-flow': 'app-version', style: { ...SMALL, marginTop: '16px' } },
    appVersionText(props.model.appVersion)
  );
}

/** A label and its version, as one row of the pair on a project's settings. */
function VersionRow(props: { label: string; version: string | null }): Node {
  return h(
    'div',
    { style: { display: 'flex', gap: '12px', alignItems: 'baseline' } },
    h('span', { style: { ...SMALL, minWidth: '170px' } }, props.label),
    h(
      'span',
      { style: { fontSize: '12px', fontVariantNumeric: 'tabular-nums' } },
      props.version === null ? "Can't tell" : `v${props.version}`
    )
  );
}

/**
 * The two versions at the foot of a project's settings, always, and the step
 * that matches them when they differ. Reference, not a setting: unboxed and
 * quiet, after the settings people come to change.
 */
export function VersionPair(props: {
  project: FlowProject;
  appVersion: string | null;
  api: Pick<ClientApi, 'navigate'>;
}): Node {
  const commands = props.project.version.flow;
  const step =
    commands !== null && props.appVersion !== null
      ? updateStepText(commands, props.appVersion)
      : null;
  return h(
    'section',
    { 'aria-labelledby': 'flow-versions', 'data-flow': 'versions', style: { margin: '16px 0 0' } },
    h(
      'h2',
      { id: 'flow-versions', style: { margin: '0 0 4px', fontSize: '13px', fontWeight: 600 } },
      'Versions'
    ),
    h(VersionRow, { label: 'App (all agents)', version: props.appVersion }),
    h(VersionRow, { label: 'Commands in this project', version: commands }),
    step === null
      ? null
      : h(
          'p',
          { style: { margin: '4px 0 0' } },
          h(
            'button',
            {
              type: 'button',
              style: LINK,
              onClick: () => props.api.navigate(INSTALLED_FLOW_ROUTE),
            },
            step
          )
        )
  );
}
