import { openTurns } from '../db/turns.js';
import { ChatTokens, MAX_CHAT_TOKENS, type ChatLookup, type ChatTokensDeps } from './chat-tokens.js';

export const MAX_WAKE_TOKENS = MAX_CHAT_TOKENS;
export type WakeTokensDeps = ChatTokensDeps;
export type WakeLookup = ChatLookup;

/**
 * The wake tokens (wake spec §9.2): what lets a woken turn's shell ask the
 * gateway for `task show` and `task unblock` of the tasks that woke it.
 *
 * Held and checked as `CronTokens` holds a chat token (the cron spec, §7.1): one
 * for every Lark chat session at each actor build, whether cron is on or off,
 * 256 random bits kept in memory by their hash with the session and the binding
 * key they were minted for, in the masker while held, the predecessor expired at
 * the next build, at most `MAX_WAKE_TOKENS` held. A token works only while it is
 * the session's newest, the session is still bound at that key, and the session
 * has a turn open.
 *
 * **A token that once worked and no longer does is stale, not unknown**: the
 * hashes of the expired ones are kept, at most as many again beyond those held,
 * the oldest forgotten first, so `lookup` can answer `{stale}` and the shell can
 * refuse the wake request. A restart forgets them all: a
 * process left from before it is answered nothing, `unauthorized`.
 *
 * A token belongs to the actor build, not to one turn: a process an agent left
 * running from an earlier turn of the same live actor holds the same token, and
 * during a later woken turn of that session it works too, within that turn's
 * wake. It is the same session, the same binding and the setter's tiers as they
 * stand, so it gains nothing the woken turn has not got.
 *
 * Which tasks a woken turn may act on is the gateway's to say, from the token's
 * session and its running turn's wake (`wakeOfShell`), not the token's.
 */
export class WakeTokens extends ChatTokens {
  constructor(deps: WakeTokensDeps) {
    super(deps, 'MT_WAKE_TOKEN');
  }

  lookup(token: string): WakeLookup | undefined {
    const held = this.bound(token);
    if (held === undefined || 'stale' in held) return held;
    return openTurns(this.db, held.works.sessionId).length === 0 ? { stale: true } : held;
  }
}
