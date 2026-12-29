import { openTurns } from '../db/turns.js';
import type { BindingKey, Principal } from '../types.js';
import { ChatTokens, type ChatTokensDeps } from './chat-tokens.js';

function sameChat(a: BindingKey, b: BindingKey): boolean {
  return a.channel === b.channel && a.appId === b.appId &&
    a.conversationId === b.conversationId && a.threadId === b.threadId;
}

/** Only provided by the router for a typed prompt admitted for dispatch. */
export interface DispatchGrant {
  role: string;
  board: string;
  chatType: 'group' | 'p2p';
  rootId?: string;
}

interface Reader {
  dispatch: DispatchGrant | undefined;
  turnKey: string;
  key: BindingKey;
  sender: Principal;
}

/** The actor's environment is stable. Its caller changes on every typed turn.
 * Only the router installs a reader, at delivery, never for a wake or a queued prompt. */
export class ChatReadTokens extends ChatTokens {
  readonly #active = new Map<string, Reader>();

  constructor(deps: ChatTokensDeps, telegramReads = false) {
    super(deps, 'MT_KANBAN_CHAT_TOKEN', telegramReads);
  }

  override envFor(sessionId: string, key: BindingKey): Readonly<Record<string, string>> | undefined {
    const env = super.envFor(sessionId, key);
    // A replacement actor must receive its own typed turn before it can read.
    if (env !== undefined) this.#active.delete(sessionId);
    return env;
  }

  begin(sessionId: string, turnKey: string, key: BindingKey, sender: Principal, dispatch?: DispatchGrant): () => void {
    const reader = { turnKey, key, sender, dispatch };
    this.#active.set(sessionId, reader);
    return () => {
      if (this.#active.get(sessionId) === reader) this.#active.delete(sessionId);
    };
  }

  reader(token: string): (Reader & { sessionId: string; turnId: string }) | undefined {
    const held = this.bound(token);
    if (held === undefined || 'stale' in held) return undefined;
    const { sessionId, key } = held.works;
    const reader = this.#active.get(sessionId);
    if (reader === undefined || !sameChat(key, reader.key)) return undefined;
    const running = openTurns(this.db, sessionId).filter((turn) => turn.state === 'running');
    const turn = running[0];
    if (running.length !== 1 || turn?.idempotencyKey !== reader.turnKey) return undefined;
    return { ...reader, sessionId, turnId: turn.turnId };
  }
}
