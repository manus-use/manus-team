import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_MAILBOX_DEPTH,
  MailboxFull,
  POSTURE_CLOSED,
  REPLAY_MAX_TURNS,
  SessionActor,
  SessionHeld,
} from '../src/core/session-actor.js';
import { CHAT_QUIET_MS } from '../src/core/chat-queue.js';
import { approvalNonce } from '../src/core/ids.js';
import { midSessionRefusal } from '../src/driver/acp/posture.js';
import { bumpGeneration, createSession, getSession, observeProviderSessionId, setState } from '../src/db/sessions.js';
import { bindSession, resolveBinding, revokeBindingsAt } from '../src/db/bindings.js';
import { createTurn, openTurns } from '../src/db/turns.js';
import { createApproval, getApproval } from '../src/db/approvals.js';
import { lastSeq, readEvents } from '../src/db/events.js';
import type { BindingKey, Event, Principal } from '../src/types.js';
import { ChannelError } from '../src/channel/types.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
import { FakeChannel } from './helpers/channel.js';
import { FakeDriver, type FakeRuntime, type TurnControl } from './helpers/driver.js';
import { ManualClock, settle, testDb, type TestDb } from './helpers/db.js';

const NOW = 1_760_000_000_000;

const KEY: BindingKey = {
  channel: 'lark',
  appId: 'cli_app',
  conversationId: 'oc_chat',
  threadId: '',
};

const CLICKER: Principal = { openId: 'ou_owner', unionId: 'on_owner', displayName: null };

interface Harness {
  db: TestDb;
  actor: SessionActor;
  driver: FakeDriver;
  channel: FakeChannel;
  clock: ManualClock;
  notes: string[];
  submit(text?: string, messageId?: string): Promise<string>;
  events(): readonly Event[];
  eventTypes(): string[];
}

const open: TestDb[] = [];

afterEach(() => {
  while (open.length > 0) open.pop()?.close();
});

function harness(opts: { plan?: (raw: unknown) => void; channel?: string } = {}): Harness {
  const db = testDb();
  open.push(db);
  const clock = new ManualClock(NOW);
  const channel = new FakeChannel({ clock });
  const driver = new FakeDriver();
  const notes: string[] = [];

  createSession(
    db.db,
    { id: 's_1', agentId: 'fake', workspaceId: 'plain-dir:x', ownerPrincipal: 'on_owner' },
    NOW,
  );
  const key = { ...KEY, channel: opts.channel ?? KEY.channel };
  bindSession(db.db, key, 's_1', NOW);

  const actor = new SessionActor({
    db: db.db,
    sessionId: 's_1',
    driver,
    channel,
    key,
    target: { chatId: KEY.conversationId, threadId: KEY.threadId },
    cwd: '/tmp/workspace',
    clock,
    note: (line) => notes.push(line),
    ...(opts.plan === undefined ? {} : { plan: opts.plan }),
  });

  return {
    db,
    actor,
    driver,
    channel,
    clock,
    notes,
    submit(text = 'do the thing', messageId = 'om_1'): Promise<string> {
      return actor.submit({ messageId, appId: KEY.appId, input: { text, paths: [] } });
    },
    events(): readonly Event[] {
      return readEvents(db.db, 's_1', 0, lastSeq(db.db, 's_1'));
    },
    eventTypes(): string[] {
      return this.events().map((e) => e.type);
    },
  };
}

