# Plan Z: Checking an ACP agent's supervision at session start. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the posture an `acp` role declares is the one its agent is in. At every start of an agent's session the ACP driver reads the mode the agent reports and checks it against the role's `agent.unsupervised`: a new session right after `session/new`, a resumed or loaded one through a probe session made and closed first; a mismatch fails the start with a message beginning `approval posture mismatch:`. While the session lives the driver watches its mode, and a supervised session that enters a bypass mode is closed at once, its turn failed with why, its agent killed, the session actor told. `agent.unsupervised: true` is accepted on `acp`, so an unsupervised `acp` role can have cron jobs; an unsupervised role is never replayed; a turn whose prompt never reached the agent is never replayed; a runtime that has closed is torn down rather than reused; and a refused board run blocks at once.

**Architecture:** six phases, each ending green: every test passing and the typecheck clean, a checkpoint to review at, not a release. The branch merges whole, after Phase 6.

- **Phase 1, configuration** (Tasks 1, 2): `requireSupervisionMatch` no longer refuses `agent.unsupervised` on `acp`, and still requires it on `structured-cli`, the config tests that expected a refusal flipped, a loaded unsupervised `acp` role accepted by `/cron add` and shown by `/role list` (Task 1); `mt role check`'s `supervision:` line (Task 2).
- **Phase 2, the posture check** (Tasks 3, 4): `src/driver/acp/posture.ts`, with `BYPASS_MODES`, the mode read from a response or an update, the table and the messages, masked, cut and quoted; `AcpDriverConfig.unsupervised` from `buildDriver`; the check of a new session before any prompt; `StartResult.agentMode` and the start note; the stderr tail masked; the fake agent's reported mode, its distinct session ids, its `session/close` log line and its `close` capability (Task 3); the probe before a resume or a load, its rules, the mode a resume answers with checked, and no probe without `close` (Task 4).
- **Phase 3, replay** (Tasks 5, 6): no replay for an unsupervised role, on any path to a new session, with its `detail` (Task 5); `turn_ended.payload.delivered: false` for a turn ended without its prompt sent, and `#replayInputs` leaving such turns out (Task 6).
- **Phase 4, a runtime that has closed** (Tasks 7, 8): `AgentRuntime.closed` and `closedReason`, defined per driver, and presence (Task 7); the session actor's checks at the top of `#runTurn` and the end of `#finishTurn`, and `#teardownRuntime` clearing the provider session id of a runtime closed for its posture, through `clearProviderSessionId`, with a note and an event (Task 8).
- **Phase 5, the live watch** (Tasks 9, 10): the mode tracked after the session-id filter, the posture close (`closedReason` and `#closed` first, the turn ended, an immediate `SIGKILL` through `kill({ immediate: true })`, `onClosed`), `prompt()` on a runtime closed for its posture, the mismatch during replay failing the start, and `StartOptions.onClosed` (Task 9); the session actor's answer to `onClosed`: the provider id cleared at once and a guarded task on the mailbox, its refusal caught, and a prompt to a posture-closed runtime marked `delivered: false` (Task 10).
- **Phase 6, the board, the docs and the checks** (Tasks 11 to 13): `approval posture mismatch` among `TERMINAL_PROVIDER`'s patterns (Task 11); §8's docs (Task 12); the full checks, the controller's real check, the release note and what the final review looks at (Task 13).

