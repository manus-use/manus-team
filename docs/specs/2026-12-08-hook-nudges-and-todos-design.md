# Same-turn nudges and live todo checklists for bytesec board runs

## 1. Goal

Two things a board run on a rendered bytesec role gets, both through bytesec's package hooks:

1. **Same-turn nudges.** When the agent is about to end its turn without reporting through
   `mt kanban`, it is reminded before the turn ends, and goes on in the same turn, rather than
   being reminded in a new turn afterwards.
2. **A live todo checklist.** The agent's `TodoWrite` list appears on the run's progress card as it
   changes.

Chat sessions, roles that are not rendered (`native: false`, the role `default`), and agents other
than bytesec are unchanged.

## 2. What bytesec 0.7.4 does (measured)

Measured with real `bytesec run` turns on 2026-12-03 to 2026-12-08. The same facts go in the
header comment of `src/render/bytesec.ts`, where the renderer's other measured facts are.

**Hooks file.** A package may hold `hooks.json` at its root, beside `apm.json`:
`{"hooks": [{"event": "<event>", "matcher": "<regex>", "command": "<shell command>", "timeout":
<ms>}]}`. Each entry needs `event` and `command`; `matcher` defaults to `.*` and matches the tool
name for `PreToolUse` and the agent name for `Stop`. A file of another shape is skipped with a
warning on stderr. Events seen firing: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`.

**Which hooks run.** Only the hooks of the package the run's agent comes from: with two packages
linked in `~/.agents/packages`, each with its own `Stop` and `UserPromptSubmit` hooks, a run
given one of them with `--local-apm-path` ran that package's hooks once each and the other's not
at all; a run of bytesec's built-in agent, as a user's own sessions are, ran none.

**A hook command** gets one JSON request on stdin and runs in the run's environment (a variable
set for the run reached it). It may print one JSON result on stdout. A hook that exits non-zero,
crashes or prints nothing fails open: bytesec carries on as if it allowed.

**`Stop`.** The request's keys are exactly `event`, `session_id`, `cwd`, `message` (the final
text), `stop_attempt`, `agent_name` and `agent_stats` (active subagents and background tasks; no
step count). The result `{"continue": false, "inject_message": "<text>"}` gives the text to the
model and the same turn goes on, ending with one finish line. Three blocks in a row end the turn
with `finish: "error"` and stderr "stop hook blocked completion 3 consecutive times"; a tool call
between blocks resets `stop_attempt` to 1. `Stop` also fires for subagents, with their
`agent_name`. It does **not** fire for a turn that ends at the step limit.

**Steps.** A turn's continuation after an `inject_message` shares the turn's step budget
(`steps:` in the agent file, default 50): with `steps: 3`, a turn that had used one tool call and
was asked by the hook for two more ended `finish: "error"`, "exceeded max steps 3". A new turn
starts a fresh budget.

**`PreToolUse` for `TodoWrite`.** The request carries `tool_name: "TodoWrite"` and
`tool_input.todos`, a list of `{content, status, priority, id}`; statuses seen: `pending`,
`in_progress`, `completed`, `cancelled` (a real run on 2026-12-08). It runs before the tool; printing nothing lets the tool run.

**The run's stream never carries the list.** `tool_running` for `TodoWrite` has no input, and
`tool_completed` says only "TODO list updated with N items". The list is in the final summary's
`tool_calls`, which is too late for a live card.

**`mt` start-up.** The run's `mt` shim (`$MT_HOME/bin/mt`, running `dist/mt.js` with the gateway's
node) starts in about 0.1 s.

## 3. Design

### 3.1 The rendered package

The bytesec renderer (`src/render/bytesec.ts`) adds `hooks.json` to every role package:

```json
{
  "hooks": [
    { "event": "Stop", "matcher": "^<role>$", "command": "mt kanban hook stop", "timeout": 10000 },
    { "event": "PreToolUse", "matcher": "^TodoWrite$", "command": "mt kanban hook todo", "timeout": 5000 }
  ]
}
```

`<role>` is the role's name, already a bytesec agent name (lower case letters, digits and `-`), so
it needs no escaping in the regex. The file is part of the package's content hash, so every role's
package changes once. Cron fires and board runs use the same packages; in a cron fire the hooks
find no board run (3.2) and do nothing.

`mt` resolves because a board run's PATH starts with the gateway's `mt` shim directory
(`#workerEnv` in the dispatcher), and hooks run in the run's environment.