describe('a turn that goes well', () => {
  it('records the prompt, the output and the terminal, in that order', async () => {
    const h = harness();
    h.driver.scripts = [
      (ctl) => {
        ctl.emit({ kind: 'message-chunk', text: 'done' });
        ctl.end('completed');
      },
    ];
    expect(await h.submit()).toBe('completed');
    expect(h.eventTypes()).toEqual([
      'turn_submitted',
      'session_state_changed',
      'agent_message_chunk',
      'turn_ended',
    ]);
  });

  it('leaves the session idle with no turn open', async () => {
    const h = harness();
    await h.submit();
    expect(getSession(h.db.db, 's_1')?.state).toBe('idle');
    expect(openTurns(h.db.db, 's_1')).toHaveLength(0);
  });

  it('stores the provider session id the agent reported, not the one it was given', async () => {
    // Agents mint their own id and may rotate it. Storing what we sent means the
    // next resume addresses a session the agent has already replaced.
    const h = harness();
    h.driver.providerSessionId = 'prov_rotated';
    await h.submit();
    expect(getSession(h.db.db, 's_1')?.providerSessionId).toBe('prov_rotated');
  });

  it('stores the provider session id a turn reports, and logs how the turn reached it', async () => {
    // The CLI driver learns its provider's id only from a turn (architecture §6.3).
    const h = harness();
    h.driver.scripts = [
      (ctl) => {
        ctl.emit({ kind: 'session-observed', providerSessionId: 'ses_turn', mode: 'resumed' });
        ctl.end('completed');
      },
    ];
    await h.submit();
    expect(getSession(h.db.db, 's_1')?.providerSessionId).toBe('ses_turn');
    const seen = h.events().find((e) => e.type === 'provider_session_observed');
    expect(seen).toMatchObject({ actor: 'agent', payload: { providerSessionId: 'ses_turn', mode: 'resumed' } });
    expect(seen?.turnId).not.toBeNull();
    expect(h.eventTypes().slice(-2)).toEqual(['provider_session_observed', 'turn_ended']);
  });

  it('keeps the id a session was seeded with when the start reports none yet', async () => {
    // A rework's seed (spec §2.4 item 5) must reach the driver's next start, not be
    // overwritten by a start that has nothing to report.
    const h = harness();
    observeProviderSessionId(h.db.db, 's_1', 'ses_seed');
    h.driver.providerSessionId = '';
    await h.submit();
    expect(h.driver.starts[0]?.providerSessionId).toBe('ses_seed');
    expect(getSession(h.db.db, 's_1')?.providerSessionId).toBe('ses_seed');
  });

  it('notes why a turn did not continue the conversation it was asked to', async () => {
    const h = harness();
    const detail = 'provider session ses_gone could not be resumed (persistence: session not found), so the conversation was replayed';
    h.driver.scripts = [
      (ctl) => {
        ctl.emit({ kind: 'session-observed', providerSessionId: 'ses_new', mode: 'replayed', detail });
        ctl.end('completed');
      },
    ];
    await h.submit();
    expect(h.events().find((e) => e.type === 'provider_session_observed')?.payload).toEqual({
      providerSessionId: 'ses_new',
      mode: 'replayed',
      detail,
    });
    expect(h.notes).toContain(`provider session: ${detail}`);
  });

  it('notes why a start did not continue the stored session', async () => {
    const h = harness();
    const detail = 'session/resume refused (-32603): Internal error';
    h.driver.mode = 'replayed';
    h.driver.detail = detail;
    await h.submit();
    const live = h.events().find((e) => e.type === 'session_state_changed' && (e.payload as { state?: string }).state === 'live');
    expect(live?.payload).toEqual({ state: 'live', mode: 'replayed', driver: 'fake', detail });
    expect(h.notes).toContain(`runtime replayed (fake): ${detail}`);
  });

  it('writes the mode the agent reported in the start note, quoted', async () => {
    const h = harness();
    h.driver.agentMode = 'bypass_permissions';
    await h.submit();
    expect(h.notes).toContain('runtime fresh (fake, mode "bypass_permissions")');
  });

  it('hands each plan on once it is in the log, and a hook that throws does not touch the turn', async () => {
    const seen: unknown[] = [];
    const h = harness({
      plan: (raw) => {
        seen.push(raw);
        throw new Error('board is gone');
      },
    });
    const raw = { sessionUpdate: 'plan', entries: [{ content: 'a', status: 'pending' }] };
    h.driver.scripts = [
      (ctl) => {
        ctl.emit({ kind: 'plan', raw });
        ctl.end('completed');
      },
    ];
    await h.submit();
    expect(seen).toEqual([raw]);
    expect(h.eventTypes()).toContain('plan');
    expect(h.eventTypes()).toContain('turn_ended');
    expect(h.notes).toContain('plan hook threw: board is gone');
  });

  it('renders the turn into a card and advances the persisted cursor', async () => {
    const h = harness();
    h.driver.scripts = [
      (ctl) => {
        ctl.emit({ kind: 'message-chunk', text: 'the answer' });
        ctl.end('completed');
      },
    ];
    await h.submit();
    await h.actor.flushCard();

    expect(h.channel.lastCard?.text).toContain('the answer');
    expect(resolveBinding(h.db.db, KEY)?.cursorSeq).toBe(lastSeq(h.db.db, 's_1'));
  });

  it('says which session a failing card belongs to', async () => {
    // The card path had no voice at all until it had already lost two answers in
    // production, both times looking exactly like an idle agent. A card failure
    // and a session failure are also fixed in different places, so the line has to
    // distinguish them.
    const h = harness();
    h.channel.failNext('openCard', new ChannelError(99991400, 'throttled', true));
    await h.submit();
    await h.actor.flushCard();

    const line = h.notes.find((n) => n.includes('card write'));
    expect(line).toContain('card s_1');
    expect(line).toContain('99991400');
  });

  it('reuses one runtime across turns', async () => {
    const h = harness();
    await h.submit('one', 'om_1');
    await h.submit('two', 'om_2');
    expect(h.driver.starts).toHaveLength(1);
    expect(h.driver.lastRuntime?.prompts.map((p) => p.text)).toEqual(['one', 'two']);
  });
});

