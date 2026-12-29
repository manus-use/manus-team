# Telegram as a Manus Team channel

## Recommendation

Offer Telegram to teams that already work there, particularly for private
questions, topic discussions, workflow status and one-time approvals. Keep
Lark for people assignments, workflows requiring sender union IDs, board
writes and proactive notices. An extra channel is worth operating only when
its members are trusted with the selected workspace and model access.

| Choice | Assessment |
|---|---|
| Forward Telegram messages to Lark | Loses the real sender at the authority boundary and couples availability to two bots. |
| Run a second agent gateway | Splits session limits and board ownership. Running two dispatchers against the same home is unsafe. |
| Add a channel to this gateway | Selected. Reuses the session actor, queue, approvals, database, drivers, tools and service lifecycle. |
| Public webhook or outbound polling | Start with polling. It requires no new listener, public certificate or inbound route. One consumer per token. |

## Five design reviews

1. **Identity and permissions.** Telegram IDs have no Lark union ID. Use
   numeric sender IDs, a separate operator list and an explicit group
   allowlist. Never match people by name. Reject anonymous senders, other
   bots, forwarded messages and edits. In groups require a bot-directed
   command, leading mention or direct reply to the bot. A DM is enabled
   only for listed people. Treat all members of an enabled group as readers
   of anything sent there.
2. **Session ownership.** Message numbers repeat across chats and bot
   credentials can change. Use bot ID as account, chat ID as conversation
   and actual topic ID as thread. Qualify delivery IDs, including the bot.
   Keep ordinary replies in their original session. Disallow moving
   Telegram history via attach in either direction. Share the live actor
   limit and queue behavior across channels.
