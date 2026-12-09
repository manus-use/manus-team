import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FLOW_TOO_LARGE, flowFor } from '../src/kanban/flow.js';
import { testDb, type TestDb } from './helpers/db.js';
import { ALICE, VIA } from './helpers/kanban.js';
import { viBoard } from './helpers/routing.js';

/**
 * The flow diagram in the guide (flow diagram spec §7): its example, the
 * preview of the guide's own vi file as the code draws it, and every mark the
 * diagram has, said in the section on it.
 */

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

function example(doc: string, marker: string): string[] {
  const lines = read(doc).split('\n');
  const at = lines.findIndex((l) => l.trim() === `<!-- example: ${marker} -->`);
  if (at === -1) throw new Error(`${doc} has no example ${marker}`);
  const end = lines.findIndex((l, i) => i > at + 1 && l.trim() === '```');
  return lines.slice(at + 2, end);
}

function section(doc: string, heading: string): string {
  const lines = read(doc).split('\n');
  const at = lines.indexOf(heading);
  if (at === -1) throw new Error(`${doc} has no ${heading}`);
  const end = lines.findIndex((l, i) => i > at && /^#{1,3} /.test(l));
  return lines.slice(at, end === -1 ? undefined : end).join('\n');
}

let h: TestDb;
beforeEach(() => {
  h = testDb();
});
afterEach(() => h.close());

describe('the flow diagram in the guide', () => {
  it("draws the guide's vi file as its preview does", () => {
    const r = viBoard(h).service.previewWorkflow({ workflow: 'vi-workflow', params: { from: 'json', params: { case: 'CVE-1' } }, createdBy: ALICE, createdVia: VIA, board: 'vi' });
    if (!r.ok) throw new Error(r.message);
    expect(example('docs/kanban-guide.md', 'flow vi-workflow')).toEqual(flowFor(r.plan, r.dag.tasks));
  });

  it('says every mark, the passing lane, the list-param fan-out, the fallback line, and that the list has the words', () => {
    const text = section('docs/kanban-guide.md', '### The flow diagram');
    for (const said of [
      '`?`',
      '`×≤N`',
      '`×N`: a fan-out over a list param, one node',
      '`D/T`',
      '`↪ escalate ◀ va`',
      '`↪ escalate ◀ from va`',
      '`· escalate ◀ va`',
      '`✓` done or stood in for',
      '`▶` running',
      '`⏳` waiting',
      '`⏭` skipped or archived',
      '`⛔` blocked',
      'A `┼` is a lane passing across a fork or join line, not meeting it',
      `\`${FLOW_TOO_LARGE}\``,
      'the list below it',
    ]) {
      expect(text.replace(/\s*\n\s*/g, ' ')).toContain(said);
    }
    expect(text.includes('\u2014')).toBe(false);
  });
});
