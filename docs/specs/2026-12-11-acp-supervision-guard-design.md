# Checking an ACP agent's supervision at session start

## 1. Goal

An `acp` role counts as supervised: the gateway refuses `agent.unsupervised` on the `acp` driver
(`requireSupervisionMatch`, `src/config.ts`), on the reasoning that an ACP agent asks before it
acts. But an ACP agent can be told not to ask, by its arguments or by its own configuration, and
the gateway never sees it. On a measured machine, TRAE CLI's global `~/.trae/traecli.toml` sets
`approval_policy = "never"`, so the gateway's `default` chat agent there runs with no approval
cards and no sandbox while the gateway takes it as supervised. And since cron accepts only
unsupervised roles, no `acp` role can have a cron job.

This makes the posture a role declares be the one its agent is in: checked at every start of an
agent's session, from what the agent itself reports, and watched while the session lives, with
`agent.unsupervised: true` allowed on `acp` for an agent that really does not ask. Cron then
accepts such a role.

## 2. What an ACP agent reports

Measured against TRAE CLI 0.221.0 over ACP, with no prompt sent:

- `session/new` returns `modes.currentModeId`, the session's mode. TRAE CLI reports
  `bypass_permissions` when its approvals are off, whatever turned them off: `-y`, or
  `approval_policy = "never"` in its global configuration. With `-c approval_policy="on-request"
  -c default_permissions=":workspace"` over that global setting it reports `default`, and a write
  outside the workspace was not made.
- `session/resume` and `session/load` return no mode, and send no mode notification.
- A session made by `session/new` and closed by `session/close` with no turn is not kept: it is
  not in `session/list` afterwards. So a probe session leaves nothing behind. It is not quick:
  `session/new` and `session/close` together took about 4 s, since TRAE CLI sets a session up in
  full (its own configured MCP servers and session-start hooks included). A resume in the same
  process after such a probe works, the conversation kept.
- A change of mode is announced: after `session/set_mode` to `plan`, then `default`, TRAE CLI sent a
  `config_option_update` whose option of category `mode` (id `mode`) carried the new value (not a
  `current_mode_update`).
  Whether it announces a switch it makes on its own, and whether a session switched to bypass keeps
  that mode when resumed in a process whose new sessions are `default`, were not measured.
- `session/set_mode` to `default`, in a session whose global configuration says `never`, is
  accepted and changes nothing: a write was still made without a request. So the gateway can read
  the posture, not set it.
- The posture comes from the agent process's configuration, read again at each spawn: a session
  checked once can resume later in a process configured otherwise.
- Claude's ACP adapter names its no-approval mode `bypassPermissions` (from its documentation; not
  measured here). Other agents' mode ids are not known here.

## 3. The check

### 3.1 The posture

The ACP driver (`src/driver/acp/driver.ts`) is given the role's declaration as a new
`AcpDriverConfig.unsupervised`, from the role's agent config by `buildDriver`
(`src/driver/build.ts`), the `default` role's included. Wherever a mode is read (a response to
`session/new`, `session/resume` or `session/load`, or an update), it is the `currentValue` of a
`select` config option whose category is `mode`, or whose id is `mode`, if there is one, else
`modes.currentModeId`; an option of category `mode` wins over one only named `mode`; boolean options
are ignored, and an update with no such option leaves the tracked mode as it was. A reported mode is:

- **bypass** if it is one of `BYPASS_MODES` (`bypass_permissions`, `bypassPermissions`);
- **supervised** if it is any other string;
- **unknown** if there is none.

Treating an unlisted mode as supervised is a deliberate trade-off: the list holds only ids known to
mean no approvals, and an agent with another no-approval mode is not caught. To make that visible,
the reported mode is written in the session's start note (`runtime fresh (acp, mode "<id>")`): it
crosses the driver seam as a new `StartResult.agentMode?: string` (`src/driver/types.ts`), which the
session actor puts in that note.

