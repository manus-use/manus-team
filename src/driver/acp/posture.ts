import { redactKnownSecrets } from '../../secrets.js';

/**
 * An ACP agent's approval posture (the ACP supervision spec §3): the mode it
 * reports, read from a session's response or an update, what that mode means,
 * and the refusal when it is not the posture the role declares.
 *
 * Pure, so the table and the messages are tested without a process.
 */

/**
 * The mode ids known to mean that an agent acts without asking: TRAE CLI's, and
 * Claude's and Codex's ACP adapters'. Any other mode counts as supervised, a deliberate
 * trade-off (§3.1): the mode is written in the session's start note so that an
 * agent with another no-approval mode can be seen.
 */
export const BYPASS_MODES: readonly string[] = ['bypass_permissions', 'bypassPermissions', 'agent-full-access'];

/** The phrase every refusal begins with, which the board classifies as a provider wall (§5). */
export const POSTURE_MISMATCH = 'approval posture mismatch';

/** How long a mode id may be in a message or a note, once masked. */
export const MODE_SHOWN_MAX = 80;

export type Posture = 'bypass' | 'supervised' | 'unknown';

/** What a session's response, or a `config_option_update`, may carry a mode in. */
export interface ModeSource {
  modes?: { currentModeId?: unknown } | null | undefined;
  configOptions?: readonly unknown[] | null | undefined;
}

interface SelectOption {
  id: string;
  category?: unknown;
  currentValue: string;
}

/** A `select` config option whose current value is a string; a boolean option is not one. */
function isSelect(option: unknown): option is SelectOption {
  if (typeof option !== 'object' || option === null) return false;
  const o = option as Record<string, unknown>;
  return o['type'] === 'select' && typeof o['id'] === 'string' && typeof o['currentValue'] === 'string';
}

/**
 * The mode a list of config options carries: the current value of a `select`
 * option of category `mode`, or else of one whose id is `mode`; undefined when
 * neither is there.
 */
export function modeOption(options: readonly unknown[] | null | undefined): string | undefined {
  const selects = (Array.isArray(options) ? options : []).filter(isSelect);
  return (selects.find((o) => o.category === 'mode') ?? selects.find((o) => o.id === 'mode'))?.currentValue;
}

/**
 * The mode a response to `session/new`, `session/resume` or `session/load`
 * reports (§3.1): its mode config option, else `modes.currentModeId`; undefined
 * for none.
 */
export function reportedMode(source: ModeSource): string | undefined {
  const option = modeOption(source.configOptions);
  if (option !== undefined) return option;
  const id = source.modes?.currentModeId;
  return typeof id === 'string' ? id : undefined;
}

/**
 * The mode an update announces (§3.2): a `current_mode_update`'s, or a
 * `config_option_update`'s mode option. Undefined for any other update, and for
 * one with no such option, which leaves the tracked mode as it was.
 */
export function updatedMode(update: { sessionUpdate: string; currentModeId?: unknown; configOptions?: unknown }): string | undefined {
  if (update.sessionUpdate === 'current_mode_update') {
    return typeof update.currentModeId === 'string' ? update.currentModeId : undefined;
  }
  if (update.sessionUpdate === 'config_option_update') {
    return modeOption(Array.isArray(update.configOptions) ? update.configOptions : undefined);
  }
  return undefined;
}

export function postureOf(mode: string | undefined): Posture {
  if (mode === undefined) return 'unknown';
  return BYPASS_MODES.includes(mode) ? 'bypass' : 'supervised';
}

/** Codex accepts settings optimistically. Verify every mode field the peer
 * returns, including contradictory legacy and config-option values. */
export function codexModeMatches(source: ModeSource, expected: string, requireMode = true): boolean {
  const modes: unknown[] = [];
  if (source.modes != null) modes.push(source.modes.currentModeId);
  for (const option of source.configOptions ?? []) {
    if (!option || typeof option !== 'object') continue;
    const o = option as Record<string, unknown>;
    if (o['id'] === 'mode' || o['category'] === 'mode') {
      if (!isSelect(option)) return false;
      modes.push(option.currentValue);
    }
  }
  return (!requireMode || modes.length > 0) && modes.every((value) => value === expected);
}

/** A mode id as a note or a message gives it, before any quoting: the agent's text, masked, then cut to 80 characters. */
export function cutMode(mode: string): string {
  return [...redactKnownSecrets(mode)].slice(0, MODE_SHOWN_MAX).join('');
}

/** A mode id in a message: masked, cut, and JSON-quoted (§3.3). */
function quoted(mode: string): string {
  return JSON.stringify(cutMode(mode));
}

/**
 * Why a session may not start, for the role's declaration and the mode its
 * agent reports (§3.1's table, §3.3's messages); undefined when it may.
 */
export function postureRefusal(unsupervised: boolean, mode: string | undefined): string | undefined {
  if (mode === undefined) {
    return unsupervised
      ? `${POSTURE_MISMATCH}: agent.unsupervised is set, but the agent reports no mode, so the gateway cannot confirm it runs without approvals; remove agent.unsupervised`
      : undefined;
  }
  const bypass = postureOf(mode) === 'bypass';
  if (!unsupervised && bypass) {
    return (
      `${POSTURE_MISMATCH}: the agent runs without approvals (mode ${quoted(mode)}); set agent.unsupervised: true ` +
      "to accept that, or turn its approvals on in the agent's own configuration"
    );
  }
  if (unsupervised && !bypass) {
    return (
      `${POSTURE_MISMATCH}: agent.unsupervised is set, but the agent asks for approvals (mode ${quoted(mode)}); ` +
      `give the agent its no-approval setting (one of ${BYPASS_MODES.join(', ')}), or remove agent.unsupervised`
    );
  }
  return undefined;
}

/** An unsupervised role's resume, when the agent offers no `session/close` for a probe (§3.2, §3.3). */
export const NO_PROBE_REFUSAL =
  `${POSTURE_MISMATCH}: agent.unsupervised is set, but the agent cannot be checked before a resume ` +
  '(it does not offer session/close); remove agent.unsupervised';

/** A supervised session that entered a bypass mode while it ran (§3.2, §3.3). */
export function midSessionRefusal(mode: string): string {
  return (
    `${POSTURE_MISMATCH}: the session left approvals (mode ${quoted(mode)}) while it ran, so what the agent ` +
    'did after the switch was not approved; the agent was stopped'
  );
}
