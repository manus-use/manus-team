# Plan N: Same-turn nudges and live todo checklists. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A board run on a rendered bytesec role gets two things through bytesec's package hooks. When its agent is about to end its turn without reporting through `mt kanban`, it is reminded before the turn ends and goes on in the same turn, from the same budget of reminders the nudge turns use. And the agent's `TodoWrite` list appears on the run's progress card as it changes. Chat sessions, roles that are not rendered, and agents other than bytesec are unchanged.

**Architecture:** five phases, each ending green: every test passing and the typecheck clean, a checkpoint to review at, not a release. The branch merges whole, after Phase 5.

- **Phase 1, the record** (Tasks 1, 2): migration 016's `todos` column on `kanban_runs`, read by every run read through run columns built per call, `null` on a database not yet at 16 (Task 1); its one writer, `recordTodos`, behind `KanbanService.recordTodos`, which masks and cuts each item, and `KanbanService.reporting` (Task 2).
- **Phase 2, the worker commands and the relay** (Tasks 3, 4): `hook-stop` and `hook-todo` in `WORKER_COMMANDS`, strict about their input, starting no dispatcher pass, and kept out of `AGENT_COMMANDS`, which is all an agent is shown or may type (Task 3); the relay `mt kanban hook <stop|todo>`, the first thing `mt kanban` checks, silent always (Task 4).
- **Phase 3, the stop decision** (Tasks 5, 6): `composeNudge`'s in-turn form (Task 5); `Dispatcher.hookStop`, every rule of §3.4, the in-turn flag, the per-stop guard, the step margin, and the wiring in `src/index.ts` (Task 6).
- **Phase 4, the checklist on the card** (Tasks 7, 8): the list drawn on the live and the ended card (Task 7); the card redrawn when the list changes, under the existing pace (Task 8).
- **Phase 5, the package, end to end, and the documents** (Tasks 9 to 12): `hooks.json` in every rendered package, and the measured facts in the renderer's header (Task 9); the fake CLI agent running a package's hooks as bytesec does, and three end-to-end tests (Task 10); the documents (Task 11); the full checks, the real bytesec check, and what the final review looks at (Task 12).

**Tech Stack:** TypeScript (Node 22, ESM/NodeNext, strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`), vitest, better-sqlite3 11. No new dependency. One migration, 016.

**Spec:** `docs/specs/2026-12-08-hook-nudges-and-todos-design.md`, as approved at `890e694`. Below, "§n" is that spec's.

---

## Ground rules

- **Merging.** The branch `hook-nudges` merges into `main` whole, once Phase 5 is done. Each phase ends green; none is merged alone.
- **Where to work.** The worktree `/Users/x/Develop/manus/prime-gateway-wt3`, on the branch `hook-nudges`, which holds the spec and this plan, on top of `890e694`. Never edit the main checkout `/Users/x/Develop/manus/prime-gateway`: the live gateway runs from it. Never start the gateway, reach Lark or the network, run the real `bytesec`, or read or write `~/.manus-team`, `~/.agents` or the launchd service. Every test makes its own home in a temporary directory; the end-to-end tests run the fake CLI agent of `tests/fakes/cli-agent.mjs`.
- **Commits.** One a task, test first, named files only; never `git add -A`. `node_modules` is an untracked symlink to another checkout's and stays untracked. Plain-English messages: no trailer, no mention of Claude or AI, no Chinese text, no long dash. The letters `p`, `g`, `w` in that order, in any case, must not appear in anything written. No plan letter in a word a person sees: a code string, a message, a document.
- **Node 22.** `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH` before every npm, npx or vitest command. The default Node 23 breaks `better-sqlite3`.
- **Baseline.** At `890e694`, `npx tsc --noEmit -p .` is clean, `npx vitest run --project unit` gives `Tests  3781 passed (3781)` and `npx vitest run --project e2e` gives `Tests  231 passed (231)`. Tests that time child processes (`tests/update-run.test.ts`, `tests/install-sh.test.ts`) can fail on a loaded machine: run the file again alone before looking for a cause.
- **Finding edits.** Each edit is a block of whole lines, found by its quoted text, which appears exactly once in its file at the point the step applies it ("replace each of the nine places" says how many there are when it is more than one). Apply a step's edits in the order given. A step that runs tests says what they give.
- **How this plan was checked.** Every step was applied in that order, from `890e694`, in a throwaway copy, its blocks taken from this text by a script, and gave the counts and failures it states: each "see them fail" step run with that task's test edits on the tree of the task before, each "pass" step on the task's whole tree, and each mutation check on the committed task. The whole plan was then applied again, step by step, to a second fresh copy, which came out byte for byte the first copy's tree.
- **One writer.** `src/db/kanban.ts` stays the board's only writer: `kanban_runs.todos` is written by its `recordTodos` alone, which only `KanbanService.recordTodos` calls (Task 2, `src/db/WRITERS.md`).
- **Ids in failures.** A failure quoted below may name a generated id or a count of renders: those differ on each run.

## Decisions

Each tied to the spec.

1. **One migration, read as none before it** (§3.5). `mt` reads the gateway's database without migrating it, so the column is read only at version 16 or later, `hasTodos(db)` reading `user_version` as `hasWakeColumns` and `hasRouting` do, and the run columns are built per call, `runCols(db)`, as `instanceCols` is.
2. **The read never throws** (§3.5). `decodeRun` takes JSON it cannot parse, and JSON that is not a list of items with text, as `null`; a status it does not know as `pending`, as the writer stores one.
3. **The masking is the service's, the storing the writer's** (§3.3). `KanbanService.recordTodos` masks each item in the order tool titles use, collapses whitespace and cuts to 200 code points; `recordTodos` in `src/db/kanban.ts` stores the list on an open run and writes no event.
4. **Two lists of commands** (§3.3). `WORKER_COMMANDS` is what the worker API hears; `AGENT_COMMANDS`, the same without `hook-stop` and `hook-todo`, is what every usage, the unknown command's message and the command line's checks name. The commands that start no dispatcher pass are one set, `UNCHANGING`.
5. **The relay is a function of its own** (§3.2): `hookRelay` in `src/cli/kanban.ts`, wrapping a `relay` that may throw in a `try` that answers 0, so no failure can reach `mt`'s exit code or its output.
6. **The decision is the dispatcher's, synchronous** (§3.4). `hookStop` reads SQLite only and touches the open entry on the gateway's one thread. `#followUp` and `hookStop` share `#freshComments` and the open entry's `nudges` and `seenComment`, so the two paths spend one budget.
7. **The in-turn flag is the awaited submission** (§3.4): `#submit` sets `open.inTurn` and awaits the actor's submission inside `try … finally`, so the flag holds for the whole of each turn and is clear between them.
8. **The step limit is taken at the claim** (§3.4): `claimed.role?.agent.maxSteps ?? BYTESEC_DEFAULT_STEPS`, kept on the open entry; the margin is `STEP_MARGIN`, 10.
9. **The checklist is one function** (§3.6): `progressTodos(run.todos)` in `src/kanban/chat-render.ts`, giving the lines both branches of `renderProgressCard` draw.
10. **A hidden change is seen once** (§3.6): `Live.todos`, the list's JSON, is compared by `#unchanged` and taken by `#landed` and by `#update`'s early return.
11. **The fake runs the hooks, the gateway's `mt` relays them** (§5). The fake CLI agent runs each hook's command through `/bin/sh` with the run's environment; the command is the rendered one, `mt kanban hook …`, which the run's PATH finds as the gateway's shim. A test breaks the hooks' reach, and only theirs, with `FAKE_CLI_HOOK_SOCKET`.

## Where the spec was read, or the code forced a reading

- **Task 1.** §3.5 gives the column as "a nullable text column": it has no `CHECK (json_valid(todos))`, so a row written by hand never breaks a run read, and the test of §3.5's "never throws" can store one. `decodeRun` also reads JSON that parses but is not a list of `{content: string, …}` as `null`, and an unknown status as `pending`; §3.5 names only JSON it cannot parse.
- **Task 2.** §3.3 says each item's text is masked, its whitespace collapsed, then cut to 200 code points; the service also trims its ends after collapsing, so a leading newline does not draw as a leading space. `recordTodos` refuses an unknown run (`not_found`) and a closed one (`already_closed`), as `countSubmission` does; the worker API refuses a closed run before it is asked.
- **Task 3.** §3.3 gives no words for the new refusals: they are `hook-stop needs stop_attempt, as a whole number`, `stop_attempt is a whole number, 0 or more`, `hook-todo needs todos, as a list`, `todos is a list of {content, status}`, `todos has 21 items; at most 20`, `todos item 2 is an object of exactly content and status, both text`, and `todos item 1's content is 8002 bytes; at most 8000` (and the same for `status`, at most `WORKER_LIMITS.name`). The two limits go in `WORKER_LIMITS` as `todos` and `todoContent`.
- **Task 4.** §3.2 step 3 builds `{stop_attempt}` and `{todos}` but does not say what a request without them is: a stop request whose `stop_attempt` is not a whole number, 0 or more, and a todo request whose `tool_input.todos` is not a list, are sent nothing, and the relay is silent. Stdin absent from `io` (no stdin function) is treated as a terminal.
- **Task 6.** §3.4 rule 1's "no open entry for this run" includes a run whose `sessionId` is null. A run that is `cancelling` while undecided is reached in a test only by refusing its timeout's ending once (`endRun` mocked to refuse, as `#end` notes a refusal and goes on), since every other path that cancels a turn records the outcome first. `released` is set only on an entry already `cancelling` (`#limitRuntimes`), so it cannot be tested apart from it: its check is kept, as the spec has it, and the `cancelling` test covers the entry it applies to. The guard and the attempt rule are checked in that order; either lets the stop through, so the order changes no answer. With no `turn_submitted` yet in the session, the turn's seq is 0.
- **Task 10.** §5's "with the socket broken" is read as broken for the hooks only: the run's own `mt kanban complete` must still reach the gateway, or the nudge turn could not report.
- **Task 11.** §6 puts the guide's new section "after the section on how a run reports"; the guide has none of its own, so it goes at the end of section 1, `## 1. One task for a role`, which first says how a run reports, as `### When a run stops without reporting`.

Nothing in the spec was found wrong against the code: the six places it names (`#changed()`'s exclusions, the nine run reads, the dispatcher built before the worker API in `src/index.ts`, `#open.get(run.sessionId)`, `instanceCols`, the tool titles' masking order) are as it says.

## Known limitations

From §3.6 and §3.4, kept as the spec says: a subagent's `TodoWrite` may replace the run's list on the card; a reminder counted but never delivered (the relay or bytesec gave up first) ends the run at worst one reminder early; a tool event not yet in the session log when the hook asks only sends a reminder to a nudge turn. Only the latest list is kept.

## File map

| File | Change | Task |
|---|---|---|
| `schema/016_run_todos.sql` | new: `kanban_runs.todos` | 1 |
| `src/kanban/types.ts` | `RunRow.todos`, `TODO_STATUSES`, `TodoStatus` | 1 |
| `src/db/kanban-read.ts` | `hasTodos`, `RunRaw.todos`, `decodeTodos`, `decodeRun`, `RUN_BASE_COLS` and `runCols(db)` in every run read | 1 |
| `src/db/kanban.ts` | `recordTodos`, the column's one writer | 2 |
| `src/kanban/service.ts` | `KanbanService.recordTodos` (masks, collapses, cuts), `reporting`, `TODO_TEXT_CHARS` | 2 |
| `src/db/WRITERS.md` | the `kanban_runs` row | 2 |
| `src/kanban/limits.ts` | `WORKER_LIMITS.todos`, `todoContent` | 3 |
| `src/kanban/worker.ts` | `hook-stop`, `hook-todo`, `AGENT_COMMANDS`, `UNCHANGING`, the `int` and `todos` kinds, `stopHook` | 3 |
| `src/cli/kanban.ts` | `AGENT_COMMANDS` in its usage and check (3); `hookRelay`, `HOOK_WAIT_MS` (4) | 3, 4 |
| `src/cli/mt.ts` | `AGENT_COMMANDS` in its usage and check (3); `mt kanban hook` first in `kanban()` (4) | 3, 4 |
| `src/kanban/prompt.ts` | `composeNudge`'s `{ inTurn }` | 5 |
| `src/kanban/dispatcher.ts` | `inTurn`, `maxSteps`, `lastAnswer`, the awaited `#submit`, `hookStop`, `#inTurn`, `#freshComments`, `STEP_MARGIN` | 6 |
| `src/index.ts` | `stopHook: (r, a) => dispatcher?.hookStop(r, a)` | 6 |
| `src/kanban/chat-render.ts` | `progressTodos`, `PROGRESS_TODO_LINES`, the checklist on both branches | 7 |
| `src/kanban/progress.ts` | `Live.todos`, `todosKey`, `#unchanged`, `#update`'s early return, `#landed` | 8 |
| `src/render/bytesec.ts` | `hooks.json` in every package; §2's facts in the header comment | 9 |
| `tests/fakes/cli-agent.mjs` | a package's hooks run as bytesec does; the `hooked` mode | 10 |
| `docs/configuration.md`, `docs/kanban-guide.md`, `docs/architecture.md` | §6 | 11 |
| `tests/todos-schema.test.ts` | new | 1 |
| `tests/todos-writer.test.ts` | new | 2 |
| `tests/hook-worker.test.ts` | new | 3 |
| `tests/hook-relay.test.ts` | new | 4 |
| `tests/hook-stop.test.ts` | new | 6 |
| `tests/hook-nudge.e2e.ts`, `tests/hook-todos-gateway.e2e.ts` | new | 10 |
| `tests/docs-hooks.test.ts` | new | 11 |
| `tests/kanban-prompt.test.ts` | the `RunRow` literal's `todos` (1); the in-turn text (5) | 1, 5 |
| twelve schema tests, `tests/gateway-startup.test.ts` among them | version 15 to 16 | 1 |
| `tests/kanban-report-checks.test.ts` | `reporting` | 2 |
| `tests/progress-render.test.ts` | the checklist | 7 |
| `tests/progress-loop.test.ts` | the redraws | 8 |
| `tests/render-bytesec.test.ts`, `tests/render-native.test.ts` | `hooks.json` | 9 |

---

## Phase 1: the record

Tasks 1 and 2. Migration 016 and the reads of its column, the column's one writer through the service, and whether a report is checking. Nothing writes a list yet but the tests. Phase 1 ends green.

---

### Task 1: Migration 016 and the run's todo column read

**Files:**

- Create: `schema/016_run_todos.sql`, `tests/todos-schema.test.ts`
- Modify: `src/kanban/types.ts`, `src/db/kanban-read.ts`, `tests/kanban-prompt.test.ts`, and the schema tests that pin version 15: `tests/cron-schema.test.ts`, `tests/gateway-startup.test.ts`, `tests/grants-writer.test.ts`, `tests/kanban-boards-schema.test.ts`, `tests/kanban-schema.test.ts`, `tests/kanban-thread-roots.test.ts`, `tests/kanban-workflow-schema.test.ts`, `tests/kanban-worktree-schema.test.ts`, `tests/progress-schema.test.ts`, `tests/routing-preview.test.ts`, `tests/routing-schema.test.ts`, `tests/wake-schema.test.ts`

§3.5. The one migration of the plan: `kanban_runs` gains `todos`, a nullable text column holding the latest list as JSON. No `CHECK (json_valid(...))`: the read takes what it cannot parse as no list, so a row written by hand never breaks a run read, and the test can store such a row. `RunRow` gains `todos`; `TodoStatus` and its four values go in `src/kanban/types.ts`. The run columns are built per call, `runCols(db)`, as `instanceCols` is, with `NULL AS todos` on a database before 16, `hasTodos(db)` reading `user_version` beside `hasWakeColumns`. Every run read in `src/db/kanban-read.ts` (nine of them) takes them. The schema tests that pin version 15 now pin 16, and the one test file that writes a whole `RunRow` literal, `tests/kanban-prompt.test.ts`, gains the field.

- [ ] **Step 1.1: Write the failing tests.**

Create `tests/todos-schema.test.ts`:

```ts
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRun, hasTodos, openRuns, runsOf } from '../src/db/kanban-read.js';
import { migrate, openDb } from '../src/db/open.js';
import { SCHEMA_DIR, testDb, type TestDb } from './helpers/db.js';
import { claimed, newTask } from './helpers/kanban.js';

/**
 * Migration 016 (hook nudges spec §3.5): a run's latest todo list, as JSON, in
 * a nullable column, read by every run read once the database is at 16, and
 * read as none before.
 */

let h: TestDb;
beforeEach(() => {
  h = testDb();
});
afterEach(() => h.close());

describe('migration 016', () => {
  it('is migrated to version 16, kanban_runs with a nullable text column todos', () => {
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 16 });
    expect(hasTodos(h.db)).toBe(true);
    const col = h.db
      .prepare<[], { name: string; type: string; notnull: number; dflt_value: unknown }>(
        "SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('kanban_runs') WHERE name = 'todos'",
      )
      .get();
    expect(col).toEqual({ name: 'todos', type: 'TEXT', notnull: 0, dflt_value: null });
  });

  it('reads a new run with no list, and a stored list as its items, in every run read', () => {
    const run = claimed(h.db, newTask(h.db).taskId);
    expect(getRun(h.db, run.runId)?.todos).toBeNull();
    const list = [
      { content: 'Read the failing test', status: 'completed' },
      { content: 'Fix the parser', status: 'in_progress' },
    ];
    h.db.prepare('UPDATE kanban_runs SET todos = ? WHERE run_id = ?').run(JSON.stringify(list), run.runId);
    expect(getRun(h.db, run.runId)?.todos).toEqual(list);
    expect(runsOf(h.db, run.taskId)[0]?.todos).toEqual(list);
    expect(openRuns(h.db)[0]?.todos).toEqual(list);
  });

  it('reads what is not a list of items as no list, and an unknown status as pending, never throwing', () => {
    const run = claimed(h.db, newTask(h.db).taskId);
    const set = (text: string): void => {
      h.db.prepare('UPDATE kanban_runs SET todos = ? WHERE run_id = ?').run(text, run.runId);
    };
    for (const bad of ['not json', '{"content": "x"}', '[1, 2]', '[{"content": 3, "status": "pending"}]', '[{"status": "pending"}]']) {
      set(bad);
      expect(getRun(h.db, run.runId)?.todos, bad).toBeNull();
    }
    set('[{"content": "Ship it", "status": "blocked"}, {"content": "Tell Bob", "status": "cancelled"}, {"content": "Merge"}]');
    expect(getRun(h.db, run.runId)?.todos).toEqual([
      { content: 'Ship it', status: 'pending' },
      { content: 'Tell Bob', status: 'cancelled' },
      { content: 'Merge', status: 'pending' },
    ]);
  });

  it('migrates a database at version 15, its runs left with no list, and reads one still at 15', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-todos-schema-'));
    try {
      const only = mkdtempSync(join(dir, 'schema-'));
      for (const f of readdirSync(SCHEMA_DIR)) {
        if (/^01[0-5]_.*\.sql$/.test(f) || /^00[1-9]_.*\.sql$/.test(f)) copyFileSync(join(SCHEMA_DIR, f), join(only, f));
      }
      const d = openDb(join(dir, 'team.db'));
      try {
        expect(migrate(d, only)).toBe(15);
        const run = claimed(d, newTask(d).taskId);
        // A database still at 15, as mt opens one the gateway has not migrated yet: its runs read, with no list.
        expect(hasTodos(d)).toBe(false);
        expect(getRun(d, run.runId)).toMatchObject({ runId: run.runId, todos: null });
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
        expect(d.prepare('SELECT todos FROM kanban_runs WHERE run_id = ?').get(run.runId)).toEqual({ todos: null });
        expect(getRun(d, run.runId)).toEqual({ ...run, todos: null });
      } finally {
        d.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
```

In `tests/kanban-prompt.test.ts`, replace:

```ts
    startedAt: NOW,
    endedAt: NOW + 1,
    ...extra,
```

with:

```ts
    startedAt: NOW,
    endedAt: NOW + 1,
    todos: null,
    ...extra,
```

In `tests/cron-schema.test.ts`, replace:

```ts
    // 011 adds tier_grants, 012 kanban_unblock_buttons, 013 the wakes' tables, 014 kanban_progress_cards, 015 the routing's tables.
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(15);
```

with:

```ts
    // 011 adds tier_grants, 012 kanban_unblock_buttons, 013 the wakes' tables, 014 kanban_progress_cards, 015 the routing's tables,
    // 016 a column of kanban_runs.
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
```

In `tests/cron-schema.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

In `tests/gateway-startup.test.ts`, replace:

```ts
      expect(lines.some((l) => l.endsWith(` schema at version 15 (${config.dbPath})\n`))).toBe(true);
```

with:

```ts
      expect(lines.some((l) => l.endsWith(` schema at version 16 (${config.dbPath})\n`))).toBe(true);
```

In `tests/grants-writer.test.ts`, replace:

```ts
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(15);
```

with:

```ts
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
```

In `tests/grants-writer.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

In `tests/kanban-boards-schema.test.ts`, replace:

```ts
    expect(migrate(db, SCHEMA_DIR)).toBe(15);
```

with:

```ts
    expect(migrate(db, SCHEMA_DIR)).toBe(16);
```

In `tests/kanban-boards-schema.test.ts`, replace:

```ts
    // 010 left the row at 9; 011 to 015 set it again.
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 15 });
```

with:

```ts
    // 010 left the row at 9; 011 to 016 set it again.
    expect(db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 16 });
```

In `tests/kanban-schema.test.ts`, replace:

```ts
    // 015 the routing's three tables.
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(15);
```

with:

```ts
    // 015 the routing's three tables, 016 a column of kanban_runs.
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
```

In `tests/kanban-thread-roots.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

In `tests/kanban-workflow-schema.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

In `tests/kanban-worktree-schema.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

In `tests/progress-schema.test.ts`, replace:

```ts
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(15);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 15 });
```

with:

```ts
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 16 });
```

In `tests/routing-preview.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

In `tests/routing-schema.test.ts`, replace:

```ts
  it('is migrated to version 15, its three tables STRICT, the pending and settled rows WITHOUT ROWID, with their indexes', () => {
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(15);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 15 });
```

with:

```ts
  it('is migrated past version 15, its three tables STRICT, the pending and settled rows WITHOUT ROWID, with their indexes', () => {
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 16 });
```

In `tests/routing-schema.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

In `tests/wake-schema.test.ts`, replace:

```ts
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(15);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 15 });
```

with:

```ts
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 16 });
```

In `tests/wake-schema.test.ts`, replace:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(15);
```

with:

```ts
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
```