describe('turn terminals', () => {
  it('calls a stream that ends without a terminal ambiguous, and holds the session', async () => {
    // The driver is contracted to emit a terminal. Its absence means the iterator
    // was torn down under us, so whether the work happened is unknown.
    const h = harness();
    h.driver.scripts = [
      (ctl) => {
        ctl.emit({ kind: 'message-chunk', text: 'half an answer' });
      },
    ];
    expect(await h.submit()).toBe('ambiguous');
    expect(getSession(h.db.db, 's_1')?.state).toBe('quarantined');
  });

  it.each(['archived', 'terminated'] as const)(
    'never marks a session %s during an ambiguous turn quarantined',
    async (state) => {
      // A kanban run's session archived under a turn the archive's release ended:
      // the archive is final, and nobody will resume the session to rescue it.
      const h = harness();
      h.driver.scripts = [
        (ctl) => {
          ctl.emit({ kind: 'message-chunk', text: 'half an answer' });
          setState(h.db.db, 's_1', state, NOW);
        },
      ];
      expect(await h.submit()).toBe('ambiguous');
      expect(getSession(h.db.db, 's_1')?.state).toBe(state);
      const events = readEvents(h.db.db, 's_1', 0, lastSeq(h.db.db, 's_1'));
      const quarantined = events.filter(
        (e) => e.type === 'session_state_changed' && (e.payload as { state?: string }).state === 'quarantined',
      );
      expect(quarantined).toEqual([]);
      expect(h.driver.lastRuntime?.closes).toBe(1);
    },
  );

  it('records an ambiguous terminal as indeterminate rather than as a failure', async () => {
    const h = harness();
    h.driver.scripts = [() => undefined];
    await h.submit();
    const turn = firstTurn(h);
    expect(turn.state).toBe('indeterminate');
    expect(turn.terminal).toBe('ambiguous');
  });

  it('quarantines when the prompt was delivered and nothing came back', async () => {
    // The one rule that decides whether a session is usable afterwards: delivered
    // and silent is not the same as never delivered.
    const h = harness();
    // A first turn just to get a runtime attached.
    await h.submit('warm up', 'om_0');
    const runtime = h.driver.lastRuntime;
    if (runtime === undefined) throw new Error('no runtime');
    // Fails from inside `prompt`, i.e. after the runtime accepted the turn.
    runtime.failPromptWith = new Error('transport died');

    expect(await h.submit('the real one', 'om_1')).toBe('ambiguous');
    expect(getSession(h.db.db, 's_1')?.state).toBe('quarantined');
  });

  it('does not quarantine a failure that happened before delivery', async () => {
    // Nothing reached the agent, so there is nothing ambiguous about it. Treating a
    // bad binary path as needing manual rescue makes the state meaningless.
    const h = harness();
    h.driver.failStartWith = new Error('spawn ENOENT');
    expect(await h.submit()).toBe('failed');
    expect(getSession(h.db.db, 's_1')?.state).toBe('cold');
  });

  it('drops the runtime when it quarantines', async () => {
    // A quarantined session that keeps a live runtime can still be prompted, which
    // is the exact thing the state exists to prevent.
    const h = harness();
    h.driver.scripts = [() => undefined];
    await h.submit();
    expect(h.actor.presence).not.toBe('live');
    expect(h.driver.lastRuntime?.closes).toBe(1);
  });

  it('reports an agent-side error as a failed turn without quarantining', async () => {
    const h = harness();
    h.driver.scripts = [
      (ctl) => {
        ctl.emit({ kind: 'error', message: 'model overloaded', retryable: true });
        ctl.end('failed');
      },
    ];
    expect(await h.submit()).toBe('failed');
    expect(getSession(h.db.db, 's_1')?.state).toBe('idle');
    expect(h.eventTypes()).toContain('agent_error');
  });
});

describe('chat queue lifecycle', () => {
  it('protects admitted prompts before delivery and excludes internal runtime cleanup', async () => {
    const h = harness();
    const run = h.submit();
    expect(h.actor.status()).toMatchObject({ label: 'starting', busy: true, openTurns: 0 });
    expect(h.actor.promptCount).toBe(1);
    await run;
    await settle();
    h.driver.lastRuntime!.closeFor('posture');
    expect(h.actor.queued).toBeGreaterThan(0);
    expect(h.actor.promptCount).toBe(0);
    await settle();
    expect(h.actor.queued).toBe(0);
  });

  it('clamps all reported ages after the wall clock moves backwards', async () => {
    const h = harness();
    h.driver.scripts = [() => new Promise<void>(() => undefined)];
    void h.submit('one', 'one');
    void h.submit('two', 'two');
    await settle();
    h.clock.advance(-5_000);
    expect(h.actor.queueSummary(h.actor.status())).toContain('oldest waiting for 0s');
    expect(h.actor.chatProgress()).toBe('Current turn running for 0s. No agent update for 0s.');
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(0);
  });

  it('tracks startup separately and resets the quiet clock on delivery', async () => {
    const h = harness();
    let start!: () => void;
    h.driver.onStart = () => new Promise<void>((done) => { start = done; });
    h.driver.scripts = [() => new Promise<void>(() => undefined)];
    void h.submit();
    await settle();
    h.clock.advance(CHAT_QUIET_MS - 1);
    expect(h.actor.chatProgress()).toContain('starting for 2m 59s');
    start();
    await settle();
    h.clock.advance(1);
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(0);
    expect(h.actor.chatProgress()).toContain('No agent update for 0s');
  });

  it('counts real activity, ignores usage and keeps payloads out of progress messages', async () => {
    const h = harness();
    let control!: TurnControl;
    h.driver.scripts = [(ctl) => {
      control = ctl;
      return new Promise<void>(() => undefined);
    }];
    void h.submit();
    await settle();
    h.clock.advance(CHAT_QUIET_MS - 1);
    control.emit({ kind: 'thought-chunk', text: 'private data' });
    await settle();
    h.clock.advance(CHAT_QUIET_MS - 1);
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(0);
    control.emit({ kind: 'usage', raw: 'private data' });
    await settle();
    h.clock.advance(1);
    await h.actor.checkQuietChat();
    expect(h.channel.texts[0]?.text).toContain('Agent activity 3m 0s ago');
    expect(h.channel.texts[0]?.text).not.toContain('private data');
    control.emit({ kind: 'plan', raw: 'private data' });
    await settle();
    expect(h.actor.chatProgress()).not.toContain('stalled');
    h.clock.advance(CHAT_QUIET_MS);
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(1);
  });

  it('warns for a board wake only when it holds a human prompt, quoting that prompt', async () => {
    const h = harness();
    h.driver.scripts = [() => new Promise<void>(() => undefined)];
    void h.actor.submit({
      messageId: 'wake_1', appId: KEY.appId, origin: { wake: { id: 1, by: 'secret', name: 'private' } },
      input: { text: 'hidden', paths: [] },
    });
    await settle();
    h.clock.advance(CHAT_QUIET_MS);
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(0);
    void h.actor.submit({
      messageId: 'other', appId: KEY.appId, chatBinding: { ...KEY, threadId: 'omt_other' },
      input: { text: 'elsewhere', paths: [] },
    });
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(0);
    void h.actor.submit({ messageId: 'human', appId: KEY.appId, replyTo: 'human', input: { text: 'next', paths: [] } });
    await h.actor.checkQuietChat();
    expect(h.channel.texts[0]?.target.replyTo).toBe('human');
    expect(h.channel.texts[0]?.text).toContain('Board update');
    expect(h.channel.texts[0]?.text).not.toMatch(/hidden|secret|private/);
  });

  it.each(['kanban', 'cron'])('keeps %s sessions outside chat notifications', async (channel) => {
    const h = harness({ channel });
    h.driver.scripts = [() => new Promise<void>(() => undefined)];
    void h.submit();
    await settle();
    h.clock.advance(CHAT_QUIET_MS);
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(0);
  });

  it.each(['generation', 'binding', 'quarantined', 'archived'] as const)('suppresses notices after a change to %s', async (change) => {
    const h = harness();
    h.driver.scripts = [() => new Promise<void>(() => undefined)];
    void h.submit();
    await settle();
    h.clock.advance(CHAT_QUIET_MS);
    if (change === 'generation') bumpGeneration(h.db.db, 's_1');
    else if (change === 'binding') revokeBindingsAt(h.db.db, KEY, h.clock.now());
    else setState(h.db.db, 's_1', change, h.clock.now());
    await h.actor.checkQuietChat();
    expect(h.channel.texts).toHaveLength(0);
  });
});

