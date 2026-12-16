import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXCLUDE_LINES } from '../src/render/native.js';

/**
 * The docs of the TRAE CLI renderer (traex renderer spec §9): the Roles section
 * and the `agent.native` row of docs/configuration.md, the README's renderers,
 * and the guide's word on a run's copies. The exclude lines are the code's own.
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
  it('says how a traex role is rendered, the folders an imported skill must be in, the copies and their exclude lines, shadowing and maxSteps', () => {
    const roles = section('docs/configuration.md', '### Roles');
    for (const said of [
      '**TRAE CLI roles.**',
      '`traex`, `traecli`, `trae-cli` or `trae-agent`',
      'on by default',
      '`agent.native: false`',
      '`~/.trae/skills` or `~/.agents/skills`',
      '`.trae/skills/mt-<role>-<skill>-<hash>/`',
      '`.git/info/exclude`',
      'gives its `name:` on more than one line',
      '`.gitignore` is never touched',
      'shadows',
      '`agent.maxSteps`',
      'refuses the role even when `~/.agents/skills` holds a good copy',
      'is a link to the skill\'s own\n  folder, of the same name, directly in `~/.agents/skills`',
      '`.trae/` and `.trae/skills/` (mode 0700)',
      "the main repository's\n  shared one",
      'is a git repository of its own',
      ...EXCLUDE_LINES.map((line) => `\`${line}\``),
    ]) {
      expect(roles, said).toContain(said);
    }
  });

  it("words the agent.native row for both renderers, and no longer as a bytesec package only", () => {
    const row = read('docs/configuration.md')
      .split('\n')
      .find((line) => line.startsWith('| `agent.native` |'));
    expect(row).toBe(
      "| `agent.native` | `true` | `true` or `false` | False sends `role.md` and the skills in the task prompt instead of rendering them for the role's agent: a bytesec agent package, or a TRAE CLI session's system prompt and skills. |",
    );
  });
});

describe('the README and the guide', () => {
  it('names both renderers in the README', () => {
    const text = read('README.md');
    expect(text).toContain('**Native rendering.** A role whose agent is bytesec');
    expect(text).toContain('A role whose agent is TRAE CLI (driver `acp`, command `traex`');
  });

  it("says in the guide that a traex run's own skills appear in its working directory while it runs", () => {
    const guide = section('docs/kanban-guide.md', '## 7. Follow-ups an agent creates');
    expect(guide).toContain('are read from `~/.trae/skills` or `~/.agents/skills`');
    expect(guide).toContain("appear in its working directory as `.trae/skills/mt-<role>-<skill>-<hash>/`\nwhile it runs");
  });

  it("speaks of a traex role's board runs and an unsupervised one's cron fires, and gives mt role check's own words for its imported skill", () => {
    const guide = section('docs/kanban-guide.md', '## 7. Follow-ups an agent creates');
    expect(guide).toContain(
      "A TRAE CLI role's board runs get it in their session's skills,\nand so do its cron fires, which only an unsupervised TRAE CLI role can have.",
    );
    expect(guide).toContain('`mt-kanban (imported, from /Users/you/.agents/skills/mt-kanban)`');
  });

  it('writes no long dash in what it adds', () => {
    for (const doc of ['docs/configuration.md', 'README.md', 'docs/kanban-guide.md']) {
      const lines = read(doc).split('\n').filter((l) => /traex|TRAE CLI|\.trae\/skills/.test(l));
      expect(lines.filter((l) => l.includes('\u2014')), doc).toEqual([]);
    }
  });
});