- [ ] **Step 1.2: Run them and see them fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
npx vitest run tests/todos-schema.test.ts tests/kanban-schema.test.ts
```

Expected: `Tests  5 failed | 9 passed (14)`: `expected 15 to be 16` in `kanban-schema.test.ts` and in the new file's first test, `expected undefined to be null` in its second, `no such column: todos` in its third, and `hasTodos is not a function` in its last. `npx tsc --noEmit -p .` reports `Module '"../src/db/kanban-read.js"' has no exported member 'hasTodos'`, `Property 'todos' does not exist on type 'RunRow'`, and, in `tests/kanban-prompt.test.ts`, `Object literal may only specify known properties, and 'todos' does not exist in type 'RunRow'`.

- [ ] **Step 1.3: Implement.**

Create `schema/016_run_todos.sql`:

```sql
-- manus-team migration 016: a board run's todo list
-- See docs/specs/2026-12-08-hook-nudges-and-todos-design.md §3.5.
--
-- A run on a rendered bytesec role tells the gateway its agent's TodoWrite list
-- through its package's PreToolUse hook; the latest list is kept on the run, as
-- JSON, an array of {content, status}, each item masked and cut, for the run's
-- progress card. Only the latest is kept. A run that never wrote one, and every
-- run from before 016, has null, which shows no checklist. db/kanban.ts is the
-- only writer (src/db/WRITERS.md).
ALTER TABLE kanban_runs ADD COLUMN todos TEXT;  -- the latest list, as JSON; null: none

UPDATE schema_version SET version = 16;
```

In `src/kanban/types.ts`, replace:

```ts
  startedAt: number;
  /** Null while open. */
  endedAt: number | null;
}
```

with:

```ts
  startedAt: number;
  /** Null while open. */
  endedAt: number | null;
  /**
   * The agent's latest todo list, as its package's hook told it (hook nudges
   * spec §3.5), each item masked and cut on write; null for none, and on a
   * database before migration 016.
   */
  todos: readonly { content: string; status: TodoStatus }[] | null;
}

/** A todo item's state (hook nudges spec §3.5): bytesec's three, and `cancelled`, which a card does not show. */
export const TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];
```

In `src/db/kanban-read.ts`, replace:

```ts
  RunRow,
  SubscriptionRow,
  TaskRow,
  Waiting,
```

with:

```ts
  RunRow,
  SubscriptionRow,
  TaskRow,
  TodoStatus,
  Waiting,
```

In `src/db/kanban-read.ts`, replace:

```ts
import { displayStatus, type DisplayStatus } from '../kanban/status.js';
```

with:

```ts
import { displayStatus, type DisplayStatus } from '../kanban/status.js';
import { TODO_STATUSES } from '../kanban/types.js';
```

In `src/db/kanban-read.ts`, replace:

```ts
export function hasWakeColumns(db: Db): boolean {
  return Number(db.pragma('user_version', { simple: true })) >= 13;
}
```

with:

```ts
export function hasWakeColumns(db: Db): boolean {
  return Number(db.pragma('user_version', { simple: true })) >= 13;
}

/**
 * Whether the database has migration 016's column, a run's todo list (hook
 * nudges spec §3.5). As for the wake's columns, `mt` reads a database the
 * gateway has not migrated yet: there, every run reads with no list.
 */
export function hasTodos(db: Db): boolean {
  return Number(db.pragma('user_version', { simple: true })) >= 16;
}
```

In `src/db/kanban-read.ts`, replace:

```ts
  submissions: number;
  started_at: number;
  ended_at: number | null;
}

function decodeRun(r: RunRaw): RunRow {
```

with:

```ts
  submissions: number;
  started_at: number;
  ended_at: number | null;
  todos: string | null;
}

/**
 * A run's stored todo list, or null for none. JSON that does not parse, or is
 * not a list of items with text, is read as none rather than failing the read:
 * every run read comes through here. A status this gateway does not know is
 * read as `pending`, as the writer stores one.
 */
function decodeTodos(raw: string | null): RunRow['todos'] {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const items: Array<{ content: string; status: TodoStatus }> = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) return null;
    const { content, status } = item as { content?: unknown; status?: unknown };
    if (typeof content !== 'string') return null;
    const known = typeof status === 'string' && (TODO_STATUSES as readonly string[]).includes(status);
    items.push({ content, status: known ? (status as TodoStatus) : 'pending' });
  }
  return items;
}

function decodeRun(r: RunRaw): RunRow {
```

In `src/db/kanban-read.ts`, replace:

```ts
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}

const RUN_COLS = `run_id, task_id, attempt, kind, assignee_kind, assignee,
  json(agent_config) AS agent_config, workspace, role_md_hash, session_id, seeded_from_run,
  token_hash, outcome, summary, json(metadata) AS metadata, reported_commit, reported_dirty,
  error, last_output, submissions, started_at, ended_at`;
```

with:

```ts
    startedAt: r.started_at,
    endedAt: r.ended_at,
    todos: decodeTodos(r.todos),
  };
}

const RUN_BASE_COLS = `run_id, task_id, attempt, kind, assignee_kind, assignee,
  json(agent_config) AS agent_config, workspace, role_md_hash, session_id, seeded_from_run,
  token_hash, outcome, summary, json(metadata) AS metadata, reported_commit, reported_dirty,
  error, last_output, submissions, started_at, ended_at`;

/** A run's columns: its todo list's, or what a database before migration 016 has for it. Built per call, as `instanceCols` is. */
function runCols(db: Db): string {
  return hasTodos(db) ? `${RUN_BASE_COLS}, todos` : `${RUN_BASE_COLS}, NULL AS todos`;
}
```

In `src/db/kanban-read.ts`, replace each of the nine places that say:

```ts
${RUN_COLS}
```

with:

```ts
${runCols(db)}
```

- [ ] **Step 1.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/todos-schema.test.ts tests/kanban-schema.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: the two files pass; the typecheck is clean; unit `Tests  3785 passed (3785)`, four new.

- [ ] **Step 1.5: Commit.**

```bash
git add schema/016_run_todos.sql src/kanban/types.ts src/db/kanban-read.ts tests/todos-schema.test.ts tests/kanban-prompt.test.ts \
  tests/cron-schema.test.ts tests/gateway-startup.test.ts tests/grants-writer.test.ts tests/kanban-boards-schema.test.ts \
  tests/kanban-schema.test.ts tests/kanban-thread-roots.test.ts tests/kanban-workflow-schema.test.ts \
  tests/kanban-worktree-schema.test.ts tests/progress-schema.test.ts tests/routing-preview.test.ts tests/routing-schema.test.ts \
  tests/wake-schema.test.ts
git commit -m "Keep a board run's latest todo list in migration 016, read by every run read, and as none on a database not yet migrated"
```

### Task 2: The list's writer, and whether a report is checking

**Files:**

- Create: `tests/todos-writer.test.ts`
- Modify: `src/db/kanban.ts`, `src/kanban/service.ts`, `src/db/WRITERS.md`, `tests/kanban-report-checks.test.ts`

§3.3 and §3.5. `recordTodos` in `src/db/kanban.ts` is the column's one writer: it replaces the run's list with the one given, on an open run, and writes no `kanban_events` row. `KanbanService.recordTodos` is its only caller: it masks each item's text in the order tool titles use, `withholdSecretPrefix(redactKnownSecrets(stripControl(content)))`, collapses each run of whitespace to one space, trims the ends, and cuts to 200 code points; an unknown status is stored as `pending`. `KanbanService.reporting(taskId)` says, synchronously, what `settled` waits on: a report on the task is running its checks.

- [ ] **Step 2.1: Write the failing tests.**

Create `tests/todos-writer.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventsOf, getRun } from '../src/db/kanban-read.js';
import { KanbanService } from '../src/kanban/service.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
import { ManualClock, testDb, type TestDb } from './helpers/db.js';
import { DEFAULT_ROLES } from './helpers/dispatch.js';
import { ALICE, VIA, WORKSPACES } from './helpers/kanban.js';

/**
 * A run's todo list, as its hook relays it (hook nudges spec §3.3, §3.5):
 * masked, collapsed and cut by the service, stored as the run's latest by its
 * one writer, with no event.
 */

let t: TestDb;
let service: KanbanService;

beforeEach(() => {
  clearSecrets();
  t = testDb();
  service = new KanbanService({ db: t.db, roles: new Map(DEFAULT_ROLES.map((r) => [r.name, r])), workspaces: WORKSPACES, clock: new ManualClock() });
});
afterEach(() => {
  clearSecrets();
  t.close();
});

function started(): { runId: string; taskId: string } {
  const task = service.create({ title: 'a task', assignee: 'implementer', workspace: 'web', createdBy: ALICE, createdVia: VIA });
  if (!task.ok) throw new Error(task.message);
  const claimed = service.claim(task.task.taskId);
  if (!claimed.ok) throw new Error(claimed.message);
  return claimed.run;
}

describe('recordTodos', () => {
  it('stores the list as the run’s latest, replacing the one before, and writes no event', () => {
    const run = started();
    const before = eventsOf(t.db, run.taskId).length;
    expect(service.recordTodos(run.runId, [{ content: 'Read the test', status: 'in_progress' }])).toEqual({ ok: true, recorded: true });
    expect(
      service.recordTodos(run.runId, [
        { content: 'Read the test', status: 'completed' },
        { content: 'Fix the parser', status: 'in_progress' },
        { content: 'Run the suite', status: 'pending' },
        { content: 'Tell Bob', status: 'cancelled' },
      ]),
    ).toEqual({ ok: true, recorded: true });
    expect(getRun(t.db, run.runId)?.todos).toEqual([
      { content: 'Read the test', status: 'completed' },
      { content: 'Fix the parser', status: 'in_progress' },
      { content: 'Run the suite', status: 'pending' },
      { content: 'Tell Bob', status: 'cancelled' },
    ]);
    expect(eventsOf(t.db, run.taskId)).toHaveLength(before);
  });

  it('masks each item first, withholds a secret’s trailing prefix, collapses whitespace, and cuts at 200 code points', () => {
    addSecrets(['sk-live-0123456789']);
    const run = started();
    const long = `${'🙂'.repeat(150)}${'x'.repeat(100)}`;
    service.recordTodos(run.runId, [
      { content: 'use sk-live-0123456789 for the call', status: 'pending' },
      { content: '  deploy\n\twith   sk-live-01', status: 'pending' },
      { content: 'tab\u0007bell', status: 'pending' },
      { content: long, status: 'pending' },
    ]);
    const todos = getRun(t.db, run.runId)?.todos ?? [];
    expect(todos.map((i) => i.content)).toEqual([`use ${MASK} for the call`, 'deploy with', 'tabbell', `${'🙂'.repeat(150)}${'x'.repeat(50)}`]);
    expect(Array.from(todos[3]?.content ?? '')).toHaveLength(200);
  });

  it('stores a status it does not know as pending', () => {
    const run = started();
    service.recordTodos(run.runId, [
      { content: 'a', status: 'blocked' },
      { content: 'b', status: '' },
      { content: 'c', status: 'completed' },
    ]);
    expect(getRun(t.db, run.runId)?.todos?.map((i) => i.status)).toEqual(['pending', 'pending', 'completed']);
  });

  it('refuses an unknown run and a closed one', () => {
    expect(service.recordTodos('r_nobody', [])).toMatchObject({ ok: false, code: 'not_found' });
    const run = started();
    const ended = service.endRun(run.runId, { outcome: 'failed', error: 'boom', hadSideEffects: false });
    expect(ended.ok).toBe(true);
    expect(service.closeRun(run.runId).ok).toBe(true);
    expect(service.recordTodos(run.runId, [{ content: 'late', status: 'pending' }])).toMatchObject({ ok: false, code: 'already_closed' });
    expect(getRun(t.db, run.runId)?.todos).toBeNull();
  });
});
```

In `tests/kanban-report-checks.test.ts`, replace:

```ts
  it('settles once the report is answered', async () => {
    const task = g.create();
    g.s.addGate(task.taskId, { command: 'npm test' }, ALICE);
    const run = g.claim(task.taskId);
    await g.s.settled(task.taskId);
    const held = g.hold('npm test');
    const report = g.s.complete(task.taskId, as(run), { summary: 'done' });
    await held.started;
    let settled = false;
    const waiting = g.s.settled(task.taskId).then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    held.release();
    await waiting;
```

with:

```ts
  it('settles once the report is answered, and says it is reporting until then', async () => {
    const task = g.create();
    g.s.addGate(task.taskId, { command: 'npm test' }, ALICE);
    const run = g.claim(task.taskId);
    await g.s.settled(task.taskId);
    expect(g.s.reporting(task.taskId)).toBe(false);
    const held = g.hold('npm test');
    const report = g.s.complete(task.taskId, as(run), { summary: 'done' });
    await held.started;
    expect(g.s.reporting(task.taskId)).toBe(true);
    let settled = false;
    const waiting = g.s.settled(task.taskId).then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    held.release();
    await waiting;
    expect(g.s.reporting(task.taskId)).toBe(false);
```

- [ ] **Step 2.2: Run them and see them fail.**

```bash
npx vitest run tests/todos-writer.test.ts tests/kanban-report-checks.test.ts
```

Expected: `Tests  5 failed | 20 passed (25)`: `service.recordTodos is not a function` in each of the new file's four tests, and `g.s.reporting is not a function` in `settles once the report is answered, and says it is reporting until then`.

- [ ] **Step 2.3: Implement.**

In `src/db/kanban.ts`, replace:

```ts
    d.prepare('UPDATE kanban_runs SET submissions = submissions + 1 WHERE run_id = ?').run(runId);
    record(d, { taskId: run.taskId, runId, kind: 'submitted', actor: 'gateway', payload: { n: run.submissions } }, now);
    return { ok: true, n: run.submissions };
  });
}
```

with:

```ts
    d.prepare('UPDATE kanban_runs SET submissions = submissions + 1 WHERE run_id = ?').run(runId);
    record(d, { taskId: run.taskId, runId, kind: 'submitted', actor: 'gateway', payload: { n: run.submissions } }, now);
    return { ok: true, n: run.submissions };
  });
}

/**
 * A run's latest todo list (hook nudges spec §3.5), as the service masked and
 * cut it, in place of the one before. An open run's only. No event: like a
 * card's cursor, it is what the progress card draws, not the board's history.
 */
export function recordTodos(db: Db, runId: string, todos: ReadonlyArray<{ content: string; status: TodoStatus }>): Result<{ recorded: boolean }> {
  return tx(db, (d) => {
    const run = getRun(d, runId);
    if (run === undefined) return refuse('not_found', `no run ${runId}`);
    if (run.endedAt !== null) return refuse('already_closed', `run ${runId} is closed`);
    const { changes } = d.prepare('UPDATE kanban_runs SET todos = ? WHERE run_id = ?').run(JSON.stringify(todos), runId);
    return { ok: true, recorded: changes === 1 };
  });
}
```

In `src/db/kanban.ts`, replace:

```ts
  SubscriptionRow,
  TaskRow,
  WakeRow,
} from '../kanban/types.js';
```

with:

```ts
  SubscriptionRow,
  TaskRow,
  TodoStatus,
  WakeRow,
} from '../kanban/types.js';
```

In `src/kanban/service.ts`, replace:

```ts
import { redactKnownSecrets } from '../secrets.js';
```

with:

```ts
import { redactKnownSecrets, withholdSecretPrefix } from '../secrets.js';
import { stripControl } from '../text.js';
```

In `src/kanban/service.ts`, replace:

```ts
import {
  BLOCK_KINDS,
  DEFAULT_BOARD,
  GATE_LIMITS,
```

with:

```ts
import {
  BLOCK_KINDS,
  DEFAULT_BOARD,
  GATE_LIMITS,
  TODO_STATUSES,
```

In `src/kanban/service.ts`, replace:

```ts
  type TaskRow,
  type Waiting,
  type WakeRow,
} from './types.js';
```

with:

```ts
  type TaskRow,
  type TodoStatus,
  type Waiting,
  type WakeRow,
} from './types.js';

/** A stored todo item's text, at most, in code points (hook nudges spec §3.3): what a card shows of it, and some. */
export const TODO_TEXT_CHARS = 200;
```

In `src/kanban/service.ts`, replace:

```ts
  async settled(taskId: string): Promise<void> {
    await this.#reporting.get(taskId)?.done.catch(() => undefined);
  }
```

with:

```ts
  async settled(taskId: string): Promise<void> {
    await this.#reporting.get(taskId)?.done.catch(() => undefined);
  }

  /**
   * Whether a report on the task is running its checks now: what `settled`
   * waits for, said at once (hook nudges spec §3.4). A run's stop hook lets such
   * a run stop, and the end of its turn waits for the report.
   */
  reporting(taskId: string): boolean {
    return this.#reporting.has(taskId);
  }
```

In `src/kanban/service.ts`, replace:

```ts
  /** Count a prompt sent into a run's session; `n` is the count before it, for its key. */
  countSubmission(runId: string): Result<{ n: number }> {
    return board.countSubmission(this.#db, runId, this.#clock.now());
  }
```

with:

```ts
  /** Count a prompt sent into a run's session; `n` is the count before it, for its key. */
  countSubmission(runId: string): Result<{ n: number }> {
    return board.countSubmission(this.#db, runId, this.#clock.now());
  }

  /**
   * A run's agent's todo list, from its package's hook (hook nudges spec
   * §3.3): each item's text masked first, in the order a tool's title is, then
   * its whitespace collapsed to single spaces and cut to 200 code points; a
   * status this board does not know stored as `pending`. Stored as the run's
   * latest, with no event.
   */
  recordTodos(runId: string, todos: ReadonlyArray<{ content: string; status: string }>): Result<{ recorded: boolean }> {
    if (!isText(runId) || !Array.isArray(todos)) return board.refuse('invalid', 'a run id is text, and a todo list a list');
    const items = todos.map((item) => {
      const text = withholdSecretPrefix(redactKnownSecrets(stripControl(item.content))).replace(/\s+/g, ' ').trim();
      const status: TodoStatus = (TODO_STATUSES as readonly string[]).includes(item.status) ? (item.status as TodoStatus) : 'pending';
      return { content: Array.from(text).slice(0, TODO_TEXT_CHARS).join(''), status };
    });
    return board.recordTodos(this.#db, runId, items);
  }
```

In `src/db/WRITERS.md`, replace:

```md
| `kanban_runs` | `db/kanban.ts` | Inserted by a claim. `outcome` is written once, on an undecided run; `ended_at` once, on a decided one (spec §3.3). `agent_config` gains `native` and `packageHash` once, by `recordRendering` (plan R). |
```

with:

```md
| `kanban_runs` | `db/kanban.ts` | Inserted by a claim. `outcome` is written once, on an undecided run; `ended_at` once, on a decided one (spec §3.3). `agent_config` gains `native` and `packageHash` once, by `recordRendering` (plan R). `todos` (migration 016) is written only by `recordTodos`, which `KanbanService.recordTodos` alone calls, with the list masked and cut, on an open run, each time replacing the list before; it writes no event (hook nudges spec §3.5). |
```

- [ ] **Step 2.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/todos-writer.test.ts tests/kanban-report-checks.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: both files pass; the typecheck is clean; unit `Tests  3789 passed (3789)`, four new.

- [ ] **Step 2.5: Commit.**

```bash
git add src/db/kanban.ts src/kanban/service.ts src/db/WRITERS.md tests/todos-writer.test.ts tests/kanban-report-checks.test.ts
git commit -m "Store a run's todo list through one writer, masked and cut by the service, and say whether a report on a task is running its checks"
```

## Phase 2: the worker commands and the relay

Tasks 3 and 4. The two worker commands, hidden from agents, and the relay bytesec's hooks will run. `hook-stop` answers no `inject` until Phase 3 wires the dispatcher. Phase 2 ends green.

---

### Task 3: The two worker commands, hidden from agents

**Files:**

- Create: `tests/hook-worker.test.ts`
- Modify: `src/kanban/limits.ts`, `src/kanban/worker.ts`, `src/cli/kanban.ts`, `src/cli/mt.ts`

§3.3. `hook-stop` and `hook-todo` join `WORKER_COMMANDS`, checked and scoped like every other: the token must be the run's, and the command acts on that run only. `AGENT_COMMANDS`, `WORKER_COMMANDS` without the two, is what an agent is told and may type: the usage of `mt` and of `mt kanban`, the worker's `unknown_command` message, `kanbanCommand`'s check of the name, and `mt`'s `not_in_a_run` check outside a run. The worker's own `isCommand` keeps `WORKER_COMMANDS`, so the relay of Task 4 is heard. `badInput` gains the kinds `int` and `todos`, and its check for a missing or `null` field covers both. The two commands are added to those after which `#handle` does not call `#changed()`, so neither starts a dispatcher pass. `hook-stop` asks a new `WorkerApiDeps.stopHook`, wired to the dispatcher in Task 6; absent, its answer has no `inject`. `hook-todo` calls `KanbanService.recordTodos` (Task 2). The limits are `WORKER_LIMITS.todos` (20 items) and `WORKER_LIMITS.todoContent` (8000 bytes); a status is at most `WORKER_LIMITS.name`.

The two tests of a hook command typed by hand pass before this task too, since neither name was a worker command: they guard the split, and fail when `AGENT_COMMANDS` is not used where it is.

- [ ] **Step 3.1: Write the failing tests.**

Create `tests/hook-worker.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMt } from '../src/cli/mt.js';
import { getRun } from '../src/db/kanban-read.js';
import { KanbanService } from '../src/kanban/service.js';
import { hashToken, mintToken } from '../src/kanban/token.js';
import type { RunRow } from '../src/kanban/types.js';
import { AGENT_COMMANDS, WORKER_COMMANDS, WORKER_LIMITS, WorkerApi, type WorkerResponse } from '../src/kanban/worker.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
import { ManualClock, testDb, type TestDb } from './helpers/db.js';
import { DEFAULT_ROLES } from './helpers/dispatch.js';
import { ALICE, VIA, WORKSPACES } from './helpers/kanban.js';

/**
 * The hooks' two worker commands (hook nudges spec §3.3): scoped by the run's
 * token like the rest, strict about their input, starting no dispatcher pass,
 * and hidden from agents: not in any usage, and unknown when typed by hand.
 */

let t: TestDb;
let service: KanbanService;
let changes: number;
let asked: Array<{ runId: string; attempt: number }>;
let answer: string | undefined;

function api(withHook = true): WorkerApi {
  return new WorkerApi({
    db: t.db,
    service,
    changed: () => (changes += 1),
    ...(withHook
      ? {
          stopHook: (run: RunRow, attempt: number) => {
            asked.push({ runId: run.runId, attempt });
            return answer;
          },
        }
      : {}),
  });
}

function started(workspace = 'web'): { run: RunRow; token: string; ask(command: string, input: unknown, a?: WorkerApi): Promise<WorkerResponse> } {
  const task = service.create({ title: 'a task', assignee: 'implementer', workspace, createdBy: ALICE, createdVia: VIA });
  if (!task.ok) throw new Error(task.message);
  const token = mintToken();
  const claimed = service.claim(task.task.taskId, { tokenHash: hashToken(token) });
  if (!claimed.ok) throw new Error(claimed.message);
  const run = claimed.run;
  return { run, token, ask: (command, input, a = api()) => a.handle({ run: run.runId, token, command, input }) };
}

beforeEach(() => {
  clearSecrets();
  t = testDb();
  service = new KanbanService({ db: t.db, roles: new Map(DEFAULT_ROLES.map((r) => [r.name, r])), workspaces: WORKSPACES, clock: new ManualClock() });
  changes = 0;
  asked = [];
  answer = undefined;
});
afterEach(() => {
  clearSecrets();
  t.close();
});

describe('hook-stop', () => {
  it('asks the stop hook with the run and the attempt, and answers its text as inject, or nothing', async () => {
    const r = started();
    expect(await r.ask('hook-stop', { stop_attempt: 1 })).toEqual({ ok: true });
    answer = 'Report now.';
    expect(await r.ask('hook-stop', { stop_attempt: 2 })).toEqual({ ok: true, inject: 'Report now.' });
    expect(asked).toEqual([
      { runId: r.run.runId, attempt: 1 },
      { runId: r.run.runId, attempt: 2 },
    ]);
    // Without the dependency, as before the dispatcher is wired: no inject.
    expect(await r.ask('hook-stop', { stop_attempt: 1 }, api(false))).toEqual({ ok: true });
    expect(changes).toBe(0);
  });

  it('takes a whole number, 0 or more, and nothing else', async () => {
    const r = started();
    expect(await r.ask('hook-stop', {})).toEqual({ ok: false, code: 'invalid', message: 'hook-stop needs stop_attempt, as a whole number' });
    expect(await r.ask('hook-stop', { stop_attempt: null })).toMatchObject({ ok: false, code: 'invalid' });
    for (const bad of [-1, 1.5, '1', 2 ** 53, true]) {
      expect(await r.ask('hook-stop', { stop_attempt: bad }), String(bad)).toEqual({ ok: false, code: 'invalid', message: 'stop_attempt is a whole number, 0 or more' });
    }
    expect(await r.ask('hook-stop', { stop_attempt: 0 })).toEqual({ ok: true });
    expect(await r.ask('hook-stop', { stop_attempt: 1, message: 'done' })).toMatchObject({
      ok: false,
      code: 'invalid',
      message: 'hook-stop takes no field "message" (it takes stop_attempt)',
    });
    expect(asked).toEqual([{ runId: r.run.runId, attempt: 0 }]);
  });

  it("refuses another run's token, and a run the board has decided", async () => {
    const a = started();
    const b = started('api');
    expect(await api().handle({ run: a.run.runId, token: b.token, command: 'hook-stop', input: { stop_attempt: 1 } })).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
    const stopped = service.stop(a.run.taskId, ALICE);
    expect(stopped.ok).toBe(true);
    expect(await a.ask('hook-stop', { stop_attempt: 1 })).toMatchObject({ ok: false, code: 'run_superseded' });
    expect(asked).toEqual([]);
  });
});

describe('hook-todo', () => {
  it('stores the list through the service, masked, and answers ok with nothing else, starting no pass', async () => {
    addSecrets(['sk-live-0123456789']);
    const r = started();
    const todos = [
      { content: 'Read  the\nfailing test', status: 'completed' },
      { content: 'call with sk-live-0123456789', status: 'in_progress' },
      { content: 'Run the suite', status: 'later' },
    ];
    expect(await r.ask('hook-todo', { todos })).toEqual({ ok: true });
    expect(getRun(t.db, r.run.runId)?.todos).toEqual([
      { content: 'Read the failing test', status: 'completed' },
      { content: `call with ${MASK}`, status: 'in_progress' },
      { content: 'Run the suite', status: 'pending' },
    ]);
    expect(changes).toBe(0);
  });

  it('takes at most 20 items, each exactly {content, status} as text within their sizes', async () => {
    const r = started();
    const item = (over: Record<string, unknown> = {}) => ({ content: 'x', status: 'pending', ...over });
    const refusals: Array<[unknown, string, string]> = [
      [undefined, 'invalid', 'hook-todo needs todos, as a list'],
      ['a list', 'invalid', 'todos is a list of {content, status}'],
      [Array.from({ length: 21 }, () => item()), 'too_large', 'todos has 21 items; at most 20'],
      [[item(), 'x'], 'invalid', 'todos item 2 is an object of exactly content and status, both text'],
      [[item({ priority: 'high' })], 'invalid', 'todos item 1 is an object of exactly content and status, both text'],
      [[{ content: 'x' }], 'invalid', 'todos item 1 is an object of exactly content and status, both text'],
      [[item({ status: 1 })], 'invalid', 'todos item 1 is an object of exactly content and status, both text'],
      [[item({ content: 'é'.repeat(4001) })], 'too_large', `todos item 1's content is 8002 bytes; at most ${WORKER_LIMITS.todoContent}`],
      [[item({ status: 's'.repeat(257) })], 'too_large', `todos item 1's status is 257 bytes; at most ${WORKER_LIMITS.name}`],
    ];
    for (const [todos, code, message] of refusals) {
      const input = todos === undefined ? {} : { todos };
      expect(await r.ask('hook-todo', input), message).toEqual({ ok: false, code, message });
    }
    expect(await r.ask('hook-todo', { todos: [], extra: 1 })).toMatchObject({ ok: false, code: 'invalid', message: 'hook-todo takes no field "extra" (it takes todos)' });
    expect(getRun(t.db, r.run.runId)?.todos).toBeNull();
    // Twenty items at the most, each at its size, are taken.
    const most = Array.from({ length: 20 }, () => item({ content: 'x'.repeat(WORKER_LIMITS.todoContent), status: 's'.repeat(WORKER_LIMITS.name) }));
    expect(await r.ask('hook-todo', { todos: most })).toEqual({ ok: true });
    expect(getRun(t.db, r.run.runId)?.todos).toHaveLength(20);
  });

  it("refuses another run's token", async () => {
    const a = started();
    const b = started('api');
    expect(
      await api().handle({ run: a.run.runId, token: b.token, command: 'hook-todo', input: { todos: [{ content: 'x', status: 'pending' }] } }),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(getRun(t.db, a.run.runId)?.todos).toBeNull();
  });
});