### 3.2 `mt kanban hook <stop|todo>`

A relay in `src/cli/kanban.ts`. In `src/cli/mt.ts`, `mt kanban hook` is the first thing the
`kanban` command checks, before the operator groups, the board-run routing and the "not in a board
run" refusal, so it can be silent in every case. It is not listed in `mt kanban`'s usage or in the
worker commands an agent is told about.

1. With any of `MT_KANBAN_RUN`, `MT_KANBAN_TOKEN` or `MT_KANBAN_SOCKET` unset or empty (as
   `kanbanCommand` checks `!run || !token || !socket`), or with stdin a terminal: print nothing, exit 0. This is the cron fire (which has a socket but no run
   or token) and the operator's shell. Checked before stdin is read, so a terminal never waits.
2. Read stdin, at most 1 MiB, as JSON. Anything else: print nothing, exit 0.
3. Build the request from bytesec's (3.3): for `stop`, `{stop_attempt}`; for `todo`, `{todos}`: items that
   are not objects with a string `content` are dropped first, a `status` that is missing or not a
   string is sent as `""` (stored as `pending`), then the list is cut to its first 20 items, each
   reduced to `{content, status}`, `content` cut to 2000 code points and `status` to 64. Send it with `ask(socket, line, timeoutMs)` from `src/cli/kanban.ts`, as
   every worker command is sent, with the run and token, waiting at most 5 s (`stop`) or 2 s
   (`todo`) in all: a deadline for the whole answer, not only for a silence, so a gateway that
   trickles bytes never keeps the hook longer.
4. `stop`: only when the answer has `ok: true` and a non-empty string `inject`, print
   `{"continue": false, "inject_message": <inject>}`. Otherwise print nothing. `todo`: print
   nothing.
5. Every failure, an unknown `hook <x>` and a usage error included: print nothing, exit 0.

It never exits non-zero and never prints anything but that one result, so bytesec sees either
nothing or one valid result. A write to a stdout bytesec has already closed (EPIPE) is ignored on
this path, so it does not crash the relay into a non-zero exit. With start-up at about 0.1 s, the waits stay inside bytesec's hook
timeouts (10 s and 5 s).

### 3.3 The worker commands

`hook-stop` and `hook-todo` are added to `WORKER_COMMANDS` in `src/kanban/worker.ts`, checked and
scoped like the others: the token must be the run's, and a command acts only on that run. Both are
added to the commands after which `#handle` does not call `#changed()` (today `show`, `wake-show`,
`wake-unblock`), so neither starts a dispatcher pass.

They are not shown to agents. A new `AGENT_COMMANDS`, `WORKER_COMMANDS` without the two, is what
these use: the usage text in `src/cli/mt.ts` and `src/cli/kanban.ts`, the worker's
`unknown_command` message, `kanbanCommand`'s check of the command name, and the check in
`src/cli/mt.ts` that answers `not_in_a_run` outside a board run. So `mt kanban hook-stop` typed by
hand is an unknown command inside a run and out of one, and only the `mt kanban hook <x>` relay
reaches the two. The worker's own `isCommand` keeps `WORKER_COMMANDS`, so the relay's requests
are accepted.

Input checks: two field kinds are added to `badInput`, and its check for a missing or `null`
field, which today refuses only a required `text` field, covers both. `int` is required and a safe
whole number, 0 or more. `todos` is required: a list of at most 20 objects, each exactly
`{content: string, status: string}`, `content` at most 8000 bytes and `status` at most
`WORKER_LIMITS.name` bytes, sizes in bytes as for every other field. Unknown fields are refused, as
for every command; the relay sends only the fields above, already cut, so a long item is never
refused. Twenty items at those sizes stay under the socket's 256 KiB request limit.

**`hook-stop`**, input `{stop_attempt: int}`, answer `{ok: true, inject?: string}`. The answer comes from a
new `WorkerApiDeps` entry, `stopHook?: (run: RunRow, attempt: number) => string | undefined`, wired
in `src/index.ts` to the dispatcher (`(r, a) => dispatcher?.hookStop(r, a)`; the dispatcher is
built before the worker API there). Absent, the answer has no `inject`. `hook-stop` writes nothing to
the board.

