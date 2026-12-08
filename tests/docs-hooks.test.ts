import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROGRESS_TODO_LINES } from '../src/kanban/chat-render.js';

/** Same-turn nudges and the checklist in the docs (hook nudges spec §6), each said as the code does it. */

const REPO = fileURLToPath(new URL('..', import.meta.url));
const read = (doc: string): string => readFileSync(join(REPO, doc), 'utf8');

/** A section of a markdown file, from its heading to the next of its level or higher. */
function section(doc: string, heading: string): string {
  const lines = read(doc).split('\n');
  const at = lines.indexOf(heading);
  if (at === -1) throw new Error(`${doc} has no ${heading}`);
  const level = /^#+/.exec(heading)?.[0].length ?? 0;
  const end = lines.findIndex((l, i) => i > at && /^#+ /.test(l) && (/^#+/.exec(l)?.[0].length ?? 0) <= level);
  return lines.slice(at, end === -1 ? undefined : end).join('\n');
}

describe('the docs of same-turn nudges and checklists', () => {
  it('say what a run that stops without reporting gets, in section 1 of the guide', () => {
    const text = section('docs/kanban-guide.md', '### When a run stops without reporting');
    expect(section('docs/kanban-guide.md', '## 1. One task for a role')).toContain(text);
    expect(text).toContain('before its turn ends');
    // Which roles are rendered, as the configuration guide's Roles says.
    expect(text).toContain('a role with a `role.md`\nor skills, whose command is `bytesec`, and not opted out with `agent.native: false`');
    expect(text).toContain('[Roles](configuration.md#roles)');
    expect(read('docs/configuration.md')).toContain('\n### Roles\n');
    expect(text).toContain('`kanban.nudge_limit`');
    expect(text).toContain('protocol violation');
    expect(text.includes('\u2014')).toBe(false);
  });

  it('show the checklist on a progress card, its marks and its most lines', () => {
    const text = section('docs/kanban-guide.md', '### Progress cards');
    expect(text).toContain('> ☑ Read the failing test\n> ▶ Fix the parser\n> ☐ Run the full suite');
    expect(PROGRESS_TODO_LINES).toBe(8);
    expect(text).toContain('At most eight lines');
    expect(text).toContain('its todo list');
    expect(text.includes('\u2014')).toBe(false);
  });

  it('count in-turn reminders in nudge_limit, and name the spec and its failure row', () => {
    const row = read('docs/configuration.md').split('\n').find((l) => l.startsWith('| `kanban.nudge_limit` |')) ?? '';
    expect(row).toContain('in the turn');
    const architecture = read('docs/architecture.md');
    expect(architecture).toContain('`docs/specs/2026-12-08-hook-nudges-and-todos-design.md`');
    const nudge = architecture.split('\n').find((l) => l.startsWith("| Kanban run's turn completes without a report |")) ?? '';
    expect(nudge).toContain('stop hook');
    expect(nudge).toContain('`nudge_limit`');
  });
});