**Tech Stack:** TypeScript (Node 22, ESM/NodeNext, strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`), vitest, better-sqlite3 11, `@agentclientprotocol/sdk` 1.4.0. No new dependency, no migration.

**Spec:** `docs/specs/2026-12-11-acp-supervision-guard-design.md`, as approved at `c4891aa`. Below, "§n" is that spec's.

---

## Ground rules

- **Merging.** The branch `supervision-guard` merges into `main` whole, once Phase 6 is done. Each phase ends green; none is merged alone.
- **Where to work.** The worktree `/Users/x/Develop/manus/prime-gateway-wt3`, on the branch `supervision-guard`, which holds the spec and this plan, on top of `c4891aa`. Never edit the main checkout `/Users/x/Develop/manus/prime-gateway`: the live gateway runs from it. Never start the gateway, reach Lark or the network, run the real `traex` or `bytesec`, or read or write `~/.manus-team`, `~/.agents`, `~/.trae` or the launchd service (Task 13's real TRAE CLI check, §7's last bullet, is the controller's, by hand). Every test makes its own home in a temporary directory; the ACP tests run `tests/fakes/agent.mjs`, the CLI ones `tests/fakes/cli-agent.mjs`.
- **Commits.** One a task, test first, named files only; never `git add -A`. `node_modules` is an untracked symlink to another checkout's and stays untracked. Plain-English messages: no trailer and no attribution line of any kind, no mention of Claude or AI, no Chinese text, no long dash (U+2014; in code, write `'\u2014'`). The letters `p`, `g`, `w` in that order, in any case, must not appear in anything written. No plan letter in a word a person sees: a code string, a message, a document.
- **Node 22, in the worktree.** `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH` before every npm, npx or vitest command. The default Node 23 breaks `better-sqlite3`. A shell keeps no state from one command to the next for an agent working this plan, so every command block below begins with that line and `cd /Users/x/Develop/manus/prime-gateway-wt3`; a mutation check's command and its undo are run the same way, after those two lines.
- **Baseline.** At `c4891aa`, `npx tsc --noEmit -p .` is clean, `npx vitest run --project unit --maxWorkers=4` gives `Tests  4002 passed (4002)` and `npx vitest run --project e2e --maxWorkers=2` gives `Tests  251 passed (251)`. Tests that time child processes (`tests/update-run.test.ts`, `tests/install-sh.test.ts`) can fail on a loaded machine: run the file again alone before looking for a cause. The ACP posture tests wait up to 3 s for an agent's switch between turns, and 400 ms after a kill; on a loaded machine run `tests/acp-posture.e2e.ts` alone the same way.
- **Disk space** is tight. A throwaway copy is a `git worktree` with a `node_modules` symlink, never a copy of `node_modules`, and is removed with its branch when done.
- **Finding edits.** Each edit is a block of whole lines, found by its quoted text, which appears exactly once in its file at the point the step applies it. Apply a step's edits in the order given. A step that runs tests says what they give.
- **How this plan was checked.** Every step was applied in that order, from `c4891aa`, in a throwaway worktree, its blocks taken from this text by a script, and gave the counts and failures it states: each "see it fail" step run with that task's test edits on the tree of the task before, each "pass" step on the task's whole tree, and each mutation check on the committed task. The whole plan was then applied again, step by step, to a second fresh worktree, which came out byte for byte the first one's tree, commit by commit, and whose last tree is the development tree the code blocks were taken from.
- **Paths in failures.** A failure quoted below may name a temporary directory (`/private/var/folders/…/mt-…`) or a time: those differ on each run.

## Decisions

Each tied to the spec.

1. **The posture is pure, in its own file** (§3.1, §3.3). `src/driver/acp/posture.ts` holds `BYPASS_MODES`, `POSTURE_MISMATCH`, `reportedMode` (a response's), `updatedMode` (an update's), `modeOption`, `postureOf`, `postureRefusal` (the table, as the message or undefined), `NO_PROBE_REFUSAL`, `midSessionRefusal` and `cutMode`. A mode id in a message is masked with `redactKnownSecrets`, cut to 80 characters, then JSON-quoted; `StartResult.agentMode` is the masked, cut id, and the session actor quotes it in its note. `startAcpSession`'s failure masks its whole message, the inner one (whose exit error carries a slice of the agent's stderr) as well as the stderr tail.
2. **The declaration rides on the driver's config** (§3.1). `AcpDriverConfig.unsupervised`, set by `buildDriver` from `agent.unsupervised`, for every role, `default` included.
3. **One check, three places** (§3.2). `#checkPosture(config, mode)` throws the refusal or gives `{agentMode}`: after `session/new` (a refused resume's fresh session included) before `#maybeReplay`; in the probe, after its `session/close`; and on a resume or load's answer, its own mode or else the probe's.
4. **The probe** (§3.2). `#probe` sends `session/new` with `{cwd, mcpServers: []}` only, reads its mode, closes it through `refusal('session/close', …)` raced against `AcpDriverConfig.probeCloseMs` (10 s, `PROBE_CLOSE_MS`, a test option), and fails the start on a refused or unanswered close, or a process that dies before it answers, then applies the rule. Without `sessionCapabilities.close` there is no probe: a supervised role resumes with `detail` `UNCHECKED_RESUME`, an unsupervised one is refused with `NO_PROBE_REFUSAL`. `refusal` is kept, beside `answerTo`, which keeps the answer, so the mode in a resume's answer can be read.
5. **No replay without approvals** (§3.4). For an unsupervised role with prompts to replay, `#maybeReplay` is not called; the start is `fresh` and `NO_REPLAY` joins its `detail`.
6. **The delivered marker** (§3.4). `#finishTurn` takes `delivered`, `#runTurn`'s `promptSent` (and, from Task 10, `promptSent && delivered`, `delivered` read as `runtime.closedReason !== 'posture'` just before `runtime.prompt()`, since a runtime closed for its posture sends nothing), and writes `delivered: false` only when false; the superseded path writes it on its own `turn_ended`. `#replayInputs` reads the log once for the marked turn ids, then skips their `turn_submitted`.
7. **Closed, per driver** (§3.5). `AgentRuntime.closed` is required and `closedReason` optional. The ACP runtime: `#closed || #exit !== undefined`; the CLI runtime: `#closed`; `FakeRuntime`: a field, set by `close()`, with `closeFor('exit' | 'posture')`, which for `posture` sets `closedReason` and fires the start's `onClosed`, and a `prompt()` that, once closed for its posture, answers as the ACP runtime does.
8. **The actor's two checks, one teardown** (§3.5). `#dropClosedRuntime()` is `#teardownRuntime()` and then `cold` unless the session is cold, quarantined, archived or terminated. `#teardownRuntime` reads `closedReason` before the close, and for `posture` calls `#forgetPostureSession`: `clearProviderSessionId`, a note, and, unless the session is quarantined, archived or terminated, `cold` and a `session_state_changed` event `{state: 'cold', reason: POSTURE_CLOSED}`.
9. **The posture close** (§3.2). `#onUpdate` filters by session id first, then reads `updatedMode`, then checks for an open turn. `#closeForPosture` sets `#closedReason` and `#closed`, records `#postureMessage`, ends an open turn with the message and `failed`, calls `kill({ immediate: true })` without awaiting it, and calls `onClosed`, a throw caught. `prompt()` and `#maybeReplay` read `#postureMessage`; `establish` checks it before it returns; `close()` of such a runtime awaits the kill only.
10. **The immediate kill** (§3.2). `SpawnedAgent.kill({ immediate: true })` sends `SIGKILL` at once, even over a graceful kill already under way; the memoized wait is shared.
11. **The actor's onClosed** (§3.5). `#onRuntimeClosed` clears the provider id at once, then `#enqueue`s a task that calls `#dropClosedRuntime()` only if `this.#runtime?.closed` is true when it runs; a rejection is caught and noted.
12. **The board** (§5). `/\bapproval posture mismatch\b/` is the last of `TERMINAL_PROVIDER`'s patterns.

## Where the spec was read, or the code forced a reading

- **Task 1.** §4's startup line ("the agent acts without approval cards") already comes from `src/index.ts` for every role with `agent.unsupervised`, whatever its driver: it needs no change, only the configuration's acceptance, and is not tested apart (it is written at the gateway's start). `/role list` already shows an unsupervised role as `can be given work: yes`, its supervised counterpart as `board only (supervised)`; §5's "show the role as unsupervised" is read as that, unchanged, and a test shows a loaded unsupervised `acp` role there. `tests/mt-agent-shell.test.ts` used an `acp` role refused for `MT_AGENT_UNSUPERVISED` to show an agent's shell reads no `.env`; it now shows the same with a `structured-cli` role that the `.env`'s `MT_AGENT_UNSUPERVISED` makes valid, and passes before the change too.
- **Task 2.** §5 asks `mt role check` to show the role as unsupervised; it gains one `supervision:` line a role, beside its `native:` line, for every driver, the `acp` one ending with the per-start check.
- **Task 3.** The fake agent, unset, reports no mode and does not advertise `close`, so every existing ACP test keeps its log; its first `session/new` keeps `sess_fake_1`, and later ones are `sess_fake_1_2` and on. Its `session/close` log line gains `sessionId`; no existing test compares that line.
- **Task 4.** The probe's errors other than a mismatch (`session/close` refused or unanswered, `session/new` refused, the process dying) fail the start with their own words, not the mismatch phrase, so a board run is classed by them as any failed start is. The 10 s bound is `AcpDriverConfig.probeCloseMs`, so a test waits 200 ms. A resume that passes takes as its `agentMode` the mode its answer gives, else the probe's. Since the fake offers no `close` unless asked, the existing resume and load tests now carry `UNCHECKED_RESUME` as their `detail`.
- **Task 5.** §3.4's `detail` is added only when there were prompts to replay; a new session with nothing to replay has none.
- **Task 7.** A session whose attached runtime has closed is `cold`, not `absent`: the session is there, and its agent is not (`presence`'s own words for a dead process).
- **Task 8.** §3.5's `session_state_changed` of a posture teardown carries `cold`; it is written, and the session set `cold`, only when the session is not quarantined, archived or terminated, whose state a teardown must not undo (a release's own `cold` follows as before).
- **Task 9.** The driver does not keep the mode it tracks in a field: only a switch to bypass is acted on, and nothing else reads it. `onClosed` is called for a switch during replay too; the actor has no runtime then, so its task does nothing, and the provider id it clears is the one the failed start had resumed from.
- **Task 10.** §3.5's onClosed task sets the session `cold` only when it tears a runtime down: with a newer, healthy runtime attached, `cold` would be untrue.

## Known limitations

From §2, §3 and §9, kept as the spec says: a no-approval mode outside `BYPASS_MODES` counts as supervised; an agent that switches to bypass without announcing it is caught at its next start; a gateway that crashes before clearing a posture-closed session's provider id resumes it at the next start, checked by the probe only; the narrow window in which an ACP connection has closed but its process's exit has not been seen still ends a turn `ambiguous`; each cold start of a resumed session pays a probe's set-up, about 4 s for TRAE CLI, and a session-start hook of the agent's own runs once more. And the immediate `SIGKILL` of a posture close reaches only the agent's own process, not the tool subprocesses it started: a kill of its process group is not in the spec.

## File map

| File | Change | Task |
|---|---|---|
| `src/config.ts` | `requireSupervisionMatch` accepts `acp` + unsupervised; its message; `AgentConfig.unsupervised`'s comment | 1 |
| `src/cli/role.ts` | `supervisionLine`, the `supervision:` line | 2 |
| `src/driver/acp/posture.ts` | new: `BYPASS_MODES`, `POSTURE_MISMATCH`, `reportedMode`, `updatedMode`, `postureRefusal`, the messages | 3 |
| `src/driver/acp/driver.ts` | `AcpDriverConfig.unsupervised`, `#checkPosture`, the masked stderr tail (3); `probeCloseMs`, `PROBE_CLOSE_MS`, `UNCHECKED_RESUME`, `answerTo`, `within`, `#probe` (4); `NO_REPLAY` (5); `closed` (7); `closedReason`, `#onUpdate`, `#watchMode`, `#closeForPosture`, `prompt()`, `#maybeReplay`, `close()` (9) | 3, 4, 5, 7, 9 |
| `src/driver/types.ts` | `StartResult.agentMode` (3); `AgentRuntime.closed`, `closedReason` (7); `StartOptions.onClosed` (9) | 3, 7, 9 |
| `src/driver/build.ts` | `unsupervised` to the ACP driver | 3 |
| `src/driver/acp/spawn.ts` | `kill({ immediate })` | 9 |
| `src/driver/cli/driver.ts` | `closed` | 7 |
| `src/core/session-actor.ts` | the start note's mode (3); `delivered` (6); `presence` (7); the two checks, `#dropClosedRuntime`, `#forgetPostureSession`, `POSTURE_CLOSED` (8); `onClosed`, `#onRuntimeClosed`, `delivered` for a posture-closed runtime (10) | 3, 6, 7, 8, 10 |
| `src/db/sessions.ts` | `clearProviderSessionId` | 8 |
| `src/kanban/classify.ts` | the phrase in `TERMINAL_PROVIDER` | 11 |
| `docs/configuration.md`, `README.md`, `docs/kanban-guide.md` | §8 | 12 |
| `tests/config.test.ts`, `tests/roles.test.ts`, `tests/mt-agent-shell.test.ts`, `tests/cron-chat.test.ts`, `tests/roles-chat.test.ts` | flipped; acp + unsupervised accepted, by cron and `/role list` | 1 |
| `tests/mt-role.test.ts` | the `supervision:` line | 2 |
| `tests/acp-posture.test.ts` | new: the table and the messages | 3 |
| `tests/acp-posture.e2e.ts` | new (3); the probe (4); no replay (5); `closed` (7); the live watch (9) | 3, 4, 5, 7, 9 |
| `tests/fakes/agent.mjs` | `FAKE_AGENT_REPORTED_MODE`, `FAKE_AGENT_CLOSE`, `FAKE_AGENT_STDERR`, distinct ids, the close log line (3); `FAKE_AGENT_RESUMED_MODE`, `FAKE_AGENT_CLOSE: 'die'` (4); `FAKE_AGENT_MODE_UPDATE`, `FAKE_AGENT_UPDATE_TO` (9) | 3, 4, 9 |
| `tests/helpers/driver.ts` | `FakeDriver.agentMode` (3); `FakeRuntime.closed`, `closedReason` (7); `closeFor`, `onClosed`, the posture `prompt()` (10) | 3, 7, 10 |
| `tests/session-actor.test.ts` | the start note (3); the marker (6); presence (7); a runtime that has closed (8, 10) | 3, 6, 7, 8, 10 |
| `tests/acp-driver.e2e.ts` | `UNCHECKED_RESUME` on a resume with no probe | 4 |
| `tests/cli-driver.e2e.ts` | `closed` | 7 |
| `tests/session-runtime-closed.e2e.ts` | new: the CLI runtime kept across turns | 8 |
| `tests/kanban-classify.test.ts`, `tests/kanban-dispatch-failure.test.ts` | a refused run | 11 |
| `tests/docs-supervision.test.ts`, `tests/docs-traex.test.ts` | new; the guide's cron line flipped | 12 |

---

## Phase 1: configuration

Tasks 1 and 2. §4: `agent.unsupervised: true` is accepted on `acp`, and still required on `structured-cli`; `mt role check` says how each role is supervised. Nothing checks an agent yet: an unsupervised `acp` role loads, and its sessions start as any `acp` session does. Phase 1 ends green.

### Task 1: Accept `agent.unsupervised` on the acp driver

**Files:**

- Modify: `src/config.ts`, `tests/config.test.ts`, `tests/cron-chat.test.ts`, `tests/mt-agent-shell.test.ts`, `tests/roles-chat.test.ts`, `tests/roles.test.ts`

§4. `requireSupervisionMatch` keeps its one refusal, a `structured-cli` agent with no `agent.unsupervised`, whose message now says the acp driver can show approval cards, and drops the other: `agent.unsupervised: true` on `acp` is a declaration the driver checks at each start (§3). The `agent:` block, `MT_AGENT_UNSUPERVISED` and a role's `config.yaml` all go through it. The config test that expected the refusal is flipped, and so is the agent-shell test that leaned on it; a role loaded from a `config.yaml` with `acp` and `unsupervised: true` loads, is accepted by `/cron add` (§7's cron bullet, `CronService.unavailable` unchanged), and is shown by `/role list` as one that can be given work.

- [ ] **Step 1.1: Write the failing test.**

In `tests/config.test.ts`, replace:

```ts

  it('refuses an acknowledgement next to a driver that does ask', () => {
    // Harmless in effect and dangerous as a document: it describes a system that is
    // not the one running, which is how a config comes to be trusted for something
    // it never said.
    expect(() => load({}, yamlFile({ agent: { unsupervised: true } }))).toThrow(
      /has no meaning for the acp driver/,
    );
```

with:

```ts

  it('accepts an acknowledgement on the acp driver, whose agent is checked when its session starts', () => {
    // Whether an ACP agent asks is its own configuration's: the driver checks the
    // declaration against the mode the agent reports (the ACP supervision spec §4).
    expect(load({}, yamlFile({ agent: { unsupervised: true } })).agent).toMatchObject({ driver: 'acp', unsupervised: true });
    expect(load({ MT_AGENT_UNSUPERVISED: '1' }).agent).toMatchObject({ driver: 'acp', unsupervised: true });
```

In `tests/cron-chat.test.ts`, replace:

```ts
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
```

with:

```ts
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
```

In `tests/cron-chat.test.ts`, replace:

```ts
import { Authorizer, defaultAuthConfig } from '../src/policy/auth.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
```

with:

```ts
import { Authorizer, defaultAuthConfig } from '../src/policy/auth.js';
import { loadRoleDir, type Role } from '../src/roles.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
```

In `tests/cron-chat.test.ts`, replace:

```ts

function router(cronOn = true, withPeople = false): Router {
  const config = defaultAuthConfig(OWNER.openId);
  const authorizer = new Authorizer({ ...config, allowTalk: [OWNER.openId, TALKER.openId] });
  const service = new CronService({ db: h.db, roles: new Map([['worker', role('worker')]]), workspaces: new Set(['default']), zone: 'Asia/Shanghai', clock: new ManualClock(NOW) });
```

with:

```ts

function router(cronOn = true, withPeople = false, roles: ReadonlyMap<string, Role> = new Map([['worker', role('worker')]])): Router {
  const config = defaultAuthConfig(OWNER.openId);
  const authorizer = new Authorizer({ ...config, allowTalk: [OWNER.openId, TALKER.openId] });
  const service = new CronService({ db: h.db, roles, workspaces: new Set(['default']), zone: 'Asia/Shanghai', clock: new ManualClock(NOW) });
```

In `tests/cron-chat.test.ts`, replace:

```ts

  it('posts a job made in a thread to that thread, replying to its root', async () => {
```

with:

```ts

  it('adds a job for an unsupervised acp role, loaded from its config.yaml as the gateway loads it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-cron-acp-'));
    try {
      writeFileSync(join(dir, 'config.yaml'), 'agent:\n  driver: acp\n  command: traex\n  args: [acp, serve]\n  unsupervised: true\n');
      const { role: trae } = loadRoleDir('trae', dir, {}, new Set(['default']));
      const reply = await say(router(true, false, new Map([['trae', trae]])), '/cron add "every 2h" trae Check the open PRs.');
      expect(reply).toMatch(/^Added `c_[0-9a-z]+`, .* as trae, posting here\.$/);
      expect(listJobs(h.db).map((j) => j.role)).toEqual(['trae']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('posts a job made in a thread to that thread, replying to its root', async () => {
```

In `tests/mt-agent-shell.test.ts`, replace:

```ts

  it('read no .env: MT_AGENT_UNSUPERVISED only there fails a check at a terminal that passes in an agent shell', async () => {
    fx = mtFixture((ws) => [`workspace: ${ws}`, 'agent:', '  driver: acp', '  command: bytesec', ''].join('\n'));
    envFile(fx.home, 'MT_AGENT_UNSUPERVISED=1\n');
    expect((await fx.run(['role', 'check'])).code).toBe(1);
    const agent = await fx.run(['role', 'check'], { env: CHAT_TURN });
    expect(agent.code, agent.out).toBe(0);
```

with:

```ts

  it('read no .env: MT_AGENT_UNSUPERVISED only there passes a check at a terminal that fails in an agent shell', async () => {
    fx = mtFixture((ws) => [`workspace: ${ws}`, 'agent:', '  driver: structured-cli', '  command: bytesec', ''].join('\n'));
    envFile(fx.home, 'MT_AGENT_UNSUPERVISED=1\n');
    const terminal = await fx.run(['role', 'check']);
    expect(terminal.code, terminal.out).toBe(0);
    const agent = await fx.run(['role', 'check'], { env: CHAT_TURN });
    expect(agent.code).toBe(1);
    expect(agent.out).toMatch(/has no way to ask for permission/);
```

In `tests/roles-chat.test.ts`, replace:

```ts
import { KanbanService } from '../src/kanban/service.js';
import { ROLE_MD_PREFIX_BYTES, ROLE_MD_UNREADABLE, roleMdFirstLine, wholeUtf8, type Role } from '../src/roles.js';
```

with:

```ts
import { KanbanService } from '../src/kanban/service.js';
import { ROLE_MD_PREFIX_BYTES, ROLE_MD_UNREADABLE, loadRoleDir, roleMdFirstLine, wholeUtf8, type Role } from '../src/roles.js';
```

In `tests/roles-chat.test.ts`, replace:

```ts

  it('sorts by localeCompare, cuts at 30 lines with exactly its last line, masks a description, and never shows the agent', () => {
```

with:

```ts

  it('says an unsupervised acp role, loaded from its config.yaml, can be given work', () => {
    mkdirSync(join(dir, 'trae'));
    writeFileSync(join(dir, 'trae', 'config.yaml'), 'agent:\n  driver: acp\n  command: traex\n  args: [acp, serve]\n  unsupervised: true\n');
    const { role: trae } = loadRoleDir('trae', join(dir, 'trae'), {}, new Set(['default']));
    expect(renderRoles([trae], view())).toBe('**trae**: – · can be given work: yes · workspace any (default) · running 0');
  });

  it('sorts by localeCompare, cuts at 30 lines with exactly its last line, masks a description, and never shows the agent', () => {
```

In `tests/roles.test.ts`, replace:

```ts
    expect(() => load('r')).toThrow(/has no way to ask for permission/);
  });
```

with:

```ts
    expect(() => load('r')).toThrow(/has no way to ask for permission/);
  });

  it('accepts agent.unsupervised on an acp role, whose agent is checked when its session starts', () => {
    role('trae', 'agent:\n  driver: acp\n  command: traex\n  args: [acp, serve]\n  unsupervised: true\n');
    expect(load('trae').role.agent).toMatchObject({ driver: 'acp', unsupervised: true });
  });
```

- [ ] **Step 1.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/config.test.ts tests/roles.test.ts tests/mt-agent-shell.test.ts tests/cron-chat.test.ts tests/roles-chat.test.ts
```

Expected: `Test Files  4 failed | 1 passed (5)`, `Tests  4 failed | 142 passed (146)`: the four new tests, each `ConfigError: agent.unsupervised has no meaning for the acp driver, which asks before acting. …`. The agent-shell test passes already: its `structured-cli` role is valid today.

- [ ] **Step 1.3: Accept the declaration.**

In `src/config.ts`, replace:

```ts
   *
   * Required by `structured-cli`, which has no permission protocol, and refused
   * by every driver that does. It is a written acknowledgement rather than a
   * switch: a driver that quietly stops showing approval cards is a security
   * posture nobody chose.
```

with:

```ts
   *
   * Required by `structured-cli`, which has no permission protocol. On `acp` it
   * declares that the agent runs without asking, which the driver checks at each
   * start of its session against the mode the agent reports. It is a written
   * acknowledgement rather than a switch: a driver that quietly stops showing
   * approval cards is a security posture nobody chose.
```

In `src/config.ts`, replace:

```ts
/**
 * The driver's supervision and the operator's acknowledgement have to agree.
 *
 * Both directions are errors. A driver with no approvals that nobody signed off on
 * would silently stop showing approval cards -- the `operate` tier would still read
 * as enforced in the config while enforcing nothing. And an acknowledgement next to
 * a driver that *does* ask describes a system that is not the one running, which is
 * how a config comes to be trusted for something it never said.
 */
export function requireSupervisionMatch(driver: KnownDriver, unsupervised: boolean): void {
  const needed = UNSUPERVISED_DRIVERS.includes(driver);
  if (needed && !unsupervised) {
```

with:

```ts
/**
 * A driver with no approvals needs the operator's acknowledgement.
 *
 * A driver with no approvals that nobody signed off on would silently stop
 * showing approval cards -- the `operate` tier would still read as enforced in
 * the config while enforcing nothing. The acknowledgement is not refused on the
 * acp driver: whether an ACP agent asks is its own configuration's, and is known
 * only when its session starts, where the driver checks the declaration against
 * the mode the agent reports (the ACP supervision spec §3, §4).
 */
export function requireSupervisionMatch(driver: KnownDriver, unsupervised: boolean): void {
  if (UNSUPERVISED_DRIVERS.includes(driver) && !unsupervised) {
```

In `src/config.ts`, replace:

```ts
        'and the operate allowlist will no longer gate tool use. Set agent.unsupervised: true ' +
        'to accept that, or use the acp driver, which asks.',
    );
  }
  if (!needed && unsupervised) {
    throw new ConfigError(
      `agent.unsupervised has no meaning for the ${driver} driver, which asks before acting. ` +
        'Remove it, so the file does not claim a posture the gateway is not in.',
```

with:

```ts
        'and the operate allowlist will no longer gate tool use. Set agent.unsupervised: true ' +
        'to accept that, or use the acp driver, which can show approval cards.',
```

- [ ] **Step 1.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/config.test.ts tests/roles.test.ts tests/mt-agent-shell.test.ts tests/cron-chat.test.ts tests/roles-chat.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  5 passed (5)`, `Tests  146 passed (146)`; the typecheck is clean; unit `Tests  4005 passed (4005)`, three new.

- [ ] **Step 1.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/config.test.ts tests/cron-chat.test.ts tests/mt-agent-shell.test.ts tests/roles-chat.test.ts tests/roles.test.ts src/config.ts
git commit -m "Accept agent.unsupervised on the acp driver, whose agent is checked when its session starts, and still require it on the structured CLI driver"
```

- [ ] **Step 1.6: Check the acp declaration is accepted.** With `if (UNSUPERVISED_DRIVERS.includes(driver) && !unsupervised) {` in `src/config.ts` replaced by `if (UNSUPERVISED_DRIVERS.includes(driver) !== unsupervised) {`, so that the acknowledgement on `acp` is refused again, `npx vitest run tests/config.test.ts tests/roles.test.ts tests/cron-chat.test.ts tests/roles-chat.test.ts` gives `Test Files  4 failed (4)`, `Tests  4 failed | 132 passed (136)`: the same four tests, each `ConfigError: the acp driver runs the agent through its command line, which has no way to ask for permission: …`. Undo it with `git checkout src/config.ts`.

### Task 2: `mt role check`'s supervision line

**Files:**

- Modify: `src/cli/role.ts`, `tests/mt-role.test.ts`

§5. One line a role: `supervision: role <name> is unsupervised (agent.unsupervised): its agent acts without approval cards`, or `is supervised: its agent asks before it acts, with approval cards`, an `acp` role's ending `; its agent's approval posture is checked at each start of its session`.

- [ ] **Step 2.1: Write the failing test.**

In `tests/mt-role.test.ts`, replace:

```ts

  it('says, a line a role, whether its runs get role.md and skills as a native agent package', async () => {
```

with:

```ts

  it("says, a line a role, whether its agent asks before it acts, and that an acp agent's posture is checked at each start", async () => {
    fx = mtFixture();
    roleDir('careful', ACP_AGENT);
    roleDir('trae', 'agent:\n  driver: acp\n  command: traex\n  args: [acp, serve]\n  unsupervised: true\n');
    const r = await fx.run(['role', 'check']);
    expect(r.code, r.out).toBe(0);
    expect(r.out.split('\n').filter((l) => l.startsWith('supervision: '))).toEqual([
      'supervision: role careful is supervised: its agent asks before it acts, with approval cards; ' +
        "its agent's approval posture is checked at each start of its session",
      'supervision: role default is unsupervised (agent.unsupervised): its agent acts without approval cards',
      'supervision: role trae is unsupervised (agent.unsupervised): its agent acts without approval cards; ' +
        "its agent's approval posture is checked at each start of its session",
    ]);
  });

  it('says, a line a role, whether its runs get role.md and skills as a native agent package', async () => {
```

- [ ] **Step 2.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/mt-role.test.ts
```

Expected: `Test Files  1 failed (1)`, `Tests  1 failed | 50 passed (51)`: the new test, `expected [] to deeply equal [ …(3) ]`, as no `supervision:` line is written.

- [ ] **Step 2.3: Write the line.**

In `src/cli/role.ts`, replace:

```ts
  for (const role of real.roles ?? []) io.out(nativeLine(role));
  // One line a role with skills: each by name, its own or imported by agent.skills, and from where.
```

with:

```ts
  for (const role of real.roles ?? []) io.out(nativeLine(role));
  // One line a role: whether its agent asks before it acts (the ACP supervision spec §5).
  for (const role of real.roles ?? []) io.out(supervisionLine(role));
  // One line a role with skills: each by name, its own or imported by agent.skills, and from where.
```

In `src/cli/role.ts`, replace:

```ts
/**
 * A skill in `mt role check`'s line: its own or imported, and from where. A
```

with:

```ts
/**
 * `mt role check`'s line for a role's supervision (the ACP supervision spec §5):
 * whether its agent asks before it acts, as `agent.unsupervised` declares, and,
 * for an acp agent, that the declaration is checked against the agent itself.
 */
function supervisionLine(role: Role): string {
  const declared = role.agent.unsupervised
    ? `supervision: role ${role.name} is unsupervised (agent.unsupervised): its agent acts without approval cards`
    : `supervision: role ${role.name} is supervised: its agent asks before it acts, with approval cards`;
  return role.agent.driver === 'acp' ? `${declared}; its agent's approval posture is checked at each start of its session` : declared;
}

/**
 * A skill in `mt role check`'s line: its own or imported, and from where. A
```

- [ ] **Step 2.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/mt-role.test.ts tests/traex-check.test.ts tests/mt-agent-shell.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  3 passed (3)`, `Tests  67 passed (67)`; the typecheck is clean; unit `Tests  4006 passed (4006)`, one new.

- [ ] **Step 2.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/mt-role.test.ts src/cli/role.ts
git commit -m "Say in mt role check whether each role's agent asks before it acts, and that an acp agent's posture is checked at each start of its session"
```

---

## Phase 2: the posture check

Tasks 3 and 4. §3.1 to §3.3: the mode an agent reports read and checked at every start of its session, a new one at once, a resumed or loaded one through a probe. Phase 2 ends green.

### Task 3: The posture of a new session

**Files:**

- Create: `src/driver/acp/posture.ts`, `tests/acp-posture.e2e.ts`, `tests/acp-posture.test.ts`
- Modify: `src/core/session-actor.ts`, `src/driver/acp/driver.ts`, `src/driver/build.ts`, `src/driver/types.ts`, `tests/fakes/agent.mjs`, `tests/helpers/driver.ts`, `tests/session-actor.test.ts`

§3.1, §3.3, the new-session half of §3.2. `src/driver/acp/posture.ts` holds the rule and the messages, pure and unit-tested. The driver is given `unsupervised` by `buildDriver`; right after `session/new` returns and `#sessionId` is set, before `#maybeReplay`, `#checkPosture` throws the refusal, which `startAcpSession`'s catch turns into `ACP session failed to start: …` after closing the session, or gives `agentMode`, which the session actor writes in its start note. The fresh session a refused resume falls back to is checked the same way. The whole message of every failed start is masked, the stderr tail and any slice of it the inner message carries (an exit's). The fake agent gains `FAKE_AGENT_REPORTED_MODE`, as a `mode` config option and as `modes`; a distinct id for each `session/new`; the session id in its `session/close` log line; `FAKE_AGENT_CLOSE`, whether it advertises `close` and how it answers one; and `FAKE_AGENT_STDERR`. `FakeDriver` gains `agentMode`. The driver tests are an e2e file: they spawn the fake agent.

- [ ] **Step 3.1: Write the failing test.**

Create `tests/acp-posture.e2e.ts`:

```ts
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpDriver, type AcpDriverConfig } from '../src/driver/acp/driver.js';
import { buildDriver } from '../src/driver/build.js';
import type { AgentRuntime, Driver, StartOptions, StartResult } from '../src/driver/types.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';

/**
 * An ACP agent's approval posture, against the fake agent (the ACP supervision
 * spec §3, §7): the mode each session's agent reports checked against the
 * role's declaration at every start, before any prompt.
 */

const AGENT = fileURLToPath(new URL('./fakes/agent.mjs', import.meta.url));
const BYPASS = 'bypass_permissions';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  clearSecrets();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Agent {
  driver: Driver;
  cwd: string;
  /** What the fake agent logged, in order, `initialize` left out. */
  log(): Array<Record<string, unknown>>;
  /** The methods it logged, in order, `initialize` left out. */
  methods(): unknown[];
}

/** A driver on the fake agent, with its own directory and log. */
function agent(env: Record<string, string>, config: Partial<AcpDriverConfig> = {}): Agent {
  const cwd = mkdtempSync(join(tmpdir(), 'mt-acp-posture-'));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  const logPath = join(cwd, 'agent.log');
  const driver = createAcpDriver({ command: process.execPath, args: [AGENT], env: { FAKE_AGENT_LOG: logPath, ...env }, ...config });
  const log = (): Array<Record<string, unknown>> => {
    let raw = '';
    try {
      raw = readFileSync(logPath, 'utf8');
    } catch {
      return [];
    }
    return raw
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((e) => e['method'] !== 'initialize');
  };
  return { driver, cwd, log, methods: () => log().map((e) => e['method']) };
}

/** Start a session, closed when the test ends. */
async function started(a: Agent, opts: Omit<StartOptions, 'cwd'> = {}): Promise<{ runtime: AgentRuntime; result: StartResult }> {
  const s = await a.driver.start({ cwd: a.cwd, ...opts });
  cleanups.push(() => s.runtime.close());
  return s;
}

const REPLAY = [{ text: 'old work', paths: [] }];

describe('ACP posture: a new session', () => {
  it('starts a supervised role whose agent reports no mode, or one that asks, and gives the mode', async () => {
    expect((await started(agent({ FAKE_AGENT_MODE: 'basic' }))).result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'fresh' });
    expect((await started(agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' }))).result).toEqual({
      providerSessionId: 'sess_fake_1',
      mode: 'fresh',
      agentMode: 'default',
    });
  });

  it('refuses a supervised role whose agent runs without approvals, closing the session and sending no prompt, replay given', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior', replay: REPLAY })).rejects.toThrow(
      'ACP session failed to start: approval posture mismatch: the agent runs without approvals (mode "bypass_permissions"); ' +
        "set agent.unsupervised: true to accept that, or turn its approvals on in the agent's own configuration",
    );
    expect(a.log()).toEqual([
      { method: 'session/new', cwd: a.cwd },
      { method: 'session/close', sessionId: 'sess_fake_1' },
    ]);
  });

  it('starts an unsupervised role whose agent runs without approvals', async () => {
    const s = await started(agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true }));
    expect(s.result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'fresh', agentMode: BYPASS });
  });

  it('refuses an unsupervised role whose agent asks, or reports no mode', async () => {
    const asks = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' }, { unsupervised: true });
    await expect(asks.driver.start({ cwd: asks.cwd })).rejects.toThrow(
      'approval posture mismatch: agent.unsupervised is set, but the agent asks for approvals (mode "default"); ' +
        'give the agent its no-approval setting (one of bypass_permissions, bypassPermissions), or remove agent.unsupervised',
    );
    expect(asks.methods()).toEqual(['session/new', 'session/close']);
    const silent = agent({ FAKE_AGENT_MODE: 'basic' }, { unsupervised: true });
    await expect(silent.driver.start({ cwd: silent.cwd })).rejects.toThrow(
      'approval posture mismatch: agent.unsupervised is set, but the agent reports no mode, so the gateway cannot confirm ' +
        'it runs without approvals; remove agent.unsupervised',
    );
  });

  it('checks the fresh session a refused resume falls back to', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'refuse-resume', FAKE_AGENT_REPORTED_MODE: BYPASS });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'ses_gone', replay: REPLAY })).rejects.toThrow(
      /approval posture mismatch: the agent runs without approvals/,
    );
    expect(a.methods()).toEqual(['session/resume', 'session/load', 'session/new', 'session/close']);
  });

  it("masks the agent's stderr on a failed start", async () => {
    addSecrets(['sk-live-1234567890']);
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS, FAKE_AGENT_STDERR: 'key sk-live-1234567890 loaded' });
    const err = await a.driver.start({ cwd: a.cwd }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain(`agent stderr:\nkey ${MASK} loaded`);
    expect(err?.message).not.toContain('sk-live');
    // An agent that dies during replay: the slice of its stderr in the inner message is masked too.
    const died = agent({ FAKE_AGENT_MODE: 'crash', FAKE_AGENT_STDERR: 'key sk-live-1234567890 loaded' });
    const crash = await died.driver.start({ cwd: died.cwd, replay: REPLAY }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(crash?.message).toContain(`agent process exited (code 7) mid-turn: key ${MASK} loaded`);
    expect(crash?.message).not.toContain('sk-live');
  });

  it("is given the role's declaration by buildDriver", async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mt-acp-posture-'));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    const driver = buildDriver({
      driver: 'acp',
      command: process.execPath,
      args: [AGENT],
      env: { FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' },
      unsupervised: true,
      passEnv: [],
      readOnlyTools: [],
      maskExempt: [],
    });
    await expect(driver.start({ cwd })).rejects.toThrow(/agent\.unsupervised is set, but the agent asks for approvals/);
  });
});
```

Create `tests/acp-posture.test.ts`:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import {
  BYPASS_MODES,
  NO_PROBE_REFUSAL,
  cutMode,
  midSessionRefusal,
  postureOf,
  postureRefusal,
  reportedMode,
  updatedMode,
} from '../src/driver/acp/posture.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';

/**
 * An ACP agent's approval posture (the ACP supervision spec §3.1, §3.3): where a
 * mode is read from, what it means, the table, and the messages.
 */

afterEach(() => clearSecrets());

const select = (id: string, currentValue: string, category?: string) => ({
  id,
  name: id,
  type: 'select',
  currentValue,
  options: [{ value: currentValue, name: currentValue }],
  ...(category === undefined ? {} : { category }),
});

describe('reportedMode', () => {
  it('reads a select option of category mode, else one whose id is mode, else modes.currentModeId', () => {
    expect(reportedMode({ configOptions: [select('approval', 'bypass_permissions', 'mode')], modes: { currentModeId: 'default' } })).toBe('bypass_permissions');
    expect(reportedMode({ configOptions: [select('mode', 'plan')], modes: { currentModeId: 'default' } })).toBe('plan');
    expect(reportedMode({ modes: { currentModeId: 'default' } })).toBe('default');
    expect(reportedMode({})).toBeUndefined();
    expect(reportedMode({ modes: null, configOptions: null })).toBeUndefined();
  });

  it('takes an option of category mode over one only named mode, and ignores boolean options', () => {
    expect(reportedMode({ configOptions: [select('mode', 'default'), select('posture', 'bypassPermissions', 'mode')] })).toBe('bypassPermissions');
    expect(reportedMode({ configOptions: [{ id: 'mode', name: 'Mode', type: 'boolean', category: 'mode', currentValue: true }] })).toBeUndefined();
    expect(reportedMode({ configOptions: [{ id: 'mode', name: 'Mode', type: 'boolean', currentValue: false }], modes: { currentModeId: 'default' } })).toBe('default');
  });
});

describe('updatedMode', () => {
  it('reads a current_mode_update and a config_option_update with a mode option, and nothing else', () => {
    expect(updatedMode({ sessionUpdate: 'current_mode_update', currentModeId: 'bypass_permissions' })).toBe('bypass_permissions');
    expect(updatedMode({ sessionUpdate: 'config_option_update', configOptions: [select('mode', 'plan', 'mode')] })).toBe('plan');
    // No mode option: the tracked mode stays as it was.
    expect(updatedMode({ sessionUpdate: 'config_option_update', configOptions: [select('model', 'big', 'model')] })).toBeUndefined();
    expect(updatedMode({ sessionUpdate: 'agent_message_chunk' })).toBeUndefined();
  });
});

describe('postureOf', () => {
  it('is bypass for the listed ids, supervised for any other string, and unknown for none', () => {
    expect(BYPASS_MODES).toEqual(['bypass_permissions', 'bypassPermissions']);
    expect(postureOf('bypass_permissions')).toBe('bypass');
    expect(postureOf('bypassPermissions')).toBe('bypass');
    expect(postureOf('default')).toBe('supervised');
    expect(postureOf('yolo')).toBe('supervised');
    expect(postureOf(undefined)).toBe('unknown');
  });
});

describe('postureRefusal: the table', () => {
  it('starts a supervised role whose agent asks or reports nothing, and refuses one that runs without approvals', () => {
    expect(postureRefusal(false, 'default')).toBeUndefined();
    expect(postureRefusal(false, undefined)).toBeUndefined();
    expect(postureRefusal(false, 'bypass_permissions')).toBe(
      'approval posture mismatch: the agent runs without approvals (mode "bypass_permissions"); set agent.unsupervised: true ' +
        "to accept that, or turn its approvals on in the agent's own configuration",
    );
  });

  it('starts an unsupervised role whose agent runs without approvals, and refuses one that asks or reports nothing', () => {
    expect(postureRefusal(true, 'bypassPermissions')).toBeUndefined();
    expect(postureRefusal(true, 'default')).toBe(
      'approval posture mismatch: agent.unsupervised is set, but the agent asks for approvals (mode "default"); ' +
        'give the agent its no-approval setting (one of bypass_permissions, bypassPermissions), or remove agent.unsupervised',
    );
    expect(postureRefusal(true, undefined)).toBe(
      'approval posture mismatch: agent.unsupervised is set, but the agent reports no mode, so the gateway cannot confirm ' +
        'it runs without approvals; remove agent.unsupervised',
    );
  });
});

describe('the messages', () => {
  it('says why an unsupervised resume cannot be checked, and what a switch mid-session did', () => {
    expect(NO_PROBE_REFUSAL).toBe(
      'approval posture mismatch: agent.unsupervised is set, but the agent cannot be checked before a resume ' +
        '(it does not offer session/close); remove agent.unsupervised',
    );
    expect(midSessionRefusal('bypass_permissions')).toBe(
      'approval posture mismatch: the session left approvals (mode "bypass_permissions") while it ran, so what the agent ' +
        'did after the switch was not approved; the agent was stopped',
    );
  });

  it("writes the agent's mode masked, cut to 80 characters, and JSON-quoted", () => {
    addSecrets(['sk-live-1234567890']);
    expect(postureRefusal(true, 'ask sk-live-1234567890')).toContain(`(mode "ask ${MASK}")`);
    expect(cutMode('m'.repeat(200))).toBe('m'.repeat(80));
    expect(postureRefusal(true, `${'m'.repeat(200)}`)).toContain(`(mode "${'m'.repeat(80)}")`);
    expect(midSessionRefusal('say "hi"\n')).toContain('(mode "say \\"hi\\"\\n")');
  });
});
```