3. **Approvals and board authority.** Keep the real operator outside button
   data. Fit the approval ID, option index and existing boot nonce into the
   [64-byte callback limit](https://core.telegram.org/bots/api#inlinekeyboardbutton).
   Verify the sent message, bot, chat, topic, binding, tier, nonce, generation
   and original options. A stale or copied button grants nothing. Offer
   cross-board reads only by explicit opt-in. No Lark grants, impersonation,
   board dispatch or wake permissions. Restrict direct board commands to the same
   projected read API used by typed turns.
4. **Delivery and recovery.** Process updates in order. Advance the offset
   after routing, never after merely receiving a batch. The [Bot API](https://core.telegram.org/bots/api#getupdates)
   holds unconfirmed updates. Keep inbound claims past its retention window
   and use the existing restart reconciliation. The transport cannot promise
   exactly-once sends. Avoid blind retries after ambiguous sends. Edit a
   single plain-text reply using the card writer. Respect rate limits and
   never move a failed topic reply to the whole group.
5. **Operations and scope.** Off by default. Support both channels or
   explicitly disable Lark. Keep the token in the private gateway environment
   and out of agent environments, YAML, errors and URLs in logs. Check
   identity with getMe and never delete a webhook. Cancel polling before
   draining the registry. Test with fake Telegram HTTP responses and real
   gateway components. Attachments, channel posts, inline mode, Lark-style
   identity linking and proactive Telegram notifications are outside this
   release.

## Flow

```text
getUpdates -> validate sender, chat and topic -> Telegram router -> shared registry
                 |                                      |
                 |                                  session actor -> agent
                 |                                      |
callback query -> verify original approval -> operator decision -> edit reply
```

The gateway controls protocol permissions. A chat agent still operates with
the local access of its configured role. Prefer a supervised, sandboxed
default role and a dedicated service account. A board read grant does not
sandbox a shell. Use a separate installation for a different trust boundary.

## Owner-only cron permissions

With the scheduler on, [telegram.cron.permission](../configuration.md#telegram-cron-status)
selects `off` (default), `read` or `dispatch`. The grant applies only to the
configured bot and owner DM. The sender and chat IDs must match the owner.
The chat operator tier alone grants nothing. The configuration accepts no
legacy scalar permission. There is no database migration.

The owner can use slash commands even during an active turn. Agents use
the same `mt cron` verbs as the operator through their scoped socket. List
and status show schedule summaries. Show shares the operator's job and
fire fields, including prompts, scripts, errors and results. The gateway
masks known secrets before presentation. Only a trusted owner should have
this access because data spans all gateway jobs, including other channels.

Dispatch adds exactly four verbs. Add uses an unsupervised role, its default
workspace, and the original owner DM. The scheduler rechecks the bot and
owner before Telegram delivery. Run, pause and resume use the existing
job and keep its delivery destination. Edits, script input, destination
overrides and deletion remain unavailable.

The socket verifies the current binding, newest actor token, running turn
and owner authority. A write also needs the running turn ID. The gateway
uses a stable key for schedule creation and remembers successful actions
for the current turn so retries do not trigger a second run. The agent
receives instructions to act only on the current owner's explicit request.
Unattended fires get no owner grant.

## Operational checks

Use a dedicated bot. Verify a private prompt, a denied user, separate group
topics, a denied approval, a permitted one, a board read and restart recovery.
To disable Telegram, turn it off and restart, keeping another channel enabled.
No schema migration or change to an existing Lark role is required.

## Five implementation reviews

| Round | What the review found | Change and verification |
|---|---|---|
| 1. Startup and secrets | The service installer assumed every gateway had a Lark secret. The missing-file instructions made the same assumption. | Derive required secrets from enabled channels. Test a Telegram-only install and a missing private environment file. Check that the service definition, logs, errors and agent environment omit the token. |
| 2. Identity and session isolation | A bare message number collides across chats. Session attachment could expose history from a different channel. A forwarded or stale button must never be enough to approve an action. | Scope messages to the bot and chat. Block attaching Telegram sessions in either direction, including archived bindings. Test separate DMs and topics, unauthorized users, wrong topics, copied buttons, invalid choices, altered nonces and repeated clicks. |
| 3. Agent authority | With no cron token, some CLI commands could select the operator path. A default role may have dispatch permission on Lark. | Mark Telegram processes explicitly. Refuse operator commands and guard dispatch on the server. A fake ACP agent exercised the gateway socket with reads on and off, checking for absent bot, dispatch, wake and cron grants. |
| 4. Delivery and recovery | Short flood-control refusals could lose a command response. A short deduplication window could allow a repeat after downtime. The old recovery text suggested a disabled command. | Retry a short explicit throttle once and keep the original topic. Retain inbound claims for 26 hours. Test split Unicode replies, masking, deleted and unchanged messages, delayed redelivery, restart, and operator cancellation during a busy turn. Remove Telegram guidance to use `/attach`. |
| 5. Compatibility and operations | A shared startup log line moved during the channel split. A Telegram-only setup needed coverage with every background service disabled. | Restore the Lark startup order. Test both channels together and Telegram with no Lark, board or scheduler. Check the sample configuration, run the type checker and production build, and rerun the complete unit and gateway test suites. |

### Review result

The fifth implementation review found no remaining medium or high severity
issues within the proposed scope. On Node 22.15.0 the type check, production
build, 4,130 unit tests and 318 end-to-end tests passed. The configuration
parser also accepted the [Telegram-only example](../configuration.md#telegram-setup)
with a test token. Live Telegram delivery and deployment were outside the
local verification.

### Release checks and limitations

- The gateway tests use a temporary home, SQLite, a local worker socket and
  a test agent. A simulated Bot API replaces external network traffic.
- Telegram's [rate limits](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this)
  inform the edit intervals. Across simultaneous chats and topics the bot
  may still be throttled. The shared card writer retries failed writes.
  A lost response to an outbound send can result in a duplicate reply.
  Inbound message claims and approval decisions are separate from reply delivery.
- Before enabling a real group, check a dedicated bot privately, confirm the
  allowlist and try both approval outcomes with a harmless supervised action.
  A successful process start by itself does not prove that polling is active.

[Setup and configuration](../configuration.md#telegram-setup) ·
[Channel code](../../src/channel/telegram/) ·
[Unit tests](../../tests/telegram.test.ts) ·
[Gateway tests](../../tests/telegram.e2e.ts)