describe('idempotency and ordering', () => {
  it('does not re-run a turn for a redelivered message', async () => {
    // Past `seen_messages`, this is the last line of defence. Re-prompting an agent
    // with write access is not a cosmetic duplicate.
    const h = harness();
    expect(await h.submit('same', 'om_1')).toBe('completed');
    expect(await h.submit('same', 'om_1')).toBe('completed');
    expect(h.driver.lastRuntime?.prompts).toHaveLength(1);
    expect(h.notes.some((n) => n.startsWith('duplicate submit'))).toBe(true);
    expect(h.actor.promptCount).toBe(0);
  });

  it('runs queued prompts one at a time, in order', async () => {
    const h = harness();
    const observed: string[] = [];
    const slow = (label: string) => async (ctl: TurnControl) => {
      observed.push(`start ${label}`);
      await settle();
      observed.push(`end ${label}`);
      ctl.end('completed');
    };
    h.driver.scripts = [slow('a'), slow('b')];
    await Promise.all([h.submit('a', 'om_a'), h.submit('b', 'om_b')]);
    expect(observed).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('refuses a prompt once the mailbox is full, loudly', async () => {
    // Silently dropping it loses the message and leaves the only record in a log
    // file nobody is reading.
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
    for (let i = 0; i < MAX_MAILBOX_DEPTH; i += 1) {
      inFlight.push(h.submit(`p${i}`, `om_${i}`));
    }
    await expect(h.submit('one too many', 'om_over')).rejects.toBeInstanceOf(MailboxFull);

    release();
    await Promise.all(inFlight);
  });

  it('keeps the mailbox alive after a rejected prompt', async () => {
    // A dead mailbox reproduces the stuck-session failure the cap exists to
    // prevent, one level down.
    const h = harness();
    setState(h.db.db, 's_1', 'quarantined', NOW);
    await expect(h.submit('held', 'om_1')).rejects.toBeInstanceOf(SessionHeld);
    expect(h.actor.promptCount).toBe(0);

    setState(h.db.db, 's_1', 'idle', NOW);
    expect(await h.submit('after', 'om_2')).toBe('completed');
  });

  it('refuses to auto-resume a quarantined session from the ordinary message path', async () => {
    const h = harness();
    setState(h.db.db, 's_1', 'quarantined', NOW);
    await expect(h.submit()).rejects.toBeInstanceOf(SessionHeld);
    expect(h.driver.starts).toHaveLength(0);
    // Never sent, so never replayed.
    expect(h.events().find((e) => e.type === 'turn_ended')?.payload).toEqual({ terminal: 'failed', delivered: false });
  });

  it('cancels a turn whose generation moved while the runtime was starting', async () => {
    // Prompting a runtime a newer generation owns is how a retired session comes
    // back to life and writes to a workspace it no longer holds.
    const h = harness();
    h.driver.onStart = (): void => {
      h.db.db.prepare('UPDATE sessions SET generation = generation + 1 WHERE id = ?').run('s_1');
    };
    expect(await h.submit()).toBe('cancelled');
    expect(h.driver.lastRuntime?.prompts).toHaveLength(0);
    const ended = h.events().find((e) => e.type === 'turn_ended');
    expect(ended?.payload).toEqual({ terminal: 'cancelled', detail: 'superseded before delivery', delivered: false });
  });

  it('rejects a submit after close', async () => {
    const h = harness();
    await h.actor.close();
    await expect(h.submit()).rejects.toThrow(/closed/);
  });
});

describe('approvals', () => {
  function askScript(action = 'rm -rf /'): (ctl: TurnControl) => Promise<void> {
    return async (ctl) => {
      const outcome = await ctl.ask(action, [
        { optionId: 'allow', name: 'Allow' },
        { optionId: 'deny', name: 'Deny' },
      ]);
      ctl.emit({ kind: 'message-chunk', text: `outcome:${outcome.kind}` });
      ctl.end('completed');
    };
  }

  /** Start a turn, wait until it is parked on a permission request. */
  async function parked(h: Harness): Promise<{ turn: Promise<string>; approvalId: string }> {
    const turn = h.submit();
    for (let i = 0; i < 50; i += 1) {
      await settle();
      const row = h.events().find((e) => e.type === 'approval_requested');
      if (row !== undefined) {
        return { turn, approvalId: (row.payload as { approvalId: string }).approvalId };
      }
    }
    throw new Error('never parked on an approval');
  }

  function click(
    h: Harness,
    approvalId: string,
    over: { optionId?: string; nonce?: string } = {},
  ): ReturnType<SessionActor['resolveFromCard']> {
    const row = getApproval(h.db.db, approvalId);
    return h.actor.resolveFromCard({
      approvalId,
      optionId: over.optionId ?? 'allow',
      nonce: over.nonce ?? approvalNonce('s_1', approvalId, row?.generation ?? 0),
      principal: CLICKER,
      via: 'lark',
    });
  }

  it('writes the approval before posting the card', async () => {
    // A crash between the two must leave a question we can re-ask, not a button
    // that resolves nothing and cannot be told apart from a forged one.
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    expect(getApproval(h.db.db, approvalId)?.state).toBe('pending');
    expect(h.channel.approvalCards).toHaveLength(1);

    click(h, approvalId);
    await turn;
  });

  it('releases the agent with the option the human picked', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    const report = click(h, approvalId, { optionId: 'deny' });

    expect(report.kind).toBe('resolved');
    expect(report.unblocked).toBe(true);
    expect(await turn).toBe('completed');
    expect(h.events().some((e) => e.type === 'approval_resolved')).toBe(true);
    const chunk = h.events().find((e) => e.type === 'agent_message_chunk');
    expect((chunk?.payload as { text: string }).text).toBe('outcome:selected');
  });

  it('records who answered and through which channel', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    click(h, approvalId);
    await turn;
    const row = getApproval(h.db.db, approvalId);
    expect(row?.resolvedBy).toBe('on_owner');
    expect(row?.resolvedVia).toBe('lark');
  });

  it('refuses a nonce that does not match', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    const report = click(h, approvalId, { nonce: 'f'.repeat(32) });
    expect(report.kind).toBe('stale');
    expect(report.unblocked).toBe(false);
    expect(getApproval(h.db.db, approvalId)?.state).toBe('pending');

    click(h, approvalId);
    await turn;
  });

  it('refuses a nonce of the wrong length without throwing', async () => {
    // `timingSafeEqual` throws on a length mismatch, so the length check has to
    // happen outside it.
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    expect(click(h, approvalId, { nonce: 'short' }).kind).toBe('stale');
    click(h, approvalId);
    await turn;
  });

  it('refuses an option the agent never offered', async () => {
    // Buttons come from the offered set, but `action.value` is client-supplied and
    // Lark does not verify it.
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    const report = click(h, approvalId, { optionId: 'allow_always' });
    expect(report.kind).toBe('bad_option');
    expect(report.unblocked).toBe(false);

    click(h, approvalId);
    await turn;
  });

  it('lets the first answer stand on a second click', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    click(h, approvalId, { optionId: 'allow' });
    const second = click(h, approvalId, { optionId: 'deny' });
    expect(second.kind).toBe('already');
    // The label the clicker saw on the button, not the agent's internal id.
    expect(second.message).toContain('Allow');
    expect(second.unblocked).toBe(false);
    await turn;
  });

  it('names the chosen option by its label', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    expect(click(h, approvalId, { optionId: 'deny' }).message).toBe('Sent: Deny.');
    await turn;
  });

  it("escapes and masks the chosen option's label in the reply", async () => {
    // The label is the agent's: a tag in it would notify the chat, and a secret in
    // it would be shown.
    clearSecrets();
    addSecrets(['sk-test-123456']);
    try {
      const h = harness();
      h.driver.scripts = [
        async (ctl) => {
          await ctl.ask('rm -rf /', [{ optionId: 'allow', name: '<at id=all></at> sk-test-123456' }]);
          ctl.end('completed');
        },
      ];
      const { turn, approvalId } = await parked(h);
      expect(click(h, approvalId).message).toBe(`Sent: \\<at id=all\\>\\</at\\> ${MASK}.`);
      await turn;
    } finally {
      clearSecrets();
    }
  });

  it('escapes and masks the first answer\'s label when a second answer arrives', async () => {
    clearSecrets();
    addSecrets(['sk-test-123456']);
    try {
      const h = harness();
      h.driver.scripts = [
        async (ctl) => {
          await ctl.ask('rm -rf /', [{ optionId: 'allow', name: '<at id=all></at> sk-test-123456' }]);
          ctl.end('completed');
        },
      ];
      const { turn, approvalId } = await parked(h);
      click(h, approvalId);
      expect(click(h, approvalId).message).toBe(
        `Already answered (\\<at id=all\\>\\</at\\> ${MASK}). The first answer stands.`,
      );
      await turn;
    } finally {
      clearSecrets();
    }
  });

  it('rewrites the card with the answer, so its buttons stop working', async () => {
    // Left alone, the buttons stay live forever and every later click posts a
    // chat message explaining that it did nothing.
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    click(h, approvalId, { optionId: 'deny' });
    await turn;

    expect(h.channel.approvalUpdates).toEqual([
      {
        messageId: getApproval(h.db.db, approvalId)?.cardMessageId,
        view: { action: 'rm -rf /', choice: 'Deny', answeredBy: CLICKER.openId, byOpenId: CLICKER.openId },
      },
    ]);
  });

  it('shows who answered by name when the name is known', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    const row = getApproval(h.db.db, approvalId);
    h.actor.resolveFromCard({
      approvalId,
      optionId: 'allow',
      nonce: approvalNonce('s_1', approvalId, row?.generation ?? 0),
      principal: { ...CLICKER, displayName: 'Alice' },
      via: 'lark',
    });
    await turn;

    expect(h.channel.approvalUpdates.at(0)?.view.answeredBy).toBe('Alice');
  });

  it('does not touch the card for a click that resolved nothing', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    click(h, approvalId, { optionId: 'allow_always' });
    click(h, approvalId, { nonce: 'f'.repeat(32) });
    await settle();
    expect(h.channel.approvalUpdates).toEqual([]);

    click(h, approvalId);
    await turn;
  });

  it('still releases the agent when the card cannot be rewritten', async () => {
    // The answer is the decision; the card is a picture of it. Failing to redraw
    // the picture must not cost the decision.
    const h = harness();
    h.channel.failNext('updateApprovalCard', new Error('card is gone'));
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    const report = click(h, approvalId);

    expect(report.unblocked).toBe(true);
    expect(await turn).toBe('completed');
    expect(h.notes.some((n) => n.includes('approval card'))).toBe(true);
  });

  it('reports unknown for an approval belonging to another session', async () => {
    // `approvalId` arrives from the client, so without the session check a button in
    // one chat could address another chat's approval.
    const h = harness();
    createSession(
      h.db.db,
      { id: 's_other', agentId: 'fake', workspaceId: 'w', ownerPrincipal: 'on_owner' },
      NOW,
    );
    createTurn(
      h.db.db,
      { sessionId: 's_other', turnId: 't_o', generation: 0, idempotencyKey: 'k' },
      NOW,
    );
    createApproval(
      h.db.db,
      {
        approvalId: 'a_other',
        sessionId: 's_other',
        turnId: 't_o',
        generation: 0,
        action: 'x',
        payload: null,
        options: [{ optionId: 'allow', name: 'Allow' }],
      },
      NOW,
    );

    const report = h.actor.resolveFromCard({
      approvalId: 'a_other',
      optionId: 'allow',
      nonce: approvalNonce('s_other', 'a_other', 0),
      principal: CLICKER,
      via: 'lark',
    });
    expect(report.kind).toBe('unknown');
    expect(getApproval(h.db.db, 'a_other')?.state).toBe('pending');
  });

  it('reports unknown for an id that never existed', () => {
    const h = harness();
    expect(
      h.actor.resolveFromCard({
        approvalId: 'a_nope',
        optionId: 'allow',
        nonce: 'f'.repeat(32),
        principal: CLICKER,
        via: 'lark',
      }).kind,
    ).toBe('unknown');
  });

  it('refuses a click whose session has moved on, even with a valid nonce', () => {
    // The nonce proves the card was not altered. Only the log can say whether what
    // it points at is still current, which is why the CAS is not redundant.
    const h = harness();
    createTurn(h.db.db, { sessionId: 's_1', turnId: 't_1', generation: 0, idempotencyKey: 'k' }, NOW);
    createApproval(
      h.db.db,
      {
        approvalId: 'a_1',
        sessionId: 's_1',
        turnId: 't_1',
        generation: 0,
        action: 'x',
        payload: null,
        options: [{ optionId: 'allow', name: 'Allow' }],
      },
      NOW,
    );
    h.db.db.prepare('UPDATE sessions SET generation = 1 WHERE id = ?').run('s_1');

    const report = click(h, 'a_1');
    expect(report.kind).toBe('stale');
    expect(getApproval(h.db.db, 'a_1')?.state).toBe('pending');
  });

  it('says the answer landed but released nothing when the asker is gone', () => {
    // After a restart the answer is durable and the RPC is not. Saying "done" is a
    // lie the user discovers when nothing happens.
    const h = harness();
    createTurn(h.db.db, { sessionId: 's_1', turnId: 't_1', generation: 0, idempotencyKey: 'k' }, NOW);
    createApproval(
      h.db.db,
      {
        approvalId: 'a_1',
        sessionId: 's_1',
        turnId: 't_1',
        generation: 0,
        action: 'x',
        payload: null,
        options: [{ optionId: 'allow', name: 'Allow' }],
      },
      NOW,
    );

    const report = click(h, 'a_1');
    expect(report.kind).toBe('resolved');
    expect(report.unblocked).toBe(false);
    expect(report.message).toContain('new turn');
  });

  it('releases the agent as cancelled when the card could not be posted', async () => {
    // Leaving it pending hangs the turn on a question nobody ever saw.
    const h = harness();
    h.driver.scripts = [askScript()];
    h.channel.failNext('sendApprovalCard', new ChannelError(230001, 'no permission', false));

    expect(await h.submit()).toBe('completed');
    const chunk = h.events().find((e) => e.type === 'agent_message_chunk');
    expect((chunk?.payload as { text: string }).text).toBe('outcome:cancelled');
    expect(h.eventTypes()).toContain('agent_error');
  });

  it('releases a pending approval when the turn ends without one', async () => {
    // Every failure path has to reach the settle: an exception that skips it does
    // not fail the turn, it blocks the agent forever.
    const h = harness();
    let settled: string | undefined;
    h.driver.scripts = [
      (ctl) => {
        // Deliberately not awaited: the script returns while the request is still
        // pending, so the stream ends with the agent parked on it -- an iterator
        // torn down mid-approval.
        void ctl.ask('x', [{ optionId: 'allow', name: 'Allow' }]).then((outcome) => {
          settled = outcome.kind;
        });
      },
    ];
    // Nobody clicks.
    expect(await h.submit()).toBe('ambiguous');
    await settle();
    expect(settled).toBe('cancelled');
  });

  it('releases pending approvals on cancel, because a blocked agent cannot see one', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    await h.actor.cancel();

    expect(await turn).toBe('completed');
    const chunk = h.events().find((e) => e.type === 'agent_message_chunk');
    expect((chunk?.payload as { text: string }).text).toBe('outcome:cancelled');
    expect(h.driver.lastRuntime?.cancels).toBe(1);
    expect(getApproval(h.db.db, approvalId)?.state).toBe('pending');
  });

  it('marks the turn as awaiting approval while it is parked', async () => {
    const h = harness();
    h.driver.scripts = [askScript()];
    const { turn, approvalId } = await parked(h);
    expect(firstTurn(h).state).toBe('awaiting_approval');
    click(h, approvalId);
    await turn;
    expect(firstTurn(h).state).toBe('completed');
  });
});