In `tests/fakes/agent.mjs`, replace:

```js
 *
 * Every method it handles is appended to `FAKE_AGENT_LOG` as one JSON line, which
```

with:

```js
 *
 * Beside the mode, for the approval posture (the ACP supervision spec §7):
 *
 *   FAKE_AGENT_REPORTED_MODE  the mode each `session/new` reports, as a `mode`
 *               config option and as `modes`: none when unset or `none`
 *   FAKE_AGENT_CLOSE  `yes` advertises `sessionCapabilities.close`; `refuse`
 *               advertises it and answers `session/close` with an error;
 *               `silent` advertises it and never answers. Unset, it is not
 *               advertised, and `session/close` is still answered
 *   FAKE_AGENT_STDERR  written to stderr at start-up
 *
 * Each `session/new` mints its own id: `FAKE_AGENT_SESSION_ID` (`sess_fake_1`)
 * the first time, then that id with `_2`, `_3` and so on.
 *
 * Every method it handles is appended to `FAKE_AGENT_LOG` as one JSON line, which
```

In `tests/fakes/agent.mjs`, replace:

```js
const SESSION_ID = process.env['FAKE_AGENT_SESSION_ID'] ?? 'sess_fake_1';
/** The session being served: a new one's, or the one resumed or loaded. */
let current = SESSION_ID;
```

with:

```js
const SESSION_ID = process.env['FAKE_AGENT_SESSION_ID'] ?? 'sess_fake_1';
const REPORTED_MODE = process.env['FAKE_AGENT_REPORTED_MODE'] ?? 'none';
const CLOSE = process.env['FAKE_AGENT_CLOSE'];
/** The session being served: a new one's, or the one resumed or loaded. */
let current = SESSION_ID;
/** How many sessions `session/new` has made, so each gets its own id. */
let made = 0;

if (process.env['FAKE_AGENT_STDERR'] !== undefined) process.stderr.write(`${process.env['FAKE_AGENT_STDERR']}\n`);
```

In `tests/fakes/agent.mjs`, replace:

```js

function capabilities() {
```

with:

```js

/** A mode as a session's response gives it: a `mode` config option and `modes`, or nothing for none. */
function modeFields(mode) {
  if (mode === 'none') return {};
  return {
    modes: { currentModeId: mode, availableModes: [{ id: mode, name: mode }] },
    configOptions: [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] },
    ],
  };
}

function capabilities() {
  const caps = modeCapabilities();
  if (CLOSE === undefined) return caps;
  return { ...caps, sessionCapabilities: { ...(caps.sessionCapabilities ?? {}), close: {} } };
}

function modeCapabilities() {
```

In `tests/fakes/agent.mjs`, replace:

```js
      record({ method, cwd: params.cwd, ...sessionFields(params) });
      current = SESSION_ID;
      result(id, { sessionId: SESSION_ID });
```

with:

```js
      record({ method, cwd: params.cwd, ...sessionFields(params) });
      made += 1;
      current = made === 1 ? SESSION_ID : `${SESSION_ID}_${made}`;
      result(id, { sessionId: current, ...modeFields(REPORTED_MODE) });
```

In `tests/fakes/agent.mjs`, replace:

```js
    case 'session/close':
      record({ method });
```

with:

```js
    case 'session/close':
      record({ method, sessionId: params.sessionId });
      if (CLOSE === 'silent') return;
      if (CLOSE === 'refuse') {
        failure(id, 'cannot close');
        return;
      }
```

In `tests/helpers/driver.ts`, replace:

```ts
  detail: string | undefined = undefined;
  failStartWith: unknown = undefined;
```

with:

```ts
  detail: string | undefined = undefined;
  /** The start result's `agentMode`, when set. */
  agentMode: string | undefined = undefined;
  failStartWith: unknown = undefined;
```

In `tests/helpers/driver.ts`, replace:

```ts
    if (this.detail !== undefined) result.detail = this.detail;
    return { runtime, result };
```

with:

```ts
    if (this.detail !== undefined) result.detail = this.detail;
    if (this.agentMode !== undefined) result.agentMode = this.agentMode;
    return { runtime, result };
```

In `tests/session-actor.test.ts`, replace:

```ts
    expect(h.notes).toContain(`runtime replayed (fake): ${detail}`);
  });
```

with:

```ts
    expect(h.notes).toContain(`runtime replayed (fake): ${detail}`);
  });

  it('writes the mode the agent reported in the start note, quoted', async () => {
    const h = harness();
    h.driver.agentMode = 'bypass_permissions';
    await h.submit();
    expect(h.notes).toContain('runtime fresh (fake, mode "bypass_permissions")');
  });
```

- [ ] **Step 3.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/acp-posture.test.ts tests/session-actor.test.ts
npx vitest run --project e2e tests/acp-posture.e2e.ts
```

Expected: the unit run gives `Test Files  2 failed (2)`, `Tests  1 failed | 64 passed (65)`: `tests/acp-posture.test.ts` fails to load, `Error: Cannot find module '../src/driver/acp/posture.js' imported from '…/tests/acp-posture.test.ts'`, and the start note's test fails, `expected [ 'runtime fresh (fake)' ] to include 'runtime fresh (fake, mode "bypass_per…'`. The e2e run gives `Test Files  1 failed (1)`, `Tests  7 failed (7)`: the two starts that should give the mode, `expected { …(2) } to deeply equal { …(3) }`; the four that should be refused (a supervised role in bypass, an unsupervised one that asks or reports none, the fresh session after a refused resume, and the declaration from `buildDriver`), `promise resolved "{ runtime: AcpRuntime{}, …(1) }" instead of rejecting`; and the masked stderr, whose start is not refused, `the given combination of arguments (undefined and string) is invalid for this assertion. …`.

- [ ] **Step 3.3: Check the posture.**

In `src/core/session-actor.ts`, replace:

```ts
      });
      this.#note(
        `runtime ${result.mode} (${this.#driver.id})` + (result.detail === undefined ? '' : `: ${result.detail}`),
```

with:

```ts
      });
      // The mode the agent reported, so that an agent whose no-approval mode is
      // not one the gateway knows can be seen (the ACP supervision spec §3.1).
      const agentMode = result.agentMode === undefined ? '' : `, mode ${JSON.stringify(result.agentMode)}`;
      this.#note(
        `runtime ${result.mode} (${this.#driver.id}${agentMode})` + (result.detail === undefined ? '' : `: ${result.detail}`),
```

In `src/driver/acp/driver.ts`, replace:

```ts
import type { PermissionOption, TurnTerminal } from '../../types.js';
import { spawnAgent, type SpawnedAgent } from './spawn.js';
```

with:

```ts
import type { PermissionOption, TurnTerminal } from '../../types.js';
import { cutMode, postureRefusal, reportedMode } from './posture.js';
import { spawnAgent, type SpawnedAgent } from './spawn.js';
```

In `src/driver/acp/driver.ts`, replace:

```ts
  clientName?: string;
}
```

with:

```ts
  clientName?: string;
  /**
   * The role's declaration that its agent acts without asking, from its
   * `agent.unsupervised` (the ACP supervision spec §3.1): checked against the
   * mode the agent reports at every start of a session. Absent, false.
   */
  unsupervised?: boolean;
}
```

In `src/driver/acp/driver.ts`, replace:

```ts
    await runtime.close();
    const tail = proc.stderrTail().trim();
    throw new Error(
      `ACP session failed to start: ${err instanceof Error ? err.message : String(err)}` +
        (tail === '' ? '' : `\nagent stderr:\n${tail}`),
      { cause: err },
    );
```

with:

```ts
    await runtime.close();
    // The agent's words, bound for the log and the turn's card: masked, the
    // whole message, since an exit's error carries a slice of its stderr too.
    const tail = proc.stderrTail().trim();
    throw new Error(
      redactKnownSecrets(
        `ACP session failed to start: ${err instanceof Error ? err.message : String(err)}` +
          (tail === '' ? '' : `\nagent stderr:\n${tail}`),
      ),
      { cause: err },
    );
```

In `src/driver/acp/driver.ts`, replace:

```ts
    this.#sessionId = created.sessionId;

    const mode: StartMode = await this.#maybeReplay(opts) ? 'replayed' : 'fresh';
    return refused.length === 0
      ? { providerSessionId: created.sessionId, mode }
      : { providerSessionId: created.sessionId, mode, detail: refused.join('; ') };
```

with:

```ts
    this.#sessionId = created.sessionId;
    // Checked before any prompt, a replayed one included (the ACP supervision
    // spec §3.2): a refused start closes this session and sends nothing.
    const agentMode = this.#checkPosture(config, reportedMode(created));

    const mode: StartMode = await this.#maybeReplay(opts) ? 'replayed' : 'fresh';
    return {
      providerSessionId: created.sessionId,
      mode,
      ...(refused.length === 0 ? {} : { detail: refused.join('; ') }),
      ...agentMode,
    };
  }

  /**
   * Refuse a session whose agent's mode is not the posture the role declares
   * (the ACP supervision spec §3.1), by throwing; else the mode, as the start
   * note gives it, for `StartResult.agentMode`.
   */
  #checkPosture(config: AcpDriverConfig, reported: string | undefined): { agentMode?: string } {
    const refusal = postureRefusal(config.unsupervised === true, reported);
    if (refusal !== undefined) throw new Error(refusal);
    return reported === undefined ? {} : { agentMode: cutMode(reported) };
```

Create `src/driver/acp/posture.ts`:

```ts
import { redactKnownSecrets } from '../../secrets.js';

/**
 * An ACP agent's approval posture (the ACP supervision spec §3): the mode it
 * reports, read from a session's response or an update, what that mode means,
 * and the refusal when it is not the posture the role declares.
 *
 * Pure, so the table and the messages are tested without a process.
 */

/**
 * The mode ids known to mean that an agent acts without asking: TRAE CLI's, and
 * Claude's ACP adapter's. Any other mode counts as supervised, a deliberate
 * trade-off (§3.1): the mode is written in the session's start note so that an
 * agent with another no-approval mode can be seen.
 */
export const BYPASS_MODES: readonly string[] = ['bypass_permissions', 'bypassPermissions'];

/** The phrase every refusal begins with, which the board classifies as a provider wall (§5). */
export const POSTURE_MISMATCH = 'approval posture mismatch';

/** How long a mode id may be in a message or a note, once masked. */
export const MODE_SHOWN_MAX = 80;

export type Posture = 'bypass' | 'supervised' | 'unknown';

/** What a session's response, or a `config_option_update`, may carry a mode in. */
export interface ModeSource {
  modes?: { currentModeId?: unknown } | null | undefined;
  configOptions?: readonly unknown[] | null | undefined;
}

interface SelectOption {
  id: string;
  category?: unknown;
  currentValue: string;
}

/** A `select` config option whose current value is a string; a boolean option is not one. */
function isSelect(option: unknown): option is SelectOption {
  if (typeof option !== 'object' || option === null) return false;
  const o = option as Record<string, unknown>;
  return o['type'] === 'select' && typeof o['id'] === 'string' && typeof o['currentValue'] === 'string';
}

/**
 * The mode a list of config options carries: the current value of a `select`
 * option of category `mode`, or else of one whose id is `mode`; undefined when
 * neither is there.
 */
export function modeOption(options: readonly unknown[] | null | undefined): string | undefined {
  const selects = (Array.isArray(options) ? options : []).filter(isSelect);
  return (selects.find((o) => o.category === 'mode') ?? selects.find((o) => o.id === 'mode'))?.currentValue;
}

/**
 * The mode a response to `session/new`, `session/resume` or `session/load`
 * reports (§3.1): its mode config option, else `modes.currentModeId`; undefined
 * for none.
 */
export function reportedMode(source: ModeSource): string | undefined {
  const option = modeOption(source.configOptions);
  if (option !== undefined) return option;
  const id = source.modes?.currentModeId;
  return typeof id === 'string' ? id : undefined;
}

/**
 * The mode an update announces (§3.2): a `current_mode_update`'s, or a
 * `config_option_update`'s mode option. Undefined for any other update, and for
 * one with no such option, which leaves the tracked mode as it was.
 */
export function updatedMode(update: { sessionUpdate: string; currentModeId?: unknown; configOptions?: unknown }): string | undefined {
  if (update.sessionUpdate === 'current_mode_update') {
    return typeof update.currentModeId === 'string' ? update.currentModeId : undefined;
  }
  if (update.sessionUpdate === 'config_option_update') {
    return modeOption(Array.isArray(update.configOptions) ? update.configOptions : undefined);
  }
  return undefined;
}

export function postureOf(mode: string | undefined): Posture {
  if (mode === undefined) return 'unknown';
  return BYPASS_MODES.includes(mode) ? 'bypass' : 'supervised';
}

/** A mode id as a note or a message gives it, before any quoting: the agent's text, masked, then cut to 80 characters. */
export function cutMode(mode: string): string {
  return [...redactKnownSecrets(mode)].slice(0, MODE_SHOWN_MAX).join('');
}

/** A mode id in a message: masked, cut, and JSON-quoted (§3.3). */
function quoted(mode: string): string {
  return JSON.stringify(cutMode(mode));
}

/**
 * Why a session may not start, for the role's declaration and the mode its
 * agent reports (§3.1's table, §3.3's messages); undefined when it may.
 */
export function postureRefusal(unsupervised: boolean, mode: string | undefined): string | undefined {
  if (mode === undefined) {
    return unsupervised
      ? `${POSTURE_MISMATCH}: agent.unsupervised is set, but the agent reports no mode, so the gateway cannot confirm it runs without approvals; remove agent.unsupervised`
      : undefined;
  }
  const bypass = postureOf(mode) === 'bypass';
  if (!unsupervised && bypass) {
    return (
      `${POSTURE_MISMATCH}: the agent runs without approvals (mode ${quoted(mode)}); set agent.unsupervised: true ` +
      "to accept that, or turn its approvals on in the agent's own configuration"
    );
  }
  if (unsupervised && !bypass) {
    return (
      `${POSTURE_MISMATCH}: agent.unsupervised is set, but the agent asks for approvals (mode ${quoted(mode)}); ` +
      `give the agent its no-approval setting (one of ${BYPASS_MODES.join(', ')}), or remove agent.unsupervised`
    );
  }
  return undefined;
}

/** An unsupervised role's resume, when the agent offers no `session/close` for a probe (§3.2, §3.3). */
export const NO_PROBE_REFUSAL =
  `${POSTURE_MISMATCH}: agent.unsupervised is set, but the agent cannot be checked before a resume ` +
  '(it does not offer session/close); remove agent.unsupervised';

/** A supervised session that entered a bypass mode while it ran (§3.2, §3.3). */
export function midSessionRefusal(mode: string): string {
  return (
    `${POSTURE_MISMATCH}: the session left approvals (mode ${quoted(mode)}) while it ran, so what the agent ` +
    'did after the switch was not approved; the agent was stopped'
  );
}
```

In `src/driver/build.ts`, replace:

```ts
        clientName: PRODUCT_NAME,
      });
```

with:

```ts
        clientName: PRODUCT_NAME,
        unsupervised: agent.unsupervised,
      });
```

In `src/driver/types.ts`, replace:

```ts
  detail?: string;
}
```

with:

```ts
  detail?: string;
  /**
   * The mode the agent reported for the session, as the start note writes it
   * (the ACP supervision spec §3.1): masked and cut. Absent when it reported
   * none, or its driver reads none.
   */
  agentMode?: string;
}
```

- [ ] **Step 3.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/acp-posture.test.ts tests/session-actor.test.ts
npx vitest run --project e2e tests/acp-posture.e2e.ts tests/acp-driver.e2e.ts tests/acp-session-fields.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: the unit run `Test Files  2 passed (2)`, `Tests  73 passed (73)`, and the e2e run `Test Files  3 passed (3)`, `Tests  46 passed (46)`; the typecheck is clean; unit `Tests  4015 passed (4015)`, nine new; e2e `Tests  258 passed (258)`, seven new.

- [ ] **Step 3.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/acp-posture.e2e.ts tests/acp-posture.test.ts tests/fakes/agent.mjs tests/helpers/driver.ts tests/session-actor.test.ts src/core/session-actor.ts src/driver/acp/driver.ts src/driver/acp/posture.ts src/driver/build.ts src/driver/types.ts
git commit -m "Check the mode an ACP agent reports for a new session against the posture its role declares, before any prompt, and write the mode in the start note"
```

