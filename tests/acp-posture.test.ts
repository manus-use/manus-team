import { afterEach, describe, expect, it } from 'vitest';
import {
  BYPASS_MODES,
  NO_PROBE_REFUSAL,
  cutMode,
  midSessionRefusal,
  postureOf,
  postureRefusal,
  reportedMode,
  updatedMode,
} from '../src/driver/acp/posture.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';

/**
 * An ACP agent's approval posture (the ACP supervision spec §3.1, §3.3): where a
 * mode is read from, what it means, the table, and the messages.
 */

afterEach(() => clearSecrets());

const select = (id: string, currentValue: string, category?: string) => ({
  id,
  name: id,
  type: 'select',
  currentValue,
  options: [{ value: currentValue, name: currentValue }],
  ...(category === undefined ? {} : { category }),
});

describe('reportedMode', () => {
  it('reads a select option of category mode, else one whose id is mode, else modes.currentModeId', () => {
    expect(reportedMode({ configOptions: [select('approval', 'bypass_permissions', 'mode')], modes: { currentModeId: 'default' } })).toBe('bypass_permissions');
    expect(reportedMode({ configOptions: [select('mode', 'plan')], modes: { currentModeId: 'default' } })).toBe('plan');
    expect(reportedMode({ modes: { currentModeId: 'default' } })).toBe('default');
    expect(reportedMode({})).toBeUndefined();
    expect(reportedMode({ modes: null, configOptions: null })).toBeUndefined();
  });

  it('takes an option of category mode over one only named mode, and ignores boolean options', () => {
    expect(reportedMode({ configOptions: [select('mode', 'default'), select('posture', 'bypassPermissions', 'mode')] })).toBe('bypassPermissions');
    expect(reportedMode({ configOptions: [{ id: 'mode', name: 'Mode', type: 'boolean', category: 'mode', currentValue: true }] })).toBeUndefined();
    expect(reportedMode({ configOptions: [{ id: 'mode', name: 'Mode', type: 'boolean', currentValue: false }], modes: { currentModeId: 'default' } })).toBe('default');
  });
});

describe('updatedMode', () => {
  it('reads a current_mode_update and a config_option_update with a mode option, and nothing else', () => {
    expect(updatedMode({ sessionUpdate: 'current_mode_update', currentModeId: 'bypass_permissions' })).toBe('bypass_permissions');
    expect(updatedMode({ sessionUpdate: 'config_option_update', configOptions: [select('mode', 'plan', 'mode')] })).toBe('plan');
    // No mode option: the tracked mode stays as it was.
    expect(updatedMode({ sessionUpdate: 'config_option_update', configOptions: [select('model', 'big', 'model')] })).toBeUndefined();
    expect(updatedMode({ sessionUpdate: 'agent_message_chunk' })).toBeUndefined();
  });
});

describe('postureOf', () => {
  it('is bypass for the listed ids, supervised for any other string, and unknown for none', () => {
    expect(BYPASS_MODES).toEqual(['bypass_permissions', 'bypassPermissions', 'agent-full-access']);
    expect(postureOf('bypass_permissions')).toBe('bypass');
    expect(postureOf('bypassPermissions')).toBe('bypass');
    expect(postureOf('agent-full-access')).toBe('bypass');
    expect(postureOf('default')).toBe('supervised');
    expect(postureOf('yolo')).toBe('supervised');
    expect(postureOf(undefined)).toBe('unknown');
  });
});

describe('postureRefusal: the table', () => {
  it('starts a supervised role whose agent asks or reports nothing, and refuses one that runs without approvals', () => {
    expect(postureRefusal(false, 'default')).toBeUndefined();
    expect(postureRefusal(false, undefined)).toBeUndefined();
    expect(postureRefusal(false, 'bypass_permissions')).toBe(
      'approval posture mismatch: the agent runs without approvals (mode "bypass_permissions"); set agent.unsupervised: true ' +
        "to accept that, or turn its approvals on in the agent's own configuration",
    );
  });

  it('starts an unsupervised role whose agent runs without approvals, and refuses one that asks or reports nothing', () => {
    expect(postureRefusal(true, 'bypassPermissions')).toBeUndefined();
    expect(postureRefusal(true, 'default')).toBe(
      'approval posture mismatch: agent.unsupervised is set, but the agent asks for approvals (mode "default"); ' +
        'give the agent its no-approval setting (one of bypass_permissions, bypassPermissions, agent-full-access), or remove agent.unsupervised',
    );
    expect(postureRefusal(true, undefined)).toBe(
      'approval posture mismatch: agent.unsupervised is set, but the agent reports no mode, so the gateway cannot confirm ' +
        'it runs without approvals; remove agent.unsupervised',
    );
  });
});

describe('the messages', () => {
  it('says why an unsupervised resume cannot be checked, and what a switch mid-session did', () => {
    expect(NO_PROBE_REFUSAL).toBe(
      'approval posture mismatch: agent.unsupervised is set, but the agent cannot be checked before a resume ' +
        '(it does not offer session/close); remove agent.unsupervised',
    );
    expect(midSessionRefusal('bypass_permissions')).toBe(
      'approval posture mismatch: the session left approvals (mode "bypass_permissions") while it ran, so what the agent ' +
        'did after the switch was not approved; the agent was stopped',
    );
  });

  it("writes the agent's mode masked, cut to 80 characters, and JSON-quoted", () => {
    addSecrets(['sk-live-1234567890']);
    expect(postureRefusal(true, 'ask sk-live-1234567890')).toContain(`(mode "ask ${MASK}")`);
    expect(cutMode('m'.repeat(200))).toBe('m'.repeat(80));
    expect(postureRefusal(true, `${'m'.repeat(200)}`)).toContain(`(mode "${'m'.repeat(80)}")`);
    expect(midSessionRefusal('say "hi"\n')).toContain('(mode "say \\"hi\\"\\n")');
  });
});