The rule:

| `agent.unsupervised` | reported | result |
|---|---|---|
| false (the default) | supervised or unknown | the session starts, as today |
| false | bypass | refused |
| true | bypass | the session starts |
| true | supervised | refused |
| true | unknown | refused |

### 3.2 When it is checked

In `establish`, on every start of an agent's runtime:

- **A new session:** right after `session/new` returns and `this.#sessionId` is set, before
  `#maybeReplay` and before any prompt, the replayed ones included. The fresh session a refused
  resume or load falls back to is a new session and is checked the same way.
- **A resumed or loaded session:** before `session/resume` or `session/load`, the driver makes a
  probe in the same process, `session/new` with the session's `cwd` and `mcpServers: []` and no
  other field, reads its mode, and closes it with `session/close`. The rule is applied to the
  probe's mode; the resume or load is sent only if it passes. A mode in the resume or load
  response, if an agent gives one, is checked too. A probe that is refused, or whose process dies,
  fails the start, and so does a probe whose own `session/close` is answered with an error or not
answered within 10 s, since it must not stay open beside the resumed session; it never falls through to a resume or a fresh
session. Updates for the probe's
  session are dropped by the existing session-id filter. The probe is made only when the agent
  advertises `sessionCapabilities.close`, so that it is not left open beside the resumed session;
  without it, a supervised role's session resumes unchecked, with that said in the start's
  `detail`, and an unsupervised role's start is refused (§3.3), since it cannot be confirmed. The
  probe costs a session's set-up, about 4 s for TRAE CLI, at each cold start of a resumed session.
  Board runs and cron fires start new sessions and pay nothing extra, except a rework seeded with
  its earlier run's provider session, which resumes and so pays it. An unsupervised role whose agent
  lacks `close` therefore has its reworks refused, and its chat sessions refused at their first
  cold start until `/new`. A session-start hook of the
  agent's own runs once more per probe.
- **While the session lives:** the driver tracks the session's mode from `current_mode_update`
  updates and from `config_option_update` updates carrying a mode option, at all times, inside a
  turn or not: in `#onUpdate`, after the session-id filter and before the check for an open turn.
  `#sessionId` is unset while a probe or a `session/load` runs, so their updates, a load's history
  included, stay dropped. (ACP sends a load's history before its response; a history update arriving
  after it would be taken as live, which ordering rules out.) If a session of a supervised role enters a bypass mode:
  - the driver records the mismatch on the runtime: its `closedReason` (§3.5) becomes `posture` and
    its `#closed` becomes true, before anything else, so that `closed` reads true at once and no
    later prompt reaches the agent;
  - if a turn is open, it pushes the §3.3 mid-session error and `turn-ended` `failed` to it, ends
    that turn's queue and clears it;
  - it then kills the agent's process at once with SIGKILL, through a new immediate option of the
    spawned agent's `kill()` (`src/driver/acp/spawn.ts`, which today sends SIGTERM and SIGKILL only
    after a grace), without the courtesy `session/close`, which an agent acting without approvals
    need not answer promptly; a later `close()` of such a runtime sends no `session/close` and only
    awaits the kill;
  - a `prompt()` on a runtime closed for its posture sends nothing, and yields the §3.3 mid-session
    error and `turn-ended` `failed`, so a turn that reaches it in the instant after the switch ends
    with the posture message, not `ambiguous`, and is torn down by `#finishTurn`'s check;
  - it calls the start's `onClosed` callback (§3.5), so the session actor tears the runtime down
    promptly rather than at its next message;
  - during replay inside `establish`, `#maybeReplay` checks the recorded mismatch after each
    replayed prompt and throws the mid-session message, and `establish` checks it again before it
    returns, so a start never returns a runtime closed for its posture.

  The runtime then reports itself closed (§3.5), and the next message starts a new, checked one.
  Because a session switched to bypass might keep that mode if resumed, and a resume reports no
  mode, the next start after a mid-session refusal makes a new session rather than resuming that
  one (§3.5). This covers an agent that announces the switch; one that does not is caught at its
  next start. (A session of an unsupervised role that leaves bypass is left running: its agent
  will ask, and a request is handled as §5 says.)

