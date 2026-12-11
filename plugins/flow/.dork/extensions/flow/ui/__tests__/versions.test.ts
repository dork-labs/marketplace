/**
 * The app's version beside each project's flow commands (DOR-3539).
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { h } from '../react.ts';
import {
  AppVersionFoot,
  CommandsMeta,
  INSTALLED_FLOW_ROUTE,
  VersionPair,
  appVersionText,
  commandsDetailText,
  differingCommands,
  updateStepText,
} from '../versions.ts';
import { flowProject } from './helpers.ts';

const at = (flow: string | null) =>
  flowProject('app', { version: { flow, behaviour: 1, olderBehaviour: null } });

describe('the words', () => {
  it('names the app and the commands', () => {
    expect(appVersionText('0.105.0')).toBe('App v0.105.0 · shared by all agents');
    expect(commandsDetailText('0.104.4', '0.105.0')).toBe(
      "This project's flow commands are on v0.104.4. The app is on v0.105.0."
    );
  });

  it('names the update that matches them, by which side is older', () => {
    expect(updateStepText('0.104.4', '0.105.0')).toBe(
      'Update Flow for this agent to match the app.'
    );
    expect(updateStepText('0.106.0', '0.105.0')).toBe('Update Flow for all agents to match.');
    expect(updateStepText('0.105.0', '0.105.0')).toBeNull();
    expect(updateStepText('dev', '0.105.0')).toBeNull();
  });

  it('finds a difference only when both versions are known', () => {
    expect(differingCommands(at('0.104.4'), '0.105.0')).toBe('0.104.4');
    expect(differingCommands(at('0.105.0'), '0.105.0')).toBeNull();
    expect(differingCommands(at(null), '0.105.0')).toBeNull();
    expect(differingCommands(at('0.104.4'), null)).toBeNull();
  });
});

describe('a project row', () => {
  it('names the commands only when they differ, with the full sentence as a tooltip and for a screen reader', () => {
    const { container, rerender } = render(
      h(CommandsMeta, { project: at('0.104.4'), appVersion: '0.105.0' })
    );
    const meta = screen.getByText(/Commands v0\.104\.4/);
    expect(meta.getAttribute('aria-hidden')).toBe('true');
    expect(meta.parentElement?.getAttribute('title')).toBe(
      commandsDetailText('0.104.4', '0.105.0')
    );
    // A screen reader hears the whole sentence, not the short meta.
    expect(screen.getByText(commandsDetailText('0.104.4', '0.105.0'))).toBeTruthy();
    rerender(h(CommandsMeta, { project: at('0.105.0'), appVersion: '0.105.0' }));
    expect(container.textContent).toBe('');
  });
});

describe('Flow home', () => {
  it("shows the app's version once, at the foot", () => {
    render(h(AppVersionFoot, { model: { appVersion: '0.105.0' } }));
    expect(screen.getByText('App v0.105.0 · shared by all agents')).toBeTruthy();
  });
});

describe("a project's settings", () => {
  it('always shows both versions, and links the matching update when they differ', () => {
    const navigate = vi.fn();
    render(h(VersionPair, { project: at('0.104.4'), appVersion: '0.105.0', api: { navigate } }));
    expect(screen.getByText('App (all agents)')).toBeTruthy();
    expect(screen.getByText('v0.105.0')).toBeTruthy();
    expect(screen.getByText('Commands in this project')).toBeTruthy();
    expect(screen.getByText('v0.104.4')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'Update Flow for this agent to match the app.' })
    );
    expect(navigate).toHaveBeenCalledWith(INSTALLED_FLOW_ROUTE);
  });

  it('shows the pair with no step when they match', () => {
    render(
      h(VersionPair, { project: at('0.105.0'), appVersion: '0.105.0', api: { navigate: vi.fn() } })
    );
    expect(screen.getAllByText('v0.105.0')).toHaveLength(2);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
