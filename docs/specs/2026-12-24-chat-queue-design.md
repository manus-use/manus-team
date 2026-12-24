# Understanding the wait for a chat reply

**Decision, 2026-12-24.** Keep one running prompt per session. Show how much time is spent
waiting for a turn and how long the current turn has been running. Warn once after three
minutes without progress. No automatic cancellation, replay, role change or new permission.

## What happened

In three completed chat turns, elapsed execution was 81.5, 70.8 and 126.5 seconds.
First reply text arrived after 21.7, 18.5 and 27.2 seconds. The longest gaps between recorded
events were 39.1, 31.3 and 36.6 seconds. Tool events and their updates clustered within
a few seconds in each turn. These are gateway timestamps. They cannot separate model time,
network latency and the agent's internal processing.

The last prompt arrived while the preceding turn was running. It waited 51.2 seconds,
then began in the same second as the preceding terminal event. No approval delayed it.
The queue accounts for part of that wait. Faster replies also depend on the provider and
the work requested. A queue position alone tells the sender very little about either.

## Options considered

| Option | Decision |
| --- | --- |
| Parallel prompts in one runtime | Reject. ACP can have one active prompt. Concurrent writers would mix output and sender permissions. |
| Automatically create a new thread or redirect the follow-up | Reject. A follow-up often needs the current history and binding. |
| Independent Lark threads on demand | Keep. A distinct thread ID already gets its own session and mailbox. Quoting a message alone is insufficient. |
| Cancel and retry after an idle limit | Reject. A silent tool can still be working. A retry can duplicate side effects. |
| Report progress, show queue age and warn on silence | Adopt. Keep the existing status projection, control commands, role checks and dispatcher. |

## Interaction

- A busy chat acknowledges an accepted prompt immediately with the number ahead,
  including the current prompt. Show elapsed time and the last observed activity, the
  approval wait, or startup. Suggest `/status`. Mention a separate thread for independent
  work in groups. A free session or refused prompt gets no queue receipt.
- `/status` bypasses the mailbox. Keep session, generation, approvals and provider
  continuity. Add the number waiting **excluding** the current turn, age of the oldest
  waiter, elapsed time and age of the last activity. Show the prior activity age when idle.
  Never predict completion or claim that silence proves failure.
- A turn quiet for at least 180 seconds is marked as possibly stalled on the next status
  check. The existing one-minute housekeeping pass also sends one advisory in its original
  conversation. Typical detection is 3–4 minutes after the last activity. Apply this to
  human chat turns and to board wakes with a human queued behind them in the same
  conversation. Suppress unattended wakes, worker sessions and cron fires. A warning
  takes no action on the turn.
- The warning refers to the observed silence and offers `/status`. An operator may still
  choose `/stop` for the current turn. Waiting messages keep their order.

## Data and lifecycle

The actor owns bounded, in-memory prompt timings alongside its existing serialized mailbox.
A prompt's wait begins on acceptance. The turn clock starts when its turn is recorded.
Keep only routing identifiers, wake and delivery state, timestamps and fixed activity labels
for this purpose. Reply chunks, agent activity, tool calls and updates, plans, and
approval requests and answers count as progress. Routine usage and session
bookkeeping do not reset the quiet clock. Delivery begins a fresh activity window after
startup. All ages use the gateway clock and clamp at zero.

Housekeeping consults the active turn's ID, generation, status and current binding before
sending. It reserves a deterministic notification ID once per turn. Delivery is best effort.
It neither waits for a reply nor creates a prompt. No new timers, configuration, migrations
or durable queue. As before, queued prompts have no turn row until they start and process
restarts cannot restore them.

## Example

A follow-up arrives after 70 seconds. A tool last reported progress five seconds ago.
In a direct chat an operator receives the following receipt.

> Queued: 1 ahead of this one. Current turn running for 1m 10s. Tool update 5s ago.
> Your message will start automatically. Use `/status` to check the queue. `/stop` cancels the running turn.

Eleven seconds later, `/status` shows the current turn at 1m 21s, the tool update
16 seconds ago and `1 waiting · oldest waiting for 11s`. The new message has not
reset the running turn's activity clock. Once it starts, the waiting count drops to zero.

## Five design reviews

1. **Concurrency.** The mailbox also contains runtime cleanup. Counting every entry as a
   user request overstates queue depth. Count only accepted prompts, preserve the mailbox
   cap and protect the interval before the next turn is written from idle eviction.
2. **Interpretation.** All three observed turns took over a minute to finish.
   Use recent activity ages, distinguish startup, board updates and approvals, and choose
   three minutes as a conservative warning threshold. An approval takes precedence and
   answering it resets the quiet interval.
3. **Identity and privacy.** Retain the current thread, binding and turn-scoped authorization.
   Exclude messages, names, tool arguments, provider output and reasoning from timing
   summaries. Suppress a warning after rebinding. A failed thread send must stay private
   to that thread. A new thread must not inherit a pending prompt or its dispatch grant.
4. **Failure and recovery.** Tie cleanup to promise settlement even on rejection or a
   duplicate. The notification must not delay another session, prevent a later attempt
   on a different turn, or release an approval. Keep existing queue and restart semantics.
5. **Compatibility and verification.** Preserve the existing queue prefix, `/status` identity
   lines and command tiers. Test the exact boundary with a manual clock, multiple waiters,
   slow and failed sends, wake and worker isolation, independent threads, stale sessions,
   completion, cancellations and full mailboxes. Validate the gateway and both drivers.

These decisions resolve the medium and higher issues identified in the design review.

## Five implementation reviews

1. **Accounting and time.** Tested two waiters, a full mailbox, duplicate delivery,
   quarantine, runtime cleanup and a clock moving backwards. Added the age of the
   latest activity during an approval wait. The count falls when a turn ends, and
   settlement clears a prompt even when it never produced a turn.
2. **Routing and permissions.** Found that `/attach` can reuse an actor created in
   another thread. Bound each notice to the submitting prompt's location and checked
   the live binding again before sending. A board wake can only quote a waiting
   person in that location. Verified that talk-only senders get no `/stop` hint
   and that thread notices cannot fall back to the parent chat.
3. **Concurrency and lifecycle.** Blocked a queue receipt while another thread
   submitted work. Verified independent execution and FIFO order within one session.
   Checked startup separately, removed the cancellation hint before runtime delivery
   and kept the parked approval notice visible. Stale generations and retired or
   quarantined sessions produced no advisory.
4. **Failure handling.** Exercised the millisecond before the limit, the exact limit,
   overlapping sweeps, failed sends, resumed activity and a later turn. An attempted
   advisory spends that turn's one notice even on failure. The next turn has its own
   allowance. The tests verified no automatic replay or cancellation and no notices
   from cron or Kanban worker sessions.
5. **Integration.** Checked the gateway's minute sweep, command rendering and provider
   continuity. The end-to-end wake test now checks the queue receipt and `/status`
   while a human prompt is waiting. It verifies that the board wake has no human
   read grant and that the subsequent human prompt receives its own grant.

All 4,077 unit tests and 286 end-to-end tests passed. Type checking, the production
build and whitespace checks passed. No medium or higher findings remain from these
reviews. The tests use simulated Lark delivery and local agent processes. Live Lark
delivery and the warning threshold still need operational observation after rollout.
