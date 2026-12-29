import { describe, expect, it } from 'vitest';
import { chatStats, renderStats } from '../src/kanban/chat-render.js';
import { statsText, type BoardStats } from '../src/kanban/stats.js';
import { table } from '../src/table.js';

describe('Kanban column layout', () => {
  it('counts visible cells for wide names, combining marks and joined emoji', () => {
    expect(table([
      ['Name', 'Done'], ['小明', '1'], ['e\u0301', '23'], ['👩‍💻', '1,234'],
    ], { rule: true, right: [1] })).toEqual([
      'Name   Done',
      '----  -----',
      '小明      1',
      'e\u0301        23',
      '👩‍💻    1,234',
    ]);
  });

  it('keeps zero statuses, hides empty breakdown columns and leaves JSON numeric', () => {
    const empty = { todo: 0, ready: 0, running: 0, review: 0, reviewing: 0, blocked: 0, done: 0, archived: 0 };
    const stats: BoardStats = {
      board: 'vi', workflow: null, total_tasks: 12350, total_instances: 1234,
      by_status: { ...empty, blocked: 5, done: 12345 },
      by_assignee: [
        { assignee: { kind: 'role', name: 'worker' }, counts: { ...empty, done: 12345 } },
        { assignee: null, counts: { ...empty, blocked: 5 } },
      ],
      by_workflow: [
        { name: 'report', counts: { running: 0, blocked: 1, done: 1233, archived: 0 } },
      ],
    };
    const before = JSON.stringify(stats);
    const lines = statsText(stats);
    expect(lines.join('\n')).toBe(`Board: vi

Tasks: 12,350
Workflow instances: 1,234

By status:
  todo            0
  ready           0
  running         0
  review          0
  reviewing       0
  blocked         5
  done       12,345
  archived        0

By assignee:
  Assignee      Blocked    Done
  ------------  -------  ------
  worker              0  12,345
  (unassigned)        5       0

By workflow:
  Workflow  Blocked   Done
  --------  -------  -----
  report          1  1,233`);
    const page = chatStats(stats, 0, () => undefined);
    expect(renderStats(page)).toEqual(['```', ...lines, '```'].join('\n'));
    expect(JSON.stringify(stats)).toBe(before);
    expect(page.by_assignee[0]!.counts.done).toBe(12345);
  });
});