describe('hidden from agents', () => {
  async function mt(argv: string[], env: Record<string, string>): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runMt(argv, {
      env,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      stdinIsTTY: false,
      stdin: async () => Buffer.from('{"stop_attempt": 1}'),
    });
    return { code, out, err };
  }
  const RUN = { MT_KANBAN_RUN: 'r_1', MT_KANBAN_TOKEN: 'tok', MT_KANBAN_SOCKET: '/nowhere.sock' };

  it('lists the two as worker commands, and as no agent command', () => {
    expect(WORKER_COMMANDS).toContain('hook-stop');
    expect(WORKER_COMMANDS).toContain('hook-todo');
    expect(AGENT_COMMANDS).toEqual(WORKER_COMMANDS.filter((c) => c !== 'hook-stop' && c !== 'hook-todo'));
  });

  it('names neither in the worker’s unknown command, while the worker hears both', async () => {
    const r = started();
    const unknown = await r.ask('finish', {});
    expect(unknown).toMatchObject({ ok: false, code: 'unknown_command' });
    expect(JSON.stringify(unknown)).not.toContain('hook');
    expect(await r.ask('hook-todo', { todos: [] })).toEqual({ ok: true });
  });

  it('answers either typed by hand as an unknown command, in a run and out of one, and neither is in any usage', async () => {
    for (const command of ['hook-stop', 'hook-todo']) {
      const inRun = await mt(['kanban', command], RUN);
      expect(inRun.code).toBe(2);
      expect(JSON.parse(inRun.out[0] ?? '')).toMatchObject({ ok: false, code: 'unknown_command' });
      expect(inRun.out.join('\n')).not.toContain('hook');
      const outside = await mt(['kanban', command], {});
      expect(outside.code).toBe(2);
      expect(outside.err[0]).toBe(`mt: unknown command: kanban ${command}`);
    }
    const usage = await mt(['help'], {});
    expect(usage.out.join('\n')).toContain('mt kanban <show|');
    expect(usage.out.join('\n')).not.toContain('hook');
  });
});
```

- [ ] **Step 3.2: Run them and see them fail.**

```bash
npx vitest run tests/hook-worker.test.ts
```

Expected: `Tests  8 failed | 1 passed (9)`: the worker API answers both names `unknown_command`, so every test that asks with one fails, `expected [ 'show', 'complete', 'review', …(10) ] to include 'hook-stop'`, and `AGENT_COMMANDS` is not exported. The test of the two typed by hand passes, as said above.

- [ ] **Step 3.3: Implement.**

In `src/kanban/limits.ts`, replace:

```ts
  /** Objects and lists inside one another in metadata, the outermost counted. */
  metadataDepth: 64,
} as const;
```

with:

```ts
  /** Objects and lists inside one another in metadata, the outermost counted. */
  metadataDepth: 64,
  /** Items in one todo list from a run's hook (hook nudges spec §3.3). */
  todos: 20,
  /** A todo item's text; the relay sends at most 2000 code points, which fit. */
  todoContent: 8000,
} as const;
```

In `src/kanban/worker.ts`, replace:

```ts
  'wake-show',
  'wake-unblock',
  'unblock',
] as const;
export type WorkerCommand = (typeof WORKER_COMMANDS)[number];
```

with:

```ts
  'wake-show',
  'wake-unblock',
  'unblock',
  // The hooks' (hook nudges spec §3.3): sent only by the relay, `mt kanban hook <stop|todo>`.
  'hook-stop',
  'hook-todo',
] as const;
export type WorkerCommand = (typeof WORKER_COMMANDS)[number];

/** What bytesec's package hooks ask through the relay: never shown to an agent, nor taken when one types them. */
const HOOK_COMMANDS: ReadonlySet<string> = new Set<WorkerCommand>(['hook-stop', 'hook-todo']);

/**
 * The worker commands an agent is told about and may type (hook nudges spec
 * §3.3): every one but the hooks'. The usage of `mt` and of `mt kanban`, the
 * unknown command's message and the command line's checks use these; the
 * worker API itself hears every worker command.
 */
export const AGENT_COMMANDS: readonly WorkerCommand[] = WORKER_COMMANDS.filter((c) => !HOOK_COMMANDS.has(c));

/** The commands after which no dispatcher pass is asked for: they change nothing a claim reads. */
const UNCHANGING: ReadonlySet<string> = new Set<WorkerCommand>(['show', 'wake-show', 'wake-unblock', 'hook-stop', 'hook-todo']);
```

In `src/kanban/worker.ts`, replace:

```ts
  wakes?: () => WakeScope | undefined;
}
```

with:

```ts
  wakes?: () => WakeScope | undefined;
  /**
   * The answer to a run's stop hook (hook nudges spec §3.3, §3.4): the text
   * to give its agent in the same turn, or undefined to let it stop. The
   * dispatcher's, which is built before the worker API; absent, every stop is
   * let through.
   */
  stopHook?: (run: RunRow, attempt: number) => string | undefined;
}
```

In `src/kanban/worker.ts`, replace:

```ts
  /** A workflow's params (workflows spec §6): an object of text and lists of text, within their sizes. */
  | { kind: 'params' };
```

with:

```ts
  /** A workflow's params (workflows spec §6): an object of text and lists of text, within their sizes. */
  | { kind: 'params' }
  /** Required: a safe whole number, 0 or more (hook nudges spec §3.3). */
  | { kind: 'int' }
  /** Required: a list of at most `WORKER_LIMITS.todos` items, each exactly `{content, status}`, as text within their sizes. */
  | { kind: 'todos' };
```

In `src/kanban/worker.ts`, replace:

```ts
  // A handler's run's scope (workflow routing spec §5.4): the task its route was made from.
  unblock: { task_id: name(), comment: text(WORKER_LIMITS.comment, false) },
};
```

with:

```ts
  // A handler's run's scope (workflow routing spec §5.4): the task its route was made from.
  unblock: { task_id: name(), comment: text(WORKER_LIMITS.comment, false) },
  // The run's own hooks, through the relay (hook nudges spec §3.3).
  'hook-stop': { stop_attempt: { kind: 'int' } },
  'hook-todo': { todos: { kind: 'todos' } },
};
```

In `src/kanban/worker.ts`, replace:

```ts
    if (value === undefined || value === null) {
      if (field.kind === 'text' && field.required) return refused('invalid', `${command} needs ${key}, as text`);
      continue;
    }
```

with:

```ts
    if (value === undefined || value === null) {
      if (field.kind === 'text' && field.required) return refused('invalid', `${command} needs ${key}, as text`);
      if (field.kind === 'int') return refused('invalid', `${command} needs ${key}, as a whole number`);
      if (field.kind === 'todos') return refused('invalid', `${command} needs ${key}, as a list`);
      continue;
    }
```

In `src/kanban/worker.ts`, replace:

```ts
      case 'contract':
        if (!isRecord(value)) return refused('invalid', `${key} is an object of text fields`);
```

with:

```ts
      case 'int':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
          return refused('invalid', `${key} is a whole number, 0 or more`);
        }
        break;
      case 'todos': {
        if (!Array.isArray(value)) return refused('invalid', `${key} is a list of {content, status}`);
        if (value.length > WORKER_LIMITS.todos) {
          return refused('too_large', `${key} has ${value.length} items; at most ${WORKER_LIMITS.todos}`);
        }
        for (const [i, item] of (value as unknown[]).entries()) {
          const keys = isRecord(item) ? Object.keys(item).sort().join(',') : '';
          if (!isRecord(item) || keys !== 'content,status' || typeof item['content'] !== 'string' || typeof item['status'] !== 'string') {
            return refused('invalid', `${key} item ${i + 1} is an object of exactly content and status, both text`);
          }
          const content = bytes(item['content']);
          if (content > WORKER_LIMITS.todoContent) {
            return refused('too_large', `${key} item ${i + 1}'s content is ${content} bytes; at most ${WORKER_LIMITS.todoContent}`);
          }
          const status = bytes(item['status']);
          if (status > WORKER_LIMITS.name) {
            return refused('too_large', `${key} item ${i + 1}'s status is ${status} bytes; at most ${WORKER_LIMITS.name}`);
          }
        }
        break;
      }
      case 'contract':
        if (!isRecord(value)) return refused('invalid', `${key} is an object of text fields`);
