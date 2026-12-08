# Same-turn nudges and live todo checklists for bytesec board runs

## 1. Goal

Two things a board run on a rendered bytesec role should get, both through bytesec's package hooks:

1. **Same-turn nudges.** When the agent is about to end its turn without reporting through
   `mt kanban`, it is reminded before the turn ends, and goes on in the same turn, rather than
   being reminded in a new turn afterwards.
2. **A live todo checklist.** The agent's `TodoWrite` list appears on the run's progress card as it
   changes.

Chat sessions, roles that are not rendered (`native: false`, the role `default`), and agents other
than bytesec are unchanged.

## 2. What bytesec 0.7.4 does (measured)

Measured with real runs; the commands and output are in the investigation notes.

- A package may hold `hooks.json` at its root, beside `apm.json`:
  `{"hooks": [{"event": "<event>", "matcher": "<regex>", "command": "<shell command>", "timeout": <ms>}]}`.
  `matcher` defaults to `.*`; for `PreToolUse` it matches the tool name, for `Stop` the agent name.
- A hook command gets a JSON request on stdin and runs in the run's environment (`MT_KANBAN_RUN`
  reached it). It may print a JSON result on stdout.
- `Stop`: the request carries `event`, `session_id`, `cwd`, `message` (the final text),
  `stop_attempt`, `agent_name` and `agent_stats`. A result `{"continue": false, "inject_message":
  "<text>"}` gives the text to the model and the same turn goes on, ending with one finish line.
  Three blocks in a row end the turn with `finish: "error"` ("stop hook blocked completion 3
  consecutive times"); a tool call in between resets `stop_attempt` to 1.
- `Stop` also fires for subagents, with their `agent_name`.
- `PreToolUse` for `TodoWrite`: the request carries `tool_name: "TodoWrite"` and
  `tool_input.todos`, a list of `{content, status, priority, id}`, with status one of `pending`,
  `in_progress`, `completed` (and `cancelled`). It runs before the tool. Printing nothing lets the
  tool run.
- A hook that fails (non-zero exit, a crash, no output) fails open: bytesec carries on as if it
  allowed.
- The run's stream never carries the todo list: `tool_running` has no input, and
  `tool_completed` says only "TODO list updated with N items". The list is in the final summary's
  `tool_calls`, too late for a live card.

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

`<role>` is the role's name, which is already a bytesec agent name (lower case letters, digits and
`-`), so it needs no escaping in the regex. The file is part of the package's content hash, so
every role's package changes once. Cron fires and board runs use the same packages; in a cron fire
the hooks find no board run (3.2) and do nothing.

`mt` resolves because a board run's PATH starts with the gateway's `mt` shim directory
(`#workerEnv`), and hooks run in the run's environment.

### 3.2 `mt kanban hook <stop|todo>`

A relay, in `src/cli/kanban.ts`, reached before the "not in a board run" refusal in `src/cli/mt.ts`
so it can be silent outside one:

1. Read stdin, at most 1 MiB, as JSON. Anything else: print nothing, exit 0.
2. With no `MT_KANBAN_RUN`, `MT_KANBAN_TOKEN` or `MT_KANBAN_SOCKET` in the environment: print
   nothing, exit 0. This is the cron fire and the operator's shell.
3. Send one worker request, `hook-stop` or `hook-todo` (3.3), with the run and token as every
   worker command does, and wait at most 5 s (`stop`) or 2 s (`todo`) for the answer.
4. `stop`: if the answer carries a message, print `{"continue": false, "inject_message": "<the
   message>"}`. Otherwise print nothing. `todo`: print nothing.
5. Every failure (connection refused, timeout, a refusal, a bad answer): print nothing, exit 0.

It never exits non-zero and never prints anything else, so bytesec always sees either nothing or
one valid result.

### 3.3 The worker commands

Two commands are added to `WORKER_COMMANDS` in `src/kanban/worker.ts`, checked and scoped like the
others: the token must be the run's, and a command acts only on that run.

**`hook-stop`**, input `{stop_attempt: number}`. Answer `{message?: string}`. The dispatcher
decides (3.4). This command does not write to the board itself.

**`hook-todo`**, input `{todos: [{content: string, status: string}]}`, other item fields ignored.
The list is cut to its first 20 items, each `content` to 200 characters on one line, masked, and
stored as the run's latest list (3.5). A status other than `pending`, `in_progress`, `completed`
or `cancelled` is stored as `pending`. A list that is not a list of objects with a string
`content` is refused, which the relay ignores. Answer `{}`.

### 3.4 The stop decision

A new dispatcher method answers `hook-stop` for an open run, using the same rules as today's
follow-up (`#followUp`), with one budget:

1. Let it stop (no message) when any of these holds: the dispatcher has stopped; the run is
   released, cancelling, or no longer open; the run has an outcome (it reported, or a sweep
   decided it); `stop_attempt` is 3 or more.
2. Else, people's fresh steering comments since the run's last prompt (as `#followUp` reads
   them): answer with `composeForwarded`'s text and mark them seen, as a forwarded turn does. This
   does not use a reminder.
3. Else, if `open.nudges < nudge_limit`: add one to `open.nudges`, note it as today's nudge does,
   and answer with `composeNudge`'s text for that number.
4. Else let it stop.

The counters are the same fields the nudge-turn path uses, so the two paths share them exactly. A
turn that ends without a report afterwards, because the hook failed, timed out or was let through
at attempt 3, goes through today's end-of-turn path unchanged, with whatever is left of the
budget, and ends `protocol_violation` once it is used up.

The `stop_attempt` rule keeps the gateway clear of bytesec's three-block limit without a counter
of its own: within one turn, consecutive blocks with no tool call between them are attempts 1, 2
and 3.

### 3.5 Storing the checklist

Migration `016` adds a nullable text column `todos` to `kanban_runs`: the latest list as JSON, an
array of `{content, status}`. `hook-todo` overwrites it. A run with none has `NULL`. Older rows
have `NULL`, which shows no checklist. Only the latest list is kept.

### 3.6 The progress card

`ProgressFacts` gains the run's list, read with the run each round, and `renderProgressCard`
(`src/kanban/chat-render.ts`) draws it below the run's existing lines:

```
☑ Read the failing test
▶ Fix the parser
☐ Run the full suite
```

- `completed` ☑, `in_progress` ▶, `pending` ☐; `cancelled` items are left out.
- In the list's own order. At most 8 lines: if there are more, the `in_progress` items come
  first, then the rest in order, then `+N more`.
- Each item is one line, cut to fit the card's line width with `…`.
- A changed list counts as a changed view, so the card is redrawn within the existing pacing
  (`PROGRESS_PACE_MS`) and round limits; an unchanged list causes no redraw.
- The final card keeps the last list.
- A run with no list draws exactly as today.

### 3.7 What does not change

- Chat sessions, roles that are not rendered, agents other than bytesec, and bytesec builds that
  ignore `hooks.json`: as today.
- The nudge-turn path, its texts, `nudge_limit` and its default of 2.
- A session started before the deploy picks the hooks up with the next rendered package.

## 4. Failures and safety

- **The hook cannot break a run.** The relay prints nothing and exits 0 on every failure, and its
  waits (5 s, 2 s) are inside bytesec's hook timeouts (10 s, 5 s). bytesec itself fails open.
- **No extra reminders.** In-turn and new-turn reminders come from one counter.
- **No loops.** Attempt 3 is always let through; a decided, released or cancelling run is always
  let through.
- **Scope.** Both commands act only on the token's own run. An agent that runs
  `mt kanban hook stop` by hand asks the same question as the hook and may use up a reminder; it
  gains nothing a run cannot already do to itself.
- **Masking.** Forwarded comments and nudges are the texts a nudge turn sends. Todo items are
  masked before they are stored.

## 5. Testing

Unit:
- The renderer writes `hooks.json` with both entries, the role's matcher and the commands and
  timeouts above; rendering stays deterministic.
- The relay, with bytesec's request shapes: silent with no board environment, a dead socket, a
  refusal, a timeout or bad stdin; prints exactly the `continue: false` result for a message; prints
  nothing for `todo`; never exits non-zero.
- The stop decision: let through when reported, decided, released, cancelling, stopped, or at
  attempt 3; fresh comments forwarded without using a reminder and not forwarded again; reminders
  counted against `nudge_limit`; the budget shared with the nudge-turn path (with a limit of 2,
  one in-turn reminder, then one nudge turn, then `protocol_violation`).
- `hook-todo`: stored, cut to 20 items of 200 characters, masked; unknown status stored as
  pending; a malformed list refused; another run's token refused.
- The card: marks, order, the 8-line limit with `+N more`, the cut; a changed list redraws within
  the pacing, an unchanged one does not; the final card keeps the list; no list, no change.
- Migration 016 applies to a database at 015 and leaves rows with `NULL`.

End to end, with the fake CLI agent extended to run a package's `hooks.json` as bytesec does
(`Stop` before it ends its turn, `PreToolUse` before a `TodoWrite`):
- a run that ends without reporting is reminded in the same turn, reports, and completes in one
  turn, with one reminder counted;
- with the socket broken, today's nudge turn comes instead;
- a run that updates its list twice shows both states on its progress card.

The key tests (the shared budget, attempt 3, failing open, the checklist redraw) are checked to
fail without their code. Before merging, one real bytesec board run with the rendered hooks
confirms the nudge and the checklist on bytesec 0.7.4.
