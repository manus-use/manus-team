# Read-only Kanban access for chat agents

**Decision, 2026-12-22.** A person asks in chat, the agent looks at the board and explains what it
finds. To change the board the agent prepares a slash command for the person to send. The gateway
checks that person's authority, records who acted and keeps the right thread following the work.
Board agents still execute work. This amends the shell rules in tier grants §6.3 and wake §§3.2a,
9 and 13. It needs no migration, new human tier, configuration switch or new daemon.

[Chat dispatch](2026-12-22-chat-kanban-dispatch-design.md) extends these defaults for roles
that opt in. All reads and the human slash-command fallback remain available.

## 1. Choice

When a person asks why a ready task has not started, the useful answer might be that the role
has reached its limit or a workspace is busy. KanbanService already uses the dispatcher's checks.
Give the agent a small set of queries backed by that service.

| Option considered | Decision |
| --- | --- |
| Return slash commands for every question | Keep this fallback for unavailable reads. It makes people relay results for ordinary questions. |
| Let the agent run the terminal's queries | Reject. The terminal opens SQLite under the host login and defaults to the default board. |
| Give the agent talk tier | Reject. That tier can comment, change wakes and sometimes decide work. |
| Limit reads to the current board and followed tasks | Superseded. The restriction made ordinary cross-project questions require manual commands even though talk tier can already see the work. |
| Route explicit queries through the existing gateway socket | Adopt. The gateway knows the current conversation, turn, permissions and board. |

## 2. Contract

With Kanban enabled, the gateway gives each Lark chat actor its mt shim, socket and a separate
MT_KANBAN_CHAT_TOKEN. This works with either driver, independently of cron and wake settings.
These commands return structured data. The same queries accept --json.

| Agent command after mt kanban | Result |
| --- | --- |
| stats [--board NAME] [--workflow NAME] | Task counts by status and assignee and instance counts by workflow across the full board |
| board list [all] | Board names, current and archived flags, and task counts by stored phase |
| task list [status or all] | Active tasks by default, using chat's display statuses |
| task show ID | Status, assignment, reason for waiting or blocking, dependencies and handoff |
| workflow list | Usable definitions for the selected board, pinned destinations and parameter requirements |
| workflow instances [all] | Running and blocked instances by default, from the newest 200 |
| workflow show ID | Progress, member statuses and routing steps |
| workflow preview NAME [--param key=value ...] | Initial tasks and planned steps, without starting anything |

Only these queries enter the chat read handler. There is no arbitrary command, SQL or file
argument. Even a message from the owner gives the agent the same read access. Wakes retain their
scoped show and unblock. Board work, reviews, role reactions and cron fires keep their own
protocols. Human slash commands and the operator's terminal keep their existing permissions.

## 3. Request path

The router admits a typed message. The session actor starts its turn. The agent calls mt, which
sends a chat_read request to the Unix socket. The gateway authenticates the requester, checks the
query, asks KanbanService and returns a masked result. Reads neither nudge the dispatcher nor
record a Kanban event. Never open the terminal's database as a fallback.

## 4. Visibility