### 3.3 A refusal

A refusal is an error thrown from `establish`, so `startAcpSession`'s catch does what it does for
any failed start: it closes the runtime (`session/close` for the refused session, the process
killed) and throws `ACP session failed to start: <message>`, with the agent's stderr tail. That
tail is now masked with `redactKnownSecrets` on every failed start. The mode id is the agent's
text: it is written JSON-quoted and cut to 80 characters. The messages begin with a fixed phrase,
`approval posture mismatch:`, which §5 classifies:

- supervised, reported bypass: `approval posture mismatch: the agent runs without approvals (mode
  "<id>"); set agent.unsupervised: true to accept that, or turn its approvals on in the agent's own
  configuration`;
- unsupervised, reported supervised: `approval posture mismatch: agent.unsupervised is set, but the
  agent asks for approvals (mode "<id>"); give the agent its no-approval setting (one of <the
  BYPASS_MODES ids>), or remove agent.unsupervised`;
- unsupervised, unknown: `approval posture mismatch: agent.unsupervised is set, but the agent
  reports no mode, so the gateway cannot confirm it runs without approvals; remove
  agent.unsupervised`;
- unsupervised, no probe possible: `approval posture mismatch: agent.unsupervised is set, but the
  agent cannot be checked before a resume (it does not offer session/close); remove
  agent.unsupervised`;
- supervised, switched mid-session: `approval posture mismatch: the session left approvals
  (mode "<id>") while it ran, so what the agent did after the switch was not approved; the
  agent was stopped`.

The mode id is also masked with `redactKnownSecrets` before it is quoted.

### 3.4 No replay without approvals

Replay re-sends earlier prompts as live ones (`#maybeReplay`), and today refuses what they ask
permission for. An agent that does not ask would instead carry out their effects again. So when
the role is unsupervised the driver never replays, on any path (a refused resume, an agent with
neither resume nor load, or a session whose provider id was never stored because its first start
failed): a new session starts `fresh`, with the reason in the start's `detail` (`no replay for an
agent that does not ask for approvals`).

And for every role, a turn whose prompt never reached the agent is left out of the replay the
session actor builds (`#replayInputs`): once a refused role is put right, its refused messages are
not sent as live prompts. Today such a turn cannot be told from a delivered one in the log, so
`#runTurn` passes `#finishTurn` whether the prompt was sent, and a turn ended without its prompt
sent (a failed start, a session held, or a turn superseded before delivery, which writes its own
`turn_ended` and carries the marker there) is written with
`turn_ended.payload.delivered: false`. `#replayInputs` skips those turns. A log written before this
has no marker and replays as it does today.

### 3.5 A runtime that has closed

Today a session actor keeps its runtime until the session is quarantined or closed. An ACP agent
whose process dies between turns has its next prompt end `ambiguous`, which quarantines the
session; and a runtime the driver closes for its posture would be reused in the same way.

- `AgentRuntime` (`src/driver/types.ts`) gains `readonly closed: boolean` and
  `readonly closedReason?: 'posture'`. Each runtime defines `closed`:
  - the ACP runtime: closed once `close()` has begun or its process has exited
    (`#closed || #exit !== undefined`);
  - the CLI runtime, whose process lives for one turn: closed only once `close()` has been called
    (`#closed`), so the end of a turn's process does not close it and its history is kept;
  - `FakeRuntime` (`tests/helpers/driver.ts`): a settable field, with a way for a test to close it
    from outside.