describe('cancel', () => {
  it('is a no-op with no runtime', async () => {
    const h = harness();
    await expect(h.actor.cancel()).resolves.toBeUndefined();
  });

  it('does not throw when the runtime refuses to cancel', async () => {
    const h = harness();
    await h.submit();
    const runtime = h.driver.lastRuntime;
    if (runtime === undefined) throw new Error('no runtime');
    runtime.cancel = async (): Promise<void> => {
      throw new Error('pipe closed');
    };
    await expect(h.actor.cancel()).resolves.toBeUndefined();
    expect(h.notes.some((n) => n.includes('cancel failed'))).toBe(true);
  });
});

describe('close', () => {
  it('freezes the card before tearing the runtime down', async () => {
    // The other order leaves a card claiming work is in progress for however long
    // shutdown takes.
    const h = harness();
    await h.submit();
    await h.actor.flushCard();
    await h.actor.close();

    expect(h.channel.calls.at(-1)).toBe('finish');
    expect(h.driver.lastRuntime?.closes).toBe(1);
  });

  it('marks the session cold, because the runtime died with the gateway', async () => {
    const h = harness();
    await h.submit();
    await h.actor.close();
    expect(getSession(h.db.db, 's_1')?.state).toBe('cold');
  });

  it('leaves a quarantined session quarantined', async () => {
    // Downgrading it to cold makes the next boot resume a session that needs a
    // human decision.
    const h = harness();
    h.driver.scripts = [() => undefined];
    await h.submit();
    await h.actor.close();
    expect(getSession(h.db.db, 's_1')?.state).toBe('quarantined');
  });

  it('is idempotent', async () => {
    const h = harness();
    await h.submit();
    await h.actor.close();
    await h.actor.close();
    expect(h.driver.lastRuntime?.closes).toBe(1);
  });

  it('bumps the generation before closing the runtime, as a fencing token', async () => {
    // Bumping afterwards leaves a window in which stale work still looks current.
    const h = harness();
    await h.submit();
    await h.actor.close();
    expect(getSession(h.db.db, 's_1')?.generation).toBe(1);
    expect(h.eventTypes()).toContain('generation_bumped');
  });
});