```

In `src/kanban/worker.ts`, replace:

```ts
  readonly #wakes: () => WakeScope | undefined;

  constructor(deps: WorkerApiDeps) {
    this.#db = deps.db;
    this.#service = deps.service;
    this.#nameOf = deps.nameOf;
    this.#wakes = deps.wakes ?? (() => undefined);
```

with:

```ts
  readonly #wakes: () => WakeScope | undefined;
  readonly #stopHook: ((run: RunRow, attempt: number) => string | undefined) | undefined;

  constructor(deps: WorkerApiDeps) {
    this.#db = deps.db;
    this.#service = deps.service;
    this.#nameOf = deps.nameOf;
    this.#wakes = deps.wakes ?? (() => undefined);
    this.#stopHook = deps.stopHook;
```

In `src/kanban/worker.ts`, replace:

```ts
        `no command ${JSON.stringify(quoted(command))} (one of ${WORKER_COMMANDS.join(', ')})`,
```

with:

```ts
        `no command ${JSON.stringify(quoted(command))} (one of ${AGENT_COMMANDS.join(', ')})`,
```

In `src/kanban/worker.ts`, replace:

```ts
    // A dry run made nothing, and so is no change to look at; a wake's unblock nudges the dispatcher itself, once (§9.2).
    if (r.ok && command !== 'show' && command !== 'wake-show' && command !== 'wake-unblock' && r['dry_run'] !== true) this.#changed();
```

with:

```ts
    // A dry run made nothing, and so is no change to look at; a wake's unblock nudges the dispatcher itself, once (§9.2);
    // a hook's answer and its todo list change nothing a claim reads (hook nudges spec §3.3).
    if (r.ok && !UNCHANGING.has(command) && r['dry_run'] !== true) this.#changed();
```

In `src/kanban/worker.ts`, replace:

```ts
      case 'unblock': {
        const r = this.#service.unblockFromHandler(run, str('task_id') ?? '', str('comment'));
        return r.ok ? { ok: true, task_id: r.task.taskId, phase: r.task.phase, changed: r.changed } : refusal(r);
      }
```

with:

```ts
      case 'unblock': {
        const r = this.#service.unblockFromHandler(run, str('task_id') ?? '', str('comment'));
        return r.ok ? { ok: true, task_id: r.task.taskId, phase: r.task.phase, changed: r.changed } : refusal(r);
      }
      case 'hook-stop': {
        // Writes nothing to the board: the answer is the dispatcher's, from the run's open entry (hook nudges spec §3.4).
        const inject = this.#stopHook?.(run, input['stop_attempt'] as number);
        return inject === undefined ? { ok: true } : { ok: true, inject };
      }
      case 'hook-todo': {
        const r = this.#service.recordTodos(run.runId, input['todos'] as ReadonlyArray<{ content: string; status: string }>);
        return r.ok ? { ok: true } : refusal(r);
      }
```

In `src/cli/kanban.ts`, replace:

```ts
import { WORKER_COMMANDS } from '../kanban/worker.js';
```

with:

```ts
import { AGENT_COMMANDS } from '../kanban/worker.js';
```

In `src/cli/kanban.ts`, replace:

```ts
const USAGE = `usage: mt kanban <${WORKER_COMMANDS.join('|')}>, with its input as JSON on stdin`;
```

with:

```ts
const USAGE = `usage: mt kanban <${AGENT_COMMANDS.join('|')}>, with its input as JSON on stdin`;
```

In `src/cli/kanban.ts`, replace:

```ts
  if (command === undefined || !(WORKER_COMMANDS as readonly string[]).includes(command)) {
```

with:

```ts
  // The hooks' commands are not an agent's to type: only the relay, `mt kanban hook <stop|todo>`, sends them.
  if (command === undefined || !(AGENT_COMMANDS as readonly string[]).includes(command)) {
```

In `src/cli/mt.ts`, replace:

```ts
import { WORKER_COMMANDS } from '../kanban/worker.js';
```

with:

```ts
import { AGENT_COMMANDS } from '../kanban/worker.js';
```

In `src/cli/mt.ts`, replace:

```ts
  `  mt kanban <${WORKER_COMMANDS.join('|')}> < input.json`,
```

with:

```ts
  `  mt kanban <${AGENT_COMMANDS.join('|')}> < input.json`,
```

In `src/cli/mt.ts`, replace:

```ts
  const workers = command !== undefined && (WORKER_COMMANDS as readonly string[]).includes(command);
```

with:

```ts
  const workers = command !== undefined && (AGENT_COMMANDS as readonly string[]).includes(command);
```

- [ ] **Step 3.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/hook-worker.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Tests  9 passed (9)`; the typecheck is clean; unit `Tests  3798 passed (3798)`, nine new.

- [ ] **Step 3.5: Commit.**

```bash
git add src/kanban/limits.ts src/kanban/worker.ts src/cli/kanban.ts src/cli/mt.ts tests/hook-worker.test.ts
git commit -m "Add the hooks' two worker commands, hook-stop and hook-todo, scoped and checked like the rest, starting no pass, and kept out of what an agent is shown or may type"
```

### Task 4: The relay, `mt kanban hook <stop|todo>`

**Files:**

- Create: `tests/hook-relay.test.ts`
- Modify: `src/cli/kanban.ts`, `src/cli/mt.ts`

§3.2. `hookRelay` in `src/cli/kanban.ts` is the command the rendered hooks run (Task 9). `mt kanban hook` is the first thing `kanban()` in `src/cli/mt.ts` checks, before the operator groups, the board-run routing and the `not_in_a_run` refusal, so it is silent in every case. It needs all three of `MT_KANBAN_RUN`, `MT_KANBAN_TOKEN` and `MT_KANBAN_SOCKET`, non-empty, and stdin not a terminal, before it reads stdin; it reads at most 1 MiB, as UTF-8 JSON, builds `{stop_attempt}` or `{todos}` from bytesec's request, and sends it with `ask` as `hook-stop` or `hook-todo`, waiting at most 5 s or 2 s. For a stop answered `ok: true` with a non-empty `inject`, it prints `{"continue":false,"inject_message":…}`; otherwise, and for every todo, nothing. It exits 0 always. A stop request whose `stop_attempt` is not a whole number, 0 or more, and a todo request whose `tool_input.todos` is not a list, are sent nothing: there is no request to build (§3.2 step 3 leaves them unsaid).

The timeout tests wait for the relay's own waits, 5 s and 2 s, so they are given 15 s each; the answer they hold back is given when the test ends, so the server's close does not wait on it.

- [ ] **Step 4.1: Write the failing tests.**

Create `tests/hook-relay.test.ts`:

```ts
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOOK_WAIT_MS } from '../src/cli/kanban.js';
import { runMt } from '../src/cli/mt.js';
import { listenWorker, type WorkerServer } from '../src/kanban/socket.js';

/**
 * The relay bytesec's hooks run (hook nudges spec §3.2), with the request
 * shapes bytesec 0.7.4 sends (§2), against a real socket whose answers the
 * test chooses: silent but for one stop result, never exiting non-zero, and
 * sending only the fields the worker commands take.
 */

let root: string;
let server: WorkerServer;
let got: unknown[];
let reply: (request: unknown) => unknown;
let env: Record<string, string>;
/** Answers held back by a test, given at its end, so the server's close does not wait on them. */
let held: Array<() => void>;

/** An answer that comes only once the test is over: later than the relay waits. */
function never(): Promise<unknown> {
  return new Promise((resolve) => held.push(() => resolve({ ok: true, inject: 'too late' })));
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt-hook-relay-')));
  got = [];
  held = [];
  reply = () => ({ ok: true });
  server = await listenWorker(join(root, 'kanban.sock'), (request) => {
    got.push(request);
    return reply(request);
  });
  env = { MT_KANBAN_RUN: 'r_1', MT_KANBAN_TOKEN: 'tok_1', MT_KANBAN_SOCKET: server.path, PATH: '/usr/bin' };
});
afterEach(async () => {
  for (const answer of held) answer();
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const STOP = {
  event: 'Stop',
  session_id: 'ses_1',
  cwd: '/repo',
  message: 'Next I will run the tests.',
  stop_attempt: 1,
  agent_name: 'implementer',
  agent_stats: { active_subagents: 0, background_tasks: 0 },
};

function todo(todos: unknown): Record<string, unknown> {
  return { event: 'PreToolUse', session_id: 'ses_1', cwd: '/repo', agent_name: 'implementer', tool_name: 'TodoWrite', tool_input: { todos } };
}

async function hook(
  argv: string[],
  stdin: unknown,
  over: Record<string, string | undefined> = {},
  stdinIsTTY = false,
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMt(['kanban', 'hook', ...argv], {
    env: { ...env, ...over },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    stdinIsTTY,
    stdin: async (max) => {
      if (typeof stdin === 'function') return (stdin as () => never)();
      const bytes = stdin instanceof Uint8Array ? stdin : Buffer.from(typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
      return bytes.length > max ? undefined : bytes;
    },
  });
  return { code, out, err };
}

const SILENT = { code: 0, out: [], err: [] };

describe('mt kanban hook stop', () => {
  it('prints exactly the continue: false result for a message, having sent only the attempt', async () => {
    reply = () => ({ ok: true, inject: 'You are about to end your turn without reporting.' });
    const r = await hook(['stop'], STOP);
    expect(r).toEqual({ code: 0, out: ['{"continue":false,"inject_message":"You are about to end your turn without reporting."}'], err: [] });
    expect(got).toEqual([{ run: 'r_1', token: 'tok_1', command: 'hook-stop', input: { stop_attempt: 1 } }]);
  });

  it('prints nothing when the answer has no message, an empty one, or is a refusal', async () => {
    for (const answer of [{ ok: true }, { ok: true, inject: '' }, { ok: true, inject: 3 }, { ok: false, code: 'run_superseded', message: 'run r_1 is over' }]) {
      reply = () => answer;
      expect(await hook(['stop'], STOP), JSON.stringify(answer)).toEqual(SILENT);
    }
    expect(got).toHaveLength(4);
  });

  it('is silent outside a board run, reading nothing: any of the three variables unset or empty', async () => {
    const unread = () => {
      throw new Error('the relay read stdin');
    };
    for (const name of ['MT_KANBAN_RUN', 'MT_KANBAN_TOKEN', 'MT_KANBAN_SOCKET']) {
      expect(await hook(['stop'], unread, { [name]: undefined }), `${name} unset`).toEqual(SILENT);
      expect(await hook(['stop'], unread, { [name]: '' }), `${name} empty`).toEqual(SILENT);
    }
    // A cron fire's shell: a socket, no run or token.
    expect(await hook(['stop'], unread, { MT_KANBAN_RUN: undefined, MT_KANBAN_TOKEN: undefined, MT_CRON_FIRE: 'f_1' })).toEqual(SILENT);
    expect(got).toEqual([]);
  });

  it('is silent with stdin a terminal, without reading it', async () => {
    const r = await hook(['stop'], () => {
      throw new Error('the relay read stdin');
    }, {}, true);
    expect(r).toEqual(SILENT);
    expect(got).toEqual([]);
  });

  it('is silent, sending nothing, for stdin that is not one JSON object in UTF-8, too large, or with no attempt', async () => {
    const bad: unknown[] = [
      'not json',
      Buffer.from([0x7b, 0xff, 0x7d]),
      '[1]',
      Buffer.alloc(1024 * 1024 + 1, 0x20),
      { ...STOP, stop_attempt: 'one' },
      { ...STOP, stop_attempt: -1 },
      { event: 'Stop' },
    ];
    for (const stdin of bad) expect(await hook(['stop'], stdin)).toEqual(SILENT);
    expect(got).toEqual([]);
  });

  it('is silent for a dead socket, and for an answer that is not JSON', async () => {
    expect(await hook(['stop'], STOP, { MT_KANBAN_SOCKET: join(root, 'nowhere.sock') })).toEqual(SILENT);
    reply = () => 'not an object';
    expect(await hook(['stop'], STOP)).toEqual(SILENT);
  });

  it('waits at most 5 s for an answer, then is silent', { timeout: 15_000 }, async () => {
    reply = never;
    const started = Date.now();
    expect(await hook(['stop'], STOP)).toEqual(SILENT);
    const waited = Date.now() - started;
    expect(HOOK_WAIT_MS.stop).toBe(5_000);
    expect(waited).toBeGreaterThanOrEqual(4_900);
    expect(waited).toBeLessThan(9_000);
  });
});

describe('mt kanban hook todo', () => {
  it('sends the list, items with no text dropped first, then cut to 20, each reduced and cut, and prints nothing', async () => {
    reply = () => ({ ok: true, inject: 'not for a todo' });
    const items: unknown[] = [
      'a string',
      { status: 'pending' },
      { content: 7, status: 'pending' },
      { content: 'é'.repeat(2001), status: 'in_progress', priority: 'high', id: '1' },
      { content: 'no status' },
      { content: 'odd status', status: 5 },
      { content: 'long status', status: 's'.repeat(65) },
      ...Array.from({ length: 20 }, (_, i) => ({ content: `item ${i}`, status: 'pending', priority: 'low', id: String(i) })),
    ];
    const r = await hook(['todo'], todo(items));
    expect(r).toEqual(SILENT);
    expect(got).toHaveLength(1);
    const sent = got[0] as { run: string; token: string; command: string; input: { todos: Array<{ content: string; status: string }> } };
    expect(Object.keys(sent).sort()).toEqual(['command', 'input', 'run', 'token']);
    expect(sent.command).toBe('hook-todo');
    expect(Object.keys(sent.input)).toEqual(['todos']);
    expect(sent.input.todos).toHaveLength(20);
    expect(sent.input.todos.slice(0, 4)).toEqual([
      { content: 'é'.repeat(2000), status: 'in_progress' },
      { content: 'no status', status: '' },
      { content: 'odd status', status: '' },
      { content: 'long status', status: 's'.repeat(64) },
    ]);
    expect(sent.input.todos.at(-1)).toEqual({ content: 'item 15', status: 'pending' });
    for (const item of sent.input.todos) expect(Object.keys(item)).toEqual(['content', 'status']);
  });

  it('sends nothing for a request whose tool input holds no list, and is silent on a refusal', async () => {
    expect(await hook(['todo'], { ...todo([]), tool_input: {} })).toEqual(SILENT);
    expect(await hook(['todo'], { ...todo([]), tool_input: { todos: 'x' } })).toEqual(SILENT);
    expect(got).toEqual([]);
    reply = () => ({ ok: false, code: 'invalid', message: 'todos item 1 is …' });
    expect(await hook(['todo'], todo([{ content: 'x', status: 'pending' }]))).toEqual(SILENT);
    expect(got).toHaveLength(1);
  });

  it('waits at most 2 s for an answer, then is silent', { timeout: 15_000 }, async () => {
    reply = never;
    const started = Date.now();
    expect(await hook(['todo'], todo([{ content: 'x', status: 'pending' }]))).toEqual(SILENT);
    const waited = Date.now() - started;
    expect(HOOK_WAIT_MS.todo).toBe(2_000);
    expect(waited).toBeGreaterThanOrEqual(1_900);
    expect(waited).toBeLessThan(6_000);
  });
});

describe('mt kanban hook, otherwise', () => {
  it('is silent and exits 0 for an unknown hook, none, or more words, sending nothing, in a run or out of one', async () => {
    for (const argv of [['start'], [], ['stop', 'now'], ['--help']]) {
      expect(await hook(argv, STOP), argv.join(' ')).toEqual(SILENT);
      expect(await hook(argv, STOP, { MT_KANBAN_RUN: undefined, MT_KANBAN_TOKEN: undefined, MT_KANBAN_SOCKET: undefined })).toEqual(SILENT);
    }
    expect(got).toEqual([]);
  });

  it('is silent in an operator’s shell and in a chat turn’s', async () => {
    const none = { MT_KANBAN_RUN: undefined, MT_KANBAN_TOKEN: undefined, MT_KANBAN_SOCKET: undefined };
    expect(await hook(['stop'], STOP, none)).toEqual(SILENT);
    expect(await hook(['todo'], todo([]), { ...none, MT_AGENT_SESSION: 's_chat' })).toEqual(SILENT);
    expect(got).toEqual([]);
  });
});
```

- [ ] **Step 4.2: Run them and see them fail.**

```bash
npx vitest run tests/hook-relay.test.ts
```

Expected: `Tests  12 failed (12)`, each `expected { code: 2, …(2) } to deeply equal { code: +0, … }`: in a run's environment `hook` is answered as an unknown worker command, and out of one as an unknown `mt` command. `npx tsc --noEmit -p .` reports `Module '"../src/cli/kanban.js"' has no exported member 'HOOK_WAIT_MS'`.

- [ ] **Step 4.3: Implement.**

In `src/cli/kanban.ts`, replace:

```ts
/** What a worker command says outside a board run. */
export const NOT_IN_A_RUN =
  'mt kanban works only inside a board run: MT_KANBAN_RUN, MT_KANBAN_TOKEN and MT_KANBAN_SOCKET must all be set';
```

with:

```ts
/** What a worker command says outside a board run. */
export const NOT_IN_A_RUN =
  'mt kanban works only inside a board run: MT_KANBAN_RUN, MT_KANBAN_TOKEN and MT_KANBAN_SOCKET must all be set';

/**
 * How long the hook relay waits for the gateway's answer (hook nudges spec
 * §3.2): with `mt` starting in about 0.1 s, inside the 10 s and 5 s bytesec
 * gives the stop and the todo hooks.
 */
export const HOOK_WAIT_MS = { stop: 5_000, todo: 2_000 } as const;
/** The most of bytesec's request the relay reads. */
const HOOK_INPUT_BYTES = 1024 * 1024;
/** What the relay sends of a todo list: its first items, each item's text and status cut, in code points. */
const HOOK_TODOS = 20;
const HOOK_TODO_CHARS = 2000;
const HOOK_STATUS_CHARS = 64;
```

In `src/cli/kanban.ts`, replace:

```ts
export async function kanbanCommand(command: string | undefined, rest: readonly string[], io: MtIo): Promise<number> {
```

with:

```ts
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The first `max` code points of `text`. */
function points(text: string, max: number): string {
  const all = Array.from(text);
  return all.length <= max ? text : all.slice(0, max).join('');
}

/** `hook-stop`'s input from bytesec's Stop request: its attempt, when it is one. */
function stopInput(request: Record<string, unknown>): { stop_attempt: number } | undefined {
  const attempt = request['stop_attempt'];
  return typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 0 ? { stop_attempt: attempt } : undefined;
}

/**
 * `hook-todo`'s input from bytesec's PreToolUse request for TodoWrite: items
 * that are not objects with text dropped first, then the first 20, each only
 * its text and its status, a missing one as "", both cut, so the worker
 * command never refuses an item for its size.
 */
function todoInput(request: Record<string, unknown>): { todos: Array<{ content: string; status: string }> } | undefined {
  const toolInput = request['tool_input'];
  const list = isObject(toolInput) ? toolInput['todos'] : undefined;
  if (!Array.isArray(list)) return undefined;
  const todos = (list as unknown[])
    .filter((item): item is Record<string, unknown> => isObject(item) && typeof item['content'] === 'string')
    .slice(0, HOOK_TODOS)
    .map((item) => ({
      content: points(item['content'] as string, HOOK_TODO_CHARS),
      status: points(typeof item['status'] === 'string' ? item['status'] : '', HOOK_STATUS_CHARS),
    }));
  return { todos };
}

/**
 * `mt kanban hook <stop|todo>` (hook nudges spec §3.2): what a rendered bytesec
 * package's hooks run. It relays bytesec's request, JSON on stdin, to the run's
 * `hook-stop` or `hook-todo`, with the run's own token, and prints at most one
 * result: `{"continue": false, "inject_message": …}`, for a stop the gateway
 * answers with a message. Silent in every other case, a failure or a usage
 * error included, and it exits 0 always, so bytesec sees nothing, and carries on
 * as if the hook allowed, or one valid result.
 */
export async function hookRelay(rest: readonly string[], io: MtIo): Promise<number> {
  try {
    await relay(rest, io);
  } catch {
    // Failing open: whatever went wrong, the hook allows.
  }
  return 0;
}

async function relay(rest: readonly string[], io: MtIo): Promise<void> {
  const [which, ...extra] = rest;
  if ((which !== 'stop' && which !== 'todo') || extra.length > 0) return;
  const run = io.env['MT_KANBAN_RUN'];
  const token = io.env['MT_KANBAN_TOKEN'];
  const socket = io.env['MT_KANBAN_SOCKET'];
  // A cron fire's shell has the socket but no run or token, and an operator's has none: nothing to relay
  // for. Checked before stdin is read, so a terminal never waits.
  if (!run || !token || !socket || io.stdinIsTTY === true || io.stdin === undefined) return;
  const bytes = await io.stdin(HOOK_INPUT_BYTES);
  if (bytes === undefined) return;
  const text = decodeUtf8(bytes);
  if (text === undefined) return;
  const request: unknown = JSON.parse(text);
  if (!isObject(request)) return;
  const input = which === 'stop' ? stopInput(request) : todoInput(request);
  if (input === undefined) return;
  const line = await ask(socket, `${JSON.stringify({ run, token, command: `hook-${which}`, input })}\n`, HOOK_WAIT_MS[which]);
  if (which === 'todo') return;
  const answer: unknown = JSON.parse(line);
  if (!isObject(answer) || answer['ok'] !== true) return;
  const inject = answer['inject'];
  if (typeof inject !== 'string' || inject === '') return;
  io.out(JSON.stringify({ continue: false, inject_message: inject }));
}

export async function kanbanCommand(command: string | undefined, rest: readonly string[], io: MtIo): Promise<number> {
```

In `src/cli/mt.ts`, replace:

```ts
import { kanbanCommand, NOT_IN_A_RUN } from './kanban.js';
```

with:

```ts
import { hookRelay, kanbanCommand, NOT_IN_A_RUN } from './kanban.js';
```

In `src/cli/mt.ts`, replace:

```ts
async function kanban(command: string | undefined, rest: readonly string[], io: MtIo): Promise<number> {
  if (command !== undefined && OPERATOR_GROUPS.includes(command)) {
```

with:

```ts
async function kanban(command: string | undefined, rest: readonly string[], io: MtIo): Promise<number> {
  // bytesec's hooks (hook nudges spec §3.2): first, so the relay is silent in every shell and for every
  // word after it, and never refused, routed or answered with a usage. No agent is told of it.
  if (command === 'hook') return await hookRelay(rest, io);
  if (command !== undefined && OPERATOR_GROUPS.includes(command)) {
```

- [ ] **Step 4.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/hook-relay.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Tests  12 passed (12)`; the typecheck is clean; unit `Tests  3810 passed (3810)`, twelve new.

- [ ] **Step 4.5: Commit.**

```bash
git add src/cli/kanban.ts src/cli/mt.ts tests/hook-relay.test.ts
git commit -m "Relay bytesec's stop and todo hooks to the run's worker commands with mt kanban hook, silent but for one stop result, and exiting 0 always"
```

- [ ] **Step 4.6: Check failing open fails without its code.** With `hookRelay`'s `try … catch` removed, so it reads `await relay(rest, io); return 0;`, `npx vitest run tests/hook-relay.test.ts` gives `Tests  4 failed | 8 passed (12)`: bad stdin, the dead socket, and both waits throw out of `mt` rather than being silent. Undo it with `git checkout src/cli/kanban.ts`.

## Phase 3: the stop decision

Tasks 5 and 6. The in-turn reminder's text, and the dispatcher's answer to a stop, wired to the worker API. No package has the hooks yet, so no real run asks. Phase 3 ends green.

---

### Task 5: The in-turn reminder's text

**Files:**

- Modify: `src/kanban/prompt.ts`, `tests/kanban-prompt.test.ts`

§3.4, "The in-turn reminder text". `composeNudge` gains `{ inTurn: true }`: its first line says the agent is about to end its turn, and its last-reminder line drops "again"; the rest is the nudge turn's, which does not change.

- [ ] **Step 5.1: Write the failing test.**

In `tests/kanban-prompt.test.ts`, replace:

```ts
  it("says in a work run's nudge that a task with a reviewer is sent to them either way", () => {
    expect(composeNudge('work', 1, 2)).toContain('a task that names a reviewer is sent to them for review either way');
  });
```

with:

```ts
  it("says in a work run's nudge that a task with a reviewer is sent to them either way", () => {
    expect(composeNudge('work', 1, 2)).toContain('a task that names a reviewer is sent to them for review either way');
  });

  it('says an in-turn reminder before the turn has ended, its last without "again", and the rest as a nudge turn says it', () => {
    for (const kind of ['work', 'review'] as const) {
      const turn = composeNudge(kind, 1, 2).split('\n');
      const inTurn = composeNudge(kind, 1, 2, { inTurn: true }).split('\n');
      expect(turn[0]).toBe('You ended your turn without reporting, so your run is not over (reminder 1 of 2).');
      expect(inTurn[0]).toBe('You are about to end your turn without reporting, so your run is not over (reminder 1 of 2).');
      expect(inTurn.slice(1)).toEqual(turn.slice(1));
      const last = composeNudge(kind, 2, 2, { inTurn: true });
      expect(last).toContain(
        'This is the last reminder: a run that ends its turn without reporting is a protocol violation, and the task is retried or given up.',
      );
      expect(composeNudge(kind, 2, 2)).toContain('a run that ends its turn again without reporting is a protocol violation');
      expect(last.split('\n').slice(1, -2)).toEqual(composeNudge(kind, 2, 2).split('\n').slice(1, -2));
    }
  });
```

- [ ] **Step 5.2: Run it and see it fail.**

```bash
npx vitest run tests/kanban-prompt.test.ts
```

Expected: `Tests  1 failed | 30 passed (31)`, `expected 'You ended your turn without reporting…' to be 'You are about to end your turn withou…'`; the typecheck reports `Expected 3 arguments, but got 4`.

- [ ] **Step 5.3: Implement.**

In `src/kanban/prompt.ts`, replace:

```ts
/**
 * A stop nudge (spec §7.5): another turn in the run's session, for an agent that
 * ended its turn without reporting. It names the reports and how to see the task
 * again, since the transcript a later turn carries may have lost the task prompt.
 */
export function composeNudge(kind: RunKind, n: number, limit: number): string {
  return [
    `You ended your turn without reporting, so your run is not over (reminder ${n} of ${limit}).`,
    '',
    `Report now, through the \`mt kanban\` command, which reads JSON on stdin and answers in JSON: ${reports(kind)}.`,
    SHOW_AGAIN,
    '',
    n < limit
      ? 'Stop once you have reported.'
      : 'This is the last reminder: a run that ends its turn again without reporting is a protocol violation, and the task is retried or given up.',
    '',
  ].join('\n');
}
```

with:

```ts
/**
 * A stop nudge (spec §7.5): another turn in the run's session, for an agent that
 * ended its turn without reporting. It names the reports and how to see the task
 * again, since the transcript a later turn carries may have lost the task prompt.
 *
 * `inTurn`: the same reminder given through the run's stop hook, before the
 * turn ends, for the agent to go on with in that turn (hook nudges spec §3.4).
 */
export function composeNudge(kind: RunKind, n: number, limit: number, opts: { inTurn?: boolean } = {}): string {
  const inTurn = opts.inTurn === true;
  return [
    inTurn
      ? `You are about to end your turn without reporting, so your run is not over (reminder ${n} of ${limit}).`
      : `You ended your turn without reporting, so your run is not over (reminder ${n} of ${limit}).`,
    '',
    `Report now, through the \`mt kanban\` command, which reads JSON on stdin and answers in JSON: ${reports(kind)}.`,
    SHOW_AGAIN,
    '',
    n < limit
      ? 'Stop once you have reported.'
      : `This is the last reminder: a run that ends its turn ${inTurn ? '' : 'again '}without reporting is a protocol violation, and the task is retried or given up.`,
    '',
  ].join('\n');
}
```

- [ ] **Step 5.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/kanban-prompt.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: the file passes; the typecheck is clean; unit `Tests  3811 passed (3811)`, one new.

- [ ] **Step 5.5: Commit.**

```bash
git add src/kanban/prompt.ts tests/kanban-prompt.test.ts
git commit -m "Give the stop nudge an in-turn form, said before the turn ends"
```

### Task 6: The stop decision, `Dispatcher.hookStop`

**Files:**

- Create: `tests/hook-stop.test.ts`
- Modify: `src/kanban/dispatcher.ts`, `src/index.ts`

§3.4, all of it. The open entry gains `inTurn`, set for the whole of each turn by `#submit`, which now awaits the actor's submission inside `try … finally`; `maxSteps`, the claimed role's `agent.maxSteps` or `BYTESEC_DEFAULT_STEPS`; and `lastAnswer`, the per-stop guard's `{turnSeq, toolCalls, answers}`. `hookStop(run, attempt)` lets the turn end in every case of rule 1, then forwards fresh comments (rule 2), then reminds while `nudges < nudge_limit` (rule 3), with the in-turn text of Task 5 and the two notes of §3.4; the fresh comments are read by a `#freshComments` that `#followUp` now shares. The step count reads the session's last `turn_submitted` with `lastEventOfType` and its `tool_call` events after it with `readEventsOfTypes` up to `lastSeq`. `src/index.ts` gives the worker API `stopHook: (r, a) => dispatcher?.hookStop(r, a)`.

The tests drive the real dispatcher with the fake driver, as `tests/kanban-nudge.test.ts` does; a turn's script asks the stop hook as the relay would, between its tool calls, with bytesec's attempt.

- [ ] **Step 6.1: Write the failing tests.**

Create `tests/hook-stop.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRun, runsOf } from '../src/db/kanban-read.js';
import type { GateExit } from '../src/kanban/gates.js';
import type { RunRow } from '../src/kanban/types.js';
import type { Role } from '../src/roles.js';
import { clearSecrets } from '../src/secrets.js';
import { settle } from './helpers/db.js';
import { dispatchHarness, reportComplete, role, until, type DispatchHarness, type HarnessOptions } from './helpers/dispatch.js';
import type { FakeDriver, TurnControl } from './helpers/driver.js';
import { ALICE } from './helpers/kanban.js';

/**
 * The stop hook's answer (hook nudges spec §3.4): a person's fresh comments,
 * else a reminder, given to the agent before its turn ends, from the budget the
 * nudge turns use; and every case in which the turn is let end as it would
 * without the hook.
 */

const open: DispatchHarness[] = [];

function harness(opts: HarnessOptions = {}): DispatchHarness {
  const h = dispatchHarness({ ...opts, settings: { nudgeLimit: 2, ...opts.settings } });
  open.push(h);
  return h;
}

beforeEach(() => clearSecrets());
afterEach(() => {
  clearSecrets();
  while (open.length > 0) open.pop()?.close();
});

/** The implementer, its turns at most `steps` steps, as its agent.maxSteps says. */
function stepped(steps: number): Role {
  const r = role('implementer');
  return { ...r, agent: { ...r.agent, maxSteps: steps } };
}

/** The run a turn is for, as the relay's token names it. */
function runIn(h: DispatchHarness, ctl: TurnControl): RunRow {
  const run = getRun(h.t.db, ctl.env?.['MT_KANBAN_RUN'] ?? '');
  if (run === undefined) throw new Error('a turn with no run');
  return run;
}

/** `n` tool calls, in the session's log before the next step. */
async function calls(ctl: TurnControl, n: number, from = 0): Promise<void> {
  for (let i = from; i < from + n; i += 1) ctl.emit({ kind: 'tool-call', toolCallId: `c${i}`, title: 'Read', status: 'completed', raw: {} });
  for (let i = 0; i < 5; i += 1) await settle();
}

/** The stop hook, asked as the relay asks it, with bytesec's attempt. */
function stop(h: DispatchHarness, ctl: TurnControl, attempt = 1): string | undefined {
  return h.dispatcher.hookStop(runIn(h, ctl), attempt);
}

/** What each turn of the driver's one runtime was sent. */
const prompts = (d: FakeDriver): string[] => d.lastRuntime?.prompts.map((p) => p.text) ?? [];

const IN_TURN = 'You are about to end your turn without reporting, so your run is not over';
const NUDGE_TURN = 'You ended your turn without reporting, so your run is not over';

describe('the stop hook reminds', () => {
  it('a run about to end its turn without reporting, in the turn, and it reports: one turn, one reminder counted', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 2);
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId, 'tests pass');
      await calls(ctl, 1, 2);
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    const [run] = runsOf(h.t.db, task.taskId);
    expect(run).toMatchObject({ outcome: 'completed', summary: 'tests pass', submissions: 1 });
    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers[0]).toContain('Stop once you have reported.');
    expect(answers[1]).toBeUndefined();
    expect(prompts(d)).toHaveLength(1);
    expect(h.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; reminder 1 of 2 in the turn`);
  });

  it('shares the budget with the nudge turn: one reminder in the turn, the stop after it let through, one nudge turn, then a protocol violation', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web', failureLimit: 1 });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl, 1));
      // It ignores the reminder and stops again at once: bytesec's second stop in a row.
      answers.push(stop(h, ctl, 2));
      ctl.emit({ kind: 'message-chunk', text: 'Planning.' });
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      answers.push(stop(h, ctl, 1));
      ctl.emit({ kind: 'message-chunk', text: 'Still planning.' });
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    const runs = runsOf(h.t.db, task.taskId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      outcome: 'protocol_violation',
      error: 'the run ended its turn without reporting, and again after 2 reminders',
      submissions: 2,
    });
    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers.slice(1)).toEqual([undefined, undefined]);
    const sent = prompts(d);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain(`${NUDGE_TURN} (reminder 2 of 2).`);
    expect(h.notes).toContain(`kanban: run ${runs[0]?.runId} ended its turn without reporting; nudge 2 of 2`);
  });

  it('gives the last reminder in the turn its own last line, and none past nudge_limit', async () => {
    const h = harness({ settings: { nudgeLimit: 1 } });
    const task = h.create({ workspace: 'web', failureLimit: 1 });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl));
      await calls(ctl, 1, 1);
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 1).`);
    expect(answers[0]).toContain('This is the last reminder: a run that ends its turn without reporting is a protocol violation');
    expect(answers[1]).toBeUndefined();
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'protocol_violation', submissions: 1 });
  });

  it('answers a second ask for the same stop with nothing, and a stop after more work again', async () => {
    const h = harness({ settings: { nudgeLimit: 3 } });
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl), stop(h, ctl));
      await calls(ctl, 1, 1);
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers[0]).toContain('(reminder 1 of 3)');
    expect(answers[1]).toBeUndefined();
    expect(answers[2]).toContain('(reminder 2 of 3)');
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 1 });
  });

  it('forwards fresh comments in the turn, using no reminder, and not again', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      expect(h.service.comment(task.taskId, 'Use the staging database.', ALICE, { steers: true }).ok).toBe(true);
      // A run's own comment is not a person's word, and is not forwarded.
      expect(h.service.comment(task.taskId, 'noted', `run:${runIn(h, ctl).runId}`, { steers: true }).ok).toBe(true);
      answers.push(stop(h, ctl));
      await calls(ctl, 1, 1);
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    const [run] = runsOf(h.t.db, task.taskId);
    expect(answers[0]).toContain('People commented on your task while you were working.');
    expect(answers[0]).toContain('Use the staging database.');
    expect(answers[0]).not.toContain('noted');
    expect(answers[1]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers[1]).not.toContain('staging');
    expect(h.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; forwarding 1 comment(s) in the turn`);
    expect(h.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; reminder 1 of 2 in the turn`);
    expect(run).toMatchObject({ outcome: 'completed', submissions: 1 });
  });
});

describe('the stop hook counts steps', () => {
  it('against the limit less 10: tool calls, the in-turn answers before and this stop; a new turn starts again', async () => {
    const h = harness({ roles: [stepped(15)], settings: { nudgeLimit: 3 } });
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 2);
      // 2 calls and this stop: 3 steps, not more than 15 - 10.
      answers.push(stop(h, ctl));
      await calls(ctl, 2, 2);
      // 4 calls, the answer before and this stop: 6 steps.
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      await calls(ctl, 4);
      // The nudge turn's own: 4 calls and this stop, 5 steps.
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 3).`);
    expect(answers[1]).toBeUndefined();
    expect(answers[2]).toContain(`${IN_TURN} (reminder 3 of 3).`);
    expect(prompts(d)[1]).toContain(`${NUDGE_TURN} (reminder 2 of 3).`);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 2 });
  });

  it('never reminds in the turn for a role of 10 steps or fewer, and holds the default of 50 for a role with none', async () => {
    const small = harness({ roles: [stepped(10)] });
    small.create({ workspace: 'web' });
    const answers: Array<string | undefined> = [];
    small.driver('implementer').scripts.push(async (ctl) => {
      answers.push(stop(small, ctl));
      await reportComplete(small, runIn(small, ctl).runId);
      ctl.end('completed');
    });
    small.dispatcher.pass();
    await small.dispatcher.idle();
    expect(answers).toEqual([undefined]);

    const plain = harness();
    plain.create({ workspace: 'web' });
    plain.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 39);
      // 39 calls and this stop: 40, not more than 50 - 10.
      answers.push(stop(plain, ctl));
      await calls(ctl, 1, 39);
      answers.push(stop(plain, ctl));
      await reportComplete(plain, runIn(plain, ctl).runId);
      ctl.end('completed');
    });
    plain.dispatcher.pass();
    await plain.dispatcher.idle();
    expect(answers[1]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers[2]).toBeUndefined();
  });
});