**`hook-todo`**, input `{todos: [{content, status}]}`, answer `{ok: true}`. It calls a new
`KanbanService.recordTodos(runId, todos)`, which for each item computes
`withholdSecretPrefix(redactKnownSecrets(stripControl(content)))`, the order tool titles use
(`src/kanban/chat-render.ts`), collapses each run of whitespace (newlines included) to one space,
trims it, then cuts it to 200 code points and trims its end again (so leading spaces take none of
the 200, and an item cut at a space never ends in one), and stores the list as the run's latest (3.5). A status other than
`pending`, `in_progress`, `completed` or `cancelled` is stored as `pending`. It writes no
`kanban_events` row, like the card cursors.

### 3.4 The stop decision

`Dispatcher.hookStop(run, attempt)` finds the run's open entry (`#open.get(run.sessionId)`, with
the run id checked to match) and answers with the same rules as today's follow-up (`#followUp`),
with one budget. It answers synchronously: every read is SQLite, and the open entry's fields are
touched only on the gateway's one thread, so a hook answer and the end-of-turn path cannot
interleave inside a decision.

1. **Let it stop** (no message) when any of these holds:
   - the dispatcher has stopped, or there is no open entry for this run;
   - the run is released or cancelling;
   - no turn of the run is in flight: the open entry gets `inTurn: false` where `#drive` builds
     it, and `#submit` becomes `open.inTurn = true; try { return await actor.submit(...) } finally
     { open.inTurn = false }` (the promise settles with the turn's terminal; today `#submit` returns
     it without awaiting). So the flag is set for the whole of each turn, the first prompt's and
     each nudge or forwarded turn's, and clear between them;
   - the run has an outcome (it reported, or a sweep decided it);
   - a report on the run's task is still running its checks: a new synchronous
     `KanbanService.reporting(taskId): boolean` says so (today `#reporting` is private; `settled`
     waits on it). The end-of-turn path then waits for the report as it does today;
   - this stop has had its answer: the open entry keeps `{turnSeq, toolCalls, answers}` from its
     last in-turn answer (the turn's `turn_submitted` seq, its tool-call count then, and the
     in-turn answers given in that turn so far, starting again from 0 when the turn's seq
     differs), and a second ask with the same `turnSeq` and `toolCalls` gets nothing. bytesec runs only the run's own package's hook, once per stop (section 2), so this
     is a guard, not a path;
   - `attempt` is 2 or more: at most one in-turn forward or reminder per stop. An agent that stops
     again at once, with no tool call between, is let through, and its next reminder comes as a
     nudge turn, with fresh context and steps. A tool call resets bytesec's count, so an agent
     that does work after a reminder may be reminded in the turn again. This also keeps the
     gateway clear of bytesec's three-block limit;
   - the turn is near its step limit: its steps so far are more than the role's step limit minus
     10. Its steps are counted as its tool calls, plus the in-turn answers it has already had
     (`answers` above), plus 1 for this stop (a stop with no tool call is a step too). Its tool calls are the
     session's `tool_call` events since the session's last `turn_submitted`
     (`lastEventOfType(db, sessionId, 'turn_submitted')` for its seq, then
     `readEventsOfTypes(db, sessionId, ['tool_call'], seq, lastSeq(db, sessionId))`, which uses
     the index), counted as events, not distinct ids: counting too many only holds back a
     reminder. A tool event reaches the session log through the driver and the session actor,
     separately from the hook's request, so the latest may not be written yet when the hook
     asks. That is accepted: a stop comes after a whole model reply, so the lag is small; a guard
     that sees an unchanged pair after real work only sends the reminder to a nudge turn
     instead, and a count a little low is within the margin of 10. The
     limit is the `agent.maxSteps` of the role the run's package was rendered from, kept on the
     run's open entry when it is claimed, else `BYTESEC_DEFAULT_STEPS` (50). With a limit of 10
     or less there are never in-turn reminders. The turn then ends, and today's nudge turn, with a
     fresh budget, comes instead.
2. **Else forward fresh comments.** People's fresh steering comments since the run's last prompt,
   read as `#followUp` reads them: answer with `composeForwarded`'s text and mark them seen
   (`open.seenComment`), as a forwarded turn does. This uses no reminder. Note:
   `kanban: run <id> was about to end its turn without reporting; forwarding <k> comment(s) in the turn`.
3. **Else remind.** If `open.nudges < nudge_limit`: add one to `open.nudges`, and answer with the
   in-turn reminder (below). Note:
   `kanban: run <id> was about to end its turn without reporting; reminder <n> of <limit> in the turn`.
4. **Else let it stop.**