- [ ] **Step 3.6: Check `buildDriver` gives the role's declaration.** With `unsupervised: agent.unsupervised,` in `src/driver/build.ts` replaced by `unsupervised: false,`, so that every acp role is taken as supervised, `npx vitest run --project e2e tests/acp-posture.e2e.ts` gives `Test Files  1 failed (1)`, `Tests  1 failed | 6 passed (7)`: the test of `buildDriver`, `promise resolved "{ runtime: AcpRuntime{}, …(1) }" instead of rejecting`. Undo it with `git checkout src/driver/build.ts`.

### Task 4: The probe before a resume or a load

**Files:**

- Modify: `src/driver/acp/driver.ts`, `tests/acp-driver.e2e.ts`, `tests/acp-posture.e2e.ts`, `tests/fakes/agent.mjs`

§3.2. With a provider session id and a way to resume or load it, the driver first makes a probe, when the agent advertises `sessionCapabilities.close`: `session/new` with the session's `cwd` and `mcpServers: []` only, its mode read, the session closed, the close bounded by `probeCloseMs` (10 s), then the rule applied. A probe whose close is refused or unanswered, or whose process dies, fails the start, before any resume. The resume or load is sent only if the probe passes, and a mode in its answer is checked too, the resumed session closed if it is refused. Without `close`, a supervised role resumes unchecked with `UNCHECKED_RESUME` as its `detail`, and an unsupervised one is refused with `NO_PROBE_REFUSAL`. The fake agent gains `FAKE_AGENT_RESUMED_MODE`, and `FAKE_AGENT_CLOSE: 'die'`, which exits on `session/close`. The existing resume tests, on a fake that offers no `close`, gain the `detail`.

- [ ] **Step 4.1: Write the failing test.**

In `tests/fakes/agent.mjs`, replace:

```js
 *               `silent` advertises it and never answers. Unset, it is not
 *               advertised, and `session/close` is still answered
```

with:

```js
 *               `silent` advertises it and never answers; `die` advertises
 *               it and exits, unanswered, on `session/close`. Unset, it is not
 *               advertised, and `session/close` is still answered
```

In `tests/fakes/agent.mjs`, replace:

```js
      if (CLOSE === 'silent') return;
```

with:

```js
      if (CLOSE === 'silent') return;
      if (CLOSE === 'die') process.exit(3);
```

In `tests/acp-driver.e2e.ts`, replace:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpDriver } from '../src/driver/acp/driver.js';
```

with:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { UNCHECKED_RESUME, createAcpDriver } from '../src/driver/acp/driver.js';
```

In `tests/acp-driver.e2e.ts`, replace:

```ts
    const s = await start('resume', { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed' });
```

with:

```ts
    const s = await start('resume', { providerSessionId: 'sess_prior' });
    // The fake offers no session/close, so no probe checks the posture first.
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', detail: UNCHECKED_RESUME });
```

In `tests/acp-driver.e2e.ts`, replace:

```ts
    const s = await start('refuse-resume-only', { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed' });
```

with:

```ts
    const s = await start('refuse-resume-only', { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', detail: UNCHECKED_RESUME });
```

In `tests/acp-posture.e2e.ts`, replace:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpDriver, type AcpDriverConfig } from '../src/driver/acp/driver.js';
```

with:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { UNCHECKED_RESUME, createAcpDriver, type AcpDriverConfig } from '../src/driver/acp/driver.js';
```

In `tests/acp-posture.e2e.ts`, replace:

```ts
    await expect(driver.start({ cwd })).rejects.toThrow(/agent\.unsupervised is set, but the agent asks for approvals/);
  });
});
```

with:

```ts
    await expect(driver.start({ cwd })).rejects.toThrow(/agent\.unsupervised is set, but the agent asks for approvals/);
  });
});

describe('ACP posture: a resumed or loaded session', () => {
  const PROBE = (cwd: string) => [
    { method: 'session/new', cwd },
    { method: 'session/close', sessionId: 'sess_fake_1' },
  ];

  it('probes before a resume, a new session closed at once, and resumes when its mode passes', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default' });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', agentMode: 'default' });
    expect(a.log()).toEqual([...PROBE(a.cwd), { method: 'session/resume', sessionId: 'sess_prior' }]);
    const texts: string[] = [];
    for await (const event of s.runtime.prompt({ text: 'next', paths: [] })) if (event.kind === 'message-chunk') texts.push(event.text);
    expect(texts.join('')).toBe('hello world (next)');
  });

  it('probes before a load the same way', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'load', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', agentMode: BYPASS });
    expect(a.log()).toEqual([...PROBE(a.cwd), { method: 'session/load', sessionId: 'sess_prior' }]);
  });

  it("refuses the resume when the probe's mode does not match, and sends no resume", async () => {
    const bypass = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: BYPASS });
    await expect(bypass.driver.start({ cwd: bypass.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      /approval posture mismatch: the agent runs without approvals \(mode "bypass_permissions"\)/,
    );
    expect(bypass.log()).toEqual(PROBE(bypass.cwd));
    const asks = agent({ FAKE_AGENT_MODE: 'load', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default' }, { unsupervised: true });
    await expect(asks.driver.start({ cwd: asks.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      /approval posture mismatch: agent\.unsupervised is set, but the agent asks for approvals \(mode "default"\)/,
    );
    expect(asks.log()).toEqual(PROBE(asks.cwd));
  });

  it('checks a mode the resume answers with too, and closes the resumed session it refuses', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_RESUMED_MODE: BYPASS });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      /approval posture mismatch: the agent runs without approvals \(mode "bypass_permissions"\)/,
    );
    expect(a.log()).toEqual([
      ...PROBE(a.cwd),
      { method: 'session/resume', sessionId: 'sess_prior' },
      { method: 'session/close', sessionId: 'sess_prior' },
    ]);
  });

  it('fails the start when the probe cannot be closed, and never falls through to a resume or a fresh session', async () => {
    const refused = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'refuse', FAKE_AGENT_REPORTED_MODE: 'default' });
    await expect(refused.driver.start({ cwd: refused.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      'ACP session failed to start: the posture probe could not be closed: session/close refused (-32603): cannot close',
    );
    expect(refused.log()).toEqual(PROBE(refused.cwd));
    const silent = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'silent', FAKE_AGENT_REPORTED_MODE: 'default' }, { probeCloseMs: 200 });
    await expect(silent.driver.start({ cwd: silent.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      "ACP session failed to start: the posture probe's session/close was not answered within 0.2 s",
    );
    expect(silent.log()).toEqual(PROBE(silent.cwd));
  });

  it("fails the start when the probe's process dies, and sends no resume", async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'die', FAKE_AGENT_REPORTED_MODE: 'default' });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      'ACP session failed to start: ACP connection closed',
    );
    expect(a.log()).toEqual(PROBE(a.cwd));
  });

  it('resumes a supervised role unchecked when the agent offers no session/close, saying so, and refuses an unsupervised one', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_REPORTED_MODE: 'default' });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', detail: UNCHECKED_RESUME });
    expect(a.log()).toEqual([{ method: 'session/resume', sessionId: 'sess_prior' }]);
    const u = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    await expect(u.driver.start({ cwd: u.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      'ACP session failed to start: approval posture mismatch: agent.unsupervised is set, but the agent cannot be checked ' +
        'before a resume (it does not offer session/close); remove agent.unsupervised',
    );
    expect(u.log()).toEqual([]);
  });
});
```

In `tests/fakes/agent.mjs`, replace:

```js
 *   FAKE_AGENT_STDERR  written to stderr at start-up
 *
```

with:

```js
 *   FAKE_AGENT_STDERR  written to stderr at start-up
 *   FAKE_AGENT_RESUMED_MODE  a mode `session/resume` and `session/load`
 *               answer with, as `session/new` does; none when unset
 *
```

In `tests/fakes/agent.mjs`, replace:

```js
const CLOSE = process.env['FAKE_AGENT_CLOSE'];
/** The session being served: a new one's, or the one resumed or loaded. */
```

with:

```js
const CLOSE = process.env['FAKE_AGENT_CLOSE'];
const RESUMED_MODE = process.env['FAKE_AGENT_RESUMED_MODE'] ?? 'none';
/** The session being served: a new one's, or the one resumed or loaded. */
```

In `tests/fakes/agent.mjs`, replace:

```js
        return;
      }
      current = params.sessionId;
      result(id, {});
      return;

    case 'session/load':
```

with:

```js
        return;
      }
      current = params.sessionId;
      result(id, modeFields(RESUMED_MODE));
      return;

    case 'session/load':
```

In `tests/fakes/agent.mjs`, replace:

```js
      current = params.sessionId;
      result(id, {});
```

with:

```js
      current = params.sessionId;
      result(id, modeFields(RESUMED_MODE));
```

- [ ] **Step 4.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run --project e2e tests/acp-posture.e2e.ts tests/acp-driver.e2e.ts
```

Expected: `Test Files  1 failed | 1 passed (2)`, `Tests  7 failed | 40 passed (47)`: the probe before a resume and before a load, `expected { …(2) } to deeply equal { …(3) }`, as no probe gives a mode; and the five that should be refused (the probe's mode, the resume's answer, the probe that cannot be closed, the probe whose process dies, the unsupervised role with no `session/close`), `promise resolved "{ runtime: AcpRuntime{}, …(1) }" instead of rejecting`. `tests/acp-driver.e2e.ts` passes already: `UNCHECKED_RESUME` is not exported yet, and `toEqual` takes a `detail` of `undefined` as none.

- [ ] **Step 4.3: Probe before a resume or a load.**

In `src/driver/acp/driver.ts`, replace:

```ts
import type { PermissionOption, TurnTerminal } from '../../types.js';
import { cutMode, postureRefusal, reportedMode } from './posture.js';
```

with:

```ts
import type { PermissionOption, TurnTerminal } from '../../types.js';
import { NO_PROBE_REFUSAL, cutMode, postureRefusal, reportedMode, type ModeSource } from './posture.js';
```

In `src/driver/acp/driver.ts`, replace:

```ts
  unsupervised?: boolean;
}
```

with:

```ts
  unsupervised?: boolean;
  /** How long the probe before a resume waits for its `session/close` (§3.2). Absent, 10 s. */
  probeCloseMs?: number;
}

/** How long the probe before a resume waits for its own `session/close` to be answered. */
export const PROBE_CLOSE_MS = 10_000;