describe('the stop hook lets the turn end', () => {
  it('for a second stop in a row, whose reminder comes as a nudge turn instead', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl, 2));
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined]);
    expect(prompts(d)[1]).toContain(`${NUDGE_TURN} (reminder 1 of 2).`);
    expect(h.notes.some((n) => n.includes('in the turn'))).toBe(false);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 2 });
  });

  it('for a run that has reported, or that a person stopped, or that passed its runtime and is being cancelled', async () => {
    const h = harness();
    const answers: Array<string | undefined> = [];
    const reported = h.create({ workspace: 'web' });
    const stopped = h.create({ workspace: 'api' });
    const late = h.create({ workspace: 'docs', maxRuntimeS: 60 });
    const d = h.driver('implementer');
    const byTask = new Map<string, (ctl: TurnControl) => Promise<void>>([
      [reported.taskId, async (ctl) => void (await reportComplete(h, runIn(h, ctl).runId))],
      [stopped.taskId, async () => void expect(h.service.stop(stopped.taskId, ALICE).ok).toBe(true)],
      [
        late.taskId,
        async () => {
          h.clock.advance(61_000);
          h.dispatcher.sweep();
        },
      ],
    ]);
    for (let i = 0; i < 3; i += 1) {
      d.scripts.push(async (ctl) => {
        await calls(ctl, 1);
        await byTask.get(runIn(h, ctl).taskId)?.(ctl);
        answers.push(stop(h, ctl));
        ctl.end('completed');
      });
    }

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined, undefined, undefined]);
    expect(runsOf(h.t.db, reported.taskId)[0]?.outcome).toBe('completed');
    expect(runsOf(h.t.db, stopped.taskId)[0]?.outcome).toBe('cancelled');
    expect(runsOf(h.t.db, late.taskId)[0]?.outcome).toBe('timed_out');
    expect(h.notes.some((n) => n.includes('in the turn'))).toBe(false);
  });

  it('for an undecided run whose turn is being cancelled, as when the board refused to record its timeout', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web', maxRuntimeS: 60, failureLimit: 1 });
    const answers: Array<string | undefined> = [];
    h.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 1);
      // The timeout's ending is refused once, so the sweep cancels the turn of a run still undecided.
      vi.spyOn(h.service, 'endRun').mockReturnValueOnce({ ok: false, code: 'invalid', message: 'refused for the test' });
      h.clock.advance(61_000);
      h.dispatcher.sweep();
      expect(getRun(h.t.db, runIn(h, ctl).runId)?.outcome).toBeNull();
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined]);
    const [run] = runsOf(h.t.db, task.taskId);
    expect(h.notes).toContain(`kanban: run ${run?.runId} passed its runtime limit; cancelling its turn`);
    expect(h.notes.some((n) => n.includes('in the turn'))).toBe(false);
  });

  it('once the dispatcher has stopped, and for a run this process has no open entry for', async () => {
    const h = harness();
    h.create({ workspace: 'web' });
    const answers: Array<string | undefined> = [];
    h.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 1);
      const run = runIn(h, ctl);
      answers.push(h.dispatcher.hookStop({ ...run, runId: 'r_someone_else' }, 1));
      answers.push(h.dispatcher.hookStop({ ...run, sessionId: null }, 1));
      answers.push(h.dispatcher.hookStop({ ...run, sessionId: 's_elsewhere' }, 1));
      h.dispatcher.stop();
      answers.push(h.dispatcher.hookStop(run, 1));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('between turns: no turn in flight', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    // Asked as the dispatcher waits on a report after a turn: the turn is over, the next not sent.
    const settled = h.service.settled.bind(h.service);
    vi.spyOn(h.service, 'settled').mockImplementation(async (taskId: string) => {
      const run = runsOf(h.t.db, taskId)[0];
      if (run !== undefined) answers.push(h.dispatcher.hookStop(run, 1));
      return settled(taskId);
    });
    d.scripts.push((ctl) => {
      ctl.emit({ kind: 'message-chunk', text: 'Planning.' });
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers.length).toBeGreaterThan(0);
    expect(answers.every((a) => a === undefined)).toBe(true);
    expect(prompts(d)[1]).toContain(`${NUDGE_TURN} (reminder 1 of 2).`);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 2 });
  });

  it('while a report on the task is running its checks', async () => {
    let started = false;
    let release: (exit: Partial<GateExit>) => void = () => undefined;
    const gate = new Promise<Partial<GateExit>>((resolve) => (release = resolve));
    const h = harness({
      roles: [role('default'), role('implementer')],
      checks: {
        workspaceDirs: new Map([['web', '/tmp/ws-web']]),
        env: {},
        runGate: async () => {
          started = true;
          return { exitCode: 0, signal: null, timedOut: false, output: '', ...(await gate) };
        },
        readCommit: async () => ({ commit: null, dirty: true }),
      },
    });
    const task = h.create({ workspace: 'web' });
    expect(h.service.addGate(task.taskId, { command: 'npm test' }, ALICE).ok).toBe(true);
    const answers: Array<string | undefined> = [];
    h.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 1);
      const report = h.service.complete(task.taskId, { kind: 'run', runId: runIn(h, ctl).runId }, { summary: 'done' });
      await until(() => started, 'the gates to run');
      try {
        answers.push(stop(h, ctl));
      } finally {
        release({});
      }
      expect((await report).ok).toBe(true);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined]);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 1 });
  });
});
```

- [ ] **Step 6.2: Run them and see them fail.**

```bash
npx vitest run tests/hook-stop.test.ts
```

Expected: `Tests  13 failed (13)`: `hookStop` is not a function, so every script that asks it throws, its turn fails, and nothing it expected was recorded. `npx tsc --noEmit -p .` reports `Property 'hookStop' does not exist on type 'Dispatcher'`.

- [ ] **Step 6.3: Implement.**

In `src/kanban/dispatcher.ts`, replace:

```ts
import { bindingsOnChannel } from '../db/bindings.js';
```

with:

```ts
import { bindingsOnChannel } from '../db/bindings.js';
import { lastEventOfType, lastSeq, readEventsOfTypes } from '../db/events.js';
```

In `src/kanban/dispatcher.ts`, replace:

```ts
import { nativeFor, PackagesInUse, renderNative, stepsDropped, sweepRole, sweepRoles, type Rendered } from '../render/native.js';
```

with:

```ts
import { BYTESEC_DEFAULT_STEPS } from '../render/bytesec.js';
import { nativeFor, PackagesInUse, renderNative, stepsDropped, sweepRole, sweepRoles, type Rendered } from '../render/native.js';
```

In `src/kanban/dispatcher.ts`, replace:

```ts
  /** The newest comment its agent has been given, in its prompt or forwarded: later ones are forwarded. */
  seenComment: number;
```

with:

```ts
  /** The newest comment its agent has been given, in its prompt or forwarded: later ones are forwarded. */
  seenComment: number;
  /**
   * A turn of the run is in flight: set by `#submit` for the whole of each,
   * the first prompt's and every later one's, and clear between them. A stop
   * hook is answered only then (hook nudges spec §3.4).
   */
  inTurn: boolean;
  /** The most steps one turn may take: the claimed role's agent.maxSteps, else bytesec's default (§3.4). */
  maxSteps: number;
  /**
   * The last in-turn answer to a stop hook (§3.4): its turn's `turn_submitted`
   * seq, the turn's tool calls then, and the answers given in that turn so far.
   */
  lastAnswer?: { turnSeq: number; toolCalls: number; answers: number };
```

In `src/kanban/dispatcher.ts`, replace:

```ts
/** A protocol violation's error: how many times the run was asked. */
function unreported(nudges: number): string {
```

with:

```ts
/**
 * How many steps short of a turn's limit the stop hook stops answering (hook
 * nudges spec §3.4): the turn then ends, and its reminder comes as a nudge turn,
 * with a fresh budget, rather than in a turn that may run out of steps.
 */
const STEP_MARGIN = 10;

/** A protocol violation's error: how many times the run was asked. */
function unreported(nudges: number): string {
```

In `src/kanban/dispatcher.ts`, replace:

```ts
      kind: run.kind,
      nudges: 0,
      seenComment: 0,
    });
```

with:

```ts
      kind: run.kind,
      nudges: 0,
      seenComment: 0,
      inTurn: false,
      maxSteps: claimed.role?.agent.maxSteps ?? BYTESEC_DEFAULT_STEPS,
    });
```

In `src/kanban/dispatcher.ts`, replace:

```ts
    const counted = this.#deps.service.countSubmission(open.runId);
    if (!counted.ok) throw new Error(counted.message);
    return actor.submit({
      messageId: `kanban:${open.runId}:${counted.n}`,
      appId: this.#deps.appId,
      input: { text, paths: [] },
    });
  }
