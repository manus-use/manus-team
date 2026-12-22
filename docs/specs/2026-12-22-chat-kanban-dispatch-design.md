# Delegating work from a Kanban chat

**Decision, 2026-12-22.** A person with operate permission can ask a chat agent to
delegate work in one turn. The operator of the gateway opts a role in. Everybody keeps
the [existing read queries](2026-12-22-chat-kanban-reads-design.md). The dispatcher still
owns execution. The same role doing a review, a board run or a cron fire gets no new access.

## 1. Options considered

| Option | Trade-off |
| --- | --- |
| Always prepare a slash command | Safe fallback for a read-only turn. It adds a manual step for every delegation. |
| Give the role a human operate grant | Reject. Everyone shares the default role. This also grants unrelated powers such as stopping tasks and defining gates. |
| Configure an allowlist per role and workflow | Useful for mixed-trust deployments, but costs a policy change for each new workflow. It also leaves indirect work through follow-ups to consider. |
| Give roles a small dispatch permission and check the person independently | Adopt. Both have to authorize the action. Existing KanbanService validation and scheduling still apply. |

## 2. Configuration and authority

To opt ordinary chats in, add this section alongside `agent` in
`$MT_HOME/roles/default/config.yaml` with the board enabled on the gateway.

```yaml
kanban:
  permission: dispatch
```

Only `read` and `dispatch` are valid. Omission means `read`, including the legacy gateway agent
block. Run `mt role check default` and restart the gateway. The setting is independent of
`agent.skills`. Enabling it on the shared default role applies to all its conversations.
Templates and clones omit this setting. The gateway resolves the running session's role
from its own registry rules. No request can choose an initiating role. Bot messages and
messages with attachments alone never receive dispatch authority.

| Chat role | Person at submission and execution | Effective access |
| --- | --- | --- |
| read | talk or operate | Seven cross-board reads |
| dispatch | talk only, or missing a stable Lark identity | Reads |
| dispatch | operate with a union ID | Reads and the three actions below |
| either | no longer allowed to talk | Neither |

## 3. Command contract

An eligible typed turn gets a short gateway instruction with its current turn ID. It is a
correlation value. Keep the separate actor token in the environment. Example commands use T
for this ID. Responses are JSON. A rejection exits nonzero.

```sh
mt kanban task new "Draft the brief" --assignee worker --reviewer reviewer --turn T
mt kanban workflow start weekly-report --param topic=shipments --wake --turn T
mt kanban task comment k_1 "Use the revised brief" --turn T
```

Each command accepts `--json` and an optional `--key` for a distinct operation of the same kind
in this turn. A key is 1 to 64 ASCII letters, digits, underscores or hyphens. Omitting the key
selects one default operation per verb per turn. Reuse the same arguments for a retry.

| Action | Options in addition to the turn, key, JSON and board |
| --- | --- |
| `task new` | Requires `--assignee` naming a configured role. Accepts `--reviewer` naming a role, `--body`, `--outcome`, `--verify`, `--constraints`, `--boundaries`, `--stop-when`, repeated `--parent` and `--wake`. |
| `workflow start` | Accepts repeated `--param name=value` and `--wake`. Uses the same parameter syntax as chat preview. |
| `task comment` | No extra options. An operator's comment steers work. It cannot unblock or reassign it. |

No workspace override, file input, raw DAG, new gates, wake target role, stop, archive, board
administration, task claim or report. The person can still send slash commands.

Reads remain global. A new task and a comment are confined to the current conversation board.
An unpinned workflow starts there. A workflow pinned elsewhere requires an explicit matching
`--board`. On other actions `--board` only checks the intended destination. Never change the
conversation's selection. The originating chat and thread follow the work, with the original
root and chat type when applicable. At group scope the group follows directly. A dispatch
response goes back to the agent, so there is no separate slash-command reply to anchor a new
thread. Return the actual board and IDs and distinguish acceptance from completion.

### Sender parameters

A workflow can declare a scalar with `source: sender_union_id`. Only a task body can reference
it. List results label the source and report `required: false` to callers because they omit it.
Preview and start use the same expansion logic. It reads the principal established by the
gateway for this Lark message. A missing sender, worker or terminal cannot supply an identity.
Agent-supplied values are refused. A slash-command shortcut can repeat the exact authenticated
ID as an assertion. It cannot change the identity.

The worker receives the bound value. The instance and task retain it with the usual board
data. The names of bound parameters are saved with the chat origin so that task and instance
views can hide the ID even after a template changes. A worker must keep identities out of
public reports. This binding supplies data and conveys no additional permissions.

## 4. Request path