The counters are the ones the nudge-turn path uses, so the two share them exactly. With the
default `nudge_limit` of 2, a run that never reports is typically reminded once in its turn, then
once in a nudge turn, and then ends `protocol_violation`. A turn that
ends without a report anyway (the hook failed or timed out, or a rule in 1 let it stop) goes
through today's end-of-turn path unchanged, with whatever is left of the budget, and ends
`protocol_violation` once it is used up.

A reminder counted but never delivered (the answer came after the relay or bytesec gave up) is
accepted: the in-turn flag and the 5 s wait keep it rare, and the run is at worst ended one
reminder early.

**The in-turn reminder text.** `composeNudge` gains an in-turn form. Its first line reads "You
are about to end your turn without reporting, so your run is not over (reminder n of limit)."
in place of "You ended your turn without reporting, ...", and its last-reminder line reads "a run
that ends its turn without reporting is a protocol violation" in place of "ends its turn again";
the rest is the same. The nudge turn's text does not change.

**What is recorded.** An in-turn forward or reminder writes no `submitted` event and no counted
submission (those key a new turn, and none is made). The injected text is in no session event, so
neither the session log nor the progress card shows it; the gateway's log has the note above.

### 3.5 Storing the checklist

Migration `schema/016_run_todos.sql` adds a nullable text column `todos` to `kanban_runs`, the
latest list as JSON, an array of `{content, status}`, and ends with
`UPDATE schema_version SET version = 16;` as 015 does. The writer is a new function in `src/db/kanban.ts`, called only by
`KanbanService.recordTodos`; `src/db/WRITERS.md`'s `kanban_runs` row says so. `RunRow`
(`src/kanban/types.ts`) gains `todos: readonly {content: string; status: TodoStatus}[] | null`,
with `TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'` in the same file, and
`RUN_COLS`, `RunRaw` and `decodeRun` in `src/db/kanban-read.ts`, shared by every run read, read it;
`decodeRun` takes JSON it cannot parse as `null`, never throws.

`mt` reads the gateway's database without migrating it, so, as the routing and wake columns are,
the column is read only on a database at version 16 or later: a new `hasTodos(db)`
(`user_version >= 16`, beside `hasRouting` and `hasWakeColumns`), and the run columns built per
call, as `instanceCols` is (`RUN_COLS` becomes a function of the connection, used by every run
read), with `NULL AS todos` before 16. Older rows have `NULL`, which shows no
checklist. Only the latest list is kept.

### 3.6 The progress card

`renderProgressCard` (`src/kanban/chat-render.ts`) reads the list from the run already in
`ProgressFacts` (`f.run.todos`) and draws it on both its branches: on the live card after the
tool line (or `_Working…_` / `_Starting…_`) and before the tail text; on the ended card after the
tool line if there is one, else last:

```
☑ Read the failing test
▶ Fix the parser
☐ Run the full suite
```

- `completed` ☑, `in_progress` ▶, `pending` ☐. `cancelled` items are not shown and not counted.
- At most 8 lines. With more than 8 items, 7 are shown and the 8th line is `+N more`, N being the
  items not shown. The 7 are chosen as every `in_progress` item first, then the others in list
  order, until there are 7; they are drawn in the list's own order.
- Each item's text gets the tool titles' treatment: control characters stripped, masked,
  `withholdSecretPrefix`, cut with `headChars` to `PROGRESS_TITLE_CHARS` (80), and escaped.
- The ended card keeps the last list. A run with no list, or an empty one, draws exactly as today.

**Redraws.** The stored list (its JSON) is added to what `#unchanged` in `src/kanban/progress.ts`
compares, and to the `Live` record. `Live` takes it in `#landed`, and also where `#update` returns
early because the drawn card would not change (a list change hidden by the cut, by `+N more` or
by a `cancelled` item), so an unseen change is not re-rendered every round. A changed list is
redrawn under the existing pacing (`PROGRESS_PACE_MS`) and round limits, whatever the session
log did; an unchanged list causes no redraw.

**Subagents.** The `PreToolUse` hook matches by tool name only, and bytesec's request is not known
to say which agent called the tool, so a subagent's `TodoWrite` may replace the run's list on the
card. That is accepted: it is still the run's work.

### 3.7 What does not change

- Chat sessions, roles that are not rendered, agents other than bytesec, and bytesec builds that
  ignore `hooks.json`: as today.
- The nudge-turn path, its texts, `nudge_limit` and its default of 2; `nudge_limit` now also
  counts in-turn reminders.