```

with:

```ts
    const counted = this.#deps.service.countSubmission(open.runId);
    if (!counted.ok) throw new Error(counted.message);
    // Awaited here, so the turn is in flight until its terminal comes (hook nudges spec §3.4).
    open.inTurn = true;
    try {
      return await actor.submit({
        messageId: `kanban:${open.runId}:${counted.n}`,
        appId: this.#deps.appId,
        input: { text, paths: [] },
      });
    } finally {
      open.inTurn = false;
    }
  }

  /**
   * The answer to a run's stop hook (hook nudges spec §3.4): the text its agent
   * is given to go on with in the same turn, or undefined to let the turn end.
   * The rules of `#followUp`, with its one budget: people's fresh comments first,
   * which use no reminder, then a reminder while any are left. Synchronous:
   * every read is SQLite, and the open entry is touched only on this thread, so
   * neither the end of a turn nor another answer interleaves with a decision.
   *
   * The turn is let end, as it would without the hook, for a run with no turn
   * in flight in this process, or decided, released or being cancelled, or with
   * a report still running its checks; for a stop already answered; for
   * bytesec's second stop in a row, so that at most one answer comes a stop;
   * and for a turn near its step limit. The end of the turn then goes on as
   * before: its follow-up turn, or the run's end once the budget is used up.
   */
  hookStop(run: RunRow, attempt: number): string | undefined {
    if (this.#stopped || run.sessionId === null) return undefined;
    const open = this.#open.get(run.sessionId);
    if (open === undefined || open.runId !== run.runId) return undefined;
    if (open.released || open.cancelling || !open.inTurn) return undefined;
    const now = getRun(this.#deps.db, open.runId);
    if (now === undefined || now.outcome !== null) return undefined;
    // The end of the turn waits for the report, as it does today.
    if (this.#deps.service.reporting(now.taskId)) return undefined;
    const db = this.#deps.db;
    const turnSeq = lastEventOfType(db, open.sessionId, 'turn_submitted')?.seq ?? 0;
    // Counted as events, not distinct calls: too many only holds a reminder back. A call the
    // session log has not caught up with yet is within the margin.
    const toolCalls = readEventsOfTypes(db, open.sessionId, ['tool_call'], turnSeq, lastSeq(db, open.sessionId)).length;
    const last = open.lastAnswer?.turnSeq === turnSeq ? open.lastAnswer : undefined;
    // This stop has had its answer. bytesec asks once a stop, so this is a guard.
    if (last !== undefined && last.toolCalls === toolCalls) return undefined;
    // At most one answer a stop: an agent that stops again at once gets its reminder as a nudge turn.
    if (attempt >= 2) return undefined;
    const answers = last?.answers ?? 0;
    // The answers given in the turn so far, and this stop, are steps of the turn too.
    if (toolCalls + answers + 1 > open.maxSteps - STEP_MARGIN) return undefined;
    const text = this.#inTurn(open, now);
    if (text !== undefined) open.lastAnswer = { turnSeq, toolCalls, answers: answers + 1 };
    return text;
  }

  /** `#followUp`'s choice for a turn still going on: the fresh comments, else an in-turn reminder, else nothing. */
  #inTurn(open: OpenRun, run: RunRow): string | undefined {
    const fresh = this.#freshComments(open, run);
    if (fresh.length > 0) {
      open.seenComment = newest(fresh);
      this.#note(`kanban: run ${run.runId} was about to end its turn without reporting; forwarding ${fresh.length} comment(s) in the turn`);
      return composeForwarded(open.kind, fresh);
    }
    const limit = this.#deps.settings.nudgeLimit;
    if (open.nudges >= limit) return undefined;
    open.nudges += 1;
    this.#note(`kanban: run ${run.runId} was about to end its turn without reporting; reminder ${open.nudges} of ${limit} in the turn`);
    return composeNudge(open.kind, open.nudges, limit, { inTurn: true });
  }

  /**
   * People's steering comments on the run's task newer than any its agent has
   * been given. The comments of runs, its own included, are not forwarded: a
   * person's word is what beats a reminder. Nor are those that may not steer
   * an agent: a talk-tier person's, which is for people (spec §9.1).
   */
  #freshComments(open: OpenRun, run: RunRow): CommentRow[] {
    return commentsOf(this.#deps.db, run.taskId, { steering: true }).filter(
      (c) => c.id > open.seenComment && !c.author.startsWith('run:'),
    );
  }
```

In `src/kanban/dispatcher.ts`, replace:

```ts
   * that is decided -- by its own report, or a sweep -- or released, or once the
   * dispatcher has stopped. The comments of runs, its own included, are not
   * forwarded: a person's word is what beats a reminder. Nor are those that may
   * not steer an agent: a talk-tier person's, which is for people (spec §9.1).
   */
  #followUp(open: OpenRun): string | undefined {
    if (this.#stopped || open.released || open.cancelling) return undefined;
    const run = getRun(this.#deps.db, open.runId);
    if (run === undefined || run.outcome !== null) return undefined;
    const fresh = commentsOf(this.#deps.db, run.taskId, { steering: true }).filter(
      (c) => c.id > open.seenComment && !c.author.startsWith('run:'),
    );
    if (fresh.length > 0) {
```

with:

```ts
   * that is decided -- by its own report, or a sweep -- or released, or once the
   * dispatcher has stopped. The comments are `#freshComments`; the reminders are
   * counted with those the stop hook gave in the turn (hook nudges spec §3.4).
   */
  #followUp(open: OpenRun): string | undefined {
    if (this.#stopped || open.released || open.cancelling) return undefined;
    const run = getRun(this.#deps.db, open.runId);
    if (run === undefined || run.outcome !== null) return undefined;
    const fresh = this.#freshComments(open, run);
    if (fresh.length > 0) {
```

In `src/index.ts`, replace:

```ts
      // A reaction task's run's wake-show and wake-unblock (wake spec §19.8), through the woken show and unblock.
      wakes: () => wakeApi,
    });
```

with:

```ts
      // A reaction task's run's wake-show and wake-unblock (wake spec §19.8), through the woken show and unblock.
      wakes: () => wakeApi,
      // A rendered bytesec run's stop hook (hook nudges spec §3.4): the dispatcher's, built above.
      stopHook: (r, a) => dispatcher?.hookStop(r, a),
    });
```

- [ ] **Step 6.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/hook-stop.test.ts tests/kanban-nudge.test.ts tests/kanban-dispatch-gates.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: the three files pass; the typecheck is clean; unit `Tests  3824 passed (3824)`, thirteen new.

- [ ] **Step 6.5: Commit.**

```bash
git add src/kanban/dispatcher.ts src/index.ts tests/hook-stop.test.ts
git commit -m "Answer a rendered run's stop hook from the dispatcher: fresh comments, else a reminder in the turn, from the budget the nudge turns use, and the turn let end in every case it cannot be helped"
```

- [ ] **Step 6.6: Check the key tests fail without their code.**

Each change below is made alone in `hookStop` or `#inTurn`, `npx vitest run tests/hook-stop.test.ts` run, and the change undone with `git checkout src/kanban/dispatcher.ts`, the file as Step 6.5 committed it:

- The attempt rule's line, `if (attempt >= 2) return undefined;`, removed: `for a second stop in a row, whose reminder comes as a nudge turn instead` fails.
- The guard's line, `if (last !== undefined && last.toolCalls === toolCalls) return undefined;`, removed: `answers a second ask for the same stop with nothing, and a stop after more work again` fails.
- The step margin's line removed: both tests under `the stop hook counts steps` fail. With `answers` dropped from it (`toolCalls + 1 > …`), `against the limit less 10: …` fails.
- The `reporting` line removed: `while a report on the task is running its checks` fails.
- `|| !open.inTurn` removed from the open entry's check: `between turns: no turn in flight` fails.
- `open.cancelling ||` removed from the open entry's check: `for an undecided run whose turn is being cancelled, …` fails. (`open.released` cannot be tested alone: see "Where the spec was read".)
- `open.nudges += 1;` removed from `#inTurn`, so the in-turn reminders keep no count: seven tests fail, `shares the budget with the nudge turn: …` among them.

## Phase 4: the checklist on the card

Tasks 7 and 8. The list drawn on the card, and the card redrawn when it changes. Phase 4 ends green.

---

### Task 7: The checklist on the progress card

**Files:**

- Modify: `src/kanban/chat-render.ts`, `tests/progress-render.test.ts`

§3.6. `renderProgressCard` reads the list from `f.run.todos` and draws it through a new `progressTodos`: on the live card after the tool line (or `_Working…_` / `_Starting…_`) and before the tail; on the ended card last, which is after the tool line when there is one. `completed` is ☑, `in_progress` ▶, `pending` ☐; `cancelled` items are neither drawn nor counted. At most 8 lines: past 8 items, 7 and `+N more`, the 7 chosen as every `in_progress` item first, then the rest in list order, and drawn in the list's order. Each item's text is a tool title's: stripped, masked, a secret's trailing prefix withheld, cut with `headChars` to `PROGRESS_TITLE_CHARS`, and escaped with `forDisplay`. A run with no list, or an empty one, draws byte for byte as before.

- [ ] **Step 7.1: Write the failing tests.**

In `tests/progress-render.test.ts`, replace:

```ts
describe('the uuid', () => {
```

with:

```ts
describe('the checklist', () => {
  type Item = { content: string; status: 'pending' | 'in_progress' | 'completed' | 'cancelled' };
  const listed = (todos: Item[], over: Partial<RunRow> = {}): RunRow => ({ ...run, ...over, todos });
  const THREE: Item[] = [
    { content: 'Read the failing test', status: 'completed' },
    { content: 'Fix the parser', status: 'in_progress' },
    { content: 'Run the full suite', status: 'pending' },
  ];

  it('marks each item, after the tool line and before the tail on the live card', () => {
    expect(md({ run: listed(THREE), text: 'Fixing it now.' }).split('\n').slice(2)).toEqual([
      '_Working…_',
      '☑ Read the failing test',
      '▶ Fix the parser',
      '☐ Run the full suite',
      '> Fixing it now.',
    ]);
    expect(md({ run: listed(THREE), started: false }).split('\n')[3]).toBe('☑ Read the failing test');
    const tools = [{ title: 'Read', status: 'completed' }];
    expect(md({ run: listed(THREE), tools }).split('\n').slice(2, 4)).toEqual(['✅ Read', '☑ Read the failing test']);
  });

  it('keeps the last list on the ended card: after the tool line, else last', () => {
    const ended = listed(THREE, { outcome: 'completed', endedAt: run.startedAt + 1 });
    expect(md({ run: ended, ranMs: 3_000, tools: [{ title: 'Read', status: 'completed' }] }).split('\n').slice(2)).toEqual([
      '✓ completed after 3 s',
      '✅ Read',
      '☑ Read the failing test',
      '▶ Fix the parser',
      '☐ Run the full suite',
    ]);
    expect(md({ run: ended, ranMs: 3_000, pressedEnded: true }).split('\n').slice(2)).toEqual([
      '✓ completed after 3 s',
      'This run has ended.',
      '☑ Read the failing test',
      '▶ Fix the parser',
      '☐ Run the full suite',
    ]);
  });

  it('draws as before with no list, or an empty one, and leaves cancelled items out of the lines and the count', () => {
    const before = md({ text: 'Working on it.' });
    expect(md({ run: listed([]), text: 'Working on it.' })).toBe(before);
    expect(md({ run: { ...run, todos: null }, text: 'Working on it.' })).toBe(before);
    expect(md({ run: listed([{ content: 'Dropped', status: 'cancelled' }]), text: 'Working on it.' })).toBe(before);
    const nine: Item[] = Array.from({ length: 8 }, (_, i) => ({ content: `step ${i + 1}`, status: 'pending' }));
    nine.splice(3, 0, { content: 'Dropped', status: 'cancelled' });
    const lines = md({ run: listed(nine) }).split('\n').slice(3);
    expect(lines).toEqual(Array.from({ length: 8 }, (_, i) => `☐ step ${i + 1}`));
  });

  it('draws at most 8 lines: past 8 items, 7 and +N more, every item in progress among the 7, in the list order', () => {
    const eight: Item[] = Array.from({ length: 8 }, (_, i) => ({ content: `step ${i + 1}`, status: 'pending' }));
    expect(md({ run: listed(eight) }).split('\n').slice(3)).toHaveLength(8);
    const ten: Item[] = Array.from({ length: 10 }, (_, i) => ({ content: `step ${i + 1}`, status: i < 3 ? 'completed' : 'pending' }));
    ten[8] = { content: 'step 9', status: 'in_progress' };
    ten[9] = { content: 'step 10', status: 'in_progress' };
    expect(md({ run: listed(ten) }).split('\n').slice(3)).toEqual([
      '☑ step 1',
      '☑ step 2',
      '☑ step 3',
      '☐ step 4',
      '☐ step 5',
      '▶ step 9',
      '▶ step 10',
      '+3 more',
    ]);
    const busy: Item[] = Array.from({ length: 12 }, (_, i) => ({ content: `step ${i + 1}`, status: 'in_progress' }));
    expect(md({ run: listed(busy) }).split('\n').slice(3)).toEqual([...Array.from({ length: 7 }, (_, i) => `▶ step ${i + 1}`), '+5 more']);
  });

  it("gives each item a tool title's treatment: stripped, masked, a secret's prefix withheld, cut at 80, escaped", () => {
    const secret = 'sk-todo-SECRET-abcdefghijklmnop-0006';
    addSecrets([secret]);
    const lines = md({
      run: listed([
        { content: `${'x'.repeat(100)}`, status: 'pending' },
        { content: `call with ${secret}`, status: 'pending' },
        { content: `${'y'.repeat(70)}${secret}`, status: 'pending' },
        { content: 'ping <at id=all></at> *now*', status: 'pending' },
        { content: 'bell\u0007here', status: 'pending' },
      ]),
    })
      .split('\n')
      .slice(3);
    expect(lines[0]).toBe(`☐ ${'x'.repeat(79)}…`);
    expect(lines[1]).toBe(`☐ call with ${MASK}`);
    expect(lines[2]?.startsWith(`☐ ${'y'.repeat(70)}`)).toBe(true);
    for (const line of lines) for (let i = 0; i + 8 <= secret.length; i += 1) expect(line).not.toContain(secret.slice(i, i + 8));
    expect(lines[3]).not.toMatch(/(^|[^\\])<at id=all>/);
    expect(lines[3]).toContain('\\<at id=all\\>');
    expect(lines[3]).toContain('\\*now\\*');
    expect(lines[4]).toBe('☐ bellhere');
  });
});

describe('the uuid', () => {
```

- [ ] **Step 7.2: Run them and see them fail.**

```bash
npx vitest run tests/progress-render.test.ts
```

Expected: `Tests  5 failed | 23 passed (28)`: the card has no checklist lines, `expected [ '_Working…_', '> Fixing it now.' ] to deeply equal [ '_Working…_', …(4) ]` and the like.

- [ ] **Step 7.3: Implement.**

In `src/kanban/chat-render.ts`, replace:

```ts
/** Where in the tail's first characters a line break or a space is looked for to cut at (spec §6.3). */
const PROGRESS_TAIL_SEEK = 200;
```

with:

```ts
/** Where in the tail's first characters a line break or a space is looked for to cut at (spec §6.3). */
const PROGRESS_TAIL_SEEK = 200;
/** The checklist's lines, at most, a `+N more` among them (hook nudges spec §3.6). */
export const PROGRESS_TODO_LINES = 8;
/** Each todo item's mark; a `cancelled` item is not drawn. */
const TODO_MARKS: Readonly<Record<TodoStatus, string>> = { completed: '☑', in_progress: '▶', pending: '☐', cancelled: '' };
```

In `src/kanban/chat-render.ts`, replace:

```ts
import { DEFAULT_BOARD, REPORTED_OUTCOMES, type Assignee, type DeferredState, type DeferredWhy, type FailedGate, type GateRow, type KanbanEvent, type RunOutcome, type RunRow, type TaskRow, type Waiting } from './types.js';
```

with:

```ts
import { DEFAULT_BOARD, REPORTED_OUTCOMES, type Assignee, type DeferredState, type DeferredWhy, type FailedGate, type GateRow, type KanbanEvent, type RunOutcome, type RunRow, type TaskRow, type TodoStatus, type Waiting } from './types.js';
```

In `src/kanban/chat-render.ts`, replace:

```ts
/**
 * A board run's progress card (spec §6): its header, then, while the run is
 * open, its tool line, the tail of the agent's text, the status lines and the
 * Stop button while undecided; once ended, the final line and the tool line,
 * with no text and no button. Every piece is masked before it is cut and
 * escaped after; the loop masks the whole once more before it sends.
 */
```

with:

```ts
/**
 * The run's todo list as a checklist (hook nudges spec §3.6): `cancelled`
 * items neither drawn nor counted; at most `PROGRESS_TODO_LINES` lines, so past
 * 8 items, 7 of them and `+N more`, the 7 every `in_progress` item first, then
 * the others in list order, drawn in the list's own order. Each item's text as
 * a tool's title: stripped, masked, a secret's trailing prefix withheld, cut
 * to 80 characters, then escaped.
 */
export function progressTodos(todos: RunRow['todos']): string[] {
  const items = (todos ?? []).map((item, at) => ({ ...item, at })).filter((item) => item.status !== 'cancelled');
  let shown = items;
  if (items.length > PROGRESS_TODO_LINES) {
    const busy = items.filter((item) => item.status === 'in_progress');
    const rest = items.filter((item) => item.status !== 'in_progress');
    const chosen = new Set([...busy, ...rest].slice(0, PROGRESS_TODO_LINES - 1).map((item) => item.at));
    shown = items.filter((item) => chosen.has(item.at));
  }
  const lines = shown.map(
    (item) => `${TODO_MARKS[item.status]} ${forDisplay(headChars(withholdSecretPrefix(redactKnownSecrets(stripControl(item.content))), PROGRESS_TITLE_CHARS))}`,
  );
  if (shown.length < items.length) lines.push(`+${items.length - shown.length} more`);
  return lines;
}

/**
 * A board run's progress card (spec §6): its header, then, while the run is
 * open, its tool line, its checklist, the tail of the agent's text, the status
 * lines and the Stop button while undecided; once ended, the final line, the
 * tool line and the checklist, with no text and no button. Every piece is
 * masked before it is cut and escaped after; the loop masks the whole once
 * more before it sends.
 */
```

In `src/kanban/chat-render.ts`, replace:

```ts
  const tools = f.tools.length === 0 ? undefined : progressTools(f.tools);
  if (state === 'ended') {
    header.push(`${role} · ${tries}${attempt}`);
    const { mark, word } = run.outcome === null ? { mark: '⏸', word: 'ended' } : outcomeWord(run.outcome, f.runEnded);
    const out = [...header, `${mark} ${word}${f.ranMs === undefined || f.ranMs === null ? '' : ` ${ranFor(f.ranMs)}`}`];
    if (f.pressedEnded === true) out.push('This run has ended.');
    if (tools !== undefined) out.push(tools);
    return { markdown: out.join('\n'), buttons: [] };
  }
  header.push(`${role} · ${tries}${attempt} · ${runningFor(f.now - run.startedAt)}`);
  const out = [...header, tools ?? (f.started ? '_Working…_' : '_Starting…_')];
  const tail = progressTail(f.text);
```

with:

```ts
  const tools = f.tools.length === 0 ? undefined : progressTools(f.tools);
  const todos = progressTodos(run.todos);
  if (state === 'ended') {
    header.push(`${role} · ${tries}${attempt}`);
    const { mark, word } = run.outcome === null ? { mark: '⏸', word: 'ended' } : outcomeWord(run.outcome, f.runEnded);
    const out = [...header, `${mark} ${word}${f.ranMs === undefined || f.ranMs === null ? '' : ` ${ranFor(f.ranMs)}`}`];
    if (f.pressedEnded === true) out.push('This run has ended.');
    if (tools !== undefined) out.push(tools);
    // The last list the run had: after the tool line, or last.
    out.push(...todos);
    return { markdown: out.join('\n'), buttons: [] };
  }
  header.push(`${role} · ${tries}${attempt} · ${runningFor(f.now - run.startedAt)}`);
  const out = [...header, tools ?? (f.started ? '_Working…_' : '_Starting…_'), ...todos];
  const tail = progressTail(f.text);
```

- [ ] **Step 7.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/progress-render.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: the file passes; the typecheck is clean; unit `Tests  3829 passed (3829)`, five new.

- [ ] **Step 7.5: Commit.**

```bash
git add src/kanban/chat-render.ts tests/progress-render.test.ts
git commit -m "Draw a run's todo list on its progress card, live and ended, at most eight lines, each item treated as a tool's title"
```

### Task 8: The card redrawn when the list changes

**Files:**

- Modify: `src/kanban/progress.ts`, `tests/progress-loop.test.ts`

§3.6, "Redraws". The list changes with no session event, so the cheap check, `#unchanged`, compares it too: its JSON, `todosKey(run)`, against `Live.todos`. `Live.todos` is taken in `#landed`, and also where `#update` returns early because the drawn card would not change, so a change the card hides (by the cut, by `+N more` or by a `cancelled` item) is rendered once, not every round. A changed list is redrawn under the existing pace and round limits. The test counts the loop's renders through a pass-through mock of `renderProgressCard`, as the file already counts `chatKindOf`.

- [ ] **Step 8.1: Write the failing tests.**

In `tests/progress-loop.test.ts`, replace:

```ts
// Called through, and counted: how often the loop looks a chat's kind up.
vi.mock('../src/db/kanban-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/kanban-read.js')>();
  return { ...actual, chatKindOf: vi.fn(actual.chatKindOf) };
});
```

with:

```ts
// Called through, and counted: how often the loop looks a chat's kind up.
vi.mock('../src/db/kanban-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/kanban-read.js')>();
  return { ...actual, chatKindOf: vi.fn(actual.chatKindOf) };
});

// Called through, and counted: how often the loop renders a card.
vi.mock('../src/kanban/chat-render.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/kanban/chat-render.js')>();
  return { ...actual, renderProgressCard: vi.fn(actual.renderProgressCard) };
});
```

In `tests/progress-loop.test.ts`, replace:

```ts
import { FOLD_EVENTS, ProgressCards, type ProgressCardsDeps } from '../src/kanban/progress.js';
```

with:

```ts
import { renderProgressCard } from '../src/kanban/chat-render.js';
import { FOLD_EVENTS, ProgressCards, type ProgressCardsDeps } from '../src/kanban/progress.js';
```

In `tests/progress-loop.test.ts`, replace:

```ts
describe("the round's ten", () => {
```

with:

```ts
describe('the checklist', () => {
  it('redraws a changed list within the pace, though the session wrote nothing, not an unchanged one, and keeps it when the run ends', async () => {
    const run = started(create().taskId);
    say(run, [tool('c1', 'Read')]);
    await after(30_000);
    expect(lark.boardCards).toHaveLength(1);
    expect(service.recordTodos(run.runId, [{ content: 'Read the test', status: 'in_progress' }]).ok).toBe(true);
    await after(3_000);
    expect(lark.cardUpdates).toEqual([]);
    await after(2_000);
    expect(lark.cardUpdates).toHaveLength(1);
    expect(lark.cardUpdates[0]?.view.markdown).toContain('⏳ Read\n▶ Read the test');
    await after(5_000);
    expect(lark.cardUpdates).toHaveLength(1);
    service.recordTodos(run.runId, [
      { content: 'Read the test', status: 'completed' },
      { content: 'Fix it', status: 'in_progress' },
    ]);
    await after(5_000);
    expect(lark.cardUpdates).toHaveLength(2);
    expect(lark.cardUpdates[1]?.view.markdown).toContain('☑ Read the test\n▶ Fix it');
    await complete(run);
    await after(5_000);
    const last = lark.cardUpdates.at(-1)?.view.markdown ?? '';
    expect(last).toContain('✓ completed after');
    expect(last).toContain('☑ Read the test\n▶ Fix it');
  });

  it('renders a change the drawn card hides once, and not again each round', async () => {
    const run = started(create().taskId);
    const nine = Array.from({ length: 9 }, (_, i) => ({ content: `step ${i + 1}`, status: 'pending' }));
    service.recordTodos(run.runId, nine);
    await after(30_000);
    expect(lark.boardCards[0]?.view.markdown).toContain('+2 more');
    const renders = (): number => vi.mocked(renderProgressCard).mock.calls.length;
    // An item hidden behind +2 more renamed, then a cancelled item added: neither changes what is drawn.
    // Within the card's first minute, so its time does not change either.
    for (const todos of [
      [...nine.slice(0, 8), { content: 'step nine, renamed', status: 'pending' }],
      [...nine.slice(0, 8), { content: 'step nine, renamed', status: 'pending' }, { content: 'gone', status: 'cancelled' }],
    ]) {
      service.recordTodos(run.runId, todos);
      const before = renders();
      expect(await after(5_000)).toBe(0);
      expect(renders()).toBe(before + 1);
      expect(await after(5_000)).toBe(0);
      expect(renders()).toBe(before + 1);
    }
    expect(lark.cardUpdates).toEqual([]);
  });
});

describe("the round's ten", () => {
```

- [ ] **Step 8.2: Run them and see them fail.**

```bash
npx vitest run tests/progress-loop.test.ts
```

Expected: `Tests  2 failed | 37 passed (39)`: with no session event the cheap check finds the card unchanged, so `expected [] to have a length of 1 but got +0` in the first, and the hidden change is never rendered, `expected 46 to be 47` (the count of renders differs run to run) in the second.

- [ ] **Step 8.3: Implement.**

In `src/kanban/progress.ts`, replace:

```ts
  /** A draw failed since the last landed: the next is due whatever the cheap check says. */
  dirty?: boolean;
}
```

with:

```ts
  /** A draw failed since the last landed: the next is due whatever the cheap check says. */
  dirty?: boolean;
  /**
   * The run's todo list as last drawn, or as last found to draw the same
   * (hook nudges spec §3.6): its JSON. It changes with no session event.
   */
  todos?: string;
}

/** A run's stored todo list as the cheap check compares it: its JSON, `null` for none. */
function todosKey(run: RunRow): string {
  return JSON.stringify(run.todos);
}
```

In `src/kanban/progress.ts`, replace:

```ts
  /**
   * The cheap check (spec §7.2): nothing new in the session past what was
   * drawn, the shown minute, the run's state and the Stop button's try as last
   * drawn.
   */
  #unchanged(row: ProgressCardRow, run: RunRow, live: Live, now: number, drawnAt: number): boolean {
    const seq = run.sessionId === null ? 0 : lastSeq(this.#deps.db, run.sessionId);
    const minute = (at: number): number => Math.floor((at - run.startedAt) / 60_000);
    if (live.dirty === true || live.markdown === undefined) return false;
    return (
      seq <= Math.max(row.readSeq, live.progress.throughSeq) &&
      minute(now) === minute(drawnAt) &&
      live.state === progressState(run) &&
      live.tried === this.tryOf(row.runId)
    );
  }
```

with:

```ts
  /**
   * The cheap check (spec §7.2): nothing new in the session past what was
   * drawn, the shown minute, the run's state, the Stop button's try and the
   * run's todo list as last drawn (hook nudges spec §3.6).
   */
  #unchanged(row: ProgressCardRow, run: RunRow, live: Live, now: number, drawnAt: number): boolean {
    const seq = run.sessionId === null ? 0 : lastSeq(this.#deps.db, run.sessionId);
    const minute = (at: number): number => Math.floor((at - run.startedAt) / 60_000);
    if (live.dirty === true || live.markdown === undefined) return false;
    return (
      seq <= Math.max(row.readSeq, live.progress.throughSeq) &&
      minute(now) === minute(drawnAt) &&
      live.state === progressState(run) &&
      live.tried === this.tryOf(row.runId) &&
      live.todos === todosKey(run)
    );
  }
```

In `src/kanban/progress.ts`, replace:

```ts
    const state = progressState(run);
    if (!force && view.markdown === live.markdown && state === live.state && this.tryOf(row.runId) === live.tried) return false;
```

with:

```ts
    const state = progressState(run);
    if (!force && view.markdown === live.markdown && state === live.state && this.tryOf(row.runId) === live.tried) {
      // A list change the card does not show, by its cut, `+N more` or a cancelled item, is seen: not rendered again each round.
      live.todos = todosKey(run);
      return false;
    }
```

In `src/kanban/progress.ts`, replace:

```ts
  #landed(live: Live, view: CardView, run: RunRow): void {
    live.markdown = view.markdown;
    live.state = progressState(run);
    live.tried = this.tryOf(run.runId);
```

with:

```ts
  #landed(live: Live, view: CardView, run: RunRow): void {
    live.markdown = view.markdown;
    live.state = progressState(run);
    live.tried = this.tryOf(run.runId);
    live.todos = todosKey(run);
```

- [ ] **Step 8.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/progress-loop.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: the file passes; the typecheck is clean; unit `Tests  3831 passed (3831)`, two new.

- [ ] **Step 8.5: Commit.**

```bash
git add src/kanban/progress.ts tests/progress-loop.test.ts
git commit -m "Redraw a progress card when its run's todo list changes, under the same pace, and render a change the card hides only once"
```

- [ ] **Step 8.6: Check the redraw tests fail without their code.** Each change made alone, `npx vitest run tests/progress-loop.test.ts` run, and the change undone with `git checkout src/kanban/progress.ts`, the file as Step 8.5 committed it:

- `&& live.todos === todosKey(run)` removed from `#unchanged`: both tests under `the checklist` fail, `expected [] to have a length of 1 but got +0` in the first.
- `live.todos = todosKey(run);` removed from `#update`'s early return: `renders a change the drawn card hides once, and not again each round` fails, the card rendered again the next round (`expected 51 to be 50`, the counts differing run to run).

## Phase 5: the package, end to end, and the documents

Tasks 9 to 12. The hooks rendered into every package, the fake CLI agent running them, the end-to-end tests, the documents, and the final checks. Phase 5 ends green, and the branch is ready to merge once Task 12's real bytesec check holds.

---

### Task 9: The rendered package's `hooks.json`, and what was measured

**Files:**

- Modify: `src/render/bytesec.ts`, `tests/render-bytesec.test.ts`, `tests/render-native.test.ts`

§2 and §3.1. Every role's package gains `hooks.json`, beside `apm.json`: a `Stop` hook matched to `^<role>$` running `mt kanban hook stop` with a 10 s timeout, and a `PreToolUse` hook matched to `^TodoWrite$` running `mt kanban hook todo` with 5 s. The role's name is already a bytesec agent name, so the regex needs no escaping. The file is part of the package's content hash, so every role's package changes once. The facts of §2 go in the header comment, beside the renderer's other measured facts.

- [ ] **Step 9.1: Write the failing tests.**

In `tests/render-bytesec.test.ts`, replace:

```ts
    expect(files.map((f) => f.path)).toEqual([
      'apm.json',
      'agents/implementer.md',
      'skills/testing/SKILL.md',
      'skills/testing/references/ci.md',
    ]);
```

with:

```ts
    expect(files.map((f) => f.path)).toEqual([
      'apm.json',
      'hooks.json',
      'agents/implementer.md',
      'skills/testing/SKILL.md',
      'skills/testing/references/ci.md',
    ]);
```

In `tests/render-bytesec.test.ts`, replace:

```ts
  it("gives role.md's bytes unchanged, and an empty body without one", () => {
```

with:

```ts
  it("writes hooks.json beside apm.json: the role's own Stop, and TodoWrite's PreToolUse, each relayed by mt, the same each time", () => {
    const render = (): Record<string, string> => text(bytesecRenderer.files(role('docs-writer'), Buffer.from('Docs.\n'), []));
    const hooks = render()['hooks.json'] ?? '';
    expect(JSON.parse(hooks)).toEqual({
      hooks: [
        { event: 'Stop', matcher: '^docs-writer$', command: 'mt kanban hook stop', timeout: 10000 },
        { event: 'PreToolUse', matcher: '^TodoWrite$', command: 'mt kanban hook todo', timeout: 5000 },
      ],
    });
    expect(hooks.endsWith('}\n')).toBe(true);
    // Its matcher is the agent's name whole: no other agent's stop, a subagent's, matches it.
    const stop = new RegExp((JSON.parse(hooks) as { hooks: Array<{ matcher: string }> }).hooks[0]?.matcher ?? '');
    expect(['docs-writer', 'docs-writer-2', 'my-docs-writer', 'explore'].map((name) => stop.test(name))).toEqual([true, false, false, false]);
    expect(render()).toEqual(render());
  });

  it("gives role.md's bytes unchanged, and an empty body without one", () => {
```

In `tests/render-native.test.ts`, replace:

```ts
    expect(tree(out.dir)).toEqual([
      'agents/',
      'agents/implementer.md',
      'apm.json',
      'skills/',
```

with:

```ts
    expect(tree(out.dir)).toEqual([
      'agents/',
      'agents/implementer.md',
      'apm.json',
      'hooks.json',
      'skills/',
```

- [ ] **Step 9.2: Run them and see them fail.**

```bash
npx vitest run tests/render-bytesec.test.ts tests/render-native.test.ts
```

Expected: `Tests  3 failed | 31 passed (34)`: no `hooks.json` in either file list, and `Unexpected end of JSON input` for the new test.

- [ ] **Step 9.3: Implement.**

In `src/render/bytesec.ts`, replace:

```ts
 *   bytesec's default of 50 applies. A role's `agent.maxSteps` is written there.
 */
```

with:

```ts
 *   bytesec's default of 50 applies. A role's `agent.maxSteps` is written there.
 *
 * Its hooks, measured with real `bytesec run` turns from 2026-12-03 to
 * 2026-12-08 (hook nudges spec §2):
 * - A package may hold `hooks.json` at its root, beside `apm.json`:
 *   `{"hooks": [{"event": "<event>", "matcher": "<regex>", "command": "<shell
 *   command>", "timeout": <ms>}]}`. Each entry needs `event` and `command`;
 *   `matcher` defaults to `.*`, and is matched against the tool's name for
 *   `PreToolUse` and the agent's name for `Stop`. A file of another shape is
 *   skipped with a warning on stderr. Seen firing: `UserPromptSubmit`,
 *   `PreToolUse`, `PostToolUse`, `Stop`.
 * - Only the hooks of the package the run's agent comes from run: with two
 *   packages linked in `~/.agents/packages`, each with its own `Stop` and
 *   `UserPromptSubmit` hooks, a run given one of them with `--local-apm-path`
 *   ran that package's hooks once each and the other's not at all; a run of
 *   bytesec's built-in agent, as a user's own sessions are, ran none.
 * - A hook command gets one JSON request on stdin, and runs in the run's
 *   environment: a variable set for the run reached it. It may print one JSON
 *   result on stdout. One that exits non-zero, crashes or prints nothing fails
 *   open: bytesec carries on as if it allowed.
 * - `Stop`'s request has exactly `event`, `session_id`, `cwd`, `message` (the
 *   final text), `stop_attempt`, `agent_name` and `agent_stats` (active
 *   subagents and background tasks; no step count). The result `{"continue":
 *   false, "inject_message": "<text>"}` gives the text to the model, and the
 *   same turn goes on, ending with one finish line. Three blocks in a row end
 *   the turn with `finish: "error"` and "stop hook blocked completion 3
 *   consecutive times" on stderr; a tool call between blocks resets
 *   `stop_attempt` to 1. `Stop` also fires for subagents, with their
 *   `agent_name`. It does not fire for a turn that ends at the step limit.
 * - A turn's continuation after an `inject_message` shares the turn's steps:
 *   with `steps: 3`, a turn that had used one tool call and was asked by the
 *   hook for two more ended `finish: "error"`, "exceeded max steps 3". A new
 *   turn starts a fresh budget.
 * - `PreToolUse` for `TodoWrite` carries `tool_name: "TodoWrite"` and
 *   `tool_input.todos`, a list of `{content, status, priority, id}`; statuses
 *   seen: `pending`, `in_progress`, `completed`. It runs before the tool, and
 *   printing nothing lets the tool run.
 * - The run's stream never carries the list: `tool_running` for `TodoWrite`
 *   has no input, and `tool_completed` says only "TODO list updated with N
 *   items". The list is in the final summary's `tool_calls`, too late for a
 *   live card.
 * - The run's `mt` shim (`$MT_HOME/bin/mt`, running `dist/mt.js` with the
 *   gateway's node) starts in about 0.1 s.
 *
 * So every package has `hooks.json` with two hooks (hook nudges spec §3.1):
 * `Stop`, for the role's own agent only, runs `mt kanban hook stop`, which asks
 * the dispatcher whether to remind the agent before its turn ends; and
 * `PreToolUse` for `TodoWrite` runs `mt kanban hook todo`, which hands the list
 * to the run's progress card. A board run's PATH finds the gateway's `mt`
 * first. A cron fire runs the same package, and there the relay finds no
 * board run and does nothing.
 */
```

In `src/render/bytesec.ts`, replace:

```ts
const PACKAGE_FLAGS = ['--local-apm-path', '--agent-pkg-dir', '--localApmPath', '--agentPkgDir'];
```

with:

```ts
const PACKAGE_FLAGS = ['--local-apm-path', '--agent-pkg-dir', '--localApmPath', '--agentPkgDir'];
/** What each rendered hook runs, and the time bytesec gives it, in ms: the relay waits less (hook nudges spec §3.1, §3.2). */
const STOP_HOOK = { command: 'mt kanban hook stop', timeout: 10_000 };
const TODO_HOOK = { command: 'mt kanban hook todo', timeout: 5_000 };
```

In `src/render/bytesec.ts`, replace:

```ts
    const files: PackageFile[] = [
      { path: 'apm.json', bytes: Buffer.from(`${JSON.stringify(apm, null, 2)}\n`) },
```

with:

```ts
    // The role's name is a bytesec agent name already, lower case letters, digits and `-`: the regex needs no escaping.
    const hooks = {
      hooks: [
        { event: 'Stop', matcher: `^${role.name}$`, ...STOP_HOOK },
        { event: 'PreToolUse', matcher: '^TodoWrite$', ...TODO_HOOK },
      ],
    };
    const files: PackageFile[] = [
      { path: 'apm.json', bytes: Buffer.from(`${JSON.stringify(apm, null, 2)}\n`) },
      { path: 'hooks.json', bytes: Buffer.from(`${JSON.stringify(hooks, null, 2)}\n`) },
```

- [ ] **Step 9.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/render-bytesec.test.ts tests/render-native.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: both files pass; the typecheck is clean; unit `Tests  3832 passed (3832)`, one new.

- [ ] **Step 9.5: Commit.**

```bash
git add src/render/bytesec.ts tests/render-bytesec.test.ts tests/render-native.test.ts
git commit -m "Render every role's bytesec package with hooks.json, its own stop and the todo list relayed by mt, and keep what was measured of bytesec's hooks beside the renderer"
```

### Task 10: The fake CLI agent runs a package's hooks, end to end

**Files:**

- Create: `tests/hook-nudge.e2e.ts`, `tests/hook-todos-gateway.e2e.ts`
- Modify: `tests/fakes/cli-agent.mjs`

§5, end to end. The fake CLI agent reads `hooks.json` from the package `--local-apm-path` (or `BYTESEC_LOCAL_APM_PATH`) names and runs its hooks as bytesec 0.7.4 does (§2): each matching entry's command through the shell, in the run's environment, one JSON request on stdin, at most its `timeout`; a hook that fails, times out or prints nothing allows. A new mode, `hooked`, writes its todo list twice through `TodoWrite`, the `PreToolUse` hook first, then stops without reporting, asking the `Stop` hook with `stop_attempt` 1; given a message, it reports in the same turn and stops again, the attempt 1 again after that tool call. `FAKE_CLI_HOOK_SOCKET` gives the hooks, and only them, another socket, so a test breaks the hooks' reach and nothing else; `FAKE_CLI_HOLD=1` makes the mode wait for `release-1` and `release-2` beside the log after each list, for a test that watches the card. The relay is the real `mt` (the gateway's shim on the run's PATH), the real socket and worker API.

`tests/hook-nudge.e2e.ts` runs a dispatcher, as `tests/kanban-worker.e2e.ts` does, with a render root, so the role is rendered as a package with its hooks. `tests/hook-todos-gateway.e2e.ts` runs `createGateway`, as `tests/progress-gateway.e2e.ts` does, with a role `worker` whose command is a script named `bytesec` that runs the fake, so the gateway renders it; it also checks the gateway's own wiring of the stop hook in `src/index.ts`: the run completes with one submission, and its first stop was answered with the in-turn reminder.

- [ ] **Step 10.1: Write the failing tests.**

Create `tests/hook-nudge.e2e.ts`:

```ts
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Channel } from '../src/channel/types.js';
import { SessionRegistry } from '../src/core/registry.js';
import { NamedWorkspaces } from '../src/core/workspace.js';
import { runsOf } from '../src/db/kanban-read.js';
import { createCliDriver } from '../src/driver/cli/driver.js';
import type { Driver } from '../src/driver/types.js';
import { Dispatcher } from '../src/kanban/dispatcher.js';
import { KanbanService } from '../src/kanban/service.js';
import { writeMtShim } from '../src/kanban/shim.js';
import { KanbanSink } from '../src/kanban/sink.js';
import { listenWorker, workerSocketPath, type WorkerServer } from '../src/kanban/socket.js';
import { WorkerApi } from '../src/kanban/worker.js';
import { clearSecrets } from '../src/secrets.js';
import { testDb, type TestDb } from './helpers/db.js';
import { role } from './helpers/dispatch.js';
import { ALICE, VIA } from './helpers/kanban.js';

/**
 * Same-turn nudges end to end (hook nudges spec §5): a rendered bytesec
 * package's hooks, run by the fake CLI agent as bytesec runs them, through the
 * real `mt` relay, socket, worker API and dispatcher.
 */

const AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));

interface Stack {
  t: TestDb;
  service: KanbanService;
  dispatcher: Dispatcher;
  server: WorkerServer;
  registry: SessionRegistry;
  dir: string;
  notes: string[];
  invocations(): Array<{ prompt: string; apm: string | null }>;
  /** Each Stop the agent asked, and the message its hook gave, or null. */
  stops(): Array<{ attempt: number; inject: string | null }>;
}

let stack: Stack | undefined;

beforeEach(() => clearSecrets());
afterEach(async () => {
  clearSecrets();
  if (stack === undefined) return;
  await stack.registry.closeAll();
  await stack.dispatcher.idle(5_000);
  await stack.server.close();
  stack.t.close();
  rmSync(stack.dir, { recursive: true, force: true });
  stack = undefined;
});

function lines<T>(path: string): T[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as T);
}

/** `hooksUnreachable`: the agent's hooks are given a socket nobody listens on, in the test's own directory, in place of the run's. */
async function build(opts: { hooksUnreachable?: boolean } = {}): Promise<Stack> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mt-hook-e2e-')));
  const home = join(dir, 'home');
  const workspace = join(dir, 'repo');
  const roleDir = join(dir, 'roles', 'implementer');
  mkdirSync(home);
  mkdirSync(workspace);
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, 'role.md'), 'You change code in this repository.\n');
  const log = join(dir, 'invocations.log');
  const t = testDb();
  // A bytesec role with a role.md: rendered as its own package, hooks and all.
  const roles = new Map([['implementer', role('implementer', { dir: roleDir, roleMdPath: join(roleDir, 'role.md') })]]);
  const service = new KanbanService({ db: t.db, roles, workspaces: new Set(['default']) });
  const drivers = new Map<string, Driver>([
    [
      'implementer',
      createCliDriver({
        command: process.execPath,
        args: [AGENT],
        env: { FAKE_CLI_MODE: 'hooked', FAKE_CLI_LOG: log, ...(opts.hooksUnreachable === true ? { FAKE_CLI_HOOK_SOCKET: join(dir, 'nowhere.sock') } : {}) },
      }),
    ],
  ]);
  let dispatcher: Dispatcher | undefined;
  const registry = new SessionRegistry({
    db: t.db,
    drivers,
    channels: new Map<string, Channel>([['kanban', new KanbanSink()]]),
    envFor: (sessionId) => dispatcher?.envFor(sessionId),
    argsFor: (sessionId) => dispatcher?.argsFor(sessionId),
    pinned: (sessionId) => dispatcher?.pinned(sessionId) ?? false,
    workspaces: new NamedWorkspaces(new Map([['default', workspace]])),
    appId: 'cli_app',
    maxLive: 4,
  });
  const socket = workerSocketPath(home);
  const notes: string[] = [];
  dispatcher = new Dispatcher({
    db: t.db,
    service,
    sessions: registry,
    roles,
    appId: 'cli_app',
    settings: { maxRunning: 2, defaultMaxRuntimeS: 600, strandedAfterS: 1800, sweepIntervalS: 60, nudgeLimit: 2 },
    note: (line) => notes.push(line),
    renderRoot: join(home, 'rendered'),
    worker: { socket, mtDir: writeMtShim(home), path: process.env['PATH'] },
  });
  const d = dispatcher;
  const api = new WorkerApi({ db: t.db, service, changed: () => d.pass(), stopHook: (r, a) => d.hookStop(r, a) });
  const server = await listenWorker(socket, (request, signal) => api.handle(request, { signal }));
  stack = {
    t,
    service,
    dispatcher,
    server,
    registry,
    dir,
    notes,
    invocations: () => lines(log),
    stops: () => lines(join(dir, 'stops.log')),
  };
  return stack;
}

