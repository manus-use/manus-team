# Checking an ACP agent's supervision at session start

## 1. Goal

An `acp` role counts as supervised: the gateway refuses `agent.unsupervised` on the `acp` driver
(`requireSupervisionMatch`, `src/config.ts`), on the reasoning that an ACP agent asks before it
acts. But an ACP agent can be told not to ask, by its arguments or by its own configuration, and
the gateway never sees it. On a measured machine, TRAE CLI's global `~/.trae/traecli.toml` sets
`approval_policy = "never"`, so the gateway's `default` chat agent there runs with no approval
cards and no sandbox while the gateway takes it as supervised. And since cron accepts only
unsupervised roles, no `acp` role can have a cron job.

This makes the posture a role declares be the one its agent is in: checked at each session start,
from what the agent itself reports, with `agent.unsupervised: true` allowed on `acp` for an agent
that really does not ask. Cron then accepts such a role.

## 2. What an ACP agent reports

Measured against TRAE CLI 0.221.0 over ACP:

- `session/new` returns `modes.currentModeId`, the session's mode. TRAE CLI reports
  `bypass_permissions` when its approvals are off, whatever turned them off: `-y`, or
  `approval_policy = "never"` in its global configuration. With `-c approval_policy="on-request"
  -c default_permissions=":workspace"` over that global setting it reports `default`, and a write
  outside the workspace was not made.
- `session/resume` and `session/load` return no mode.
- `session/set_mode` to `default`, in a session whose global configuration says `never`, is
  accepted and changes nothing: a write was still made without a request. So the gateway can read
  the posture, not set it.
- Claude's ACP adapter names its no-approval mode `bypassPermissions` (from its documentation; not
  measured here).

## 3. The check

In the ACP driver (`src/driver/acp/driver.ts`), after every `session/new`, the fresh one a refused
resume falls back to included, before any prompt:

- The reported mode is read from the response's `modes.currentModeId`. It is **bypass** if it is
  one of a fixed list, `BYPASS_MODES` (`bypass_permissions`, `bypassPermissions`), **supervised**
  if it is any other string, and **unknown** if the response has none.
- The role's declaration is `agent.unsupervised`, given to the ACP driver as a new
  `AcpDriverConfig.unsupervised` from the role's agent config by `buildDriver`.
- The rule:

  | `agent.unsupervised` | reported | result |
  |---|---|---|
  | false (the default) | supervised or unknown | the session starts, as today |
  | false | bypass | refused |
  | true | bypass | the session starts |
  | true | supervised | refused |
  | true | unknown | refused |

- A refusal fails the start, as any failed start does: the driver closes the agent and throws, so
  nothing is prompted. Its message names the role's agent, the reported mode, and the fix:
  - supervised, reported bypass: the agent runs without approvals (mode `<id>`); set
    `agent.unsupervised: true` to accept that, or turn its approvals on in the agent's own
    configuration;
  - unsupervised, reported supervised: the role says unsupervised but its agent asks for
    approvals (mode `<id>`); give the agent its no-approval setting, or remove
    `agent.unsupervised`;
  - unsupervised, unknown: the agent reports no mode, so the gateway cannot confirm it runs
    without approvals; remove `agent.unsupervised`.
- A resumed or loaded session reports no mode and is not checked; its posture is the one checked
  when it was made. A chat session made before this change resumes unchecked until it is next
  made new.

## 4. Configuration

`requireSupervisionMatch` no longer refuses `agent.unsupervised: true` on the `acp` driver: whether
it is right is known only at session start. It still requires it on `structured-cli`, which has no
way to ask. The same holds for the `agent:` block (`MT_AGENT_UNSUPERVISED` included) and for a
role's `config.yaml`. The startup line for every unsupervised role ("the agent acts without
approval cards") is unchanged and now appears for an unsupervised `acp` role too.

## 5. What it changes elsewhere

- **Cron.** `CronService.unavailable` is unchanged: it accepts an unsupervised role, which an
  `acp` role can now be. A traex role's fire is rendered as its board runs are.
- **Board runs.** A supervised `acp` role's runs work as today, approval cards to the task's chat;
  an unsupervised one's run with no cards.
- **A request that comes anyway.** An unsupervised agent may still send a permission request. It is
  handled as now: a card in chat; in a cron fire, answered cancelled. Nothing is ever approved
  without a person.
- **`mt role check` and `/role list`** show the role as unsupervised; `mt role check` says, for an
  `acp` role, that its agent's posture is checked at each new session.

## 6. Upgrading

A gateway whose `acp` agent bypasses approvals while its role is supervised has its next new
session refused, with the message of §3. On the measured machine that is the `default` chat agent:
either set `agent.unsupervised: true` on the `agent:` block, as it runs today, or remove
`approval_policy = "never"` from `~/.trae/traecli.toml`. The release note says so.

## 7. Testing

- **The driver,** against the fake agent, which gains a reported mode (none, `default`,
  `bypass_permissions`): each row of §3's table, the messages, nothing prompted on a refusal, and
  the check on the fresh session after a refused resume; no check on resume or load.
- **Configuration:** `agent.unsupervised: true` accepted on `acp` in a role and in the `agent:`
  block; still required on `structured-cli`.
- **Cron:** `/cron add` accepts an unsupervised `acp` role.
- **Before merging, a real check** on a machine whose TRAE CLI is globally `never`: a supervised
  traex role's new session refused with the message; the same role with `agent.unsupervised: true`
  starts. No prompt is needed.

## 8. Docs

`docs/configuration.md` (`agent.unsupervised`, the Roles section and the traex text: cron now
possible for an unsupervised traex role), `docs/kanban-guide.md` (no longer "cannot have cron
jobs"), the README's supervision text.

## 9. Not in scope

Setting an agent's mode for it; checking a resumed session; agents other than by their reported
mode ids.
