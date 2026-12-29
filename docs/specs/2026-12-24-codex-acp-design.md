# Codex roles in Manus Team

**Decision, 2026-12-24.** Support the maintained Codex ACP adapter as an opt-in
agent. Keep one gateway, one actor per session, and the existing permission and
dispatch paths. No existing role, board, service or default changes provider.

## Choices considered

| Choice | Outcome |
| --- | --- |
| Run `codex exec --json` as ByteSec | The CLI arguments, protocol, session identifiers and approval flow differ. This would require a separate driver. |
| Speak Codex App Server directly | Useful if a future feature requires a Codex-specific RPC. Duplicates the lifecycle, streaming and approval integration today. |
| A Codex role on the existing ACP driver | Selected. Keep the provider translation in the driver and renderer. Test the real adapter against a local model stub as well as the synthetic ACP peer. |

The reference pair is [@agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp)
2.18.0 with [Codex App Server](https://developers.openai.com/codex/app-server/) 0.180.0.
Install them separately from the gateway. Pin and test upgrades. The adapter starts Codex
itself. Use a service account with its own Codex configuration and credentials.

## Contract

- Use `agent.driver: acp` with a command named `codex-acp`, optionally absolute.
  `agent.codexMode` defaults to `read-only`. Both the gateway agent block and a
  directory role validate the setting. Plain `codex` is not an ACP server.
- The normal modes are `read-only` and `workspace-write`, with human decisions
  for requests outside the sandbox. Workspace writes within the allowance do not
  require an approval. Full access requires both `agent-full-access` and
  `unsupervised: true`. This removes sandbox and approval protections. Never infer
  it from a job, a chat operator or a Kanban grant. Exclude automatic reviewers
  and custom profiles whose effective policy the gateway cannot verify.
- Select the requested mode on the child. Verify the adapter identity, required
  capabilities and actual mode before prompting, including on restore. Stop on a
  change of mode. A failed restore may start fresh with a visible explanation.
  Never resubmit past Codex prompts to recreate context.
- Keep the existing native rendering contract for Kanban workers and cron fires.
  Append the role as ACP instructions and expose the role's own and imported skills
  through a private copy under `.agents/skills` in an additional directory. Reapply
  these fields on restore. Keep TRAE metadata separate. The gateway's shared
  package and the user's skill directories never become additional workspaces.
  Chat uses the default role and the existing chat instructions. The installed
  `mt-kanban` user skill remains available to chat. Role files remain specific to
  dispatched runs as they are for other renderers.
- Keep existing per-turn chat grants, worker tokens, operator checks, wake
  isolation, task workspaces, routing, progress and cancellation. Sandbox write
  permission and the ability to change Kanban are independent. Each chat thread
  keeps its own runtime. An attached session keeps its existing identity.
- Keep the provider's session ID in the existing store. No new schema, external
  service or migration. Existing agents do not need Codex installed.

## Five design reviews

1. **Transport and ownership.** Compared three transports against streaming,
   interactive approvals, cancellation and restart behavior. Chose ACP v1 with a
   standard executable and a real adapter handshake. No provider branch in the
   router or queue.
2. **Authority.** The old two-name bypass list misses Codex full access. The
   adapter's default can delegate reviews to software. Require matching positive
   evidence at startup and on resume. Refuse missing or conflicting evidence,
   unsafe defaults, and mode changes during a turn.
3. **Native content.** An additional directory can grant writes. A shared role
   package would let one run change another. Stage each runtime's skills from the
   validated snapshot, keep secrets out, and clean up after failures and exits.
   Skill discovery is not an OS isolation boundary.
4. **Restart and side effects.** Replaying an earlier prompt can dispatch work
   twice. Keep native continuity when possible. A provider that loses a session
   gets no historic actions to execute. Verify a resume independently of the
   new-session probe.
5. **Deployment and compatibility.** Require explicit opt-in, validated by
   `mt role check`. Exercise supervised and unattended roles, concurrent skills,
   Lark approvals, queue and worker boundaries. Retain the existing agents as
   rollback options. Start a new chat session when switching providers. Treat
   latency and cost comparisons as a separate operational measurement.

## Kanban inside a sandbox

On macOS a direct connection from a sandboxed shell to the gateway's Unix
socket returned `EPERM`, even with valid per-run environment variables.
Enabling network access for the entire shell would expand the role's authority.
For Codex only, when the gateway provides the socket and a scoped token, the
adapter starts the gateway's local **stdio** MCP server. There is no TCP
listener. The gateway supplies an absolute Node executable and the installed
helper. The adapter configuration lists the relevant environment names only.
The gateway reserves `CODEX_CONFIG` and `INITIAL_AGENT_MODE` for this integration.

The single tool `manus_team.mt_agent` accepts an argument list and optional
JSON stdin. The following is an example call for workflow status.

```json
{"argv": ["kanban", "workflow", "instances", "--board", "vi", "--json"]}
```

The tool checks for an agent context, refuses hooks and other CLI groups,
and calls the existing `mt` agent routes in process. It never invokes a shell.
The gateway socket still checks the run or current turn, scope, sender,
destination and dispatch key. A woken task gets the wake API first.
A cron fire cannot read a board. The requesting model cannot supply an
environment, socket path or executable. Approval of a tool call does not
establish a dispatch grant. An uncertain write requires checking the board
before a retry, just as for the terminal client.

| Situation | Result |
|---|---|
| Chat with read permission | Scoped board queries including workflow progress across boards |
| Chat with dispatch permission | The existing per-turn delegation rules still apply, including sender binding |
| Board worker | Report as the active run using JSON input |
| Woken chat | Show or unblock only the tasks allowed by the wake |
| No grant | The gateway refuses the operation. No fallback to operator commands |

Codex can ask for approval before calling the tool. For the [adapter's permission requests](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/permissions.md),
the driver correlates the tool call ID within the active turn and presents
the operation, target identifier and explicit board when available. It omits
free text, parameters and turn references. It offers only one-time decisions
to avoid leaving a rule for the next user of the service account.

## Five implementation reviews

1. **Configuration and handshake.** Compared both config readers, role creation,
   the driver factory, the real adapter and the fake peer. Fixed settings lost
   on clone and reserved environment overrides. Refused a bare Codex CLI,
   unexpected adapter identity, missing capabilities, conflicting mode fields,
   and mode changes that arrive before the session response. The role check
   describes the selected policy without printing credentials.
2. **Skill lifetime and isolation.** A random path broke skill reads on the
   second turn of a real provider thread. Made each skill path stable for the
   task or fire and package hash. Recreate the copy from validated bytes.
   Verified concurrent scopes, conflicting writers, changed contents, symlinks,
   secret exclusions, failure cleanup and actual skill reads after resume.
3. **Authority and approvals.** Reproduced the socket failure and verified the
   scoped stdio tool above. The real adapter sent an ID-only permission request.
   Added the action label and limited choices to one-time decisions. Rechecked
   approved and cancelled calls, wake precedence, operator refusals, chat
   reads, dispatch envelopes, worker reports and cron isolation.
4. **Continuity and failure handling.** A successful probe cannot vouch for a
   restored session. Checked mode on resume and load independently. Prevented
   seeding rework across a mode change. Verified refusal without replay, turn
   cancellation, startup failure and mode drift. Bounded the Codex close wait.
   Changed the synthetic token between sessions to check credential rotation.
5. **Compatibility and operations.** Built the gateway in an isolated directory
   and checked a reviewer role with the compiled CLI. Corrected the configuration
   reference, an incomplete board label on approval cards, and skill examples
   caught by the repository's documentation tests. Exercised the compiled driver
   with a real adapter, a local Responses API stub and a dummy gateway socket.

## Rollout and rollback

Follow the [setup guide](../configuration.md#codex-over-acp). Test a supervised
reviewer with a disposable workspace and an operator present. Check a board
read, a denied tool, a permitted tool, a restart and a second turn before
switching the chat role. To roll back, restore the previous role configuration,
restart the gateway and use a new chat session. No database migration is needed.
The adapter, the Codex service account and its local configuration are trusted.
Provider-side settings, additional installed skills, live Lark delivery and
model quality need checking in the target environment.

## Verification result

The five design and five implementation reviews concluded with no known
medium or higher severity issue left open. Type checking, the production build,
4,095 unit tests and 310 end-to-end tests passed. The adapter checks used
version 2.18.0 with Codex 0.180.0 on macOS. They exercised supervised
`read-only` and `workspace-write` modes. Unrestricted mode was checked with
a fake ACP peer only. No live model account, production gateway, board or
Lark tenant was used for these checks.