function create(s: Stack): string {
  const r = s.service.create({ title: 'Write the parser', assignee: 'implementer', createdBy: ALICE, createdVia: VIA });
  if (!r.ok) throw new Error(r.message);
  return r.task.taskId;
}

describe('same-turn nudges, end to end', () => {
  it('reminds a run that ends without reporting in its turn: it reports, and completes in one turn, one reminder counted', async () => {
    const s = await build();
    const taskId = create(s);
    s.dispatcher.pass();
    await s.dispatcher.idle();

    const [run] = runsOf(s.t.db, taskId);
    expect(run).toMatchObject({ outcome: 'completed', summary: 'reported when reminded', submissions: 1 });
    const invocations = s.invocations();
    expect(invocations).toHaveLength(1);
    // The run's own package, with its hooks.
    const apm = invocations[0]?.apm ?? '';
    expect(JSON.parse(readFileSync(join(apm, 'hooks.json'), 'utf8'))).toMatchObject({
      hooks: [{ event: 'Stop', matcher: '^implementer$' }, { event: 'PreToolUse', matcher: '^TodoWrite$' }],
    });
    const [first, second] = s.stops();
    expect(first?.attempt).toBe(1);
    expect(first?.inject).toContain('You are about to end your turn without reporting, so your run is not over (reminder 1 of 2).');
    expect(second).toEqual({ attempt: 1, inject: null });
    expect(s.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; reminder 1 of 2 in the turn`);
    expect(s.notes.filter((n) => n.includes('nudge'))).toEqual([]);
    // Its todo list, as the second TodoWrite left it.
    expect(run?.todos).toEqual([
      { content: 'Read the task', status: 'completed' },
      { content: 'Report on it', status: 'in_progress' },
    ]);
  });

  it('with the hooks unable to reach the gateway, fails open, and the nudge turn comes as before', async () => {
    const s = await build({ hooksUnreachable: true });
    const taskId = create(s);
    s.dispatcher.pass();
    await s.dispatcher.idle();

    const [run] = runsOf(s.t.db, taskId);
    expect(run).toMatchObject({ outcome: 'completed', summary: 'reported when nudged', submissions: 2 });
    const invocations = s.invocations();
    expect(invocations).toHaveLength(2);
    expect(invocations[1]?.prompt).toContain('You ended your turn without reporting, so your run is not over (reminder 1 of 2).');
    expect(s.stops().map((x) => x.inject)).toEqual([null, null]);
    expect(s.notes).toContain(`kanban: run ${run?.runId} ended its turn without reporting; nudge 1 of 2`);
    expect(s.notes.some((n) => n.includes('in the turn'))).toBe(false);
    expect(run?.todos).toBeNull();
  });
});
```

Create `tests/hook-todos-gateway.e2e.ts`:

```ts
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LarkAdapter } from '../src/channel/lark/adapter.js';
import type { Channel } from '../src/channel/types.js';
import { loadConfig, type GatewayConfig } from '../src/config.js';
import { createGateway, type Gateway } from '../src/index.js';
import { clearSecrets } from '../src/secrets.js';
import { loadTeam } from '../src/team.js';
import { FakeChannel } from './helpers/channel.js';

/**
 * A live todo checklist through createGateway (hook nudges spec §5): a role
 * whose agent is bytesec, by its command's name, rendered with its hooks; the
 * fake CLI agent runs them as bytesec does, writes its list twice, and the
 * run's progress card in the task's thread shows each list, then the last one
 * on the final card.
 */

const AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));
const CHANNEL_METHODS = ['sendText', 'openCard', 'sendApprovalCard', 'updateApprovalCard', 'sendCard', 'updateCard', 'react', 'unreact', 'chatMembers'] as const;
const OWNER = { openId: 'ou_owner', unionId: 'on_owner', name: 'Alice' };

let root: string;
let config: GatewayConfig;
let lark: FakeChannel;
let handlers: { message: (msg: unknown) => Promise<void> } | undefined;
let gateway: Gateway | undefined;
let seq = 0;

beforeEach(() => {
  clearSecrets();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt-todos-gw-')));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(join(home, 'roles', 'worker'), { recursive: true });
  mkdirSync(bin);
  mkdirSync(join(root, 'repo'));
  // Named bytesec, so the gateway renders the role as a bytesec package; it runs the fake.
  const bytesec = join(bin, 'bytesec');
  writeFileSync(
    bytesec,
    `#!/bin/sh\nFAKE_CLI_MODE=hooked FAKE_CLI_HOLD=1 FAKE_CLI_LOG='${join(root, 'agent.log')}' exec '${process.execPath}' '${AGENT}' "$@"\n`,
  );
  chmodSync(bytesec, 0o755);
  writeFileSync(join(home, 'roles', 'worker', 'config.yaml'), `agent:\n  driver: structured-cli\n  command: ${bytesec}\n  unsupervised: true\n`);
  writeFileSync(join(home, 'roles', 'worker', 'role.md'), 'You work on the files in this repository.\n');
  const env = {
    MT_HOME: home,
    MT_DB: join(home, 'team.db'),
    MT_WORKSPACE: join(root, 'repo'),
    MT_OWNER_OPEN_ID: OWNER.openId,
    LARK_APP_ID: 'cli_app',
    LARK_APP_SECRET: 'app-secret',
    MT_AGENT_COMMAND: process.execPath,
    MT_AGENT_ARGS: AGENT,
    MT_AGENT_DRIVER: 'structured-cli',
    MT_AGENT_UNSUPERVISED: 'true',
  };
  const loaded = loadConfig(env, () => undefined);
  config = { ...loaded, kanban: { ...loaded.kanban, enabled: true, progress: { enabled: true, minSeconds: 0 } } };
  lark = new FakeChannel({ id: 'lark' });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.spyOn(LarkAdapter.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(LarkAdapter.prototype, 'disconnect').mockResolvedValue(undefined);
  vi.spyOn(LarkAdapter.prototype, 'botOpenId', 'get').mockReturnValue('ou_bot');
  vi.spyOn(LarkAdapter.prototype, 'raw', 'get').mockReturnValue({
    on: (h: typeof handlers) => {
      handlers = h;
      return () => {
        handlers = undefined;
      };
    },
  } as never);
  for (const method of CHANNEL_METHODS) {
    vi.spyOn(LarkAdapter.prototype as unknown as Channel, method).mockImplementation(((...args: unknown[]) =>
      (lark as unknown as Record<string, (...a: unknown[]) => unknown>)[method]?.apply(lark, args)) as never);
  }
});

afterEach(async () => {
  // Let a held agent finish, so the stop does not wait on it.
  writeFileSync(join(root, 'release-1'), '');
  writeFileSync(join(root, 'release-2'), '');
  await gateway?.stop();
  gateway = undefined;
  vi.restoreAllMocks();
  clearSecrets();
  rmSync(root, { recursive: true, force: true });
});

/** A message in the group, addressed to the bot, as the SDK hands it on. */
async function say(text: string): Promise<string> {
  if (handlers === undefined) throw new Error('the inbound side is not listening');
  const messageId = `om_todos_${++seq}`;
  await handlers.message({
    messageId,
    chatId: 'oc_team',
    chatType: 'group',
    threadId: undefined,
    senderId: OWNER.openId,
    senderName: OWNER.name,
    content: text,
    mentionedBot: true,
    mentionAll: false,
    resources: [],
    createTime: Date.now(),
    raw: {
      sender: { sender_type: 'user', sender_id: { union_id: OWNER.unionId } },
      message: { mentions: [{ key: '@_user_1', name: 'Bot', id: { open_id: 'ou_bot' } }] },
    },
  });
  return messageId;
}

/** Wait for `ok`, polling, for up to about 45 s: a loaded machine starts the fake agent slowly. */
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 1800; i += 1) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`gave up waiting for ${what}`);
}

const drawn = (): string[] => [...lark.boardCards.map((c) => c.view.markdown), ...lark.cardUpdates.map((u) => u.view.markdown)];

