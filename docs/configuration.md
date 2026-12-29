# Configuring manus-team

This guide sets up the gateway one goal at a time, from the minimum that starts to every feature
turned on, and ends with the complete reference of every setting. Each step shows the part of
the config file it adds; a setting you leave out keeps its default.

- [How configuration works](#how-configuration-works)
- [1. The minimum to start](#1-the-minimum-to-start)
- [2. Who may use it](#2-who-may-use-it)
- [3. Choosing the agent](#3-choosing-the-agent)
- [4. Workspaces and roles](#4-workspaces-and-roles)
- [5. Turning features on, one by one](#5-turning-features-on-one-by-one)
- [6. Checking it](#6-checking-it)
- [7. Full reference](#7-full-reference)

## How configuration works

Settings live in one YAML file, `$MT_HOME/config.yaml`. `MT_HOME` defaults to `~/.manus-team`,
and `MT_CONFIG` names a file elsewhere. A file `MT_CONFIG` names that does not exist is an
error; no file at the default location is an ordinary deploy configured by the environment
alone. Start from [`config.example.yaml`](../config.example.yaml), which has every section.

Credentials never go in the file. They go in the gateway's own `.env`, at `$MT_HOME/.env`, or in
the environment, or, for a role's agent, in that role's `.env`. The agent runs as the same user
as the gateway and is not sandboxed, so it can read anything on disk; a key in the file that
looks like a credential (`secret`, `token`, `password`, `apiKey` and the like) is refused at
startup, and so is an `env:` key, which would put values in the file.

Four rules hold everywhere:

- **Everything is checked at startup.** A mistake prints one line, `configuration error: …`,
  and the gateway exits 78.
- **The environment wins.** Every setting that has an environment variable can be set by it,
  and the variable wins over the file, so an emergency change needs no edit. A list set by the
  environment replaces the file's list, never merges with it.
- **Empty means closed.** An empty `auth.talk` lets in the owner alone, not everyone.
- **An unknown key is an error.** A misspelled key is refused with the list of keys that
  section knows, rather than silently taking its default.

The file mixes two spellings: the top level and the `lark`, `auth` and `agent` sections are
camelCase (`maxLiveSessions`, `directMessages`), while `kanban` and `cron` are snake_case
(`max_running`, `idle_timeout_s`), as their designs spell them. The `kanban` and `cron` keys are
set in the file only: `MT_KANBAN_*` and `MT_CRON_*` are names a run's agent is given, and a
setting under them would read as one.

## 1. The minimum to start

For [Telegram setup](#telegram-setup), you can skip Lark entirely.
The default Lark setup requires the app ID, secret, owner and a workspace with an agent.

```yaml
# ~/.manus-team/config.yaml
lark:
  appId: cli_xxxxxxxxxxxxxxxx

auth:
  owner: ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

workspace: /srv/work

agent:
  command: claude-agent-acp
```

**The app id** is the Lark app's, from its console. Set the app up first, with its permissions
and events: [Feishu/Lark app setup](../README.md#feishulark-app-setup). For Lark rather than
Feishu, also set `lark.domain: https://open.larksuite.com`.

**The app secret** goes in `$MT_HOME/.env`, never in the file. Write it from a shell that already
holds it:

```bash
(umask 077; printf 'LARK_APP_SECRET=%s\n' "${LARK_APP_SECRET:?is not set}" > ~/.manus-team/.env) && chmod 600 ~/.manus-team/.env
```

The line writes the value without printing it, writes nothing if `LARK_APP_SECRET` is not set,
and the `umask` keeps the file owner-only from the moment it exists. The `>` replaces an existing
`.env` whole: if you have one, add the line with an editor instead.

The gateway refuses to start unless the `.env` is a regular file (not a symlink), owned by the
user the gateway runs as, and readable and writable by that user alone (`0600` or `0400`). A
role's `.env` is checked the same way. Both take `NAME=value` lines, `#` comments on lines of
their own, and one pair of optional quotes; no `export`, no expansion, and no control character
but the tab. An unquoted value keeps everything after the `=`, a trailing ` # note` included.

The gateway's `.env` may set only the variables the gateway reads (the
[environment table](#environment-only) and every variable in the reference's Environment column)
and `MT_AGENT_ENV_<NAME>`; any other name is refused, as an unknown key is. It may not set
`MT_HOME`, `MT_CONFIG` or `MT_DB`, which say where the gateway's files are and so belong to the
environment the gateway starts with. The environment wins over it, name by name. No agent is
given the file. Only its secrets, `LARK_APP_SECRET`, `MT_TELEGRAM_BOT_TOKEN` and `MT_AGENT_ENV_*`, are masked in what
the gateway shows; ids, paths and limits are shown as written.

**The owner** is your Lark `open_id`, `ou_…`. An open_id is per app: the same person has a
different one in each app, so it must be the one this app sees. The gateway tells you yours.
Start it with any placeholder owner, such as `ou_placeholder`, and send the bot a direct
message. You are not let in, and the log says who you are:

```text
2026-11-25T09:14:03.120Z rejected om_xxxx from ou_5d1e7a… in oc_9f2c… (sender_not_allowed) with no bound session
```

Put the `ou_…` id in `auth.owner` and restart. The `oc_…` id after `in` is the chat's id, which
`auth.chats` takes. The line is written for a message refused in a chat where you have no
session yet. Read the log with `mt service logs`, or on the terminal of a gateway run by hand.

**A workspace** is the absolute path of an existing directory the agent works in. `workspace:`
is the shortcut for a single one; [section 4](#4-workspaces-and-roles) names several.

**An agent** runs chat sessions: here `claude-agent-acp`, the Claude Code ACP agent, on `PATH`.
[Section 3](#3-choosing-the-agent) covers the choice. The `agent:` block is the role `default`;
a `roles/default/` directory can take its place.

**Run it.** Check, install the service, and watch it connect:

```bash
mt service check     # would this build start? Before install, as a gateway run from this shell
mt service install
mt service logs -f   # until "connected as ou_…"
```

Or by hand from a checkout, `npm run dev`. The service gets `PATH` and `MT_HOME` and nothing
else from your shell, which is why the secret belongs in the `.env`:
[Running as a service](../README.md#running-as-a-service).

### Telegram setup

Use Telegram alongside Lark or on its own. Create a dedicated bot with
[BotFather](https://core.telegram.org/bots/tutorial#obtain-your-bot-token).
Keep the token private. Put `MT_TELEGRAM_BOT_TOKEN=...` in the gateway's
`$MT_HOME/.env` with mode 0600. Preserve existing entries. Use one gateway per bot.
The gateway uses [long polling](https://core.telegram.org/bots/api#getupdates)
and never removes a webhook. Use a separate bot if another service consumes updates.

For Telegram only, the following is a complete example. Replace the example
user ID, workspace and agent with your own. To keep Lark, add just the
`telegram` section to your existing configuration.

```yaml
lark:
  enabled: false
telegram:
  enabled: true
  owner: "123456789"
  # talk: ["234567890"]
  # operate: ["234567890"]
  # groups: ["-1001234567890"]
  # kanban: read
  # cron:
  #   permission: read
workspace: /home/mt/project
agent:
  driver: acp
  command: codex-acp
  codexMode: read-only
```

Use the numeric `message.from.id` for a person and the negative
`message.chat.id` for a group. For a fresh bot, before starting the service,
send it a private message or a group command addressed to it. With the token
already in the shell environment, this local check shows just the IDs of
pending messages. Check the sender through a trusted conversation before
granting access. Avoid typing the token in a URL or command line.

```sh
node --input-type=module <<'JS'
const token = process.env.MT_TELEGRAM_BOT_TOKEN
try {
  if (!token) throw new Error()
  const response = await fetch('https://api.telegram.org/bot' + token + '/getUpdates', { redirect: 'error' })
  const { ok, result } = await response.json()
  if (!ok) throw new Error()
  for (const { message } of result) {
    if (message?.from) console.log({ user: message.from.id, chat: message.chat.id })
  }
} catch {
  console.error('Check your bot token and make sure no webhook or other poller is active.')
}
JS
```

Only do this with a new, trusted bot. The check leaves updates pending, so use
harmless test messages. Existing queued requests can be delivered on first start.
The user and group lists are independent. By default only the owner can use
the bot and no groups are admitted. Each operator must also have talk access.
Use a supervised agent with a dedicated workspace. A group reply may expose
workspace or board data to every group member, including people outside the
talk list. Telegram and Lark share the default role and its filesystem access.

Run `mt role check` and `mt service check`, then start or restart the gateway.
Look for `Telegram connected as @...` in the log. The connection retries in the
background, so a running service alone does not verify the token. Send `/start`
or `/help` privately. In a group try `/status@YourBot` or reply to a bot message.
The gateway accepts a leading `@YourBot` when delivered. With [privacy mode](https://core.telegram.org/bots/features#privacy-mode)
on, Telegram can filter ordinary group text before the gateway sees it.

Each forum topic has its own queue and history. Ordinary replies share the chat.
Use `/status`, `/sessions` and `/roles`. Operators can use `/stop`, `/new`
and answer approval buttons in the original chat and topic. Telegram does
not support `/attach`, files, forwarded prompts, channel posts, Lark grants,
or proactive board delivery.

To allow cross-board reads, set both `kanban.enabled: true` and
`telegram.kanban: read`. Try `/kanban workflow instances --board vi`,
`/kanban workflow show ID` or ask the agent for status. A Telegram sender has
no Lark union ID. Telegram turns get no dispatch grant, even if the default
role has one in Lark. Use Lark for workflow starts and board mutations.
See the [design and reviews](specs/2026-12-29-telegram-channel-design.md).

#### Telegram cron status

In the gateway's `config.yaml`, keep your existing Telegram owner and set
`telegram.cron.permission`. Replace any old scalar value for `telegram.cron`
with a mapping before upgrading. Restart after a change.

```yaml
telegram:
  enabled: true
  owner: "123456789"
  cron:
    permission: read
```

The separate top-level `cron.enabled` switch runs the scheduler. With it off,
the agent receives no cron token. Enabling it can run existing schedules.
Direct messages must be enabled. Only the configured owner's private chat
has access, even if another person has operator permission. Kanban and Lark
can both be off.

| Permission | Owner’s private chat and its agent |
|---|---|
| `off` or omitted | No access. |
| `read` | List all non-removed jobs across the gateway, including Lark jobs. See schedules, roles, prompts, scripts, destinations, history, results and errors. |
| `dispatch` | All reads plus creating schedules, requesting runs, pausing and resuming. |

Job details may contain private information. The gateway masks registered secrets.
Other sensitive text can reach the owner and their agent. Only enable access for
an owner trusted with the entire gateway.

| Command | Result |
|---|---|
| `/cron list` or `/cron status` | Ten jobs per page. Follow the returned command for more. |
| `/cron status JOB_ID` | Schedule, next run and current activity. An active schedule can be idle. |
| `/cron show JOB_ID` | Details and retained run history. Follow the page link for long answers. |
| `/cron add "every day 09:00" worker Check the queue` | Create a schedule. Optional `name:` and `tz:` go on separate lines. |
| `/cron run JOB_ID` | Request a run. The scheduler performs it asynchronously. |
| `/cron pause JOB_ID` or `/cron resume JOB_ID` | Pause future runs or restart the schedule. |

The last three rows require `dispatch`. New jobs must use an existing unsupervised
role and report to the owner's originating DM. Existing jobs retain their roles,
scripts and destinations. Check the destination before requesting a run. Even a
paused job can be run manually. Telegram cannot edit or remove jobs, supply scripts,
or override workspaces or destinations.

The owner can also ask “Why did the last scheduled report fail?” The agent uses
`mt cron list`, `mt cron status JOB_ID`, and `mt cron show JOB_ID` through the
gateway. For more entries use `--offset` with the returned `next_offset`.
A dispatch request needs the current gateway-provided `--turn`. For example,
`mt cron add "every 1h" worker "Check the queue" --turn TURN_ID --name Hourly`.
The agent uses a separate `--key` for each additional schedule in a single request.

## 2. Who may use it

```yaml
auth:
  owner: ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  talk:
    - ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb   # may chat with the agent and read the board
    - ou_ccccccccccccccccccccccccccccccc
  operate:
    - ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb   # may also answer approvals and change the board
  chats: []               # empty: any chat the bot is in
  directMessages: true
  mentionAll: false
```

**Tiers.** `auth.talk` lists who may prompt the agent and read; `auth.operate` lists who may also
answer approval cards and run the commands that change things, such as `/new` and the board's.
The owner is always in both. Operate needs talk: an `auth.operate` entry that is not also in
`auth.talk`, and holds no talk grant, gets neither tier, so list each operator in both. Entries
are open_ids, found as the owner's is.

**Empty means closed.** An empty or missing `auth.talk` lets in the owner alone. The same holds for
the environment: `MT_ALLOW_TALK=`, set but empty, means the owner alone, and is not a fallback to
the file.

**Grants** let people in without an edit or a restart. In a group the person is in, @-mention
them:

```text
/auth grant @Carol Wu talk
/auth grant @Carol Wu operate
/auth revoke @Carol Wu
/auth list
```

An operator grants and revokes talk; only the owner grants operate. At the terminal, as the
owner, for a person the bot has seen (`mt kanban people` lists them):

```text
mt auth grant lark:on_5d1e7a operate
mt auth list
mt auth revoke lark:on_5d1e7a
```

A grant counts at once and is kept in the database. It adds a person beside the lists and never
removes a list entry or the owner; a grant that cannot be read counts as none. Grants belong to
one app id: after a change of `lark.appId`, the old app's grants count for nothing, and the
startup log says how many. More in the board guide:
[Letting people in](kanban-guide.md#letting-people-in).

**Chats.** `auth.chats` lists the `chat_id`s (`oc_…`) the bot acts in. Empty, which is the
default, means any chat it has been added to. A direct message is a chat too: with a non-empty
list, a direct message whose own chat is not listed is refused. `mt cron add --chat` and
`mt kanban task new --chat` refuse a chat outside a non-empty list.

**Direct messages and @all.** `auth.directMessages`, on by default, answers a direct message
without a mention; off, direct messages are refused. `auth.mentionAll`, off by default, treats
`@all` in a group as addressing the bot; it is off because `@all` is an announcement, not an
instruction.

## 3. Choosing the agent

Two drivers run an agent. Both have been run in real use: Claude Code (`claude-agent-acp`) over
`acp`, and bytesec over `structured-cli`.

**`acp`, the default**, runs one process per session that speaks the Agent Client Protocol. It is
the only driver that can ask before acting, so it is the one with approval cards, and the only one
where `auth.operate` gates the agent's tools:

```yaml
agent:
  driver: acp
  command: claude-agent-acp
  args: []
  passEnv: []
```

**An ACP agent's approvals are checked.** An ACP agent can be told not to ask, by its arguments
or by its own configuration: TRAE CLI with `approval_policy = "never"` in `~/.trae/traecli.toml`,
or run with `-y`, asks for nothing. So at every start of an agent's session the gateway reads the
mode the agent reports and checks it against the role. The modes `bypass_permissions`,
`bypassPermissions` and `agent-full-access` mean the agent acts without asking. Other ACP
agents may omit the mode when supervised. Codex must always confirm the configured mode. The mode is written in the start's log line,
`runtime fresh (acp, mode "default")`. A role that does not set `agent.unsupervised` and whose
agent acts without asking is refused, with `approval posture mismatch: the agent runs without
approvals`; set `agent.unsupervised: true` to accept that, or turn the agent's approvals on in its
own configuration. A role that sets it on `acp` is refused unless its agent reports one of those
three modes. A resumed session is checked by a short session of the agent's own, made and closed
first (about 4 s for TRAE CLI); an agent that cannot close one resumes unchecked for a supervised
role, and is refused for an unsupervised one. Codex requires a successful probe and
an independent mode check on the restored session.
An unsupervised role's new session is never given its earlier
prompts again. A session that leaves approvals while it runs is stopped at once, its turn failed
with why, and the next message starts a new session.

A subscription-authenticated Claude Code keeps its credentials under `$HOME`, which the agent is
given already, so it needs no `passEnv`.

### Codex over ACP

Use the [maintained adapter](https://github.com/agentclientprotocol/codex-acp)
with the existing ACP driver. A role can use Codex alongside TRAE CLI and bytesec.
Start with a supervised reviewer. Install the tested pair under the gateway
service account, in a separate directory outside its workspaces.

```sh
npm install --prefix "$HOME/mt-tools" --save-exact @agentclientprotocol/codex-acp@2.18.0 @openai/codex@0.180.0
"$HOME/mt-tools/node_modules/.bin/codex" login status
```

Configure Codex authentication for that account before starting the gateway.
Use a dedicated `CODEX_HOME` for separate credentials and settings. Check
`login status` with the same environment. Keep credentials out of YAML.
For example, set up `$MT_HOME/roles/reviewer/config.yaml` as follows, replacing
`/home/mt` with the service account's actual home.

```yaml
agent:
  driver: acp
  command: /home/mt/mt-tools/node_modules/.bin/codex-acp
  codexMode: read-only
```

Set `CODEX_PATH=/home/mt/mt-tools/node_modules/.bin/codex` in the role's
private `.env` to select the installed Codex binary. Keep that file mode 0600.
Leave `args` empty. Use `CODEX_HOME/config.toml` for model settings. The
gateway owns `INITIAL_AGENT_MODE` and `CODEX_CONFIG`. Run `mt role check reviewer`
before restarting. This checks configuration locally. The adapter's identity,
required capabilities and effective mode are checked when a session starts.

| `agent.codexMode` | What the role can do |
|---|---|
| `read-only` (default) | Read locally. Codex can request approval for exceptions. |
| `workspace-write` | Also edit inside its workspace without a card. Exceptions can request approval. |
| `agent-full-access` | Run without the sandbox or approvals. Requires `agent.unsupervised: true`. Reserve for deliberately isolated, unattended workers. |

The gateway rejects automatic review, custom permission profiles, missing or conflicting
modes, and mode changes. Codex approval cards offer one-time choices only.
If a resume or load fails, a fresh session receives no replay of old prompts.
Use a new chat session when changing providers. Existing roles keep their own agents.

For tasks and cron fires, `role.md` supplies instructions and role skills are staged
in a private additional directory. The same files are restored on resume. Other
skills installed for the account or repository may still be visible. Use
`agent.skills: [mt-kanban]` in a role directory if that skill is installed.

For chat, use the `default` role. Keep its `kanban.permission` setting independent
of the Codex sandbox. A read-only sandbox can still ask the gateway to dispatch
if the chat turn and role have that grant. The `manus_team` MCP tool `mt_agent`
runs the same scoped Kanban and cron commands without opening network access
in the shell. It can ask for one-time approval. Reserve that server name for the
gateway. Do not mark the tool read-only in `agent.readOnlyTools`, since a command
can report work or start a workflow. See the [design and reviews](specs/2026-12-24-codex-acp-design.md).

### Structured CLI

**`structured-cli`** runs one process per turn, with the prompt on its command line, and reads
JSON back: it is written for bytesec's `run --format json`. It has no way to ask, so the agent
edits files and runs commands with no approval card, and the file must say you accept that:

```yaml
agent:
  driver: structured-cli
  command: bytesec
  args: [run, -m, bytesec/modelhub-sg/gpt-5.6-sol]
  unsupervised: true
```

`unsupervised: true` is required by `structured-cli`. With `acp` it says the agent runs without
approvals, which the gateway checks at every start of its session, as above. A `structured-cli`
turn resumes the agent's own session by its id, on bytesec 0.7.4 or later. Below that, resume is
unmeasured and `mt role check` warns; when the agent refuses the id, the turn sends the
conversation again as text, which costs input tokens and loses the tool state behind it.

#### When a turn will not end

A `structured-cli` turn ends when the agent's process exits. A process can stay alive with its
work stopped, and the turn would then hold its session, and a board run its slot, until the
run's runtime limit. So the driver watches for that, and stops a turn that will not end.

- **The heartbeat.** The driver asks bytesec's server for a heartbeat, a line on its standard
  error every 10 seconds for the whole turn, model calls and quiet tools included. Once the first
  has come, 60 seconds without one means the server has stopped answering: the turn is stopped
  and ends as unknown, which a board run counts as a crash. An agent that writes no heartbeat is
  never stopped this way.
- **The reason.** bytesec is also asked for a timing log of the turn, kept beside the session id
  file and removed with it. The records read are those of the turn's session; when that is not
  known yet, those of the session of the first `run.start` or `turn.start` record; with neither,
  all of them. The reason taken from them is the turn's own error, else the last failed model
  call, with its attempt; after a stop of the driver's, what bytesec records from then on, and any
  `context canceled`, is about that stop and is not taken for the reason. A turn that exits
  without a finish line says that reason, and says what its standard error says only when the log
  has none. A turn whose finish line says it failed says what its standard error says, and the
  log's reason only when standard error has none. For a turn the heartbeat stopped with nothing in
  that log, the driver asks `bytesec-server session trace <id>`, beside `bytesec`, for the error
  bytesec recorded since the turn's process started, by the times in the trace (an error from an
  earlier turn is not taken, even for the same words sent again); with none, the error names that
  command as where to look.
- **The lifeline.** The agent's standard input is a pipe the gateway holds open and never writes
  to. When the gateway dies, the pipe closes and bytesec ends the turn and the tool it is running,
  rather than going on with nobody to read it.
- **Stopping.** Stopping a turn, here and when a person cancels it or the gateway stops, asks
  first: the process gets SIGINT, bytesec's own cancel, then SIGTERM if it is still running 5
  seconds later, then SIGKILL 15 seconds after the SIGINT. A tool command the turn was running
  does not outlive a stop: what is under the agent's process when it is stopped is killed with it.
  When the agent ends on the SIGINT or the SIGTERM by itself, those processes get up to 5 more
  seconds to end too, as bytesec's server may still be closing the turn, and only one still
  running then is killed. A process the agent started in the background that is no longer under it
  is left alone while bytesec's server is alive. When the server had died, that is, with no
  heartbeat for a while or the server gone, whoever stopped the turn, the processes the driver had
  seen the turn start are stopped too; never after the turn's finish line, when the server ends
  first by design. It records them at each heartbeat, so one started and left behind within a few
  seconds may be missed. A turn that ends by itself leaves its processes alone.
- **A session bytesec still counts as running.** A process stopped mid-turn can leave bytesec
  counting its session as still running a turn, and the next turn of that session then fails with
  `activity state conflict` before it starts. bytesec clears this by itself within minutes (seen
  about 6 minutes after a kill), so the driver tries the same session again after 1 minute, 2 more
  and 3 more, about 6 minutes in all. If it is still held after that, the turn runs again in a new
  bytesec session, with the conversation sent as text, and later turns continue the new one: the
  earlier turns' tool state is lost, what was said is not. A cancel during a wait ends the turn at
  once.

None of these has a setting. The driver asks for them with three variables in the agent's
environment, `BYTESEC_DEBUG_MEMORY_LOG_INTERVAL`, `BYTESEC_TIMING_LOG` and
`BYTESEC_PARENT_LIFELINE`; one you give the agent yourself (below) wins over the driver's, and a
timing log you moved elsewhere is not read.

**`command` and `args`.** `command` is the binary alone, on `PATH` or absolute. `args` is a list,
or one string split on whitespace with quotes honoured; a list is kept in order, repeats included,
so `[acp, serve, -c, a=1, -c, b=2]` passes both `-c`. Neither goes through a shell: the agent
is spawned with no shell, so `$HOME` and `$(…)` pass through literally. A command with a space
in it, such as `command: bytesec run`, is refused and the error shows the `args` it meant; an
absolute path with a space is allowed.

**The agent's environment.** The agent gets a short allowlist of the gateway's environment
(`PATH`, `HOME`, `USER`, the locale, `TMPDIR`, the proxy variables and a few more), and on top of
it, three sources you choose:

```yaml
agent:
  command: claude-agent-acp
  passEnv: [ANTHROPIC_API_KEY]      # names only; the value stays in the environment
  maskExempt: [ANTHROPIC_BASE_URL]  # long, but not secret: not masked
```

- `passEnv` names variables forwarded from the gateway's environment. Names only, never
  `NAME=value`. A name that is not set is an error, since forwarding nothing shows up much later
  as an agent that cannot authenticate. A name starting `MT_` or `LARK_` is refused: those are
  the gateway's.
- `MT_AGENT_ENV_<NAME>`, in the gateway's `.env` or environment, reaches the agent as `<NAME>`:
  `MT_AGENT_ENV_ANTHROPIC_API_KEY` becomes `ANTHROPIC_API_KEY`, and wins over `passEnv`. It
  applies to the `agent:` block only, and any `MT_AGENT_*` variable counts as defining that
  block. Prefer it to `passEnv` under the service, whose environment holds only `PATH` and
  `MT_HOME`.
- A role directory's `.env`, for a role's agent ([section 4](#4-workspaces-and-roles)).

The gateway masks every value it gives an agent, as `••••`, in what it shows in chat and in what
it stores, except names listed in `maskExempt`. Values shorter than 8 characters are not masked.
A secret the agent finds for itself, in a file say, is not known to the gateway and is not
masked.

`readOnlyTools` lists the agent's tools that only read. A task with `retry_on_crash:
if-no-side-effects` is retried after a crash only if every tool its run called is in the list.

## 4. Workspaces and roles

### Workspaces

```yaml
workspaces:
  default: /srv/repos/main
  docs: /srv/repos/docs
  notes:
    path: /home/me/.manus-team/workspaces/notes
    isolated: true
  web:
    path: /srv/repos/web
    isolated: true
    base: main
```

`workspaces` names several directories; `default` is required, and chat sessions run in it.
`workspace: /path` is the same as `workspaces.default`, and setting both is an error. Each path
must be absolute and an existing directory; it may not be or contain `$MT_HOME`, its `roles/` or
the database; inside `$MT_HOME`, only `workspaces/<name>` may be one; and no two may share or nest
in one directory. A name keeps the directory it was first used with: point it elsewhere and the
gateway will not start, so give a new directory a new name. Names are lowercase letters, digits
and `-`, start with a letter, do not end with `-`, and are at most 40 characters.

A plain workspace runs one agent at a time. An **isolated** one, written as a mapping with
`isolated: true`, gives each board task a directory of its own, so its tasks run side by side.
In a plain folder that is an empty folder under `$MT_HOME/worktrees/<workspace>/`; in a git
repository it is a worktree there on the branch `mt/<task_id>`, started from `base` (a branch,
tag or commit; unset, whatever the repository has checked out) or from the task's parents.
`base` needs `isolated: true`. The gateway never merges, pushes or deletes branches for you.
`mt workspace add <name> <path> [--isolated]` adds one, keeping the file's comments. More:
[Roles and workspaces](../README.md#roles-and-workspaces).

### Roles

A role is a directory under `$MT_HOME/roles/`. `mt role create <name>` writes one:

```text
roles/analyst/
  config.yaml              # the agent, and optionally a description, workspace and max_running
  role.md                  # optional standing instructions
  skills/<name>/SKILL.md   # optional skills
  .env                     # optional, owner-only: this role's own secrets
```

```yaml
# roles/analyst/config.yaml
description: Researches a question and writes up what it finds
workspace: notes
max_running: 2
agent:
  driver: structured-cli
  command: bytesec
  args: [run, -m, bytesec/modelhub-sg/gpt-5.6-sol]
  unsupervised: true
  skills: [lark-doc]
```

- `agent` is required, with the same keys as the gateway's `agent:` block, plus `native` (false
  sends `role.md` and the skills in the task prompt instead of rendering them for the role's
  agent) and `skills` (skills imported by name from the user's own skill directories).
- `agent.skills` names skills found in the user's skill folders, the first that has one winning:
  `$XDG_CONFIG_HOME/bytesec/skills` and `skill` (else `~/.config/bytesec/`), then `~/.trae/skills`,
  `~/.coco/skills`, `~/.agents/skills` and `~/.claude/skills`. A name found in none stops the
  gateway, naming the role; a symlinked skill directory or SKILL.md is not followed. The board's
  own skill, `mt-kanban`, which `install.sh` and `mt update` copy to `~/.agents/skills/`, is
  enabled per role this way:

  ```yaml
  # roles/worker/config.yaml
  agent:
    driver: structured-cli
    command: bytesec
    unsupervised: true
    skills: [mt-kanban]
  ```

  The role's board runs and cron fires get it; a role that does not list it gets nothing new. The
  gateway gives a chat session no skills, `roles/default/` included: a chat agent sees only what its
  own command loads from those folders. The guide's
  [The board's skill](kanban-guide.md#the-boards-skill) says what it covers.
- `agent.maxSteps` is the most agent steps (model calls, with their tool uses) one turn may take
  before the agent stops it; a whole number from 1 to 1000. Unset, the agent's own limit applies:
  bytesec's is 50, and a turn past it fails with "exceeded max steps". Only a bytesec role rendered
  as an agent package takes it today, written as the package agent's `steps`. Claude Code calls
  these turns (`maxTurns`) and is not wired yet. A role whose agent cannot apply it is refused at
  startup, with one line: an agent no renderer takes, as
  `agent.maxSteps: this role's agent (claude-agent-acp over acp) has no step limit the gateway can set`,
  a role not rendered (`native: false`, or no `role.md` and no skills), and the role `default`,
  whose chat sessions are not rendered. The `agent:` block does not take it. `mt role check` shows
  each role's value, or whose default applies.
- **TRAE CLI roles.** A role whose agent is TRAE CLI, on the `acp` driver with the command
  `traex`, `traecli`, `trae-cli` or `trae-agent` (by its basename; `ta` and `coco` are not
  claimed), is rendered for it, on by default for one with a `role.md` or skills: each board run's
  session gets `role.md` as its system prompt, and exactly the role's skills, its own and those it
  imports, as its skills; the task prompt then leaves both out. An existing TRAE CLI role is
  rendered this way after an upgrade with no setting; `agent.native: false` keeps it as it was,
  with `role.md` and the skills in the prompt. A skill named in `agent.skills` must be in
  `~/.trae/skills` or `~/.agents/skills`, the folders TRAE CLI reads, as a real directory, not a
  link, with one exception: an entry in `~/.trae/skills` that is a link to the skill's own
  folder, of the same name, directly in `~/.agents/skills`, as skill installers make it
  (`~/.trae/skills/lark-doc -> ../../.agents/skills/lark-doc`), is taken as that folder, which
  must pass the same checks, and `mt role check` names the `~/.agents/skills` folder. One found
  only elsewhere, `~/.claude/skills` say, passes startup, but the role is not rendered, and the
  startup log and `mt role check` say why. `~/.trae/skills` is read first, so a broken entry
  there, any other link (to a folder of another name, one deeper in or outside
  `~/.agents/skills`, or one with no target), a folder with no `SKILL.md`, or one whose
  `SKILL.md` fails its checks, refuses the role even when `~/.agents/skills` holds a good copy of
  the skill; `mt role check` names the entry and why. Nor is a role whose environment sets
  `TRAE_HOME` or `HOME`, one with an own skill named with anything but letters, digits, `_` and
  `-`, one with an own skill whose SKILL.md gives its `name:` on more than one line, or one whose
  skill's copy would have a name longer than 64 characters.

  The role's own skills are copied into the run's working directory as
  `.trae/skills/mt-<role>-<skill>-<hash>/`, `<hash>` the first 8 characters of its package's hash,
  each with a `.mt-owner` file naming this gateway's home, and removed when the run is over.
  Placing makes `.trae/` and `.trae/skills/` (mode 0700) in the checkout if they are missing, and
  leaves them there, empty, afterwards. Copies a crash left are swept at the next start, in each
  configured workspace and each task directory still recorded. In a git repository they are kept
  out of commits by two lines the gateway adds to the repository's local exclude file,
  `.git/info/exclude`, which is never committed (in a linked worktree, the main repository's
  shared one, so the lines serve every worktree):
  `**/.trae/skills/mt-*-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]/`
  and `**/.trae/skills/.mt-stage-*/`. `.gitignore` is never touched: one whose rule un-ignores
  the copies makes them fail their check, and the run goes with its role in the prompt. While a
  run's copies are there, a chat session or your own TRAE CLI in that checkout can see them, under
  their `mt-` names. If the checkout's `.trae` or `.trae/skills` is a git repository of its own
  (it holds a `.git`), the copies would be that repository's files, out of reach of the exclude
  file: nothing is placed there, the run goes with its role in the prompt, and a copy already
  there is kept, with a note, at the run's end and at the next start. A skill in the
  repository's own `.trae/skills/` named like one the role imports shadows it: TRAE CLI gives the
  run the repository's, and the log says so.
  `agent.maxSteps` does not apply: TRAE CLI has no step limit, so a TRAE CLI role that sets it is
  refused at startup.

  An unsupervised TRAE CLI role, whose agent runs with its approvals off and whose
  `config.yaml` sets `agent.unsupervised: true`, can have cron jobs: its fires are rendered as its
  board runs are.
- `description` is shown by `/role list` to anyone at talk tier; with none, the first line of
  `role.md` is. Keep in neither anything a talk-tier person should not read.
- `workspace` names a configured workspace the role always works in.
- `max_running` caps the role's open agent runs. A role without one takes
  `kanban.max_running_per_role`; with neither it has no cap of its own. Either is refused above
  `kanban.max_running`.
- `kanban.permission` in a **role** file is `read` by default. With the gateway board enabled,
  `dispatch` also lets a sender with operate permission delegate an assigned task, start a named
  workflow or send a steering comment in an ordinary chat turn. Only `read` and `dispatch` are
  valid. New roles start at read even with `--clone-from`. See [delegating work in chat](kanban-guide.md#delegating-work-in-chat).
- `tools`, a tool policy, is refused: no driver in this build can enforce one, and accepting it
  would leave a role believed restricted that is not.
- The role's `.env` holds its secrets as `NAME=value` lines, given to its agent and masked. It may
  not set a name starting `MT_` or `LARK_`, nor `PATH`. A name may be in the `.env` or in
  `agent.passEnv`, not both.

The role `default` runs chat sessions. It is `roles/default/` if that exists, else the gateway's
`agent:` block; both, or neither, stops the gateway. `mt role create default` moves an `agent:`
block into `roles/default/`; then remove the block and every `MT_AGENT_*` variable. A change to a
role takes effect at the next start. `mt role check` runs the startup checks on every role, or on
one with `mt role check <name>`.

### The common mistakes

These three come up most. Each stops the gateway with one line.

**A gateway name in a role's `.env`.**

```text
LARK_APP_ID=cli_xxxxxxxxxxxxxxxx
```

```text
configuration error: /home/me/.manus-team/roles/analyst/.env: LARK_APP_ID may not be set in a role's .env: it belongs to the gateway
```

Remove the line. `LARK_*` and `MT_*` are the gateway's identity and settings, and live in
`$MT_HOME/.env` or `config.yaml`; `PATH` is set by the gateway for every run.

**A value in `passEnv`.** `passEnv` takes names, not `NAME=value`:

```yaml
agent:
  passEnv: [LARK_APP_ID=cli_xxxxxxxxxxxxxxxx]
```

```text
configuration error: /home/me/.manus-team/roles/analyst/config.yaml: agent.passEnv must not forward LARK_APP_ID=cli_xxxxxxxxxxxxxxxx: it belongs to the gateway
```

Remove the entry. To give a role's agent a value, put `NAME=value` in its `.env`; to forward a
variable the gateway's environment already holds, list its name alone, as `passEnv: [GITHUB_TOKEN]`.
A `LARK_` or `MT_` name cannot be forwarded either way.

**An empty entry.** A dash with nothing after it is an empty entry:

```yaml
agent:
  passEnv:
    -
```

```text
configuration error: /home/me/.manus-team/roles/analyst/config.yaml: agent.passEnv[0] must be a non-empty string
```

Write `passEnv: []`, or a name after the dash. Every list in the file is checked this way.

## 5. Turning features on, one by one

Each feature is off until its key is set, except wakes, which follow the board. A change to the
file takes effect at the next start: `mt service restart`.

### The board

```yaml
kanban:
  enabled: true
  max_running: 6              # open agent runs at once; default maxLiveSessions
  max_running_per_role: 2     # for a role with no max_running of its own
```

With the board on, the gateway runs its dispatcher, `/kanban` works in chat, tasks' notices and
people's cards are sent, and a supervised role's approvals go to the chat that follows its task.
It listens on `$MT_HOME/run/kanban.sock` for the agents' reports, writes `$MT_HOME/bin/mt` and
puts that directory first on every run's `PATH` (keep nothing else in it), and holds
`$MT_HOME/run/gateway.pid` while it runs. Give the app `im:chat.members:read` too, or every card
goes by direct message. Off, `/kanban` says the board is off. The startup log says
`kanban: dispatching up to 6 agent run(s) at once`.

`kanban.max_running` may not be above `maxLiveSessions`, since a run is a live session; set it
lower to keep room for chat. The other limits, failures, throttling, runtimes, the sweep, and
reminders, are in the [reference](#kanban). How to use the board:
[the board guide](kanban-guide.md).

### Wakes

```yaml
kanban:
  enabled: true
  wake:
    enabled: true     # the default
    per_hour: 6
    max_depth: 5
    hold_minutes: 10
```

A task with wake on starts a turn of the agent in the conversation that follows it when it is
done, has changes requested, blocks, gives up or is stranded. Wakes are on by default but do
nothing while `kanban.enabled` is off, and each task opts in, so `kanban.wake.enabled: false` is
for an operator who wants none at all: then nothing is woken and a wake asked for is refused.
`per_hour` caps woken turns a conversation an hour, `max_depth` keeps a task that many woken
turns deep to notices only, and `hold_minutes` is how long a block's Unblock button waits for
the agent's try. The startup log says
`kanban: wakes on; at most 6 woken turns a conversation an hour, tasks up to 4 woken turns deep`.
More: [Wakes](kanban-guide.md#wakes).

### Progress cards

```yaml
kanban:
  enabled: true
  progress:
    enabled: true
    min_seconds: 30
```

An agent run that has gone on for `min_seconds` gets a live card in its task's thread, or its
direct message: the task, the role, the try, each tool and its state, the tail of what the agent
is saying, and a Stop button, drawn final when the run ends. A person's task gets none, and so
does a task followed at a group's chat scope. Off by default, and nothing while the board is
off. The startup log says `kanban: progress cards on, for agent runs past 30 s`.

**What it exposes.** Everyone in the thread sees the card, talk tier or not: every tool's title,
which can hold a command line or a path, and what the agent says mid-run, before its report.
Only the secrets the gateway knows are masked (its credentials, run tokens and roles' `.env`
values); a secret the agent reads from a file and prints is shown as printed. More:
[Progress cards](kanban-guide.md#progress-cards).

### Cron

```yaml
cron:
  enabled: true
  max_running: 2
  idle_timeout_s: 600
  tz: Asia/Shanghai
```

At a job's time the gateway opens a fresh session of the job's role, gives it the prompt and
posts the answer in the chat that made the job. A job's role must be unsupervised, since nobody
watches a fire: a `structured-cli` role, or an `acp` one whose agent runs without approvals. `max_running` caps fires at once, apart from the board's runs; `idle_timeout_s`
stops a fire whose turn is quiet that long; `tz` is the zone a new job gets when it names none,
checked as an IANA zone, and the process's own zone when unset. Every job keeps the zone it was
given.

With cron off, `/cron` says so and chat agents get no cron token. With it on, Telegram
can opt in to [owner-only cron permissions](#telegram-cron-status). A Lark chat agent's
shell holds `MT_CRON_TOKEN`, so an agent can add a job of its own, and the operator's `mt service`,
`mt update` and `mt cron` are refused there. Independently, enabling Kanban gives chat agents
`MT_KANBAN_CHAT_TOKEN`, the socket and `mt` on their `PATH` for
[board reads](kanban-guide.md#asking-a-chat-agent-about-the-board) and optional chat dispatch.
Operator database commands are refused in agent shells with either cron setting. The
startup log says, for instance,
`cron: 0 active job(s), 0 paused; up to 2 fire(s) at once, each stopped after 600 s with no activity; new jobs in Asia/Shanghai (from cron.tz), and every job keeps its own zone`.
More: [Cron jobs](../README.md#cron-jobs) and [the guide's section 15](kanban-guide.md#15-cron-jobs).

## 6. Checking it

- `mt service check` asks whether this build would start as the service: with the unit's `PATH`,
  `MT_HOME` and the `.env` only, or, with no service installed, as a gateway started by hand from
  this shell. It loads the config, the roles and the gateway's modules, and ends with
  `ok: this build would start as …`.
- `mt role check [<name>]` runs the role checks, and reports what comes from this shell's
  environment apart from the files: each `passEnv` name this shell does not set, whether the
  gateway's `.env` exists and the names it sets (never their values), whether each role runs as
  a native bytesec package, and a bytesec older than 0.7.4.
- `mt workflow check [<name>]` checks the files in `$MT_HOME/workflows/`.
- `mt service install` runs the same check as `mt service check` and refuses to install a unit
  that would fail. `mt update` reads the configuration with the running build before it changes
  anything, and refuses when that build rejects it ("the running build rejects the configuration,
  so the database cannot be found"): a config edited ahead of an update, for a key only the new
  build knows, is the usual cause, so update first and edit after. It then has the new build run
  `mt service check`, and goes back to the old build if that fails.

**The startup lines.** A gateway that starts writes, in order, lines such as:

```text
gateway .env: /home/me/.manus-team/.env sets LARK_APP_SECRET
2026-11-25T09:14:01.002Z settings from /home/me/.manus-team/config.yaml, environment overrides applied
2026-11-25T09:14:01.010Z roles: analyst, default; workspaces: default, notes
2026-11-25T09:14:01.031Z schema at version 14 (/home/me/.manus-team/team.db)
2026-11-25T09:14:01.044Z kanban: dispatching up to 6 agent run(s) at once
2026-11-25T09:14:02.517Z connected as ou_…
```

The second line names the file read, or says `no config file; settings from the environment
alone`: if it names a file you did not mean, that is why your settings seem ignored. An
unsupervised role, on either driver, adds `role analyst (structured-cli): the agent acts without
approval cards (agent.unsupervised is set)`, and each feature turned on adds its line, as section
5 shows.

**A mistake** prints one line and exits 78 (`EX_CONFIG`), so a supervisor can tell it from a
crash; under systemd the unit stays failed rather than restarting every 30 seconds:

```text
configuration error: /home/me/.manus-team/config.yaml: unknown setting kanban.max_runing (known: enabled, max_running, max_running_per_role, failure_limit, transient_limit, transient_cooldown_s, default_max_runtime_s, sweep_interval_s, stranded_after_s, nudge_limit, block_recurrence_limit, wake, progress)
```

An error never prints a value read from the environment; it names the variable instead.
**The environment wins:** a setting that seems not to apply may be overridden by a variable in the
service's environment or the gateway's `.env`. `mt role check` lists the `.env`'s names.

## 7. Full reference

Every key the config file accepts, with its default, its limits and the environment variable
that overrides it. "File only" means no variable sets it. A whole number below is an integer
of at least 1 unless the limits say otherwise.

### Top level

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `workspace` | none | an absolute path | `MT_WORKSPACE` | The workspace `default`. Required unless `workspaces.default` is set; both is an error. |
| `workspaces.<name>` | none | an absolute path | file only | A named workspace's directory. `default` is required, here or as `workspace`. |
| `workspaces.<name>.path` | none | an absolute path | file only | The directory, when the workspace is written as a mapping. Required in a mapping. |
| `workspaces.<name>.isolated` | `false` | `true` or `false` | file only | Each board task gets a directory of its own. |
| `workspaces.<name>.base` | what the directory has checked out | a branch, tag or commit; no leading `-`, no space | file only | Where a task with no parents starts, in a git workspace. Needs `isolated: true`. |
| `maxLiveSessions` | `8` | a whole number | `MT_MAX_LIVE_SESSIONS` | Agent processes at once; sessions beyond it stay cold until one frees up. |
| `db` | `$MT_HOME/team.db` | a path | `MT_DB` | The SQLite database. Its directory holds the WAL, so it must be writable. |
| `downloads` | `$MT_HOME/downloads` | a path | `MT_DOWNLOAD_DIR` | Where inbound attachments land, outside every workspace. |

### lark

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `lark.enabled` | `true` | `true` or `false` | file only | Turn off only when Telegram is enabled. |
| `lark.appId` | none | | `LARK_APP_ID` | The app id. Required for Lark. |
| `lark.domain` | Feishu | a URL | `LARK_DOMAIN` | `https://open.larksuite.com` for Lark. |

When Lark is enabled, set `LARK_APP_SECRET` in `$MT_HOME/.env` or the environment.

### telegram

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `telegram.enabled` | `false` | boolean | file only | Run the Telegram bot. |
| `telegram.owner` | none | positive user ID | file only | Required for Telegram. Included in both tiers. |
| `telegram.talk` | `[]` | numeric user IDs | file only | May prompt, check status and use enabled board reads. |
| `telegram.operate` | `[]` | users with talk access | file only | May stop, rotate or approve. |
| `telegram.groups` | `[]` | negative chat IDs | file only | Explicitly enabled groups and supergroups. |
| `telegram.directMessages` | `true` | boolean | file only | Direct chats with admitted users. |
| `telegram.kanban` | `off` | `off` or `read` | file only | Allow scoped reads when the board is on. |
| `telegram.cron.permission` | `off` | `off`, `read`, `dispatch` | file only | Allow [gateway-wide cron access](#telegram-cron-status) in the owner’s DM only. Requires direct messages and a running scheduler. |

### auth

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `auth.owner` | none | an open_id | `MT_OWNER_OPEN_ID` | You. Required for Lark. Always in both tiers, and cannot be revoked. |
| `auth.talk` | `[]`, the owner alone | open_ids | `MT_ALLOW_TALK`, comma-separated | May prompt the agent and read. Grants add people beside it. |
| `auth.operate` | `[]`, the owner alone | open_ids | `MT_ALLOW_OPERATE`, comma-separated | May also answer approvals and change things. Needs talk tier too. |
| `auth.chats` | `[]`, any chat | chat_ids | `MT_ALLOW_CHATS`, comma-separated | The chats the bot acts in, direct messages included. |
| `auth.directMessages` | `true` | `true` or `false` | `MT_ALLOW_DM` | Answer a direct message without a mention; off refuses them. |
| `auth.mentionAll` | `false` | `true` or `false` | `MT_ALLOW_MENTION_ALL` | Treat `@all` as addressing the bot. |

A variable for a flag takes `true` or `false`, `1` or `0`, `yes` or `no`, `on` or `off`. A list
variable that is set but empty is an empty list, not the file's.

### agent

The role `default`, when there is no `roles/default/`. The block is optional when that directory
exists; any `MT_AGENT_*` variable counts as setting it.

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `agent.driver` | `acp` | `acp` or `structured-cli` | `MT_AGENT_DRIVER` | How the agent is run. |
| `agent.command` | none | a binary on `PATH`, or an absolute path; no space unless absolute | `MT_AGENT_COMMAND` | The agent. Required in the block. |
| `agent.codexMode` | `read-only` for Codex | `read-only`, `workspace-write` or `agent-full-access` | file only | Only for `codex-acp`. Full access requires explicit unsupervised operation. |
| `agent.args` | `[]` | a list, or one string split on whitespace with quotes honoured | `MT_AGENT_ARGS` | Arguments, passed with no shell. |
| `agent.unsupervised` | `false` | `true` or `false` | `MT_AGENT_UNSUPERVISED` | Required true by `structured-cli`; on `acp`, says the agent runs without approvals, checked at every start of its session. |
| `agent.passEnv` | `[]` | variable names; none starting `MT_` or `LARK_`; each must be set | file only | Variables forwarded from the gateway's environment. |
| `agent.readOnlyTools` | `[]` | tool names | file only | Tools that only read, for `retry_on_crash: if-no-side-effects`. |
| `agent.maskExempt` | `[]` | variable names | file only | Variables whose values are not masked. |

### kanban

File only, and snake_case.

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `kanban.enabled` | `false` | `true` or `false` | file only | Run the board. |
| `kanban.max_running` | `maxLiveSessions` | 1 to 256, and at most `maxLiveSessions` | file only | Open agent runs at once, over every board and role. |
| `kanban.max_running_per_role` | none, no cap | 1 to 256, and at most `kanban.max_running` | file only | Open runs as any one role whose `config.yaml` sets no `max_running`. |
| `kanban.failure_limit` | `2` | 1 to 100 | file only | Counted failures before a task gives up and blocks: a first try and one retry. |
| `kanban.transient_limit` | `10` | 1 to 1000 | file only | Throttled runs in a row before a task blocks. |
| `kanban.transient_cooldown_s` | `300` | 1 to 3600 | file only | The first wait after a throttled run, doubling each time, up to an hour. |
| `kanban.default_max_runtime_s` | `14400` (4 hours) | 1 to 604800 (7 days) | file only | A run's wall-clock limit, unless its task sets one. |
| `kanban.sweep_interval_s` | `60` | 1 to 3600 | file only | How often runtimes, cooldowns and stranded tasks are checked. |
| `kanban.stranded_after_s` | `1800` (30 minutes) | 1 to 2592000 (30 days) | file only | How long a task nobody can take waits before it is reported stranded. |
| `kanban.nudge_limit` | `2` | 0 to 10 | file only | Reminders to a run that stops with no report, before it ends as a protocol violation; 0 sends none. They count those given in the turn, before it ends, to a run of a role rendered as a bytesec agent (one with a `role.md` or skills, whose command is `bytesec`, and not `native: false`; see [Roles](#roles)), and those sent as a new turn. |
| `kanban.block_recurrence_limit` | `2` | 1 to 100 | file only | Blocks of one kind in a row at which a blocked notice suggests rewriting the task. |

### kanban.wake

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `kanban.wake.enabled` | `true` | `true` or `false` | file only | Wake the agent for the outcomes of a task with wake on. Nothing while the board is off. |
| `kanban.wake.per_hour` | `6` | 1 to 60 | file only | Woken turns a conversation in any hour. |
| `kanban.wake.max_depth` | `5` | 1 to 20 | file only | A task this many woken turns deep stays notice-only. |
| `kanban.wake.hold_minutes` | `10` | 1 to 60 | file only | How long a block's Unblock button waits for the agent's try. |

### kanban.progress

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `kanban.progress.enabled` | `false` | `true` or `false` | file only | A live card for each long agent run a thread or direct message follows. See [what it exposes](#progress-cards). |
| `kanban.progress.min_seconds` | `30` | 0 to 3600 | file only | A run gets its card once it has run this long. |

### cron

File only, and snake_case.

| Key | Default | Limits | Environment | Meaning |
|---|---|---|---|---|
| `cron.enabled` | `false` | `true` or `false` | file only | Run the scheduler. |
| `cron.max_running` | `2` | 1 to 16 | file only | Fires at once, apart from the board's runs. Not checked against `maxLiveSessions`. |
| `cron.idle_timeout_s` | `600` | 60 to 86400 | file only | A fire's turn quiet this long is cancelled. |
| `cron.tz` | the process's zone | an IANA zone, such as `Asia/Shanghai` | file only | The zone a new job gets when it names none. |

### Environment only

| Variable | Default | Meaning |
|---|---|---|
| `MT_TELEGRAM_BOT_TOKEN` | none | Bot token required for Telegram. Store in the private gateway environment. |
| `LARK_APP_SECRET` | none | The app secret. Required for Lark. In `$MT_HOME/.env` (0600) or the environment; never in the file. |
| `MT_AGENT_ENV_<NAME>` | none | Given to the `agent:` block's agent as `<NAME>`; wins over `passEnv`; masked. |
| `MT_HOME` | `~/.manus-team` | The gateway's home: the config file, `.env`, database, roles and workflows. Not in the `.env`. |
| `MT_CONFIG` | `$MT_HOME/config.yaml` | The config file. Named but missing is an error. Not in the `.env`. |
| `MT_SCHEMA_DIR` | this build's `schema/` | Where the migrations are read. A packaging setting, rarely set. |

`MT_DB` overrides `db` and may not be set in the `.env` either.

### A role's config.yaml

`$MT_HOME/roles/<name>/config.yaml`. Its keys are not settable by environment.

| Key | Default | Limits | Meaning |
|---|---|---|---|
| `description` | the first line of `role.md` | | What `/role list` shows for the role. |
| `workspace` | none: the task's | a configured workspace name | The workspace the role always works in. |
| `kanban.permission` | `read` | `read` or `dispatch` | Chat delegation requires dispatch and a human operator. |
| `max_running` | `kanban.max_running_per_role` | a whole number, at most `kanban.max_running` | Open agent runs as this role at once. |
| `tools` | none | refused in this build | A tool policy; no driver can enforce one yet. |
| `agent.driver` | `acp` | `acp` or `structured-cli` | As the gateway's `agent.driver`. |
| `agent.command` | none | as the gateway's | Required. |
| `agent.codexMode` | `read-only` for Codex | as the gateway's | Only for `codex-acp`. |
| `agent.args` | `[]` | as the gateway's | |
| `agent.unsupervised` | `false` | as the gateway's | |
| `agent.passEnv` | `[]` | as the gateway's; not also in the role's `.env` | |
| `agent.readOnlyTools` | `[]` | tool names | |
| `agent.maskExempt` | `[]` | variable names, from any source | |
| `agent.native` | `true` | `true` or `false` | False sends `role.md` and the skills in the task prompt instead of rendering them for the role's agent: a bytesec agent package, or a TRAE CLI session's system prompt and skills. |
| `agent.skills` | `[]` | skill names found in the user's skill directories | Skills imported by name, beside the role's own `skills/`. |
| `agent.maxSteps` | none: the agent's own (bytesec's is 50) | a whole number from 1 to 1000; a rendered bytesec role only | The most agent steps (model calls, with their tool uses) one turn may take. Written as the bytesec package agent's `steps`; Claude Code's `maxTurns` is not wired yet. Refused at startup for a role whose agent cannot apply it: no renderer, `native: false`, nothing to render, or the role `default`. |