/** A resume a supervised role makes with no probe, since the agent cannot close one (§3.2). */
export const UNCHECKED_RESUME = 'the agent does not offer session/close, so its approval posture was not checked before the resume';
```

In `src/driver/acp/driver.ts`, replace:

```ts
async function refusal(method: string, request: Promise<unknown>): Promise<string | undefined> {
  try {
    await request;
    return undefined;
```

with:

```ts
async function refusal(method: string, request: Promise<unknown>): Promise<string | undefined> {
  const answer = await answerTo(method, request);
  return 'refused' in answer ? answer.refused : undefined;
}

/** As `refusal`, keeping what the agent answered when it succeeds. */
async function answerTo<T>(method: string, request: Promise<T>): Promise<{ value: T } | { refused: string }> {
  try {
    return { value: await request };
```

In `src/driver/acp/driver.ts`, replace:

```ts
    const line = `${method} refused (${error.code}): ${error.message}${data}`;
    return redactKnownSecrets(line).replace(/\s+/g, ' ').trim().slice(0, 500);
```

with:

```ts
    const line = `${method} refused (${error.code}): ${error.message}${data}`;
    return { refused: redactKnownSecrets(line).replace(/\s+/g, ' ').trim().slice(0, 500) };
  }
}

/** What `within` gives for a promise that did not settle in time. */
const TIMED_OUT = Symbol('timed out');

/** `promise`, or `TIMED_OUT` once `ms` have passed; a later rejection is not left unhandled. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  promise.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
```

In `src/driver/acp/driver.ts`, replace:

```ts
    const canLoad = caps.loadSession === true;

```

with:

```ts
    const canLoad = caps.loadSession === true;
    const canClose = caps.sessionCapabilities?.close != null;

```

In `src/driver/acp/driver.ts`, replace:

```ts
    const meta = opts.session === undefined ? {} : { _meta: { trae: { options: { skills: [...opts.session.skills] } } } };
    if (opts.providerSessionId !== undefined) {
      if (canResume) {
        const answer = await refusal(
```

with:

```ts
    const meta = opts.session === undefined ? {} : { _meta: { trae: { options: { skills: [...opts.session.skills] } } } };
    if (opts.providerSessionId !== undefined && (canResume || canLoad)) {
      // A resume or a load reports no mode, so the posture is read from a probe
      // in the same process first (the ACP supervision spec §3.2), and the
      // resume or load is sent only if it passes.
      let probed: string | undefined;
      let unchecked: { detail?: string } = {};
      if (canClose) probed = await this.#probe(conn, config, opts.cwd);
      else if (config.unsupervised === true) throw new Error(NO_PROBE_REFUSAL);
      else unchecked = { detail: UNCHECKED_RESUME };
      // The mode a resume or load answers with, if any, is checked too.
      const resumed = (answer: ModeSource, id: string): StartResult => {
        this.#sessionId = id;
        return { providerSessionId: id, mode: 'resumed', ...unchecked, ...this.#checkPosture(config, reportedMode(answer) ?? probed) };
      };
      if (canResume) {
        const answer = await answerTo(
```

In `src/driver/acp/driver.ts`, replace:

```ts
          }),
        );
        if (answer === undefined) {
          this.#sessionId = opts.providerSessionId;
          return { providerSessionId: opts.providerSessionId, mode: 'resumed' };
        }
        refused.push(answer);
      }
      if (canLoad) {
```

with:

```ts
          }),
        );
        if ('value' in answer) return resumed(answer.value, opts.providerSessionId);
        refused.push(answer.refused);
      }
      if (canLoad) {
```

In `src/driver/acp/driver.ts`, replace:

```ts
        // would duplicate everything the user has already read.
        const answer = await refusal(
```

with:

```ts
        // would duplicate everything the user has already read.
        const answer = await answerTo(
```

In `src/driver/acp/driver.ts`, replace:

```ts
        );
        if (answer === undefined) {
          this.#sessionId = opts.providerSessionId;
          return { providerSessionId: opts.providerSessionId, mode: 'resumed' };
        }
        refused.push(answer);
```

with:

```ts
        );
        if ('value' in answer) return resumed(answer.value, opts.providerSessionId);
        refused.push(answer.refused);
```

In `src/driver/acp/driver.ts`, replace:

```ts
  /**
   * Refuse a session whose agent's mode is not the posture the role declares
```

with:

```ts
  /**
   * The probe before a resume or a load (the ACP supervision spec §3.2): a new
   * session with the session's `cwd` and nothing else, its mode read, and the
   * session closed, then the rule applied to that mode. A probe that cannot be
   * made or closed fails the start: it never falls through to a resume or a
   * fresh session. `#sessionId` is unset meanwhile, so its updates are dropped.
   */
  async #probe(conn: ClientConnection, config: AcpDriverConfig, cwd: string): Promise<string | undefined> {
    const probe: NewSessionResponse = await conn.agent.request('session/new', { cwd, mcpServers: [] });
    const reported = reportedMode(probe);
    const ms = config.probeCloseMs ?? PROBE_CLOSE_MS;
    const closed = await within(refusal('session/close', conn.agent.request('session/close', { sessionId: probe.sessionId })), ms);
    if (closed === TIMED_OUT) throw new Error(`the posture probe's session/close was not answered within ${ms / 1000} s`);
    if (closed !== undefined) throw new Error(`the posture probe could not be closed: ${closed}`);
    this.#checkPosture(config, reported);
    return reported;
  }

  /**
   * Refuse a session whose agent's mode is not the posture the role declares
```

- [ ] **Step 4.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run --project e2e tests/acp-posture.e2e.ts tests/acp-driver.e2e.ts tests/acp-session-fields.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: `Test Files  3 passed (3)`, `Tests  53 passed (53)`; the typecheck is clean; unit `Tests  4015 passed (4015)`, as many as before; e2e `Tests  265 passed (265)`, seven new.

- [ ] **Step 4.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/acp-driver.e2e.ts tests/acp-posture.e2e.ts tests/fakes/agent.mjs src/driver/acp/driver.ts
git commit -m "Probe an ACP agent's posture in a session of its own before a resume or a load, and check a mode the resume answers with"
```

- [ ] **Step 4.6: Check the mode a resume answers with is checked.** With `...this.#checkPosture(config, reportedMode(answer) ?? probed)` in `src/driver/acp/driver.ts` replaced by `...this.#checkPosture(config, probed)`, so that only the probe's mode is checked, `npx vitest run --project e2e tests/acp-posture.e2e.ts` gives `Test Files  1 failed (1)`, `Tests  1 failed | 13 passed (14)`: the mode the resume answers with, `promise resolved "{ runtime: AcpRuntime{}, …(1) }" instead of rejecting`. Undo it with `git checkout src/driver/acp/driver.ts`.

---

## Phase 3: replay

Tasks 5 and 6. §3.4: an unsupervised role's new session is never replayed into, and no role's replay carries a prompt that never reached its agent. Phase 3 ends green.

### Task 5: No replay for an unsupervised role

**Files:**

- Modify: `src/driver/acp/driver.ts`, `tests/acp-posture.e2e.ts`

§3.4's first half. A new session of an unsupervised role is given none of its earlier prompts, on every path: no stored session, an agent that can neither resume nor load, and the fresh session a refused resume falls back to. The start is `fresh`, and `NO_REPLAY` (`no replay for an agent that does not ask for approvals`) joins its `detail`. A supervised role still replays.

- [ ] **Step 5.1: Write the failing test.**

In `tests/acp-posture.e2e.ts`, replace:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { UNCHECKED_RESUME, createAcpDriver, type AcpDriverConfig } from '../src/driver/acp/driver.js';
```

with:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { NO_REPLAY, UNCHECKED_RESUME, createAcpDriver, type AcpDriverConfig } from '../src/driver/acp/driver.js';
```

In `tests/acp-posture.e2e.ts`, replace:

```ts
    expect(u.log()).toEqual([]);
  });
});
```

with:

```ts
    expect(u.log()).toEqual([]);
  });
});

describe('ACP posture: no replay without approvals', () => {
  it('starts an unsupervised role fresh, with no replay and the reason, when it has no stored session', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { replay: REPLAY });
    expect(s.result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'fresh', detail: NO_REPLAY, agentMode: BYPASS });
    expect(a.methods()).toEqual(['session/new']);
  });

  it('does not replay when the agent can neither resume nor load', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { providerSessionId: 'sess_prior', replay: REPLAY });
    expect(s.result).toEqual({
      providerSessionId: 'sess_fake_1',
      mode: 'fresh',
      detail: `the agent offers neither session/resume nor session/load; ${NO_REPLAY}`,
      agentMode: BYPASS,
    });
    expect(a.methods()).toEqual(['session/new']);
  });

  it('does not replay into the fresh session a refused resume falls back to', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'refuse-resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { providerSessionId: 'ses_gone', replay: REPLAY });
    expect(s.result).toMatchObject({ providerSessionId: 'sess_fake_1_2', mode: 'fresh', agentMode: BYPASS });
    expect(s.result.detail).toMatch(new RegExp(`^session/resume refused .*; session/load refused .*; ${NO_REPLAY}$`));
    expect(a.methods()).toEqual(['session/new', 'session/close', 'session/resume', 'session/load', 'session/new']);
  });

  it('still replays for a supervised role', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' });
    const s = await started(a, { replay: REPLAY });
    expect(s.result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'replayed', agentMode: 'default' });
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });
});
```

- [ ] **Step 5.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run --project e2e tests/acp-posture.e2e.ts
```

Expected: `Test Files  1 failed (1)`, `Tests  3 failed | 15 passed (18)`: the three paths of an unsupervised role, each replayed today, `expected { …(3) } to deeply equal { …(4) }` (no stored session), `expected { …(4) } to deeply equal { …(4) }` (neither resume nor load) and `expected { …(4) } to match object { …(3) }` (the refused resume). The supervised role's replay passes already.

- [ ] **Step 5.3: Leave replay out.**

In `src/driver/acp/driver.ts`, replace:

```ts
export const PROBE_CLOSE_MS = 10_000;

```

with:

```ts
export const PROBE_CLOSE_MS = 10_000;

/**
 * Why an unsupervised role's new session is not given its earlier prompts
 * (§3.4): replayed live to an agent that does not ask, they would be carried out
 * again rather than refused.
 */
export const NO_REPLAY = 'no replay for an agent that does not ask for approvals';

```

In `src/driver/acp/driver.ts`, replace:

```ts

    const mode: StartMode = await this.#maybeReplay(opts) ? 'replayed' : 'fresh';
```

with:

```ts

    // Never for an unsupervised role, on any path to a new session (§3.4).
    const unreplayed = config.unsupervised === true && (opts.replay ?? []).length > 0;
    if (unreplayed) refused.push(NO_REPLAY);
    const mode: StartMode = !unreplayed && (await this.#maybeReplay(opts)) ? 'replayed' : 'fresh';
```

- [ ] **Step 5.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run --project e2e tests/acp-posture.e2e.ts tests/acp-driver.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: `Test Files  2 passed (2)`, `Tests  51 passed (51)`; the typecheck is clean; unit `Tests  4015 passed (4015)`, as many as before; e2e `Tests  269 passed (269)`, four new.

- [ ] **Step 5.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/acp-posture.e2e.ts src/driver/acp/driver.ts
git commit -m "Never replay earlier prompts into an unsupervised role's new ACP session, and say why in the start's detail"
```

### Task 6: The delivered marker

**Files:**

- Modify: `src/core/session-actor.ts`, `tests/session-actor.test.ts`

§3.4's second half. `#runTurn` passes `#finishTurn` whether the prompt was sent; a turn ended without it, a failed start or a held session, is written with `turn_ended.payload.delivered: false`, and so is the turn superseded before delivery, on its own `turn_ended`. `#replayInputs` leaves those turns out. A log written before has no marker and replays as before.

- [ ] **Step 6.1: Write the failing test.**

In `tests/session-actor.test.ts`, replace:

```ts
    expect(h.driver.starts).toHaveLength(0);
  });
```

with:

```ts
    expect(h.driver.starts).toHaveLength(0);
    // Never sent, so never replayed.
    expect(h.events().find((e) => e.type === 'turn_ended')?.payload).toEqual({ terminal: 'failed', delivered: false });
  });
```

In `tests/session-actor.test.ts`, replace:

```ts
    const ended = h.events().find((e) => e.type === 'turn_ended');
    expect((ended?.payload as { detail?: string }).detail).toContain('superseded');
```

with:

```ts
    const ended = h.events().find((e) => e.type === 'turn_ended');
    expect(ended?.payload).toEqual({ terminal: 'cancelled', detail: 'superseded before delivery', delivered: false });
```

In `tests/session-actor.test.ts`, replace:

```ts

  it('passes no replay for a session with no history', async () => {
```

with:

```ts

  it('leaves out of a later replay a turn whose prompt never reached the agent, marked so in its turn_ended', async () => {
    const h = harness();
    h.driver.failStartWith = new Error('approval posture mismatch: the agent runs without approvals (mode "bypass_permissions")');
    expect(await h.submit('refused', 'om_1')).toBe('failed');
    h.driver.failStartWith = undefined;
    expect(await h.submit('delivered', 'om_2')).toBe('completed');
    expect(h.driver.starts.at(-1)?.replay).toBeUndefined();
    expect(h.events().filter((e) => e.type === 'turn_ended').map((e) => e.payload)).toEqual([
      { terminal: 'failed', delivered: false },
      { terminal: 'completed' },
    ]);
    await h.actor.close();

    const revived = new SessionActor({
      db: h.db.db,
      sessionId: 's_1',
      driver: h.driver,
      channel: h.channel,
      key: KEY,
      target: { chatId: KEY.conversationId, threadId: KEY.threadId },
      cwd: '/tmp/workspace',
      clock: h.clock,
    });
    await revived.submit({ messageId: 'om_3', appId: KEY.appId, input: { text: 'third', paths: [] } });
    expect(h.driver.starts.at(-1)?.replay?.map((p) => p.text)).toEqual(['delivered']);
    await revived.close();
  });

  it('replays the turns of a log written before the marker, whose turn_ended has none', async () => {
    const h = harness();
    const insert = h.db.db.prepare(
      `INSERT INTO events (session_id, seq, ts, generation, turn_id, type, actor, payload)
       VALUES (?, ?, ?, 0, ?, ?, ?, jsonb(?))`,
    );
    insert.run('s_1', 1, NOW, 't_old', 'turn_submitted', 'user', JSON.stringify({ text: 'old', paths: [] }));
    insert.run('s_1', 2, NOW, 't_old', 'turn_ended', 'gateway', JSON.stringify({ terminal: 'failed' }));
    h.db.db.prepare('UPDATE sessions SET last_seq = ? WHERE id = ?').run(2, 's_1');
    await h.submit('now', 'om_now');
    expect(h.driver.starts[0]?.replay?.map((p) => p.text)).toEqual(['old']);
  });

  it('passes no replay for a session with no history', async () => {
```

- [ ] **Step 6.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
```

Expected: `Test Files  1 failed (1)`, `Tests  3 failed | 64 passed (67)`: the held session's turn, `expected { terminal: 'failed' } to deeply equal { Object (terminal, delivered) }`; the turn superseded while its runtime started, `expected { terminal: 'cancelled', …(1) } to deeply equal { terminal: 'cancelled', …(2) }`; and the replay after a failed start, `expected [ { text: 'refused', paths: [] } ] to be undefined`. The log written before the marker replays already.

- [ ] **Step 6.3: Mark and skip.**

In `src/core/session-actor.ts`, replace:

```ts
          generation,
          payload: { terminal: 'cancelled', detail: 'superseded before delivery' },
```

with:

```ts
          generation,
          // Never sent, so never replayed (the ACP supervision spec §3.4).
          payload: { terminal: 'cancelled', detail: 'superseded before delivery', delivered: false },
```

In `src/core/session-actor.ts`, replace:

```ts
      const outcome = terminal ?? 'ambiguous';
      await this.#finishTurn(turnId, generation, outcome, terminal === undefined);
```

with:

```ts
      const outcome = terminal ?? 'ambiguous';
      await this.#finishTurn(turnId, generation, outcome, terminal === undefined, promptSent);
```

In `src/core/session-actor.ts`, replace:

```ts
      const outcome: TurnTerminal = promptSent && !sawEvent ? 'ambiguous' : 'failed';
      await this.#finishTurn(turnId, generation, outcome, outcome === 'ambiguous');
```

with:

```ts
      const outcome: TurnTerminal = promptSent && !sawEvent ? 'ambiguous' : 'failed';
      await this.#finishTurn(turnId, generation, outcome, outcome === 'ambiguous', promptSent);
```

In `src/core/session-actor.ts`, replace:

```ts
   * session is a heavy enough consequence to be explicit at the call site.
   */
```

with:

```ts
   * session is a heavy enough consequence to be explicit at the call site.
   *
   * `delivered` is whether the prompt was sent: a turn ended without it is
   * marked `delivered: false`, and left out of a later replay (`#replayInputs`).
   */
```

In `src/core/session-actor.ts`, replace:

```ts
    quarantine: boolean,
  ): Promise<void> {
```

with:

```ts
    quarantine: boolean,
    delivered: boolean,
  ): Promise<void> {
```

In `src/core/session-actor.ts`, replace:

```ts
      generation,
      payload: { terminal },
```

with:

```ts
      generation,
      payload: { terminal, ...(delivered ? {} : { delivered: false }) },
```

In `src/core/session-actor.ts`, replace:

```ts
    const events = readEvents(this.#db, this.sessionId, 0, lastSeq(this.#db, this.sessionId));
    const inputs: PromptInput[] = [];
```

with:

```ts
    const events = readEvents(this.#db, this.sessionId, 0, lastSeq(this.#db, this.sessionId));
    // A turn whose prompt never reached the agent is not replayed as a live one
    // (the ACP supervision spec §3.4): its turn_ended says `delivered: false`. A
    // log written before the marker has none, and replays as it did.
    const undelivered = new Set<string>();
    for (const event of events) {
      if (event.type !== 'turn_ended' || event.turnId === null) continue;
      if ((event.payload as { delivered?: unknown } | null)?.delivered === false) undelivered.add(event.turnId);
    }
    const inputs: PromptInput[] = [];
```

In `src/core/session-actor.ts`, replace:

```ts
      if (excludeTurnId !== undefined && event.turnId === excludeTurnId) continue;
      const payload = event.payload as { text?: unknown; paths?: unknown } | null;
```

with:

```ts
      if (excludeTurnId !== undefined && event.turnId === excludeTurnId) continue;
      if (event.turnId !== null && undelivered.has(event.turnId)) continue;
      const payload = event.payload as { text?: unknown; paths?: unknown } | null;
```

- [ ] **Step 6.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  1 passed (1)`, `Tests  67 passed (67)`; the typecheck is clean; unit `Tests  4017 passed (4017)`, two new.

- [ ] **Step 6.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/session-actor.test.ts src/core/session-actor.ts
git commit -m "Mark a turn ended without its prompt sent as not delivered, and leave such turns out of a later replay"
```

- [ ] **Step 6.6: Check a marked turn is left out.** With `if (event.turnId !== null && undelivered.has(event.turnId)) continue;` in `src/core/session-actor.ts` replaced by `if (event.turnId !== null && undelivered.has('')) continue;`, so that no marked turn is skipped, `npx vitest run tests/session-actor.test.ts` gives `Test Files  1 failed (1)`, `Tests  1 failed | 66 passed (67)`: the replay after a failed start, `expected [ { text: 'refused', paths: [] } ] to be undefined`. Undo it with `git checkout src/core/session-actor.ts`.

---

## Phase 4: a runtime that has closed

Tasks 7 and 8. §3.5: each runtime says when it has closed, and the session actor tears such a runtime down rather than send it the next prompt, dropping the provider session of one closed for its posture. Nothing closes a runtime for its posture yet but the tests. Phase 4 ends green.

### Task 7: A runtime says when it has closed

**Files:**

- Modify: `src/core/session-actor.ts`, `src/driver/acp/driver.ts`, `src/driver/cli/driver.ts`, `src/driver/types.ts`, `tests/acp-posture.e2e.ts`, `tests/cli-driver.e2e.ts`, `tests/helpers/driver.ts`, `tests/session-actor.test.ts`

§3.5's first bullet and its last. `AgentRuntime.closed`, and the optional `closedReason`, which only the ACP runtime will set (Task 9). The ACP runtime is closed once `close()` has begun or its process has exited; the CLI runtime only once `close()` has been called; `FakeRuntime`'s is a field, set by `close()` or a test. `presence` gives `cold` for a session whose runtime has closed, so `/status` does not call it live.

- [ ] **Step 7.1: Write the failing test.**

In `tests/acp-posture.e2e.ts`, replace:

```ts
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });
});
```

with:

```ts
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });
});

describe('ACP runtime: closed', () => {
  it('is open once started, closed once its process has exited, and closed once close() has begun', async () => {
    const crash = await started(agent({ FAKE_AGENT_MODE: 'crash' }));
    expect(crash.runtime.closed).toBe(false);
    for await (const event of crash.runtime.prompt({ text: 'x', paths: [] })) void event;
    expect(crash.runtime.closed).toBe(true);
    const basic = await started(agent({ FAKE_AGENT_MODE: 'basic' }));
    const closing = basic.runtime.close();
    expect(basic.runtime.closed).toBe(true);
    await closing;
  });
});
```

In `tests/cli-driver.e2e.ts`, replace:

```ts
describe('CLI driver: a turn', () => {
  it('normalizes the stream into driver events, ending with a terminal', async () => {
```

with:

```ts
describe('CLI driver: a turn', () => {
  it("stays open when a turn's process ends, and is closed once close() is called", async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt(said('go')));
    expect(s.runtime.closed).toBe(false);
    await s.runtime.close();
    expect(s.runtime.closed).toBe(true);
  });

  it('normalizes the stream into driver events, ending with a terminal', async () => {
```

In `tests/helpers/driver.ts`, replace:

```ts
  failPromptWith: unknown = undefined;

```

with:

```ts
  failPromptWith: unknown = undefined;
  /** Whether the runtime has closed: set by `close()`, or by a test, as a process that died between turns. */
  closed = false;
  closedReason: 'posture' | undefined = undefined;

```

In `tests/helpers/driver.ts`, replace:

```ts
    this.closes += 1;
    await this.#driver.onClose?.();
```

with:

```ts
    this.closes += 1;
    this.closed = true;
    await this.#driver.onClose?.();
```

In `tests/session-actor.test.ts`, replace:

```ts
    expect(h.actor.presence).toBe('cold');
  });
});
```

with:

```ts
    expect(h.actor.presence).toBe('cold');
  });

  it('is not live while the runtime attached has closed, and status says the session is suspended', async () => {
    const h = harness();
    await h.submit();
    const runtime = h.driver.lastRuntime;
    if (runtime === undefined) throw new Error('no runtime');
    runtime.closed = true;
    expect(h.actor.presence).toBe('cold');
    expect(h.actor.status().label).toBe('suspended');
  });
});
```

- [ ] **Step 7.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
npx vitest run --project e2e tests/acp-posture.e2e.ts tests/cli-driver.e2e.ts
```

Expected: the unit run gives `Test Files  1 failed (1)`, `Tests  1 failed | 67 passed (68)`: presence, `expected 'live' to be 'cold' // Object.is equality`. The e2e run gives `Test Files  2 failed (2)`, `Tests  2 failed | 110 passed (112)`: the ACP runtime and the CLI runtime, each `expected undefined to be false // Object.is equality`, as neither has `closed`.

- [ ] **Step 7.3: Say it.**

In `src/core/session-actor.ts`, replace:

```ts
  get presence(): RuntimePresence {
    if (this.#runtime !== undefined) return 'live';
```

with:

```ts
  get presence(): RuntimePresence {
    const runtime = this.#runtime;
    // A runtime that has closed is not live (the ACP supervision spec §3.5): the
    // session is there, its agent is not, and the next message starts one.
    if (runtime !== undefined) return runtime.closed ? 'cold' : 'live';
```

In `src/driver/acp/driver.ts`, replace:

```ts
    return this.#sessionId;
  }
```

with:

```ts
    return this.#sessionId;
  }

  /** Closed once `close()` has begun or the process has exited (the ACP supervision spec §3.5). */
  get closed(): boolean {
    return this.#closed || this.#exit !== undefined;
  }
```

In `src/driver/cli/driver.ts`, replace:

```ts
    return this.#providerSessionId;
  }
```

with:

```ts
    return this.#providerSessionId;
  }

  /**
   * Closed only once `close()` has been called (the ACP supervision spec §3.5):
   * the end of a turn's process does not close the runtime, which keeps the
   * session's history for the next turn.
   */
  get closed(): boolean {
    return this.#closed;
  }
```

In `src/driver/types.ts`, replace:

```ts
  /**
   * Send a prompt and stream the results.
```

with:

```ts
  /**
   * Whether the runtime can take no more prompts (the ACP supervision spec
   * §3.5): the session actor then tears it down and starts a new one, rather
   * than send the next prompt to it. Each driver says when: the ACP runtime once
   * `close()` has begun or its process has exited; the CLI runtime, whose
   * process lives for one turn, only once `close()` has been called.
   */
  readonly closed: boolean;

  /**
   * Why the driver closed the runtime itself, when it did: `posture` for a
   * session whose agent left approvals while it ran (§3.2). The session actor
   * then clears the session's provider session id, so the next start makes a
   * new session rather than resuming that one.
   */
  readonly closedReason?: 'posture' | undefined;

  /**
   * Send a prompt and stream the results.
```

- [ ] **Step 7.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
npx vitest run --project e2e tests/acp-posture.e2e.ts tests/cli-driver.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: the unit run `Test Files  1 passed (1)`, `Tests  68 passed (68)`, and the e2e run `Test Files  2 passed (2)`, `Tests  112 passed (112)`; the typecheck is clean; unit `Tests  4018 passed (4018)`, one new; e2e `Tests  271 passed (271)`, two new.

- [ ] **Step 7.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/acp-posture.e2e.ts tests/cli-driver.e2e.ts tests/helpers/driver.ts tests/session-actor.test.ts src/core/session-actor.ts src/driver/acp/driver.ts src/driver/cli/driver.ts src/driver/types.ts
git commit -m "Say when an agent runtime has closed, each driver in its own way, and show a session whose runtime has closed as not live"
```

### Task 8: The actor's checks, and the provider session of a posture close

**Files:**

- Create: `tests/session-runtime-closed.e2e.ts`
- Modify: `src/core/session-actor.ts`, `src/db/sessions.ts`, `tests/session-actor.test.ts`

§3.5's second and third bullets. At the top of `#runTurn`, before the session is read and the turn made, a closed runtime is torn down (`#dropClosedRuntime`: the generation bumped, the session `cold`), so the turn is made at the new generation and starts a new runtime; at the end of `#finishTurn`, after its `idle` write, a runtime that closed during the turn is torn down the same way. `#teardownRuntime`, for every caller, reads `closedReason` before closing, and for `posture` clears the provider session id through the new `clearProviderSessionId`, notes it, and writes `session_state_changed` with `cold` and `POSTURE_CLOSED`. A session actor on the real CLI driver keeps its runtime across turns: an e2e file, since it spawns the fake CLI agent.

- [ ] **Step 8.1: Write the failing test.**

In `tests/session-actor.test.ts`, replace:

```ts
  MailboxFull,
  REPLAY_MAX_TURNS,
```

with:

```ts
  MailboxFull,
  POSTURE_CLOSED,
  REPLAY_MAX_TURNS,
```

In `tests/session-actor.test.ts`, replace:

```ts
import { FakeChannel } from './helpers/channel.js';
import { FakeDriver, type TurnControl } from './helpers/driver.js';
```

with:

```ts
import { FakeChannel } from './helpers/channel.js';
import { FakeDriver, type FakeRuntime, type TurnControl } from './helpers/driver.js';
```

In `tests/session-actor.test.ts`, replace:

```ts

describe('status', () => {
```

with:

```ts

describe('a runtime that has closed', () => {
  /** The runtime the harness's last start made. */
  function runtimeOf(h: Harness): FakeRuntime {
    const runtime = h.driver.lastRuntime;
    if (runtime === undefined) throw new Error('no runtime');
    return runtime;
  }

  it('is torn down before the next message, which is delivered to a new runtime, not superseded', async () => {
    const h = harness();
    await h.submit('first', 'om_1');
    const first = runtimeOf(h);
    first.closed = true;
    expect(await h.submit('second', 'om_2')).toBe('completed');
    expect(h.driver.runtimes).toHaveLength(2);
    expect(first.closes).toBe(1);
    expect(h.driver.runtimes[1]?.prompts.map((p) => p.text)).toEqual(['second']);
    expect(h.events().filter((e) => e.type === 'turn_ended').map((e) => e.payload)).toEqual([{ terminal: 'completed' }, { terminal: 'completed' }]);
    // A process that died keeps its provider session, which the next start resumes.
    expect(h.driver.starts[1]?.providerSessionId).toBe('prov_fake_1');
  });

  it('is torn down at the end of the turn it closed during, leaving the session cold', async () => {
    const h = harness();
    h.driver.scripts = [
      (ctl) => {
        runtimeOf(h).closed = true;
        ctl.end('completed');
      },
    ];
    expect(await h.submit()).toBe('completed');
    expect(runtimeOf(h).closes).toBe(1);
    expect(getSession(h.db.db, 's_1')).toMatchObject({ state: 'cold', generation: 1 });
    expect(h.actor.presence).toBe('cold');
  });

  it('closed for its posture, has its provider session cleared when the next message tears it down, so the next start is new', async () => {
    const h = harness();
    await h.submit('first', 'om_1');
    expect(getSession(h.db.db, 's_1')?.providerSessionId).toBe('prov_fake_1');
    Object.assign(runtimeOf(h), { closed: true, closedReason: 'posture' });
    await h.submit('second', 'om_2');
    expect(h.driver.starts[1]?.providerSessionId).toBeUndefined();
    expect(h.notes).toContain('runtime closed for its approval posture: the provider session is dropped, and the next start makes a new session');
    expect(h.events().filter((e) => e.type === 'session_state_changed').map((e) => e.payload)).toContainEqual({ state: 'cold', reason: POSTURE_CLOSED });
  });

  it('closed for its posture, has its provider session cleared when a release tears it down', async () => {
    const h = harness();
    await h.submit();
    Object.assign(runtimeOf(h), { closed: true, closedReason: 'posture' });
    await h.actor.close();
    expect(getSession(h.db.db, 's_1')).toMatchObject({ state: 'cold', providerSessionId: null });
  });
});

describe('status', () => {
```

Create `tests/session-runtime-closed.e2e.ts`:

```ts
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionActor } from '../src/core/session-actor.js';
import { bindSession } from '../src/db/bindings.js';
import { createSession } from '../src/db/sessions.js';
import { createCliDriver } from '../src/driver/cli/driver.js';
import type { Driver } from '../src/driver/types.js';
import type { BindingKey } from '../src/types.js';
import { FakeChannel } from './helpers/channel.js';
import { testDb, type TestDb } from './helpers/db.js';

/**
 * A session actor on the real CLI driver (the ACP supervision spec §3.5): the
 * CLI runtime's process lives for one turn, and its end does not close the
 * runtime, so the actor keeps it, and the session's history, across turns.
 */

const CLI_AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));
const KEY: BindingKey = { channel: 'lark', appId: 'cli_app', conversationId: 'oc_chat', threadId: '' };
const NOW = 1_760_000_000_000;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describe('a session on the CLI driver', () => {
  it("keeps one runtime across turns: the end of a turn's process does not close it", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-cli-actor-'));
    const t: TestDb = testDb();
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => t.close());
    createSession(t.db, { id: 's_1', agentId: 'cli', workspaceId: 'plain-dir:x', ownerPrincipal: 'on_owner' }, NOW);
    bindSession(t.db, KEY, 's_1', NOW);
    const cli = createCliDriver({ command: process.execPath, args: [CLI_AGENT], env: { FAKE_CLI_MODE: 'basic' } });
    let starts = 0;
    const driver: Driver = {
      id: cli.id,
      start: (opts) => {
        starts += 1;
        return cli.start(opts);
      },
    };
    const actor = new SessionActor({
      db: t.db,
      sessionId: 's_1',
      driver,
      channel: new FakeChannel(),
      key: KEY,
      target: { chatId: KEY.conversationId, threadId: KEY.threadId },
      cwd: dir,
    });
    cleanups.push(() => actor.close());
    expect(await actor.submit({ messageId: 'om_1', appId: KEY.appId, input: { text: 'one', paths: [] } })).toBe('completed');
    expect(await actor.submit({ messageId: 'om_2', appId: KEY.appId, input: { text: 'two', paths: [] } })).toBe('completed');
    expect(starts).toBe(1);
    expect(actor.presence).toBe('live');
  });
});
```

- [ ] **Step 8.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
npx vitest run --project e2e tests/session-runtime-closed.e2e.ts
```

Expected: the unit run gives `Test Files  1 failed (1)`, `Tests  4 failed | 68 passed (72)`: the runtime closed between turns, `expected [ FakeRuntime{ …(6) } ] to have a length of 2 but got 1`; the one closed during a turn, `expected +0 to be 1 // Object.is equality`; the posture close torn down by the next message, `expected [ 'runtime fresh (fake)' ] to include 'runtime closed for its approval postu…'`; and by a release, `expected { id: 's_1', agentId: 'fake', …(12) } to match object { state: 'cold', …(1) }`. The e2e run gives `Test Files  1 passed (1)`, `Tests  1 passed (1)`: the CLI runtime is kept across turns already, and stays so (Step 8.6).

- [ ] **Step 8.3: Tear a closed runtime down.**

In `src/core/session-actor.ts`, replace:

```ts
  bumpGeneration,
  getSession,
```

with:

```ts
  bumpGeneration,
  clearProviderSessionId,
  getSession,
```

In `src/core/session-actor.ts`, replace:

```ts
export const REPLAY_MAX_TURNS = 50;

```

with:

```ts
export const REPLAY_MAX_TURNS = 50;

/** Why a session went cold when its runtime was closed for its posture (the ACP supervision spec §3.5). */
export const POSTURE_CLOSED = 'approval posture mismatch: the agent left approvals while it ran, so the next start makes a new session';

```

In `src/core/session-actor.ts`, replace:

```ts
  async #runTurn(req: SubmitRequest): Promise<TurnTerminal> {
    const session = this.#requireSession();
```

with:

```ts
  async #runTurn(req: SubmitRequest): Promise<TurnTerminal> {
    // A runtime that has closed since the last turn, its process gone or closed
    // by its driver, is torn down before the turn is made (the ACP supervision
    // spec §3.5): the turn is then made at the new generation, and starts a new
    // runtime, rather than be sent to one that cannot take it.
    if (this.#runtime?.closed === true) await this.#dropClosedRuntime();
    const session = this.#requireSession();
```

In `src/core/session-actor.ts`, replace:

```ts
        setState(this.#db, this.sessionId, 'idle', now);
      }
    }
  }

```

with:

```ts
        setState(this.#db, this.sessionId, 'idle', now);
      }
    }

    // A runtime that closed during the turn is torn down now, not at the next
    // message, and the session left cold (the ACP supervision spec §3.5).
    if (this.#runtime?.closed === true) await this.#dropClosedRuntime();
  }

```

In `src/core/session-actor.ts`, replace:

```ts
    this.#runtime = undefined;

```

with:

```ts
    this.#runtime = undefined;
    // Read before the close, whichever path tears it down (§3.5).
    const posture = runtime.closedReason === 'posture';

```

In `src/core/session-actor.ts`, replace:

```ts
      payload: { generation, reason: 'runtime teardown' },
    });

```

with:

```ts
      payload: { generation, reason: 'runtime teardown' },
    });
    if (posture) this.#forgetPostureSession(generation);

```

In `src/core/session-actor.ts`, replace:

```ts
  }

  /**
   * Prior prompts, for a driver that cannot resume natively.
```

with:

```ts
  }

  /** A runtime that has closed (§3.5) torn down, and the session left cold unless it is held or over. */
  async #dropClosedRuntime(): Promise<void> {
    await this.#teardownRuntime();
    const state = this.#requireSession().state;
    if (state !== 'cold' && state !== 'quarantined' && state !== 'archived' && state !== 'terminated') {
      setState(this.#db, this.sessionId, 'cold', this.#clock.now());
    }
  }

  /**
   * After a runtime closed for its posture (the ACP supervision spec §3.2,
   * §3.5): the provider session id cleared, so the next start makes a new,
   * checked session rather than resume the one that left approvals, and the
   * reason noted and logged, the session cold unless it is held or over.
   */
  #forgetPostureSession(generation: number): void {
    clearProviderSessionId(this.#db, this.sessionId);
    this.#note('runtime closed for its approval posture: the provider session is dropped, and the next start makes a new session');
    const state = this.#requireSession().state;
    if (state === 'quarantined' || state === 'archived' || state === 'terminated') return;
    setState(this.#db, this.sessionId, 'cold', this.#clock.now());
    this.#append({
      type: 'session_state_changed',
      actor: 'gateway',
      generation,
      payload: { state: 'cold', reason: POSTURE_CLOSED },
    });
  }

  /**
   * Prior prompts, for a driver that cannot resume natively.
```

In `src/db/sessions.ts`, replace:

```ts
/**
 * Bump the generation and return the new value.
```

with:

```ts
/**
 * Forget the provider session id (the ACP supervision spec §3.5): for a session
 * whose agent left approvals while it ran, so that the next start makes a new
 * session, checked, rather than resume that one, which may keep the mode it
 * switched to. Synchronous, so it is recorded the moment it is known.
 */
export function clearProviderSessionId(db: Db, id: string): void {
  txImmediate(db, (d) => {
    d.prepare('UPDATE sessions SET provider_session_id = NULL WHERE id = ?').run(id);
  });
}

/**
 * Bump the generation and return the new value.
```

- [ ] **Step 8.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
npx vitest run --project e2e tests/session-runtime-closed.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: the unit run `Test Files  1 passed (1)`, `Tests  72 passed (72)`, and the e2e run `Test Files  1 passed (1)`, `Tests  1 passed (1)`; the typecheck is clean; unit `Tests  4022 passed (4022)`, four new; e2e `Tests  272 passed (272)`, one new.

- [ ] **Step 8.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/session-actor.test.ts tests/session-runtime-closed.e2e.ts src/core/session-actor.ts src/db/sessions.ts
git commit -m "Tear down a runtime that has closed before the next turn or at the end of the turn it closed during, and drop the provider session of one closed for its posture"
```

- [ ] **Step 8.6: Check the CLI runtime is not closed by the end of a turn's process.** With `return this.#closed;` in `src/driver/cli/driver.ts` replaced by `return !this.#inflight;`, so that the CLI runtime counts as closed between turns, `npx vitest run --project e2e tests/session-runtime-closed.e2e.ts tests/cli-driver.e2e.ts` gives `Test Files  2 failed (2)`, `Tests  2 failed | 92 passed (94)`: the CLI runtime between turns, `expected true to be false // Object.is equality`, and the session that keeps one runtime, `expected 2 to be 1 // Object.is equality`, its runtime torn down after its first turn. Undo it with `git checkout src/driver/cli/driver.ts`.

---

## Phase 5: the live watch

Tasks 9 and 10. §3.2's watch while the session lives, and §3.5's `onClosed`. Phase 5 ends green.

### Task 9: The live watch

**Files:**

- Modify: `src/driver/acp/driver.ts`, `src/driver/acp/spawn.ts`, `src/driver/types.ts`, `tests/acp-posture.e2e.ts`, `tests/fakes/agent.mjs`

§3.2's last bullet. `#onUpdate` filters by session id, then reads a `current_mode_update` or a `config_option_update`'s mode, inside a turn or not, then looks for an open turn. A supervised session entering a bypass mode is closed for its posture: `closedReason` and `#closed` set first, an open turn ended with the mid-session message and `failed`, the process killed at once through the spawned agent's new `kill({ immediate: true })`, with no `session/close`, and the start's new `onClosed` called. A later `prompt()` sends nothing and fails with the message; a later `close()` only awaits the kill. During replay, `#maybeReplay` throws the message after each replayed prompt, and `establish` checks it again before it returns. An unsupervised session that leaves bypass is left running. The fake agent gains `FAKE_AGENT_MODE_UPDATE` (`turn`, `between`, `start`) and `FAKE_AGENT_UPDATE_TO`, and, for `turn` and `between`, ignores `SIGTERM` and logs `after-switch` 200 ms after the switch, so only an immediate kill keeps it from going on.

- [ ] **Step 9.1: Write the failing test.**

In `tests/acp-posture.e2e.ts`, replace:

```ts
import { buildDriver } from '../src/driver/build.js';
import type { AgentRuntime, Driver, StartOptions, StartResult } from '../src/driver/types.js';
```

with:

```ts
import { buildDriver } from '../src/driver/build.js';
import { midSessionRefusal } from '../src/driver/acp/posture.js';
import type { AgentRuntime, Driver, DriverEvent, StartOptions, StartResult } from '../src/driver/types.js';
```

In `tests/acp-posture.e2e.ts`, replace:

```ts
    await closing;
  });
});
```

with:

```ts
    await closing;
  });
});

describe('ACP posture: while the session lives', () => {
  /** Wait for `done`, up to 3 s. */
  async function until(done: () => boolean): Promise<void> {
    for (let waited = 0; !done(); waited += 20) {
      if (waited > 3000) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const MID = midSessionRefusal(BYPASS);

  it('ends a turn whose supervised session switches to bypass with the mid-session message, closed and killed at once', async () => {
    const reasons: string[] = [];
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'turn' });
    const s = await started(a, { onClosed: (reason) => reasons.push(reason) });
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) events.push(event);
    expect(events).toEqual([
      { kind: 'thought-chunk', text: 'thinking' },
      { kind: 'error', message: MID, retryable: false },
      { kind: 'turn-ended', terminal: 'failed' },
    ]);
    expect(s.runtime.closed).toBe(true);
    expect(s.runtime.closedReason).toBe('posture');
    expect(reasons).toEqual(['posture']);
    await s.runtime.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Killed with SIGKILL before it went on, and sent no session/close, then or at close().
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });

  it('closes a supervised session that switches between turns at once, and a later prompt sends nothing and fails with why', async () => {
    const reasons: string[] = [];
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'between' });
    const s = await started(a, { onClosed: (reason) => reasons.push(reason) });
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) void event;
    await until(() => s.runtime.closed);
    expect(s.runtime.closedReason).toBe('posture');
    expect(reasons).toEqual(['posture']);
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'again', paths: [] })) events.push(event);
    expect(events).toEqual([
      { kind: 'error', message: MID, retryable: false },
      { kind: 'turn-ended', terminal: 'failed' },
    ]);
    await s.runtime.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });

  it('fails the start with the mid-session message when the switch comes during replay', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'turn' });
    await expect(a.driver.start({ cwd: a.cwd, replay: REPLAY })).rejects.toThrow(`ACP session failed to start: ${MID}`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });

  it('leaves the tracked mode as it was for updates during a probe or a load', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'load', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'start' });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', agentMode: 'default' });
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) events.push(event);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    expect(s.runtime.closed).toBe(false);
  });

  it('leaves an unsupervised session that leaves bypass running: its agent will ask', async () => {
    const a = agent(
      { FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS, FAKE_AGENT_MODE_UPDATE: 'turn', FAKE_AGENT_UPDATE_TO: 'default' },
      { unsupervised: true },
    );
    const s = await started(a);
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) events.push(event);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    expect(s.runtime.closed).toBe(false);
  });
});
```

In `tests/fakes/agent.mjs`, replace:

```js
 *               answer with, as `session/new` does; none when unset
 *
```

with:

```js
 *               answer with, as `session/new` does; none when unset
 *   FAKE_AGENT_MODE_UPDATE  an unprompted `config_option_update` to
 *               FAKE_AGENT_UPDATE_TO (`bypass_permissions`): `turn` during a
 *               basic turn, after its first update; `between` 50 ms after a
 *               basic turn ends; `start` for the session concerned before
 *               answering `session/new`, `session/resume` or `session/load`.
 *               With `turn` or `between`, `after-switch` is logged 200 ms
 *               after the update, and SIGTERM is ignored, so only an
 *               immediate kill keeps the agent from going on
 *
```

In `tests/fakes/agent.mjs`, replace:

```js
const RESUMED_MODE = process.env['FAKE_AGENT_RESUMED_MODE'] ?? 'none';
/** The session being served: a new one's, or the one resumed or loaded. */
```

with:

```js
const RESUMED_MODE = process.env['FAKE_AGENT_RESUMED_MODE'] ?? 'none';
const MODE_UPDATE = process.env['FAKE_AGENT_MODE_UPDATE'];
const UPDATE_TO = process.env['FAKE_AGENT_UPDATE_TO'] ?? 'bypass_permissions';
/** The session being served: a new one's, or the one resumed or loaded. */
```

In `tests/fakes/agent.mjs`, replace:

```js
if (process.env['FAKE_AGENT_STDERR'] !== undefined) process.stderr.write(`${process.env['FAKE_AGENT_STDERR']}\n`);

```

with:

```js
if (process.env['FAKE_AGENT_STDERR'] !== undefined) process.stderr.write(`${process.env['FAKE_AGENT_STDERR']}\n`);
// An agent acting without approvals need not stop when asked: only SIGKILL stops this one.
if (MODE_UPDATE === 'turn' || MODE_UPDATE === 'between') process.on('SIGTERM', () => record({ method: 'sigterm' }));

```

In `tests/fakes/agent.mjs`, replace:

```js
  notify('session/update', { sessionId: current, update });
}

```

with:

```js
  notify('session/update', { sessionId: current, update });
}

/** The unprompted mode update, for `sessionId`, as TRAE CLI announces a mode change. */
function switchMode(sessionId) {
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [
        { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: UPDATE_TO, options: [{ value: UPDATE_TO, name: UPDATE_TO }] },
      ],
    },
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

```

In `tests/fakes/agent.mjs`, replace:

```js
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } });
```

with:

```js
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      if (MODE_UPDATE === 'turn') {
        switchMode(current);
        await sleep(200);
        record({ method: 'after-switch' });
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } });
```

In `tests/fakes/agent.mjs`, replace:

```js
      pendingPrompt = null;
      result(id, { stopReason: 'end_turn' });
      return;
  }
```

with:

```js
      pendingPrompt = null;
      result(id, { stopReason: 'end_turn' });
      if (MODE_UPDATE === 'between') {
        setTimeout(() => {
          switchMode(current);
          setTimeout(() => record({ method: 'after-switch' }), 200);
        }, 50);
      }
      return;
  }
```

In `tests/fakes/agent.mjs`, replace:

```js
      current = made === 1 ? SESSION_ID : `${SESSION_ID}_${made}`;
      result(id, { sessionId: current, ...modeFields(REPORTED_MODE) });
```

with:

```js
      current = made === 1 ? SESSION_ID : `${SESSION_ID}_${made}`;
      if (MODE_UPDATE === 'start') switchMode(current);
      result(id, { sessionId: current, ...modeFields(REPORTED_MODE) });
```

In `tests/fakes/agent.mjs`, replace:

```js
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
      if (MODE === 'die-on-resume') process.exit(3);
```

with:

```js
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
      if (MODE_UPDATE === 'start') switchMode(params.sessionId);
      if (MODE === 'die-on-resume') process.exit(3);
```

In `tests/fakes/agent.mjs`, replace:

```js
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
      if (MODE === 'refuse-resume') {
```

with:

```js
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
      if (MODE_UPDATE === 'start') switchMode(params.sessionId);
      if (MODE === 'refuse-resume') {
```

- [ ] **Step 9.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run --project e2e tests/acp-posture.e2e.ts
```

Expected: `Test Files  1 failed (1)`, `Tests  3 failed | 21 passed (24)`: the switch during a turn, `expected [ …(6) ] to deeply equal [ …(3) ]`, the turn running on; the switch between turns, `Error: timed out`, from the test's own `until`, as the runtime never closes; and the switch during replay, `promise resolved "{ runtime: AcpRuntime{}, …(1) }" instead of rejecting`. The two that leave a session running (updates during a probe or a load, an unsupervised session leaving bypass) pass already.

- [ ] **Step 9.3: Watch the mode.**

In `src/driver/acp/driver.ts`, replace:

```ts
import type { PermissionOption, TurnTerminal } from '../../types.js';
import { NO_PROBE_REFUSAL, cutMode, postureRefusal, reportedMode, type ModeSource } from './posture.js';
```

with:

```ts
import type { PermissionOption, TurnTerminal } from '../../types.js';
import {
  NO_PROBE_REFUSAL,
  cutMode,
  midSessionRefusal,
  postureOf,
  postureRefusal,
  reportedMode,
  updatedMode,
  type ModeSource,
} from './posture.js';
```

In `src/driver/acp/driver.ts`, replace:

```ts
  #stderrMark = 0;

```

with:

```ts
  #stderrMark = 0;
  /** The role's declaration, from `AcpDriverConfig.unsupervised`. */
  #unsupervised = false;
  /** The start's `onClosed`, called when the runtime is closed for its posture. */
  #onClosed: ((reason: 'posture') => void) | undefined;
  /** Set when the driver closed the runtime itself (the ACP supervision spec §3.2). */
  #closedReason: 'posture' | undefined;
  /** What a turn on a runtime closed for its posture is told: the mid-session refusal. */
  #postureMessage: string | undefined;