- A session started before the deploy picks the hooks up with the next rendered package.

## 4. Failures and safety

- **The hook cannot break a run.** The relay prints nothing and exits 0 on every failure; its
  waits are inside bytesec's hook timeouts; bytesec itself fails open.
- **No extra reminders.** In-turn and new-turn reminders come from one counter.
- **Comments forwarded in the turn** are marked as given when the gateway answers. If that answer
  never reaches bytesec (the relay or bytesec gave up), the agent does not get them in a later
  prompt either. That is accepted as rare, as a reminder counted but never delivered is (3.4), and
  the comment stays on the task, where `mt kanban show` shows it.
- **No loops, no lost runs.** A second stop in a row (attempt 2) is always let through, as are a decided, released or
  cancelling run, a run with a report still checking, and a turn near its step limit, so the hook
  never turns a recoverable missing report into a failed turn.
- **Scope.** Both commands act only on the token's own run. An agent that runs
  `mt kanban hook stop` by hand asks the same question as the hook and may use up a reminder; it
  gains nothing a run cannot already do to itself.
- **Masking.** Forwarded comments and reminders are the texts a nudge turn sends. Todo items are
  masked before they are stored, and again as they are drawn.

## 5. Testing

Unit:
- The renderer writes `hooks.json` with both entries, the role's matcher and the commands and
  timeouts above; rendering stays deterministic.
- The relay, with the request shapes in section 2: silent with no board environment, stdin a
  terminal (without reading it), a dead socket, a refusal (`ok: false` with a `message`), a
  timeout, bad stdin, an unknown `hook <x>`; prints exactly the
  `continue: false` result for a message; prints nothing for `todo`; never exits non-zero; sends
  only the listed fields, cut to 20 items.
- The stop decision: let through for each case in 3.4 rule 1 (reported, decided, released,
  cancelling, stopped, no open entry, no turn in flight, a report checking, attempt 2, near the
  step limit, a role with `maxSteps` 10 or less); fresh comments forwarded without using a
  reminder and not forwarded again; reminders counted against `nudge_limit`; the budget shared
  with the nudge-turn path (with a limit of 2, a run that ignores the reminder in its turn and
  stops again: one in-turn reminder, the stop at attempt 2 let through, one nudge turn, then
  `protocol_violation`); a second ask for the same stop answers nothing; the step count includes
  earlier in-turn answers and this stop; the in-turn text, both lines; the notes.
- `hook-todo`: stored, masked, whitespace collapsed, cut to 200 code points; an unknown status
  stored as `pending`; a malformed list or an extra field refused; another run's token refused; no
  `#changed()` call; `mt kanban hook-stop` and `hook-todo` typed directly are unknown commands, and
  neither appears in any usage text.
- The card: the marks, the 8-line rule with `+N more`, the choice and order of the 7, the cut and
  masking; the list on the live and the ended card; a changed list redraws within the pacing, an
  unchanged one does not, including a change the drawn card hides; no list draws as today.
- Migration 016 applies to a database at 015 and leaves rows with `NULL`; a database still at 015
  reads its runs, with `todos` `null`.

End to end, with the fake CLI agent (`tests/fakes/cli-agent.mjs`) extended to run a package's
`hooks.json` as bytesec does (`Stop` before it ends its turn, with `stop_attempt`; `PreToolUse`
before a `TodoWrite`):
- a run that ends without reporting is reminded in the same turn, reports, and completes in one
  turn, with one reminder counted;
- with the socket broken, today's nudge turn comes instead;
- a run that updates its list twice shows both states on its progress card.

The key tests (the shared budget, attempt 2, the step margin, a report still checking, failing
open, the checklist redraw) are checked to fail without their code. Before merging, one real
bytesec board run with the rendered hooks confirms the in-turn reminder and the checklist on
bytesec 0.7.4.

## 6. Docs

- `docs/configuration.md`: the `kanban.nudge_limit` row says it counts in-turn reminders too.
- `docs/kanban-guide.md`: a new short section on reminders, after the section on how a run
  reports, saying what a run that stops without reporting gets (an in-turn reminder on a rendered
  bytesec role, then nudge turns, up to `kanban.nudge_limit`, then a protocol violation); and the
  Progress cards section, the checklist.
- `docs/architecture.md`: the failure table's nudge row, and the spec list.
- `src/db/WRITERS.md`: the `kanban_runs` row (3.5).
- `src/render/bytesec.ts`: the measured facts of section 2 in its header comment.