- The session actor checks it in two places, never inside `#ensureRuntime` (whose caller has already
  made the turn at the current generation, which a teardown there would supersede):
  - at the top of `#runTurn`, before the session is read and the turn made: a closed runtime is
    torn down (`#teardownRuntime`, the generation bumped, the session `cold`), so the turn is made
    at the new generation and starts a new runtime;
  - at the end of `#finishTurn`, after its `idle` write: a runtime that closed during the turn is
    torn down the same way and the session left `cold`.
- `#teardownRuntime` itself, so that every caller gets it (the two checks above, quarantine, and
  `close()` by way of a release, `/new`, an archive or shutdown), reads the runtime's `closedReason`
  before closing it. For `posture` it clears the session's provider session id, through a new
  writer, `clearProviderSessionId`, in `src/db/sessions.ts`, so the next start makes a new, checked
  session (a supervised role's history then replayed under the rules above); and it writes a note
  and a `session_state_changed` event naming the reason.
- So that a switch between turns, which reaches no turn, is recorded at once and not only at the
  actor's next message or release, `StartOptions` gains an optional `onClosed(reason)` callback,
  which the ACP driver calls when it closes a runtime for its posture. The actor answers it at once
  by clearing the session's provider session id (`clearProviderSessionId`, synchronous), and then
  queues a task on its mailbox that tears the runtime down only if `this.#runtime?.closed` is still
  true when it runs (so that it never tears down a newer, healthy runtime a turn queued before it
  has started), and sets the session `cold` unless it is quarantined, archived or terminated. A
  rejected queueing (the actor closed, the mailbox full) is caught: the next `#runTurn` check or
  the release tears the runtime down instead. The `session_state_changed` event of a posture
  teardown carries `cold` and the reason. A gateway that crashes before the clear loses it, and
  the next start, which then resumes the provider session, is checked by its probe only.
- `presence` and `/status` treat a closed runtime as not live.

The narrow window in which an ACP connection has closed but its process's exit has not yet been
seen still ends a turn `ambiguous`, as today.

## 4. Configuration

`requireSupervisionMatch` no longer refuses `agent.unsupervised: true` on the `acp` driver: whether
it is right is known only at session start. It still requires it on `structured-cli`, whose driver
is unchanged and gets no check; its message no longer says the acp driver "asks", but that it can
show approval cards. The same holds for the `agent:` block (`MT_AGENT_UNSUPERVISED` included) and
for a role's `config.yaml`. The startup line for every unsupervised role ("the agent acts without
approval cards") now appears for an unsupervised `acp` role too.

## 5. What it changes elsewhere

- **A refused chat turn** fails as any failed start does: the turn's card shows the error, the
  session goes cold, and each new message starts the agent and is checked again.
- **A refused board run** ends `failed`; `classifyFailure` (`src/kanban/classify.ts`) gains the
  phrase `approval posture mismatch` among `TERMINAL_PROVIDER`'s patterns, so the run is
  `terminal_provider`: the task blocks at once, as `capability`, its reason the message, and is not
  retried into `gave_up`. Once the configuration is put right and the gateway restarted, a person
  unblocks it as any blocked task is unblocked.
- **A refused cron fire** is reported as a failed fire, with the message. Like any job, one that
  fails three fires in a row is paused, with its reason.
- **Cron.** `CronService.unavailable` is unchanged: it accepts an unsupervised role, which an
  `acp` role can now be. A rendered traex role's fire is rendered as its board runs are.
- **Board runs.** A supervised `acp` role's runs work as today, approval cards to the task's chat;
  an unsupervised one's runs with no cards, and its role is assignable as an unsupervised bytesec
  role's is.
- **A request that comes anyway.** An unsupervised agent may still send a permission request. It is
  handled as now: in chat, a card; on a board run, a card forwarded to the task's chat, or, with
  none, answered cancelled; in a cron fire, answered cancelled. Nothing is approved without a
  person.
- **Agents other than TRAE CLI** that report no mode are unknown: supervised, they start as today;
  unsupervised, they are refused.
- **`mt role check` and `/role list`** show the role as unsupervised; `mt role check` says, for an
  `acp` role, that its agent's posture is checked at each start of its session.

## 6. Upgrading

A gateway whose `acp` agent bypasses approvals while its role is supervised has its next start of
that agent refused, resumed sessions included, with the message of §3.3. On the measured machine
that is the `default` chat agent: either set `agent.unsupervised: true` on the `agent:` block, as it
runs today, or remove `approval_policy = "never"` from `~/.trae/traecli.toml`. The release note
says so.

## 7. Testing

- **The driver,** against the fake agent. The fake gains a reported mode in its own variable,
  `FAKE_AGENT_REPORTED_MODE` (none, `default`, `bypass_permissions`), given as a config option and
  as `modes`, so it combines with its other modes; a distinct id for each `session/new`, and the
  session id in its `session/close` log line; whether it advertises `close`; and a knob that sends
  an unprompted mode update, during a turn or between turns. Tests:
  - each row of §3.1's table, and the messages;
  - on a refusal, the fake's log shows `session/close` and no `session/prompt`, replay given;
  - the fresh session after a refused resume checked;
  - a resume and a load preceded by a probe (`session/new`, `session/close`), refused when the
    probe's mode does not match, and a mode in their response checked;
  - an unsupervised role's fresh session not replayed, with its `detail`;
  - a probe failing the start; no probe without `close`, a supervised role resuming with the
    `detail`, an unsupervised one refused;
  - a mode update to bypass in a supervised session, mid-turn and between turns, ending the turn
    with the mid-session message and closing the runtime;
  - the mode in the start note, through `StartResult.agentMode`;
  - no replay for an unsupervised role on each path.
- **The session actor:** the `onClosed` task tearing down only a runtime still closed, leaving a
  newer one alone, setting `cold`, and a rejected queueing caught; a prompt reaching a runtime
  closed for its posture ending `failed` with the message, not `ambiguous`; `FakeRuntime` able to
  fire `onClosed` as well as set `closed`. A runtime closed between turns, then a new message: the message is
  delivered to a new runtime (not superseded); one closed during a turn is torn down at its end; a
  posture close clears the provider id whichever path tears it down (the next message, `onClosed`,
  a release), so the next start is a new session; a turn with
  `delivered: false` is left out of a later replay, and an old log's turns without the marker are
  replayed; the CLI runtime is not torn down after a turn.
- **The driver, mid-session:** a mode switch to bypass during replay fails the start with the
  mid-session message; `closed` reads true at once and the process is killed with no
  `session/close`, and a later `close()` sends none; `onClosed` is called; a probe whose close is
  refused fails the start; updates during a probe or a load leave the tracked mode unchanged.
- **Configuration:** `agent.unsupervised: true` accepted on `acp` in a role and in the `agent:`
  block, with the existing tests that expect a refusal flipped; still required on
  `structured-cli`.
- **The board:** a refused run classified `terminal_provider`, its task blocked, not retried.
- **Cron:** `/cron add` accepts an unsupervised `acp` role.
- **Before merging, a real check** on a machine whose TRAE CLI is globally `never`: a supervised
  traex role's new session and its resumed session refused with the message; the same role with
  `agent.unsupervised: true` starts, and a resumed session passes its probe and keeps its
  conversation; and one rendered traex board run, refused while supervised and run while
  unsupervised. No prompt is needed for the refusals. Where it can be done without bypassing,
  whether TRAE CLI announces a mode switch it makes on its own is looked at too.

## 8. Docs

`docs/configuration.md` (`agent.unsupervised`, the Roles section and the traex text: cron now
possible for an unsupervised traex role), `docs/kanban-guide.md` (no longer "cannot have cron
jobs"), the README's supervision text.

## 9. Not in scope

Setting an agent's mode for it; mode ids beyond `BYPASS_MODES`.