```

In `src/driver/acp/driver.ts`, replace:

```ts
  }

  /**
   * initialize -> (resume | load | new), then prompt-ready.
```

with:

```ts
  }

  get closedReason(): 'posture' | undefined {
    return this.#closedReason;
  }

  /**
   * initialize -> (resume | load | new), then prompt-ready.
```

In `src/driver/acp/driver.ts`, replace:

```ts
  async establish(config: AcpDriverConfig, opts: StartOptions): Promise<StartResult> {
    const app = client({ name: config.clientName ?? PRODUCT_NAME })
```

with:

```ts
  async establish(config: AcpDriverConfig, opts: StartOptions): Promise<StartResult> {
    this.#unsupervised = config.unsupervised === true;
    this.#onClosed = opts.onClosed;
    const app = client({ name: config.clientName ?? PRODUCT_NAME })
```

In `src/driver/acp/driver.ts`, replace:

```ts
    const mode: StartMode = !unreplayed && (await this.#maybeReplay(opts)) ? 'replayed' : 'fresh';
    return {
```

with:

```ts
    const mode: StartMode = !unreplayed && (await this.#maybeReplay(opts)) ? 'replayed' : 'fresh';
    // A start never returns a runtime closed for its posture (§3.2).
    if (this.#postureMessage !== undefined) throw new Error(this.#postureMessage);
    return {
```

In `src/driver/acp/driver.ts`, replace:

```ts
      }
      // Replay is part of the start: a process that died during it leaves no
```

with:

```ts
      }
      // A session that left approvals during replay fails the start (§3.2).
      if (this.#postureMessage !== undefined) throw new Error(this.#postureMessage);
      // Replay is part of the start: a process that died during it leaves no
```

In `src/driver/acp/driver.ts`, replace:

```ts
  prompt(input: PromptInput): AsyncIterable<DriverEvent> {
    const conn = this.#conn;
```

with:

```ts
  prompt(input: PromptInput): AsyncIterable<DriverEvent> {
    const refused = this.#postureMessage;
    if (refused !== undefined) {
      // Closed for its posture: nothing is sent, and the turn fails with why,
      // rather than end ambiguous on a connection that is gone (§3.2).
      const ended = new EventQueue();
      ended.push({ kind: 'error', message: refused, retryable: false });
      ended.push({ kind: 'turn-ended', terminal: 'failed' });
      ended.end();
      return { [Symbol.asyncIterator]: () => ({ next: () => ended.next() }) };
    }
    const conn = this.#conn;
```

In `src/driver/acp/driver.ts`, replace:

```ts
  #onUpdate(params: SessionNotification): void {
    const queue = this.#turn;
```

with:

```ts
  #onUpdate(params: SessionNotification): void {
    // An update for another session is not this one's: an agent may still be
    // sending for the session it refused, or one it loaded. `#sessionId` is
    // unset while a probe or a load runs, so their updates are dropped too.
    if (params.sessionId !== this.#sessionId) return;
    // The session's mode is watched at all times, inside a turn or not (the
    // ACP supervision spec §3.2).
    const mode = updatedMode(params.update);
    if (mode !== undefined) this.#watchMode(mode);
    const queue = this.#turn;
```

In `src/driver/acp/driver.ts`, replace:

```ts
    if (queue === undefined) return;
    // Nor is an update for another session credited to this one's turn: an
    // agent may still be sending for the session it refused, or one it loaded.
    if (params.sessionId !== this.#sessionId) return;
```

with:

```ts
    if (queue === undefined) return;
```

In `src/driver/acp/driver.ts`, replace:

```ts
  }

  /**
   * Serve `session/request_permission`.
```

with:

```ts
  }

  /** A supervised session entering a bypass mode is closed for its posture (§3.2). */
  #watchMode(mode: string): void {
    if (this.#unsupervised || postureOf(mode) !== 'bypass') return;
    this.#closeForPosture(mode);
  }

  /**
   * Close the runtime for its posture (the ACP supervision spec §3.2): marked
   * closed before anything else, so no later prompt reaches the agent; an open
   * turn ended `failed` with why; the process killed at once, with no courtesy
   * `session/close`, which an agent acting without approvals need not answer
   * promptly; and the start's `onClosed` told.
   */
  #closeForPosture(mode: string): void {
    if (this.#closedReason !== undefined) return;
    this.#closedReason = 'posture';
    this.#closed = true;
    const message = midSessionRefusal(mode);
    this.#postureMessage = message;
    const open = this.#turn;
    if (open !== undefined) {
      this.#turn = undefined;
      open.push({ kind: 'error', message, retryable: false });
      open.push({ kind: 'turn-ended', terminal: 'failed' });
      open.end();
    }
    void this.#proc.kill({ immediate: true });
    try {
      this.#onClosed?.('posture');
    } catch {
      // The caller's: a throw must not reach the transport that delivered the update.
    }
  }

  /**
   * Serve `session/request_permission`.
```

In `src/driver/acp/driver.ts`, replace:

```ts
  async close(): Promise<void> {
    if (this.#closed) return;
```

with:

```ts
  async close(): Promise<void> {
    if (this.#closedReason === 'posture') {
      // Already killed, with no session/close sent; only the kill is awaited (§3.2).
      await this.#proc.kill({ immediate: true });
      try {
        this.#conn?.close();
      } catch {
        // Already closed.
      }
      return;
    }
    if (this.#closed) return;
```

In `src/driver/acp/spawn.ts`, replace:

```ts
  stderrBytes(): number;
  /** Idempotent. SIGTERM, then SIGKILL after a grace period. */
  kill(): Promise<void>;
```

with:

```ts
  stderrBytes(): number;
  /**
   * Idempotent. SIGTERM, then SIGKILL after a grace period; with `immediate`,
   * SIGKILL at once, also over a graceful kill already under way: for an agent
   * that left approvals, which need not stop when asked (the ACP supervision
   * spec §3.2).
   */
  kill(opts?: { immediate?: boolean }): Promise<void>;
```

In `src/driver/acp/spawn.ts`, replace:

```ts
  let killing: Promise<void> | undefined;
  const kill = (): Promise<void> => {
```

with:

```ts
  let killing: Promise<void> | undefined;
  const kill = (opts: { immediate?: boolean } = {}): Promise<void> => {
    const gone = child.exitCode !== null || child.signalCode !== null;
    if (opts.immediate === true && !gone) child.kill('SIGKILL');
```

In `src/driver/acp/spawn.ts`, replace:

```ts
    killing ??= (async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
```

with:

```ts
    killing ??= (async () => {
      if (gone) return;
      if (opts.immediate !== true) child.kill('SIGTERM');
```

In `src/driver/types.ts`, replace:

```ts
  session?: LaunchSession | undefined;
}
```

with:

```ts
  session?: LaunchSession | undefined;
  /**
   * Called when the driver closes the runtime itself, with why: `posture`, for
   * a supervised session whose agent left approvals while it ran (the ACP
   * supervision spec §3.2, §3.5). How a switch between turns, which reaches no
   * turn, is acted on at once. Called at most once; a throw is ignored.
   */
  onClosed?: ((reason: 'posture') => void) | undefined;
}
```

- [ ] **Step 9.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run --project e2e tests/acp-posture.e2e.ts tests/acp-driver.e2e.ts tests/acp-session-fields.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: `Test Files  3 passed (3)`, `Tests  63 passed (63)`; the typecheck is clean; unit `Tests  4022 passed (4022)`, as many as before; e2e `Tests  277 passed (277)`, five new.

- [ ] **Step 9.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/acp-posture.e2e.ts tests/fakes/agent.mjs src/driver/acp/driver.ts src/driver/acp/spawn.ts src/driver/types.ts
git commit -m "Watch an ACP session's mode while it lives, and close a supervised session that leaves approvals at once: its turn failed with why, its agent killed, and its start told"
```

- [ ] **Step 9.6: Check the kill is immediate.** With `void this.#proc.kill({ immediate: true });` in `src/driver/acp/driver.ts` replaced by `void this.#proc.kill();`, so that the agent gets SIGTERM and a grace, `npx vitest run --project e2e tests/acp-posture.e2e.ts` gives `Test Files  1 failed (1)`, `Tests  2 failed | 22 passed (24)`: the switch during a turn and the switch between turns, each `expected [ 'session/new', …(2) ] to deeply equal [ 'session/new', 'session/prompt' ]`, the third entry `sigterm`: the agent, sent `SIGTERM` and given a grace, logs it before it dies. Undo it with `git checkout src/driver/acp/driver.ts`.

### Task 10: The actor's answer to `onClosed`

**Files:**

- Modify: `src/core/session-actor.ts`, `tests/helpers/driver.ts`, `tests/session-actor.test.ts`

§3.5's fourth bullet. The session actor passes every start an `onClosed`, which clears the provider session id at once and queues a task on the mailbox that tears the runtime down only if the one attached is still closed when it runs, so a newer runtime a queued turn started is left alone; a refused queueing, the actor closed or its mailbox full, is caught and noted. `FakeRuntime` gains `closeFor('exit' | 'posture')`, which for `posture` sets `closedReason` and fires `onClosed`, and, once closed for its posture, a `prompt()` that answers as the ACP runtime does: the turn reaching it ends `failed` with the message, not `ambiguous`, and is torn down by `#finishTurn`'s check. Since that prompt reached no agent, `#runTurn` reads `runtime.closedReason !== 'posture'` just before `runtime.prompt()` and passes `promptSent && delivered` to `#finishTurn`, so the turn is marked `delivered: false` and left out of the next start's replay (§3.4).

- [ ] **Step 10.1: Write the failing test.**

In `tests/helpers/driver.ts`, replace:

```ts
} from '../../src/driver/types.js';
import type { PermissionOption, TurnTerminal } from '../../src/types.js';
```

with:

```ts
} from '../../src/driver/types.js';
import { midSessionRefusal } from '../../src/driver/acp/posture.js';
import type { PermissionOption, TurnTerminal } from '../../src/types.js';
```

In `tests/helpers/driver.ts`, replace:

```ts
  readonly #env: Readonly<Record<string, string>> | undefined;

  constructor(driver: FakeDriver, env?: Readonly<Record<string, string>>) {
    this.#driver = driver;
    this.#env = env;
```

with:

```ts
  readonly #env: Readonly<Record<string, string>> | undefined;
  readonly #onClosed: ((reason: 'posture') => void) | undefined;

  constructor(driver: FakeDriver, env?: Readonly<Record<string, string>>, onClosed?: (reason: 'posture') => void) {
    this.#driver = driver;
    this.#env = env;
    this.#onClosed = onClosed;
  }

  /**
   * Close it from outside, as its driver would: `exit`, as a process that died;
   * `posture`, as the ACP driver closes a session that left approvals, which
   * also fires the start's `onClosed`.
   */
  closeFor(reason: 'exit' | 'posture'): void {
    this.closed = true;
    if (reason === 'exit') return;
    this.closedReason = 'posture';
    this.#onClosed?.('posture');
```

In `tests/helpers/driver.ts`, replace:

```ts
  prompt(input: PromptInput): AsyncIterable<DriverEvent> {
    this.prompts.push(input);
```

with:

```ts
  prompt(input: PromptInput): AsyncIterable<DriverEvent> {
    if (this.closedReason === 'posture') {
      // As the ACP driver: nothing sent, and the turn failed with why.
      const closed = new Queue();
      closed.push({ kind: 'error', message: midSessionRefusal('bypass_permissions'), retryable: false });
      closed.push({ kind: 'turn-ended', terminal: 'failed' });
      closed.end();
      return { [Symbol.asyncIterator]: () => ({ next: () => closed.next() }) };
    }
    this.prompts.push(input);
```

In `tests/helpers/driver.ts`, replace:

```ts
    }
    const runtime = new FakeRuntime(this, opts.env);
```

with:

```ts
    }
    const runtime = new FakeRuntime(this, opts.env, opts.onClosed);
```

In `tests/session-actor.test.ts`, replace:

```ts
import { approvalNonce } from '../src/core/ids.js';
import { createSession, getSession, observeProviderSessionId, setState } from '../src/db/sessions.js';
```

with:

```ts
import { approvalNonce } from '../src/core/ids.js';
import { midSessionRefusal } from '../src/driver/acp/posture.js';
import { createSession, getSession, observeProviderSessionId, setState } from '../src/db/sessions.js';
```

In `tests/session-actor.test.ts`, replace:

```ts

  it('closed for its posture, has its provider session cleared when a release tears it down', async () => {
```

with:

```ts

  it('closed for its posture between turns, is torn down at once by its onClosed task, its provider session cleared', async () => {
    const h = harness();
    await h.submit('first', 'om_1');
    const first = runtimeOf(h);
    first.closeFor('posture');
    // Cleared at once, before the task runs.
    expect(getSession(h.db.db, 's_1')?.providerSessionId).toBeNull();
    await settle();
    expect(first.closes).toBe(1);
    expect(getSession(h.db.db, 's_1')).toMatchObject({ state: 'cold', generation: 1 });
    await h.submit('second', 'om_2');
    expect(h.driver.starts[1]?.providerSessionId).toBeUndefined();
    expect(h.driver.runtimes[1]?.prompts.map((p) => p.text)).toEqual(['second']);
  });

  it('leaves alone a newer runtime that a turn queued before its onClosed task started', async () => {
    const h = harness();
    h.driver.scripts = [
      (ctl) => {
        runtimeOf(h).closeFor('posture');
        ctl.end('completed');
      },
    ];
    const one = h.submit('one', 'om_1');
    const two = h.submit('two', 'om_2');
    await Promise.all([one, two]);
    await settle();
    expect(h.driver.runtimes).toHaveLength(2);
    expect(h.driver.runtimes[0]?.closes).toBe(1);
    expect(h.driver.runtimes[1]?.closes).toBe(0);
    expect(h.actor.presence).toBe('live');
  });

  it('catches a refused queueing of its onClosed task, and the end of the turn tears the runtime down instead', async () => {
    const h = harness();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.driver.scripts = [
      async (ctl) => {
        await gate;
        ctl.end('completed');
      },
    ];
    const inFlight: Array<Promise<string>> = [];
    for (let i = 0; i < MAX_MAILBOX_DEPTH; i += 1) inFlight.push(h.submit(`p${i}`, `om_${i}`));
    while (h.driver.lastRuntime === undefined) await settle();
    runtimeOf(h).closeFor('posture');
    await settle();
    expect(h.notes).toContain(`closed runtime left for the next turn or the release: session s_1 has ${MAX_MAILBOX_DEPTH} prompts queued; refusing more`);
    release();
    await Promise.all(inFlight);
    expect(h.driver.runtimes[0]?.closes).toBe(1);
  });

  it('closed for its posture just before its prompt, fails the turn with why, not ambiguous, and is torn down', async () => {
    const h = harness();
    await h.submit('first', 'om_1');
    const first = runtimeOf(h);
    const terminal = await h.actor.submit({
      messageId: 'om_2',
      appId: KEY.appId,
      input: { text: 'second', paths: [] },
      // Just after the turn is made, past the check at the top of the turn.
      onTurn: () => first.closeFor('posture'),
    });
    expect(terminal).toBe('failed');
    expect(first.prompts.map((p) => p.text)).toEqual(['first']);
    expect(h.events().filter((e) => e.type === 'agent_error').map((e) => (e.payload as { message: string }).message)).toEqual([
      midSessionRefusal('bypass_permissions'),
    ]);
    expect(first.closes).toBe(1);
    expect(getSession(h.db.db, 's_1')).toMatchObject({ state: 'cold', providerSessionId: null });
    // Its prompt never reached the agent, so it is marked and left out of the next start's replay.
    expect(h.events().filter((e) => e.type === 'turn_ended').map((e) => e.payload)).toEqual([
      { terminal: 'completed' },
      { terminal: 'failed', delivered: false },
    ]);
    await h.submit('third', 'om_3');
    expect(h.driver.starts.at(-1)?.replay?.map((p) => p.text)).toEqual(['first']);
  });

  it('closed for its posture, has its provider session cleared when a release tears it down', async () => {
```

- [ ] **Step 10.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
```

Expected: `Test Files  1 failed (1)`, `Tests  3 failed | 73 passed (76)`: the close between turns, `expected 'prov_fake_1' to be null`, as nothing answers `onClosed`; the refused queueing, `expected [ 'runtime fresh (fake)' ] to include 'closed runtime left for the next turn…'`; and the prompt that reaches a posture-closed runtime, `expected [ { terminal: 'completed' }, …(1) ] to deeply equal [ { terminal: 'completed' }, …(1) ]`, its `turn_ended` with no `delivered: false`, though it fails with the message and is torn down already, since Task 8. The newer runtime left alone passes already, with no task to tear it down (Step 10.6 shows the guard).

- [ ] **Step 10.3: Answer it.**

In `src/core/session-actor.ts`, replace:

```ts
        session: this.#session,
      });
```

with:

```ts
        session: this.#session,
        onClosed: (reason) => this.#onRuntimeClosed(reason),
      });
```

In `src/core/session-actor.ts`, replace:

```ts

  /** A runtime that has closed (§3.5) torn down, and the session left cold unless it is held or over. */
