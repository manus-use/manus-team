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
  not in `session/list` afterwards. So a probe session leaves nothing behind.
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
(`src/driver/build.ts`), the `default` role's included. A reported mode is:

- **bypass** if it is one of `BYPASS_MODES` (`bypass_permissions`, `bypassPermissions`);
- **supervised** if it is any other string;
- **unknown** if there is none.

Treating an unlisted mode as supervised is a deliberate trade-off: the list holds only ids known to
mean no approvals, and an agent with another no-approval mode is not caught. To make that visible,
the reported mode is written in the session's start note (`runtime fresh (acp, mode "<id>")`).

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
  probe in the same process, `session/new` with the session's `cwd` and no other field, reads its
  mode, and closes it with `session/close`. The rule is applied to the probe's mode; the resume or
  load is sent only if it passes. A mode in the resume or load response, if an agent gives one, is
  checked too. The probe costs one round trip at each resume.
- **While the session lives:** the driver tracks the session's mode from `current_mode_update`
  updates, and from `config_option_update` updates whose option has category `mode`, at all times,
  inside a turn or not. If a session of a supervised role enters a bypass mode, the driver ends
  any open turn as failed with the §3.3 message and closes the runtime; the next start is checked
  again. (A session of an unsupervised role that leaves bypass is left running: its agent will ask,
  and a request is handled as §5 says.)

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
  agent.unsupervised`.

### 3.4 No replay without approvals

Replay re-sends earlier prompts as live ones (`#maybeReplay`), and today refuses what they ask
permission for. An agent that does not ask would instead carry out their effects again. So when
the role is unsupervised, the driver does not replay: a new session after a refused resume, or for
an agent with neither resume nor load, starts `fresh`, with the reason in the start's `detail`
(`no replay for an agent that does not ask for approvals`).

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
  `terminal_provider`: the task blocks at once, with the message, and is not retried into
  `gave_up`.
- **A refused cron fire** is reported as a failed fire, with the message, and is refused again at
  each fire until the configuration is put right.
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

- **The driver,** against the fake agent, which gains a reported mode in its own variable,
  `FAKE_AGENT_REPORTED_MODE` (none, `default`, `bypass_permissions`), so it combines with its other
  modes:
  - each row of §3.1's table, and the messages;
  - on a refusal, the fake's log shows `session/close` and no `session/prompt`, replay given;
  - the fresh session after a refused resume checked;
  - a resume and a load preceded by a probe (`session/new`, `session/close`), refused when the
    probe's mode does not match, and a mode in their response checked;
  - an unsupervised role's fresh session not replayed, with its `detail`;
  - a `current_mode_update` to bypass in a supervised session, mid-turn and between turns, ending
    the turn and closing the runtime;
  - the mode in the start note.
- **Configuration:** `agent.unsupervised: true` accepted on `acp` in a role and in the `agent:`
  block, with the existing tests that expect a refusal flipped; still required on
  `structured-cli`.
- **The board:** a refused run classified `terminal_provider`, its task blocked, not retried.
- **Cron:** `/cron add` accepts an unsupervised `acp` role.
- **Before merging, a real check** on a machine whose TRAE CLI is globally `never`: a supervised
  traex role's new session and its resumed session refused with the message; the same role with
  `agent.unsupervised: true` starts; and one rendered traex board run, refused while supervised and
  run while unsupervised. No prompt is needed for the refusals.

## 8. Docs

`docs/configuration.md` (`agent.unsupervised`, the Roles section and the traex text: cron now
possible for an unsupervised traex role), `docs/kanban-guide.md` (no longer "cannot have cron
jobs"), the README's supervision text.

## 9. Not in scope

Setting an agent's mode for it; mode ids beyond `BYPASS_MODES`.