The router offers dispatch only on eligible typed messages and records the grant at delivery.
The actor presents the turn reference to the runtime. The CLI sends `chat_dispatch`, `token` and
`args` through the gateway's existing local socket. Its handler validates a strict allowlist
and rechecks the newest token, session binding, running turn, sender, live role and board.
The service creates or comments as the person. The task and instance's created_via or the
comment event records the initiating role, session and turn and the source conversation.
The gateway nudges the dispatcher after commit. The dispatcher and worker protocols do not
change. No schema migration or new network listener is needed.

## 5. Five design reviews

### Round 1. Borrowed authority

Enabling the shared default role alone would let a talk-tier sender start work.
Require operate at admission and again on each request, including a retry. Use the sender of
the delivered prompt. Never trust the session owner, client-supplied principal or role name.
Reject invalid role permissions, including operate, at configuration load.

### Round 2. Session reuse

A child left from an earlier turn retains the actor token. A token alone is insufficient
for a write. Require `--turn` equal to the running turn's ID, delivered only for an eligible
turn. A caller that replays an old command fails. Wakes never register. Queued prompts cannot
displace the active caller. A replacement actor needs a fresh prompt. The host user and
runtime are trusted as in the existing design. This check cannot isolate hostile processes
that can read each other's files or infer the current prompt, or prove natural language intent.

### Round 3. Destination and follow-up work

A read on another board must not redirect a start. Bind the conversation's board at admission
and recheck it under the write lock. Check the actual destination even if the workflow file
changed during validation. Roll back a mismatch. Refuse a cross-board comment or parent.
Keep the current thread instead of inventing an unacknowledged thread. A workflow can include
configured gates, wakes and further role work. Enable dispatch only with trusted workflows
and roles, particularly when they run without supervision.

### Round 4. Concurrent revocation, retries and attribution

Check grants and write in one immediate database transaction with savepoints for the
existing Kanban writer. Roll back any refusal after a change. Record the human as the
actor and keep machine delegation metadata. Never store the bearer token or raw arguments
in audit metadata. Memoize successful actions for the active turn by verb and key. An
identical retry returns its receipt. A changed request with the same key is refused. After
settlement or restart that turn cannot dispatch again. Across turns look up prior work
before retrying. A lost socket response alone does not establish failure.

### Round 5. Compatibility and verification plan

A read-only or unmarked caller must not gain a new path to the operator's database. Keep
the worker, wake, cron, human slash command and terminal grammars separate. Use an explicit
turn flag for the new path. Reject mixed envelopes and unknown flags. Exercise real SQLite,
the CLI, a fake chat channel, the role loader, privilege loss and actor reuse. Verify no
mutation on failure and one mutation on a retry. Check installation and the skill examples.
Roll out the gateway and CLI together, keeping read as the default. Disable by restoring
read and restarting. Already-created tasks remain under the board's normal lifecycle.

These decisions address the medium and higher findings from the five design passes.

## 6. Five implementation reviews

| Round | Review and outcome | Verification |
| --- | --- | --- |
| 1. Session reuse | The CLI's local transcript retained the permission hint as user text. Moved it to invocation-only context. Provider history may still contain old hints. The gateway rejects stale IDs. | A real CLI shim served an operator and then a talk-only sender in the same group. ACP received the hint only on the intended invocation. A stale command failed even on the next operator turn. |
| 2. Sender and role | An allowlisted bot or attachment-only prompt could reach normal submission. Excluded both. Confirmed live sender checks and role lookup, including on retries. | Tested role removal, late promotion, revoked permission, missing identity, binding loss, token rotation, invalid role settings and clone behavior. |
| 3. Atomic writes and retries | Checked authorization under the write lock, rollback on a changed workflow destination and dispatch after commit. Replaced raw caller keys in the database with digests. | Repeated requests made one task, instance or comment. Key conflicts, cross-board comments and parents, a board change and a workflow file change left no unintended work. Checked the human, role and thread in stored records. |
| 4. Command boundaries | The service alone skipped some CLI input checks. Reused task size and title checks and bounded parents and comments. Kept dispatch on a distinct socket path. | Tested oversized UTF-8 fields, mixed requests, unsupported verbs and flags, missing sockets, terminals, workers, fires and wake-only shells. No operator fallback occurred. |
| 5. Integration and guidance | Added the role setting to the configuration reference, fixed the guide link and checked the skill against the implemented command contract. | Exercised all three skill examples with SQLite. Verified both delegated tasks completed through normal worker runs while the next sender could make no changes. |

The gateway enforces permissions and command scope. The agent still has to interpret the
person's intent. Use `read` when every change should require a human slash command. Hosts
running agents as the gateway user retain the existing filesystem trust assumptions.

**Review outcome.** No open medium or higher findings remained after the five implementation
passes. The local run passed 4,052 unit tests in 321 files and 286 end-to-end tests in 29
files, TypeScript checking, the production build and skill validation. End-to-end tests used
fake Lark and agent processes with a real gateway, socket, CLI and SQLite database. They did
not exercise a live deployment.