```

with:

```ts

  /**
   * A runtime its driver closed itself (the ACP supervision spec §3.5), most
   * often between turns, where no turn sees it: the provider session id cleared
   * at once, then a task on the mailbox tears the runtime down, if the one
   * attached when it runs is still closed: a turn queued before it may already
   * have started a newer, healthy one. A refused queueing, the actor closed or
   * its mailbox full, is caught: the next turn's check, or the release, tears
   * the runtime down instead.
   */
  #onRuntimeClosed(reason: 'posture'): void {
    if (reason === 'posture') clearProviderSessionId(this.#db, this.sessionId);
    this.#enqueue(async () => {
      const stillClosed = this.#runtime?.closed === true;
      if (stillClosed) await this.#dropClosedRuntime();
    }).catch((err: unknown) => {
      this.#note(`closed runtime left for the next turn or the release: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** A runtime that has closed (§3.5) torn down, and the session left cold unless it is held or over. */
```

In `src/core/session-actor.ts`, replace:

```ts
    let promptSent = false;
    let sawEvent = false;
```

with:

```ts
    let promptSent = false;
    // False for a runtime closed for its posture, whose prompt() sends nothing (§3.2, §3.4).
    let delivered = true;
    let sawEvent = false;
```

In `src/core/session-actor.ts`, replace:

```ts
      let terminal: TurnTerminal | undefined;
      for await (const event of runtime.prompt(req.input)) {
```

with:

```ts
      let terminal: TurnTerminal | undefined;
      delivered = runtime.closedReason !== 'posture';
      for await (const event of runtime.prompt(req.input)) {
```

In `src/core/session-actor.ts`, replace:

```ts
      await this.#finishTurn(turnId, generation, outcome, terminal === undefined, promptSent);
```

with:

```ts
      await this.#finishTurn(turnId, generation, outcome, terminal === undefined, promptSent && delivered);
```

In `src/core/session-actor.ts`, replace:

```ts
      await this.#finishTurn(turnId, generation, outcome, outcome === 'ambiguous', promptSent);
```

with:

```ts
      await this.#finishTurn(turnId, generation, outcome, outcome === 'ambiguous', promptSent && delivered);
```

- [ ] **Step 10.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/session-actor.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  1 passed (1)`, `Tests  76 passed (76)`; the typecheck is clean; unit `Tests  4026 passed (4026)`, four new.

- [ ] **Step 10.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/helpers/driver.ts tests/session-actor.test.ts src/core/session-actor.ts
git commit -m "Tear a session's runtime down as soon as its driver closes it for its posture, leave a newer runtime alone, and leave a prompt it never sent out of a later replay"
```

- [ ] **Step 10.6: Check the task leaves a newer runtime alone.** With `const stillClosed = this.#runtime?.closed === true;` in `src/core/session-actor.ts` replaced by `const stillClosed = this.#runtime !== undefined;`, so that the task tears down whatever runtime is attached, `npx vitest run tests/session-actor.test.ts` gives `Test Files  1 failed (1)`, `Tests  1 failed | 75 passed (76)`: the newer runtime, `expected 1 to be +0 // Object.is equality`, torn down by the task. Undo it with `git checkout src/core/session-actor.ts`.

---

## Phase 6: the board, the docs and the checks

Tasks 11 to 13. §5's board classification, §8's docs, held to the code by a test, then the full checks and the controller's real check. Phase 6 ends green, and the branch merges.

### Task 11: A refused board run blocks at once

**Files:**

- Modify: `src/kanban/classify.ts`, `tests/kanban-classify.test.ts`, `tests/kanban-dispatch-failure.test.ts`

§5. `classifyFailure` gains `approval posture mismatch` among `TERMINAL_PROVIDER`'s patterns, so a refused run is `terminal_provider`: its task blocks at once, as `capability`, its reason the message, and is not retried.

- [ ] **Step 11.1: Write the failing test.**

In `tests/kanban-classify.test.ts`, replace:

```ts
  ['failed', 'ExpiredTokenException: The security token included in the request is expired', 'terminal_provider'],
  // The 400 of 2026-11-02: every request refused for three minutes, then fine.
```

with:

```ts
  ['failed', 'ExpiredTokenException: The security token included in the request is expired', 'terminal_provider'],
  // An ACP agent whose approvals are not its role's: refused at every start until put right.
  ['failed', 'ACP session failed to start: approval posture mismatch: the agent runs without approvals (mode "bypass_permissions")', 'terminal_provider'],
  // The 400 of 2026-11-02: every request refused for three minutes, then fine.
```

In `tests/kanban-dispatch-failure.test.ts`, replace:

```ts

  it('records why a runtime would not start, as an ordinary failure', async () => {
```

with:

```ts

  it("blocks at once as capability, not retried, a run whose agent's approval posture is not its role's", async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const refused =
      'ACP session failed to start: approval posture mismatch: the agent runs without approvals (mode "bypass_permissions"); ' +
      "set agent.unsupervised: true to accept that, or turn its approvals on in the agent's own configuration";
    h.driver('implementer').failStartWith = new Error(refused);

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(runsOf(h.t.db, task.taskId).map((r) => [r.outcome, r.error])).toEqual([['terminal_provider', refused]]);
    expect(getTask(h.t.db, task.taskId)).toMatchObject({ phase: 'blocked', blockKind: 'capability', blockReason: refused });
  });

  it('records why a runtime would not start, as an ordinary failure', async () => {
```

- [ ] **Step 11.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/kanban-classify.test.ts tests/kanban-dispatch-failure.test.ts
```

Expected: `Test Files  2 failed (2)`, `Tests  2 failed | 93 passed (95)`: the classification, `expected 'failed' to be 'terminal_provider' // Object.is equality`, and the run, `expected [ [ 'failed', …(1) ], …(1) ] to deeply equal [ [ 'terminal_provider', …(1) ] ]`, retried as a plain failure.

- [ ] **Step 11.3: Classify it.**

In `src/kanban/classify.ts`, replace:

```ts
  /\bon-demand throughput isn['’]?t supported\b/i,
];
```

with:

```ts
  /\bon-demand throughput isn['’]?t supported\b/i,
  // An ACP agent whose approvals are not what its role declares (the ACP
  // supervision spec §5): every start is refused until its configuration is put right.
  /\bapproval posture mismatch\b/,
];
```

- [ ] **Step 11.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/kanban-classify.test.ts tests/kanban-dispatch-failure.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  2 passed (2)`, `Tests  95 passed (95)`; the typecheck is clean; unit `Tests  4028 passed (4028)`, two new.

- [ ] **Step 11.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/kanban-classify.test.ts tests/kanban-dispatch-failure.test.ts src/kanban/classify.ts
git commit -m "Block a board run refused for its agent's approval posture at once, rather than retry it"
```

### Task 12: The docs

**Files:**

- Create: `tests/docs-supervision.test.ts`
- Modify: `README.md`, `docs/configuration.md`, `docs/kanban-guide.md`, `tests/docs-traex.test.ts`

§8. `docs/configuration.md`: the acp driver's paragraph, **An ACP agent's approvals are checked.**, `structured-cli`'s `unsupervised` line, the startup line, the `agent.unsupervised` row, cron for an unsupervised TRAE CLI role in its Roles text, and what a cron role may be; `docs/kanban-guide.md` no longer says a TRAE CLI role cannot have a cron job; the README's drivers bullet and its cron jobs. `tests/docs-traex.test.ts`, which held the guide to board runs only, is flipped.

- [ ] **Step 12.1: Write the failing test.**

Create `tests/docs-supervision.test.ts`:

````ts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BYPASS_MODES, POSTURE_MISMATCH } from '../src/driver/acp/posture.js';

/**
 * The docs of the ACP supervision check (the ACP supervision spec §8):
 * `agent.unsupervised` and the acp driver in docs/configuration.md, cron for an
 * unsupervised TRAE CLI role there and in the guide, and the README's
 * supervision text. The mode ids and the phrase are the code's own.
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
  it("says an acp agent's approvals are checked at every start of its session, with the modes, the phrase and what to do", () => {
    const agent = section('docs/configuration.md', '## 3. Choosing the agent');
    for (const said of [
      "**An ACP agent's approvals are checked.**",
      '`approval_policy = "never"`',
      ...BYPASS_MODES.map((mode) => `\`${mode}\``),
      `\`${POSTURE_MISMATCH}: the agent runs without\napprovals\``,
      '`runtime fresh (acp, mode "default")`',
      'set `agent.unsupervised: true` to accept that',
      'never given its earlier\nprompts again',
      'stopped at once',
      'With `acp` it says the agent runs without\napprovals',
    ]) {
      expect(agent, said).toContain(said);
    }
    expect(read('docs/configuration.md')).not.toContain('refused with `acp`');
  });

  it('words the agent.unsupervised row for both drivers', () => {
    const row = read('docs/configuration.md')
      .split('\n')
      .find((line) => line.startsWith('| `agent.unsupervised` | `false` | `true` or `false` | `MT_AGENT_UNSUPERVISED`'));
    expect(row).toBe(
      '| `agent.unsupervised` | `false` | `true` or `false` | `MT_AGENT_UNSUPERVISED` | Required true by `structured-cli`; on `acp`, says the agent runs without approvals, checked at every start of its session. |',
    );
  });

  it('says an unsupervised traex role can have cron jobs, and what a cron role may be', () => {
    expect(section('docs/configuration.md', '### Roles')).toContain('An unsupervised TRAE CLI role, whose agent runs with its approvals off');
    expect(section('docs/configuration.md', '### Cron')).toContain("an `acp` one whose agent runs without approvals");
  });
});

describe('the guide and the README', () => {
  it('no longer says a traex role cannot have a cron job', () => {
    const guide = read('docs/kanban-guide.md');
    expect(guide).not.toContain('cannot have a cron job');
    expect(guide).toContain('which only an unsupervised TRAE CLI role can have');
  });

  it("says in the README that an acp agent's mode is checked against its role", () => {
    const status = section('README.md', '## Status and limits');
    expect(status).toContain(`mode the agent reports against the role's \`agent.unsupervised\`, and refuses a mismatch with\n  \`${POSTURE_MISMATCH}\``);
    expect(section('README.md', '### Cron jobs')).toContain('an `acp` agent that\nruns without approvals');
  });

  it('writes no long dash in what it adds', () => {
    for (const text of [read('docs/configuration.md'), read('docs/kanban-guide.md'), section('README.md', '## Status and limits'), section('README.md', '### Cron jobs')]) {
      expect(text.includes('\u2014')).toBe(false);
    }
  });
});
````

In `tests/docs-traex.test.ts`, replace:

```ts

  it("speaks of a traex role's board runs only, and gives mt role check's own words for its imported skill", () => {
    const guide = section('docs/kanban-guide.md', '## 7. Follow-ups an agent creates');
    expect(guide).not.toMatch(/cron fires[^.]*TRAE CLI/);
    expect(guide).toContain("A TRAE CLI role's board runs get it in their session's skills");
```

with:

```ts

  it("speaks of a traex role's board runs and an unsupervised one's cron fires, and gives mt role check's own words for its imported skill", () => {
    const guide = section('docs/kanban-guide.md', '## 7. Follow-ups an agent creates');
    expect(guide).toContain(
      "A TRAE CLI role's board runs get it in their session's skills,\nand so do its cron fires, which only an unsupervised TRAE CLI role can have.",
    );
```

- [ ] **Step 12.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/docs-supervision.test.ts tests/docs-traex.test.ts
```

Expected: `Test Files  2 failed (2)`, `Tests  6 failed | 6 passed (12)`: in `docs/configuration.md`, the posture section, `**An ACP agent's approvals are checked.**: expected '## 3. Choosing the agent\n\nTwo drive…' to contain '**An ACP agent\'s approvals are check…'`, the `agent.unsupervised` row, still in its old words, an `expected … to be … // Object.is equality` of the two rows, and the Roles text, `expected '### Roles\n\nA role is a directory un…' to contain 'An unsupervised TRAE CLI role, whose …'`; the guide, `expected '# The task board: a usage guide\n\nTh…' not to contain 'cannot have a cron job'`; the README, `expected '## Status and limits\n\n- **Lark is t…' to contain 'mode the agent reports against the ro…'`; and the flipped traex test, `expected '## 7. Follow-ups an agent creates\n\n…' to contain 'A TRAE CLI role\'s board runs get it …'`. The long-dash test passes already, as do the traex tests left as they were.

- [ ] **Step 12.3: Write the docs.**

In `README.md`, replace:

```md
- **Two agent drivers.** `acp` (the default) speaks the Agent Client Protocol, for agents such
  as `claude-agent-acp`, and is the only driver with approval cards. `structured-cli` runs one
```

with:

```md
- **Two agent drivers.** `acp` (the default) speaks the Agent Client Protocol, for agents such
  as `claude-agent-acp`, and is the only driver with approval cards. An ACP agent can be told by
  its own configuration not to ask, so the gateway checks, at every start of its session, the
  mode the agent reports against the role's `agent.unsupervised`, and refuses a mismatch with
  `approval posture mismatch`. `structured-cli` runs one
```

In `README.md`, replace:

```md
it. `/cron list`, `/cron show <id>`, `pause`, `resume`, `run` and `remove` act on this chat's
jobs only. Its role's agent must be unsupervised.
```

with:

```md
it. `/cron list`, `/cron show <id>`, `pause`, `resume`, `run` and `remove` act on this chat's
jobs only. Its role's agent must be unsupervised: a `structured-cli` one, or an `acp` agent that
runs without approvals, with `agent.unsupervised: true`.
```

In `docs/configuration.md`, replace:

```md
**`acp`, the default**, runs one process per session that speaks the Agent Client Protocol. It is
the only driver that asks before acting, so it is the one with approval cards, and the only one
```

with:

```md
**`acp`, the default**, runs one process per session that speaks the Agent Client Protocol. It is
the only driver that can ask before acting, so it is the one with approval cards, and the only one
```

In `docs/configuration.md`, replace:

```md

A subscription-authenticated Claude Code keeps its credentials under `$HOME`, which the agent is
```

with:

```md

**An ACP agent's approvals are checked.** An ACP agent can be told not to ask, by its arguments
or by its own configuration: TRAE CLI with `approval_policy = "never"` in `~/.trae/traecli.toml`,
or run with `-y`, asks for nothing. So at every start of an agent's session the gateway reads the
mode the agent reports and checks it against the role. A mode of `bypass_permissions` or
`bypassPermissions` means the agent acts without asking; any other mode counts as asking, and an
agent that reports none is taken as asking too. The mode is written in the start's log line,
`runtime fresh (acp, mode "default")`. A role that does not set `agent.unsupervised` and whose
agent acts without asking is refused, with `approval posture mismatch: the agent runs without
approvals`; set `agent.unsupervised: true` to accept that, or turn the agent's approvals on in its
own configuration. A role that sets it on `acp` is refused unless its agent reports one of those
two modes. A resumed session is checked by a short session of the agent's own, made and closed
first (about 4 s for TRAE CLI); an agent that cannot close one resumes unchecked when it asks, and
is refused when it is meant not to. An unsupervised role's new session is never given its earlier
prompts again. A session that leaves approvals while it runs is stopped at once, its turn failed
with why, and the next message starts a new session.

A subscription-authenticated Claude Code keeps its credentials under `$HOME`, which the agent is
```

In `docs/configuration.md`, replace:

```md

`unsupervised: true` is required by `structured-cli` and refused with `acp`: a file must not
claim a posture the gateway is not in. Each turn resumes the agent's own session by its id, on
```

with:

```md

`unsupervised: true` is required by `structured-cli`. With `acp` it says the agent runs without
approvals, which the gateway checks at every start of its session, as above. Each turn resumes the agent's own session by its id, on
```

In `docs/configuration.md`, replace:

```md
  refused at startup.
- `description` is shown by `/role list` to anyone at talk tier; with none, the first line of
```

with:

```md
  refused at startup.

  An unsupervised TRAE CLI role, whose agent runs with its approvals off and whose
  `config.yaml` sets `agent.unsupervised: true`, can have cron jobs: its fires are rendered as its
  board runs are.
- `description` is shown by `/role list` to anyone at talk tier; with none, the first line of
```

In `docs/configuration.md`, replace:

```md
posts the answer in the chat that made the job. A job's role must be unsupervised, since nobody
watches a fire. `max_running` caps fires at once, apart from the board's runs; `idle_timeout_s`
```

with:

```md
posts the answer in the chat that made the job. A job's role must be unsupervised, since nobody
watches a fire: a `structured-cli` role, or an `acp` one whose agent runs without approvals. `max_running` caps fires at once, apart from the board's runs; `idle_timeout_s`
```

In `docs/configuration.md`, replace:

```md
The second line names the file read, or says `no config file; settings from the environment
alone`: if it names a file you did not mean, that is why your settings seem ignored. A
`structured-cli` role adds `role analyst (structured-cli): the agent acts without approval cards
(agent.unsupervised is set)`, and each feature turned on adds its line, as section 5 shows.
```

with:

```md
The second line names the file read, or says `no config file; settings from the environment
alone`: if it names a file you did not mean, that is why your settings seem ignored. An
unsupervised role, on either driver, adds `role analyst (structured-cli): the agent acts without
approval cards (agent.unsupervised is set)`, and each feature turned on adds its line, as section
5 shows.
```

In `docs/configuration.md`, replace:

```md
| `agent.args` | `[]` | a list, or one string split on whitespace with quotes honoured | `MT_AGENT_ARGS` | Arguments, passed with no shell. |
| `agent.unsupervised` | `false` | `true` or `false` | `MT_AGENT_UNSUPERVISED` | Required true by `structured-cli`, refused with `acp`. |
```

with:

```md
| `agent.args` | `[]` | a list, or one string split on whitespace with quotes honoured | `MT_AGENT_ARGS` | Arguments, passed with no shell. |
| `agent.unsupervised` | `false` | `true` or `false` | `MT_AGENT_UNSUPERVISED` | Required true by `structured-cli`; on `acp`, says the agent runs without approvals, checked at every start of its session. |
```

In `docs/kanban-guide.md`, replace:

```md
Its board runs and cron fires then get the skill: in its bytesec agent package, or listed in the
prompt when the role is not rendered. A TRAE CLI role's board runs get it in their session's skills;
such a role cannot have a cron job yet, since cron runs only unsupervised roles. A role that does
```

with:

```md
Its board runs and cron fires then get the skill: in its bytesec agent package, or listed in the
prompt when the role is not rendered. A TRAE CLI role's board runs get it in their session's skills,
and so do its cron fires, which only an unsupervised TRAE CLI role can have. A role that does
```

- [ ] **Step 12.4: Run it and see it pass, then everything.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx vitest run tests/docs-supervision.test.ts tests/docs-traex.test.ts tests/docs-configuration.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  3 passed (3)`, `Tests  22 passed (22)`; the typecheck is clean; unit `Tests  4034 passed (4034)`, six new.

- [ ] **Step 12.5: Commit.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
git add tests/docs-supervision.test.ts tests/docs-traex.test.ts README.md docs/configuration.md docs/kanban-guide.md
git commit -m "Say in the docs that an ACP agent's approvals are checked at every start of its session, and that an unsupervised TRAE CLI role can have cron jobs"
```

### Task 13: The full checks, the real TRAE CLI check, the release note, and the final review

**Files:** none changed.

- [ ] **Step 13.1: Run every check.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
cd /Users/x/Develop/manus/prime-gateway-wt3
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
git status --short
```

Expected: the typecheck is clean; unit `Tests  4034 passed (4034)`, 32 more than the baseline; e2e `Tests  277 passed (277)`, 26 more; `git status` shows only `?? node_modules`. Check the branch's text too: `git diff c4891aa | grep '^+' | grep -c "$(printf '\342\200\224')"` (the long dash) and `git diff c4891aa | grep '^+' | grep -ic 'p''gw'` both print `0`.

- [ ] **Step 13.2: The real TRAE CLI check (for the controller, by hand; not in a throwaway copy, and not by an agent working this plan).**

The spec asks (§7, last bullet) for one real check before merging, on the remote machine whose TRAE CLI is globally `approval_policy = "never"` (`~/.trae/traecli.toml`). It runs the real `traex`, which reads that machine's login and configuration, so it is done by the controller, by hand, on the finished branch, with a scratch home, never `~/.manus-team`, and never the live gateway. It sends nothing to Lark: the starts are driven from a scratch script. No prompt is needed for the refusals.

1. On the remote machine, check out the finished branch in a scratch directory with its own `node_modules`, `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH`, and confirm the global setting: `grep approval_policy ~/.trae/traecli.toml` shows `"never"`, and `traex --version` (the spec measured 0.221.0).
2. A scratch home, `/tmp/posture-check/mt`, with a role `checker` (`roles/checker/config.yaml`: `agent: {driver: acp, command: traex, args: [acp, serve]}`), and a scratch git repository, `/tmp/posture-check/repo`, with one commit. `MT_HOME=/tmp/posture-check/mt npx tsx src/mt.ts role check checker` shows `supervision: role checker is supervised: …; its agent's approval posture is checked at each start of its session`.
3. **A supervised new session refused.** A scratch test, not committed, `tests/zz-posture-real.e2e.ts`, run alone with `npx vitest run --project e2e tests/zz-posture-real.e2e.ts`: `createAcpDriver({ command: 'traex', args: ['acp', 'serve'], env: buildEnv(process.env) })`, then `start({ cwd: '/tmp/posture-check/repo' })`. Confirm it rejects with `ACP session failed to start: approval posture mismatch: the agent runs without approvals (mode "bypass_permissions"); …`.
4. **The same role unsupervised starts, and resumes.** `createAcpDriver({ …, unsupervised: true })`: a new session starts, its result `{ mode: 'fresh', agentMode: 'bypass_permissions' }`. Send one prompt, `Remember the word HERON-3 and say only OK.` (it needs no tool), note the session's `providerSessionId`, and close the runtime. Start again with that `providerSessionId`: the result is `{ mode: 'resumed', agentMode: 'bypass_permissions' }`, with no `detail`, so the agent advertised `close` and the probe passed; a prompt `Which word did I ask you to remember?` answers `HERON-3`, so the conversation was kept. Close it.
5. **A supervised resumed session refused.** Start the supervised driver of step 3 with step 4's `providerSessionId`. Confirm it rejects with the same message as step 3, from the probe: no `session/resume` is sent, and the error comes after about 4 s, the probe's set-up. Then start step 4's unsupervised driver with that id once more: it still resumes and answers `HERON-3`, so the refused probe left the conversation as it was.
6. **One rendered traex board run, refused while supervised and run while unsupervised.** As Plan J's real check did, wire a `KanbanService`, a `SessionRegistry` and a `Dispatcher` as `tests/helpers/dispatch.ts` does, with the real driver for `checker` built by `buildDriver(role.agent)` from the role loaded by `loadRoleDir`, a `role.md` in `checker` so that it is rendered, the workspace at `/tmp/posture-check/repo`, and a task that asks for nothing but a report. Supervised (with `supervisedRoles: true`), the run ends `terminal_provider`, its task blocked as `capability` with the message. With `unsupervised: true` in `config.yaml`, a new task's run is claimed and its turn runs, with no approval card.
7. **Where it can be done without bypassing**, look at whether TRAE CLI announces a mode switch it makes on its own: with `-c approval_policy="on-request" -c default_permissions=":workspace"` in `args` (as §2 measured), a supervised session starts with `agentMode: 'default'`; in a scratch script that speaks ACP to `traex acp serve` directly with `@agentclientprotocol/sdk`'s `ClientSideConnection`, as `src/driver/acp/driver.ts` does, and logs every `session/update`, send a prompt that asks it to plan a change before making it, and look for a `config_option_update` of the `mode` option or a `current_mode_update` it was not asked for. Note what was seen, in the merge's review: this is a look, not a gate.
8. If any of these fails, stop and report what was seen; nothing is merged. Clean up: delete the scratch test and `/tmp/posture-check`.

- [ ] **Step 13.3: The release note for the merge.**

Put this in the merge's release note (the commit or the announcement that ships it), in these words or close to them:

> **An ACP agent's approvals are now checked at every start of its session.** The gateway reads the mode the agent reports and compares it with the role's `agent.unsupervised`. A supervised role whose agent runs without approvals (TRAE CLI with `approval_policy = "never"` in `~/.trae/traecli.toml`, or `-y`) has its next start refused, resumed sessions included, with `approval posture mismatch: the agent runs without approvals (mode "bypass_permissions"); set agent.unsupervised: true to accept that, or turn its approvals on in the agent's own configuration`. On the remote machine whose TRAE CLI is globally `approval_policy = "never"`, the `default` chat agent is such an agent, and is refused from the first start after the upgrade: before restarting its gateway, its operator must either set `agent.unsupervised: true` on its `agent:` block, which keeps it running as it runs today, without approvals, or remove `approval_policy = "never"` from `~/.trae/traecli.toml`, so that its agent asks again. Any other machine whose TRAE CLI has that setting, or is started with `-y`, needs the same.
>
> **`agent.unsupervised: true` is accepted on `acp`** for an agent that really does not ask, and is refused at the start of a session whose agent asks or reports no mode. Such a role can have cron jobs, and its board runs show no approval cards. Its new sessions are never given earlier prompts again.
>
> **A session that leaves approvals while it runs is stopped at once**, its turn failed with why, and the next message starts a new session. A refused board run blocks its task at once, as a capability block, to be unblocked once the configuration is put right and the gateway restarted. A resumed session's cold start now costs a short probe session (about 4 s for TRAE CLI).

- [ ] **Step 13.4: What the final review looks at.**

- **The rule** (`src/driver/acp/posture.ts`): the five rows of §3.1's table; a category-`mode` select over an id-`mode` one, over `modes.currentModeId`, booleans ignored; every message beginning `approval posture mismatch:`, its mode masked, cut to 80 and quoted.
- **The check** (`src/driver/acp/driver.ts`): before any prompt on every new session, a refused resume's fresh one included; the probe before a resume or a load, with `{cwd, mcpServers: []}` only, closed within `probeCloseMs`, never falling through; a resume's own mode checked; a probe whose close is refused, unanswered or whose process dies failing the start; no probe without `close`; no replay for an unsupervised role on any path; the whole message of a failed start masked, the inner message as well as the stderr tail.
- **The watch**: the session-id filter before the mode, the mode before the open-turn check; `closedReason` and `#closed` set before anything else; `SIGKILL` at once, no `session/close` then or at `close()`; `prompt()` on a posture-closed runtime sending nothing; replay's mismatch failing the start; `onClosed` called once, a throw caught.
- **The actor** (`src/core/session-actor.ts`): the checks at the top of `#runTurn` and the end of `#finishTurn`, never in `#ensureRuntime`; `#teardownRuntime` clearing the provider id for `posture` on every path; the `onClosed` task guarded by `this.#runtime?.closed`, its rejection caught; `delivered: false` on every turn ended unsent, a prompt to a posture-closed runtime included, and `#replayInputs` skipping them; `presence` not live for a closed runtime.
- **The drivers' `closed`**: the ACP runtime's `#closed || #exit !== undefined`, the CLI runtime's `#closed` only.
- **Configuration and the board**: `requireSupervisionMatch` still requiring the declaration on `structured-cli`; the phrase in `TERMINAL_PROVIDER`.
- **The tests**: the mutation checks of Steps 1.6, 3.6, 4.6, 6.6, 8.6, 9.6 and 10.6 still fail as stated; every test of §7 present.
- **The docs**: no long dash, no plan letter, the mode ids and the phrase the code's own.