describe('a live todo checklist through createGateway', () => {
  it("shows each state of the run's list on its progress card, and the last on the final card", async () => {
    gateway = await createGateway(config, loadTeam(config, {}));
    await gateway.start();
    const command = await say('/kanban task new Find the files\nassignee: worker');

    await until('the card', () => lark.boardCards.length > 0);
    expect(lark.boardCards[0]?.target.threadId).toBe(`omt_${command}`);
    await until('the first list', () => drawn().some((m) => m.includes('▶ Read the task\n☐ Report on it')));

    writeFileSync(join(root, 'release-1'), '');
    await until('the second list', () => drawn().some((m) => m.includes('☑ Read the task\n▶ Report on it')));

    writeFileSync(join(root, 'release-2'), '');
    await until('the final card', () => drawn().some((m) => m.includes('✓ completed after')));
    const final = lark.cardUpdates.at(-1)?.view.markdown ?? '';
    expect(final).toContain('☑ Read the task\n▶ Report on it');
    expect(lark.boardCards).toHaveLength(1);
    // The gateway's own wiring of the stop hook: reminded in its turn, it reported in it.
    await until('the run closed', () => gateway?.db.prepare('SELECT 1 FROM kanban_runs WHERE ended_at IS NOT NULL').get() !== undefined);
    expect(gateway?.db.prepare('SELECT outcome, submissions FROM kanban_runs').all()).toEqual([{ outcome: 'completed', submissions: 1 }]);
    const [first] = readFileSync(join(root, 'stops.log'), 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as { inject: string | null });
    expect(first?.inject).toContain('You are about to end your turn without reporting');
  });
});
```

- [ ] **Step 10.2: Run them and see them fail.**

```bash
npx vitest run --project e2e tests/hook-nudge.e2e.ts tests/hook-todos-gateway.e2e.ts
```

Expected: `Tests  3 failed (3)`: the fake has no `hooked` mode, so its default mode answers and stops, and the run is nudged until it ends `protocol_violation` (`expected { runId: …, …(21) } to match object { outcome: 'completed', …(2) }`) in both of the first file's tests; the gateway's run ends before its card is sent, `gave up waiting for the card`, after about 45 s.

- [ ] **Step 10.3: Implement.**

In `tests/fakes/cli-agent.mjs`, replace:

```js
 *   staged      a board run that works a while: a tool running, then, once a file
 *               `release-1` is beside the log, the tool done and a line of text,
 *               then, once `release-2` is, `mt kanban complete`
```

with:

```js
 *   staged      a board run that works a while: a tool running, then, once a file
 *               `release-1` is beside the log, the tool done and a line of text,
 *               then, once `release-2` is, `mt kanban complete`
 *   hooked      a board run on a package with hooks, run as described below: it
 *               writes its todo list twice through TodoWrite, then says it will
 *               report and stops without reporting, asking its Stop hook with
 *               `stop_attempt` 1; given a message, it reports with
 *               `mt kanban complete` in the same turn and stops again, the
 *               attempt 1 again after that tool call. A turn whose prompt is a
 *               nudge reports at once. Each stop, its attempt and the message its
 *               hook gave or null, is appended to `stops.log` beside the log. With
 *               `FAKE_CLI_HOLD=1` it waits for a file `release-1` beside the log
 *               after the first list, and `release-2` after the second
```

In `tests/fakes/cli-agent.mjs`, replace:

```js
 * In the kanban modes it also writes the run's environment to `kanban-env.json`
 * beside the log, token included: a test that later reports as a run whose
 * process has gone needs it, and the token is a test's own.
```

with:

```js
 * In the kanban modes it also writes the run's environment to `kanban-env.json`
 * beside the log, token included: a test that later reports as a run whose
 * process has gone needs it, and the token is a test's own.
 *
 * A package's hooks are run as bytesec 0.7.4 runs them (src/render/bytesec.ts):
 * `hooks.json` in the package `--local-apm-path` names, or
 * `BYTESEC_LOCAL_APM_PATH`; a file of another shape is skipped with a warning
 * on stderr. For an event, each entry whose `matcher` (`.*` by default) matches
 * the tool's name, or for `Stop` the agent's, has its `command` run by the
 * shell, in the run's environment, with one JSON request on stdin, for at most
 * its `timeout` ms; its stdout is one JSON result, and a hook that exits
 * non-zero, times out or prints nothing allows. `FAKE_CLI_HOOK_SOCKET` gives
 * the hooks, and only them, that `MT_KANBAN_SOCKET`.
```

In `tests/fakes/cli-agent.mjs`, replace:

```js
switch (MODE) {
  case 'tool': {
```

with:

```js
/** The package's hooks, as bytesec reads them: its `hooks.json`, or none. */
function packageHooks() {
  const dir = flag('--local-apm-path') ?? process.env['BYTESEC_LOCAL_APM_PATH'];
  if (dir === undefined) return [];
  const path = join(dir, 'hooks.json');
  if (!existsSync(path)) return [];
  let file;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    file = undefined;
  }
  const valid =
    typeof file === 'object' &&
    file !== null &&
    Array.isArray(file.hooks) &&
    file.hooks.every((h) => typeof h === 'object' && h !== null && typeof h.event === 'string' && typeof h.command === 'string');
  if (!valid) {
    process.stderr.write(`warning: skipping ${path}: not {"hooks": [{"event", "command", ...}]}\n`);
    return [];
  }
  return file.hooks;
}

const HOOKS = packageHooks();

/** Each hook for `event` whose matcher matches `name`, run in order: the results it printed, parsed. */
function runHooks(event, name, request) {
  const results = [];
  const socket = process.env['FAKE_CLI_HOOK_SOCKET'];
  const env = socket === undefined ? process.env : { ...process.env, MT_KANBAN_SOCKET: socket };
  for (const hook of HOOKS) {
    if (hook.event !== event || !new RegExp(hook.matcher ?? '.*').test(name)) continue;
    const r = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify(request), encoding: 'utf8', env, timeout: hook.timeout ?? 60_000 });
    // Failing open: a hook that failed, timed out or printed nothing allows.
    if (r.status !== 0 || typeof r.stdout !== 'string' || r.stdout.trim() === '') continue;
    try {
      results.push(JSON.parse(r.stdout));
    } catch {
      // Not one JSON result: allows, as bytesec takes it.
    }
  }
  return results;
}

const AGENT_NAME = flag('--agent') ?? 'bytesec-agent';

/** bytesec's Stop, before the turn ends: the message a hook gave to go on with, or undefined; logged to `stops.log`. */
function stopping(message, attempt) {
  const request = {
    event: 'Stop',
    session_id: SESSION,
    cwd: process.cwd(),
    message,
    stop_attempt: attempt,
    agent_name: AGENT_NAME,
    agent_stats: { active_subagents: 0, background_tasks: 0 },
  };
  const block = runHooks('Stop', AGENT_NAME, request).find(
    (r) => typeof r === 'object' && r !== null && r.continue === false && typeof r.inject_message === 'string',
  );
  const inject = block?.inject_message;
  if (LOG !== undefined) appendFileSync(join(dirname(LOG), 'stops.log'), `${JSON.stringify({ attempt, inject: inject ?? null })}\n`);
  return inject;
}

/** bytesec's TodoWrite: its PreToolUse hooks, then the tool, as the stream shows it, with no input. */
function todoWrite(n, todos) {
  runHooks('PreToolUse', 'TodoWrite', {
    event: 'PreToolUse',
    session_id: SESSION,
    cwd: process.cwd(),
    agent_name: AGENT_NAME,
    tool_name: 'TodoWrite',
    tool_input: { todos },
  });
  const write = (type, extra) => writeSync(1, `${JSON.stringify({ type, session_id: SESSION, message_id: 'msg_1', agent_path: '/root', ...extra })}\n`);
  write('tool_running', { part_id: `prt_todo_${n}`, tool: 'TodoWrite', status: 'running' });
  write('tool_completed', { part_id: `prt_todo_${n}`, tool: 'TodoWrite', status: 'completed', output: `TODO list updated with ${todos.length} items` });
}

switch (MODE) {
  case 'tool': {
```

In `tests/fakes/cli-agent.mjs`, replace:

```js
  default: {
    delta('hello ');
```

with:

```js
  case 'hooked': {
    const hold = (name) => {
      if (process.env['FAKE_CLI_HOLD'] !== '1') return;
      const at = join(dirname(LOG ?? '.'), name);
      const until = Date.now() + 60_000;
      while (!existsSync(at) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    };
    if (prompt.includes('You ended your turn without reporting')) {
      // A nudge turn: report at once.
      const done = mt('complete', { summary: 'reported when nudged' });
      delta(`complete: ${done.answer}`);
      stopping('Reported.', 1);
      summary('completed', 'reported');
      break;
    }
    todoWrite(1, [
      { content: 'Read the task', status: 'in_progress', priority: 'high', id: '1' },
      { content: 'Report on it', status: 'pending', priority: 'medium', id: '2' },
    ]);
    hold('release-1');
    todoWrite(2, [
      { content: 'Read the task', status: 'completed', priority: 'high', id: '1' },
      { content: 'Report on it', status: 'in_progress', priority: 'medium', id: '2' },
    ]);
    hold('release-2');
    delta('Next I will report.');
    const inject = stopping('Next I will report.', 1);
    if (inject !== undefined) {
      // The same turn goes on with the message: it reports, a tool call, so the next stop is attempt 1 again.
      const done = mt('complete', { summary: 'reported when reminded' });
      delta(` complete: ${done.answer}`);
      stopping('Reported.', 1);
    }
    summary('completed', 'done');
    break;
  }

  default: {
    delta('hello ');
```

- [ ] **Step 10.4: Run them and see them pass, then everything.**

```bash
npx vitest run --project e2e tests/hook-nudge.e2e.ts tests/hook-todos-gateway.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit
npx vitest run --project e2e
```

Expected: `Tests  3 passed (3)`; the typecheck is clean; unit `Tests  3832 passed (3832)`, as after Task 9; e2e `Tests  234 passed (234)`, three new.

- [ ] **Step 10.5: Commit.**

```bash
git add tests/fakes/cli-agent.mjs tests/hook-nudge.e2e.ts tests/hook-todos-gateway.e2e.ts
git commit -m "Run a rendered package's hooks in the fake CLI agent as bytesec does, and test the in-turn reminder, a hook that cannot reach the gateway, and the checklist on a run's card end to end"
```

- [ ] **Step 10.6: Check the gateway's wiring is what the gateway test rests on.** With the line `stopHook: (r, a) => dispatcher?.hookStop(r, a),` removed from `src/index.ts`, `npx vitest run --project e2e tests/hook-todos-gateway.e2e.ts` fails: with no answer to its stop the agent is nudged in a new turn, `expected [ { outcome: 'completed', …(1) } ] to deeply equal [ { outcome: 'completed', …(1) } ]`, its `submissions` 2 where 1 is expected. Undo it with `git checkout src/index.ts`.

### Task 11: The documents

**Files:**

- Create: `tests/docs-hooks.test.ts`
- Modify: `docs/configuration.md`, `docs/kanban-guide.md`, `docs/architecture.md`

§6. `kanban.nudge_limit`'s row says it counts in-turn reminders too. The guide gains a short section on reminders, `### When a run stops without reporting`, at the end of section 1, where it first says how a run reports (the guide has no section of its own on reporting; this is the nearest reading of "after the section on how a run reports"), and its Progress cards section the checklist and its exposure. The architecture's failure table's nudge row and its list of specs. `src/db/WRITERS.md` (Task 2) and `src/render/bytesec.ts`'s header (Task 9) are done. The new test reads the three documents as `tests/docs-wake.test.ts` reads the guide: by section, and with no long dash.

- [ ] **Step 11.1: Write the failing test.**

Create `tests/docs-hooks.test.ts`:

```ts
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
```

- [ ] **Step 11.2: Run it and see it fail.**

```bash
npx vitest run tests/docs-hooks.test.ts
```

Expected: `Tests  3 failed (3)`: `docs/kanban-guide.md has no ### When a run stops without reporting`, `expected '### Progress cards…' to contain '> ☑ Read the failing test…'`, and `expected '| `kanban.nudge_limit` | `2` | 0 to 10…' to contain 'in the turn'`.

- [ ] **Step 11.3: Write the documents.**

In `docs/configuration.md`, replace:

```md
| `kanban.nudge_limit` | `2` | 0 to 10 | file only | Reminders to a run whose turn ended with no report, before it ends as a protocol violation; 0 sends none. |
```

with:

```md
| `kanban.nudge_limit` | `2` | 0 to 10 | file only | Reminders to a run that stops with no report, before it ends as a protocol violation; 0 sends none. They count those given in the turn, before it ends, to a run of a role rendered as a bytesec agent, and those sent as a new turn. |
```

In `docs/kanban-guide.md`, replace:

```md
A task may be created with no `assignee:` line. It waits until an operator gives it to someone
with `/kanban task assign` (section 9).
```

with:

```md
A task may be created with no `assignee:` line. It waits until an operator gives it to someone
with `/kanban task assign` (section 9).

### When a run stops without reporting

An agent's run reports through `mt kanban`: done, sent for review, or blocked. A run that stops
without reporting is reminded to. On a role rendered as a bytesec agent (a role with a `role.md`
or skills, whose command is `bytesec`), the reminder comes before its turn ends, and the agent goes
on in the same turn. A reminder it cannot take there, because it stops again at once or is close
to its step limit, comes as a new turn in the same session, as it does for every other role. A
comment a person wrote on the task meanwhile is passed on first, in place of a reminder.

Reminders of both kinds count against `kanban.nudge_limit`, 2 by default: a run that stops again
after the last one ends as a protocol violation, and its task is retried or gives up as for any
failure (section 9).
```

In `docs/kanban-guide.md`, replace:

```md
A run that ends sooner than `min_seconds` gets no card, a person's task none, and a task followed
at a group's chat scope none, its notices going to the group as before.

Everyone in the thread sees the card: every tool's title, which can hold a command line or a
path, and what the agent is saying before it reports. The gateway masks the secrets it knows,
```

with:

```md
A run that ends sooner than `min_seconds` gets no card, a person's task none, and a task followed
at a group's chat scope none, its notices going to the group as before.

A run of a role rendered as a bytesec agent also shows its agent's todo list under the tool line,
redrawn as the agent changes it:

> ☑ Read the failing test
> ▶ Fix the parser
> ☐ Run the full suite

At most eight lines: past eight items, seven of them and "+N more", every item in progress among
the seven. Cancelled items are left out. The final card keeps the last list.

Everyone in the thread sees the card: every tool's title, which can hold a command line or a
path, its todo list, and what the agent is saying before it reports. The gateway masks the secrets it knows,
```

In `docs/architecture.md`, replace:

```md
| Progress cards (`docs/specs/2026-11-24-progress-cards-design.md`) | |
```

with:

```md
| Progress cards (`docs/specs/2026-11-24-progress-cards-design.md`) | |
| Same-turn nudges and live todo checklists (`docs/specs/2026-12-08-hook-nudges-and-todos-design.md`) | |
```

In `docs/architecture.md`, replace:

```md
| Kanban run's turn completes without a report | turn terminal `completed`, no report on the run | nudge in the same session, at most twice; then `protocol_violation` |
```

with:

```md
| Kanban run's turn completes without a report | a rendered bytesec role's stop hook, before the turn ends; else turn terminal `completed`, no report on the run | a reminder in the turn through the stop hook, else a nudge turn in the same session, at most twice together (`nudge_limit`); then `protocol_violation` |
```

- [ ] **Step 11.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/docs-hooks.test.ts tests/docs-configuration.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: both files pass; the typecheck is clean; unit `Tests  3835 passed (3835)`, three new.

- [ ] **Step 11.5: Commit.**

```bash
git add docs/configuration.md docs/kanban-guide.md docs/architecture.md tests/docs-hooks.test.ts
git commit -m "Document the reminders a run that stops without reporting gets, in its turn and after it, and the checklist on its progress card"
```

### Task 12: The full checks, the real bytesec check, and the final review

**Files:** none changed.

- [ ] **Step 12.1: Run every check.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
npx tsc --noEmit -p .
npx vitest run --project unit
npx vitest run --project e2e
git status --short
```

Expected: the typecheck is clean; unit `Tests  3835 passed (3835)`, 54 more than the baseline; e2e `Tests  234 passed (234)`, three more; `git status` shows only `?? node_modules`. Check the branch's text too: `git diff 890e694 | grep '^+' | grep -c "$(printf '\342\200\224')"` (the long dash) and `git diff 890e694 | grep '^+' | grep -ic 'p''gw'` both print `0`.

- [ ] **Step 12.2: The real bytesec board run (for the controller, by hand; not in a throwaway copy, and not by an agent working this plan).**

The spec asks (§5) for one real bytesec 0.7.4 board run with the rendered hooks before merging. It runs the real `bytesec`, which links the run's package into `~/.agents/packages`, so it is done by the person or controller who may touch that, with a scratch home, never `~/.manus-team`, and never the live gateway:

1. In the worktree, on the finished branch: `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH && npm run build && bytesec --version` (expect 0.7.4).
2. Copy `tests/hook-nudge.e2e.ts` to a scratch file in the worktree that is not committed, `tests/zz-real-bytesec.e2e.ts`. In it, give the test `{ timeout: 600_000 }` (a real model's turn takes minutes), as `it(name, { timeout: 600_000 }, async () => …)`, and the `afterEach` the same, as `afterEach(async () => …, 600_000)`. Make the driver the real one: `createCliDriver({ command: 'bytesec', args: ['run'] })` (add the model flag the user's bytesec needs, such as `-m <model>`), with no `FAKE_CLI_*` environment, and the role's `role.md` say: "First write a todo list of three items with TodoWrite, then mark each completed as you go. When you have finished, end your turn with a one-line summary, without reporting yet. Report through `mt kanban` only once you are reminded to, then stop." (An earlier wording, "do not run any command to report", made the real agent refuse to report even when it was reminded, so the run never completed in its turn.) Replace the test's assertions by printing `runsOf(...)[0]`, `s.notes` and the run's session events (`readEvents(s.t.db, run.sessionId, 0, lastSeq(s.t.db, run.sessionId))`).
3. Run it alone: `npx vitest run --project e2e tests/zz-real-bytesec.e2e.ts`. Confirm:
   - the run's outcome is `completed` with `submissions: 1`: the agent was reminded in its turn and reported in it;
   - `s.notes` has `kanban: run r_… was about to end its turn without reporting; reminder 1 of 2 in the turn`, and no `nudge 1 of 2`;
   - the session has one turn, ending with one finish line, not `finish: "error"`;
   - `run.todos` is the agent's last list, its items' statuses among `pending`, `in_progress`, `completed`, `cancelled`.
4. For the checklist on a card and the gateway's wiring: likewise copy `tests/hook-todos-gateway.e2e.ts` to `tests/zz-real-bytesec-gateway.e2e.ts`, with `{ timeout: 600_000 }` on the test and on `afterEach`, and its `until` raised to wait up to 10 minutes (`i < 24_000` at 25 ms). Write the real bytesec's absolute path into its `bin/bytesec` script, resolved once when the script is written: `const real = execFileSync('/bin/sh', ['-c', 'command -v bytesec'], { encoding: 'utf8' }).trim();` and the script `exec '${real}' "$@"` (with the model flag), with no `FAKE_CLI_*` variables, since the gateway gives a run a PATH of its own. Give `roles/worker/role.md` the same instruction as in item 2 (the one that lets the agent report once reminded), drop the `release-*` writes and the waits on the two lists, and print `drawn()` once the final card is seen. In place of the `stops.log` assertion, which only the fake writes, read the run from `gateway.db`. Confirm:
   - a card shows the list with ☑, ▶ and ☐ while the run works, and the final card keeps the last list;
   - through the gateway's own wiring, the run ended `completed` with `submissions: 1`, and the gateway's log (the test's stderr) has the note `… reminder 1 of 2 in the turn`.
5. Clean up:
   - delete both scratch test files (`git status --short` shows only `?? node_modules`);
   - check that no `bytesec run` from a scratch home is left: `pgrep -fl 'bytesec run'` (or `ps -ax -o pid,command | grep '[b]ytesec run'`), and for each one whose command line names a directory under the system's temporary directory (`--dir`, or `--local-apm-path` under a scratch home's `rendered`), stop it with `kill <pid>`, then `kill -9 <pid>` if it is still there 5 s later. Leave every other bytesec process alone: it is someone's own session;
   - remove the links the runs left in `~/.agents/packages` that point into the scratch homes under the system's temporary directory (`ls -l ~/.agents/packages` shows each link's target), leaving every other link as it is.

Should a step not hold, the hooks' measured facts (§2, now in `src/render/bytesec.ts`) are what to check against the bytesec build first.

- [ ] **Step 12.3: What the final review looks at.**

- **The stop decision** (`src/kanban/dispatcher.ts`): every rule of §3.4 rule 1 in `hookStop`, in particular that `#submit` awaits the actor so `inTurn` spans the whole turn, the per-stop guard's `{turnSeq, toolCalls, answers}` reset by a new `turn_submitted`, and the step count (`toolCalls + answers + 1 > maxSteps - 10`); that `#followUp` and `hookStop` share `nudges` and `seenComment`, so `nudge_limit` counts both; and that the 'decided' path, `#turnEnded` and `#close` are untouched.
- **The relay's silence** (`src/cli/kanban.ts`, `src/cli/mt.ts`): `mt kanban hook` is checked before anything else in `kanban()`; the environment and terminal checks come before stdin is read; nothing but the one result is ever printed, and 0 is always returned; the waits (5 s, 2 s) sit inside bytesec's timeouts (10 s, 5 s).
- **What an agent sees** (`src/kanban/worker.ts`): `AGENT_COMMANDS` in every usage, in the unknown command's message and in both command-line checks, and `WORKER_COMMANDS` only in `isCommand` and the schemas; `UNCHANGING` covers the two commands; the `int` and `todos` checks, the missing-field check, and the sizes in bytes.
- **The record** (`schema/016_run_todos.sql`, `src/db/kanban-read.ts`, `src/db/kanban.ts`): every run read takes `runCols(db)` (a read added later must too); `decodeTodos` never throws; `recordTodos` is the column's only writer and writes no event; `WRITERS.md` says so.
- **Masking**: the service's order (`withholdSecretPrefix(redactKnownSecrets(stripControl(…)))`, then collapse, cut, trim) before storing, and the card's tool-title treatment again as it draws; forwarded comments and reminders are the texts a nudge turn sends.
- **The card** (`src/kanban/chat-render.ts`, `src/kanban/progress.ts`): the placement on both branches, the 8-line rule and the choice of the 7, a card with no list byte for byte as before, and `Live.todos` taken in `#landed` and in `#update`'s early return only.
- **The package** (`src/render/bytesec.ts`): `hooks.json`'s exact content and order, the `^<role>$` matcher, and that every role's package hash changes once, so a running gateway renders new packages and sweeps the old as it does after any change.
- **The tests**: the mutation checks of Steps 4.6, 6.6, 8.6 and 10.6 still fail as stated; the end-to-end tests' waits leave room for a slow machine (the relay is run through the shim, under tsx in a checkout).
- **The docs**: no long dash, no plan letter, and the guide's new section placed as Task 11 says.