**Revised decision.** Follow the [Kanban board model](2026-11-02-kanban-design.md#16-boards).
Boards organize queues. A sender with talk permission can already read across boards in chat.
The same visibility applies to the agent queries. A subscription determines where updates
go. It is unnecessary for a read. This replaces the initial followed-task exception.

- `board list` returns active boards and the current board even if archived. Add `all` to
  include every archived board. Omit workspace and operator metadata. Counts are by stored
  phase. Use task list for detailed display statuses.
- Stats, task lists, workflow catalogs, instance lists and previews default to the shared conversation
  board at query time. A single `--board <name>` selects another queue for just that query.
  For a team-wide question, page through board list and query relevant boards individually.
  The word `all` on task list means every status within one board.
- Task and workflow instance IDs are global. On show, `--board` is an optional assertion.
  A nonexistent name returns `unknown_board` and a mismatched assertion returns `other_board`.
  On success `board` identifies the result's board and `current_board` the chat's selection.
- Preview only on the requested or default board. If a definition pins a different one,
  return `other_board` and its destination so the caller can retry explicitly. Preview does
  not change where a later human start runs.

The skill asks agents to keep replies relevant to the request and label cross-board results.
Anyone with talk permission can request those results in a group. Confidential projects would
need access rules enforced by the service for both people and agents.

## 5. Operations

Deploy gateway and CLI together and restart the gateway. With Kanban off the read API is absent.
Roll back the pair together if required. No stored data changes are needed. Earlier versions
restore the old cron-dependent authority. Agents share the gateway's OS user. These rules govern
the supported mt interface. Strong isolation requires a separate sandbox or system identity.

## 6. Design review and resolved cases

### Round 1. Check every route to a write

The old shell reached operator commands when cron was off, even after a wake lookup answered
not_woken. Guard Kanban operator groups on the session marker or agent tokens before loading
configuration or opening the database. Keep the guard local to Kanban so cron, service and
update command semantics stay unchanged. A wake request goes first for show and unblock.
Only an ordinary show may continue to the authenticated chat read handler after not_woken.
An unblock outside a wake always stops. A refused, stale or unreachable request can never
become an operator action. With no read token, even a marker-only shell has no operator access.
An unmarked terminal retains the old commands. A task, gate, workflow, board or people verb
outside the allowlist is refused. Keep the worker grammar separate, including its show without an ID.

### Round 2. Follow two people through the same actor

An actor can process Alice's question, Bob's queued question and a wake on one runtime. A
session owner or the last submitter is the wrong principal. The router records the sender,
binding and message idempotency key in memory at the typed turn's onPrompted callback and
drops that entry at settlement. Wakes never register. On each query require the newest token
for the Lark actor, a live matching channel, app, conversation and thread binding, exactly one
running turn with the recorded key, and the sender's current talk permission. Deny mismatched
attachments, ended or queued turns and revoked grants. Resolve authority and data in one
synchronous SQLite read transaction. No grant is inferred from a prompt or from environment
text. A long-lived child process shares its actor's token and can see that actor's current
scope during another authorized turn, the same limitation as cron. No actor token survives
a gateway restart.

### Round 3. Move the chat, then inspect an older task

The initial review restricted older tasks to exact subscriptions. The cross-board revision
in §4 makes IDs and dependency links readable even after the conversation moves. Check each
board selector against the service and reject repeated, invalid or reserved names. Keep
each response focused. A busy workspace explains a wait without exposing the occupying run
or task. Filter the workflow catalog by the selected board and check the actual destination
again after expansion.

### Round 4. Read the response as an agent would

Terminal JSON includes host paths, gate commands and other operator details. Build explicit
projections. Return display names for people, roles, bounded task text, status, timestamps,
block and wait reasons, dependencies, latest report and progress. Omit raw logs, credentials,
gate commands, non-steering comments, internal principals, paths to worktrees and raw plans.
Mask known secrets before shortening text, then use the socket's response masker. Treat all
returned text as untrusted data. Paginate task and workflow catalogs, instance members and
preview tasks in pages of 30 using --offset and next_offset. Report truncation for long text
or dependency lists. Never repeat a failed preview's raw diagnostic, which can name other
workflows or people. Preview takes repeated --param arguments using the terminal's value
syntax and returns a summary, never a file suitable for apply.

Stats uses one database snapshot. It groups task facts by current assignee and derives the
same display statuses as task list. Workflow counts include all instances on the selected
board and account for deferred steps. Filtering by workflow includes only member tasks.
Chat pages the assignee and workflow rows together in groups of 12 and repeats overall totals.

### Round 5. Check integration and rollout

Use a dedicated socket envelope with exactly chat_read (one of the allowed read verbs), token and args
(an array of strings). Reject mixed envelopes, invalid flags and extra arguments. Each read
returns one JSON object with ok and either the result or code and message. The CLI reports
failure with a nonzero exit. Preserve the wake CLI's existing text and JSON. A turn the board
woke has no ordinary read grant, even though both tokens may be present. Do not use a message
prefix to authorize commands. Keep the marker guard active when Kanban is off. Drop the new
token from gates, scripts and update children under the existing MT_KANBAN_ rule.

Acceptance checks cover both cron settings and wake settings, grant revocation, chat changes,
actor replacement, missing tokens, cross-board links, mixed requests, masking, workflow
routing and no writes. Run the real CLI through the socket against temporary databases, then
exercise a typed chat with a fake agent. Verify the existing wake, run, terminal and slash
command paths. Update the skill and guide to replace the cron-dependent instructions.

The five passes above resolve the medium and higher design findings. A separate host identity
and per-board human authorization remain outside this change. Every read is a fresh snapshot,
so page boundaries may move as work progresses.

## 7. Implementation review

| Round | What was checked | Finding and resolution |
| --- | --- | --- |
| 1. Command routing | Marker-only shells, cron on and off, unavailable sockets, terminal and worker commands | An early check in the shared operator loader also refused a cron command. Moved it to the Kanban entry points. The session marker tests cover both outcomes. |
| 2. Identity | Token replacement, delayed settlement, pending turns, revocation and rebinding | A replacement actor could inherit a sender while a typed turn was still active. Minting its token now clears that entry. A late cleanup can retire only its own grant. |
| 3. Returned data | Cross-board dependencies, workspace contention, names, gate details, comments and secrets across a cut | Resolving IDs in preview parameters could disclose directory names. Mask IDs in free text and previews. Look up display names only for assigned people. The contention test checks the real service's occupying task and run IDs are absent from the reply. |
| 4. Workflows and wakes | Fan-out, deferred steps, pinned definitions, scoped wake access and a queued typed message | Verified preview creates no rows, future steps remain distinguishable, and a wake is refused a board list while the next typed turn in the same session succeeds. |
| 5. Integration | Both cron and wake settings, both token pools, operator behavior and guide examples | Separated binding checks shared by the two token pools from the turn checks specific to each. Removed obsolete guidance about cron-off operator authority. The unit and end-to-end suites passed. |

No medium or higher issues remained in these five passes. Checks used temporary databases,
a local socket, fake Lark and test agents. Live tenant operation and host isolation were outside
this review.

## 8. Verification

The initial implementation passed 4,037 unit tests in 320 files and 284 end-to-end tests in 29 files,
plus TypeScript checking, the production build and skill validation. The chat examples in
[mt-kanban](../../skills/mt-kanban/SKILL.md) run against the read handler in
[kanban-chat-read.test.ts](../../tests/kanban-chat-read.test.ts). The test checks that the
examples cover the entire allowlist and leave the database unchanged. The gateway tests cover
a talk-tier user invoking the real shim with each combination of cron and wake settings.

An independent simulated exercise checked two decisions. A ready task waiting for a workspace
needs no unblock, and a requested workflow start belongs in a human command ending in
`wake`. A role reaction uses `wake-show` and, if still necessary and authorized,
`wake-unblock` before reporting on its own run.

### Cross-board revision

The revised implementation passed 4,038 unit tests in 320 files and 284 end-to-end tests in
29 files. TypeScript checking, the production build and skill validation passed. The review
checked these cases against the updated contract.

| Check | Result |
| --- | --- |
| Sender and turn | Revoking talk access denies discovery and named queries before board lookup. Wakes retain their scoped commands. |
| Discovery | Counts and board names omit host and operator metadata. An archived current board remains visible. |
| Scope | Unsubscribed IDs resolve with their actual board and links. Unknown names, conflicting selectors and mismatched IDs fail. |
| Workflows | Both pinned and unpinned previews work on another board. Conflicting destinations fail and previews create no tasks. |
| Integration | In all four cron and wake configurations a talk-tier sender could discover and query another board through the real CLI. The agent could neither move the chat nor create a task. The subsequent default list stayed on the original board. |
