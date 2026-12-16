import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BYPASS_MODES, POSTURE_MISMATCH } from '../src/driver/acp/posture.js';

/**
 * The docs of the ACP supervision check (the ACP supervision spec §8):
 * `agent.unsupervised` and the acp driver in docs/configuration.md, cron for an
 * unsupervised TRAE CLI role there and in the guide, and the README's
 * supervision text. The mode ids and the phrase are the code's own.
 */

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** A section's lines, from its heading up to the next heading of its level or above, outside a code block. */
function section(doc: string, heading: string): string {
  const lines = read(doc).split('\n');
  const at = lines.indexOf(heading);
  if (at === -1) throw new Error(`${doc} has no ${heading}`);
  const level = heading.indexOf(' ');
  let fenced = false;
  for (let i = at + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    else if (!fenced && /^#+ /.test(line) && line.indexOf(' ') <= level) return lines.slice(at, i).join('\n');
  }
  return lines.slice(at).join('\n');
}

describe('docs/configuration.md', () => {
  it("says an acp agent's approvals are checked at every start of its session, with the modes, the phrase and what to do", () => {
    const agent = section('docs/configuration.md', '## 3. Choosing the agent');
    for (const said of [
      "**An ACP agent's approvals are checked.**",
      '`approval_policy = "never"`',
      ...BYPASS_MODES.map((mode) => `\`${mode}\``),
      `\`${POSTURE_MISMATCH}: the agent runs without\napprovals\``,
      '`runtime fresh (acp, mode "default")`',
      'set `agent.unsupervised: true` to accept that',
      'never given its earlier\nprompts again',
      'stopped at once',
      'With `acp` it says the agent runs without\napprovals',
    ]) {
      expect(agent, said).toContain(said);
    }
    expect(read('docs/configuration.md')).not.toContain('refused with `acp`');
  });

  it('words the agent.unsupervised row for both drivers', () => {
    const row = read('docs/configuration.md')
      .split('\n')
      .find((line) => line.startsWith('| `agent.unsupervised` | `false` | `true` or `false` | `MT_AGENT_UNSUPERVISED`'));
    expect(row).toBe(
      '| `agent.unsupervised` | `false` | `true` or `false` | `MT_AGENT_UNSUPERVISED` | Required true by `structured-cli`; on `acp`, says the agent runs without approvals, checked at every start of its session. |',
    );
  });

  it('says an unsupervised traex role can have cron jobs, and what a cron role may be', () => {
    expect(section('docs/configuration.md', '### Roles')).toContain('An unsupervised TRAE CLI role, whose agent runs with its approvals off');
    expect(section('docs/configuration.md', '### Cron')).toContain("an `acp` one whose agent runs without approvals");
  });
});

describe('the guide and the README', () => {
  it('no longer says a traex role cannot have a cron job', () => {
    const guide = read('docs/kanban-guide.md');
    expect(guide).not.toContain('cannot have a cron job');
    expect(guide).toContain('which only an unsupervised TRAE CLI role can have');
  });

  it("says in the README that an acp agent's mode is checked against its role", () => {
    const status = section('README.md', '## Status and limits');
    expect(status).toContain(`mode the agent reports against the role's \`agent.unsupervised\`, and refuses a mismatch with\n  \`${POSTURE_MISMATCH}\``);
    expect(section('README.md', '### Cron jobs')).toContain('an `acp` agent that\nruns without approvals');
  });

  it('writes no long dash in what it adds', () => {
    for (const text of [read('docs/configuration.md'), read('docs/kanban-guide.md'), section('README.md', '## Status and limits'), section('README.md', '### Cron jobs')]) {
      expect(text.includes('\u2014')).toBe(false);
    }
  });
});