describe('presence', () => {
  it('is absent before a runtime exists', () => {
    expect(harness().actor.presence).toBe('absent');
  });

  it('is live while a runtime is attached', async () => {
    const h = harness();
    await h.submit();
    expect(h.actor.presence).toBe('live');
  });

  it('distinguishes cold from absent after a close', async () => {
    // Collapsing them is how a dead process falls into the create branch and
    // produces two sessions on one thread.
    const h = harness();
    await h.submit();
    await h.actor.close();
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

  it('closed for its posture just before its prompt, does not count the prompt as delivered to a waker', async () => {
    const h = harness();
    await h.submit('first', 'om_1');
    const first = runtimeOf(h);
    let prompted = 0;
    const terminal = await h.actor.submit({
      messageId: 'om_2',
      appId: KEY.appId,
      input: { text: 'second', paths: [] },
      onTurn: () => first.closeFor('posture'),
      onPrompted: () => (prompted += 1),
    });
    expect(terminal).toBe('failed');
    expect(prompted).toBe(0);
    // A turn whose prompt does reach the agent is counted.
    await h.actor.submit({ messageId: 'om_3', appId: KEY.appId, input: { text: 'third', paths: [] }, onPrompted: () => (prompted += 1) });
    expect(prompted).toBe(1);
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
  it('reports working while a turn is in flight', async () => {
    const h = harness();
    h.driver.scripts = [
      async (ctl) => {
        await settle();
        ctl.end('completed');
      },
    ];
    const turn = h.submit();
    await settle();
    expect(h.actor.status().label).toBe('working');
    await turn;
    expect(h.actor.status().label).toBe('idle');
  });

  it('reports waiting-for-you while parked on an approval', async () => {
    const h = harness();
    h.driver.scripts = [
      async (ctl) => {
        await ctl.ask('x', [{ optionId: 'allow', name: 'Allow' }]);
        ctl.end('completed');
      },
    ];
    const turn = h.submit();
    for (let i = 0; i < 50 && h.actor.status().label !== 'waiting-for-you'; i += 1) await settle();
    expect(h.actor.status().label).toBe('waiting-for-you');
    await h.actor.cancel();
    await turn;
  });
});

describe('replay', () => {
  it('hands the driver the prompts from the log, not its own idea of history', async () => {
    const h = harness();
    await h.submit('first', 'om_1');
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
    setState(h.db.db, 's_1', 'idle', NOW);
    await revived.submit({ messageId: 'om_2', appId: KEY.appId, input: { text: 'second', paths: [] } });

    expect(h.driver.starts.at(-1)?.replay?.map((p) => p.text)).toEqual(['first']);
    await revived.close();
  });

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
    const h = harness();
    await h.submit();
    expect(h.driver.starts[0]?.replay).toBeUndefined();
  });

  it('truncates a long replay and says so, rather than silently forgetting', async () => {
    // Truncated history nobody was told about looks exactly like an agent that
    // forgot.
    const h = harness();
    for (let i = 0; i <= REPLAY_MAX_TURNS; i += 1) {
      h.db.db
        .prepare(
          `INSERT INTO events (session_id, seq, ts, generation, turn_id, type, actor, payload)
           VALUES (?, ?, ?, 0, ?, 'turn_submitted', 'user', jsonb(?))`,
        )
        .run('s_1', i + 1, NOW, `t_old_${i}`, JSON.stringify({ text: `p${i}`, paths: [] }));
    }
    h.db.db.prepare('UPDATE sessions SET last_seq = ? WHERE id = ?').run(REPLAY_MAX_TURNS + 1, 's_1');

    await h.submit('now', 'om_now');
    expect(h.driver.starts[0]?.replay).toHaveLength(REPLAY_MAX_TURNS);
    // The oldest is the one dropped: recent context is what a resumed turn needs.
    expect(h.driver.starts[0]?.replay?.[0]?.text).toBe('p1');
    expect(h.notes.some((n) => n.includes('replay truncated'))).toBe(true);
  });
});

// -- helpers ----------------------------------------------------------------

function firstTurn(h: Harness): { state: string; terminal: string | null } {
  const row = h.db.db
    .prepare('SELECT state, terminal FROM turns WHERE session_id = ? ORDER BY submitted_at LIMIT 1')
    .get('s_1') as { state: string; terminal: string | null } | undefined;
  if (row === undefined) throw new Error('no turn');
  return row;
}

describe('environment', () => {
  it('passes its environment to every start, and none when it has none', async () => {
    const db = testDb();
    open.push(db);
    const clock = new ManualClock(NOW);
    createSession(db.db, { id: 's_env', agentId: 'default', workspaceId: '', ownerPrincipal: 'on_owner' }, NOW);
    bindSession(db.db, KEY, 's_env', NOW);
    const driver = new FakeDriver();
    const actor = new SessionActor({
      db: db.db,
      sessionId: 's_env',
      driver,
      channel: new FakeChannel({ clock }),
      key: KEY,
      target: { chatId: KEY.conversationId, threadId: KEY.threadId },
      cwd: '/tmp/workspace',
      env: { MT_KANBAN_RUN: 'r_1' },
      clock,
    });
    await actor.submit({ messageId: 'om_env', appId: KEY.appId, input: { text: 'hi', paths: [] } });
    expect(driver.starts[0]?.env).toEqual({ MT_KANBAN_RUN: 'r_1' });
    await actor.close();

    const h = harness();
    await h.actor.submit({ messageId: 'om_plain', appId: KEY.appId, input: { text: 'hi', paths: [] } });
    expect(h.driver.starts).toHaveLength(1);
    expect(h.driver.starts[0]?.env).toBeUndefined();
  });
});
