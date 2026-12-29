import { chatAccess } from '../cron/tokens.js';
import { resolveBinding } from '../db/bindings.js';
import type { Db } from '../db/open.js';
import type { Role } from '../roles.js';
import { addSecrets, removeSecrets } from '../secrets.js';
import type { BindingKey } from '../types.js';
import type { WorkerAccess } from './dispatcher.js';
import { hashToken, mintToken, TOKEN_PATTERN } from './token.js';

// Each pool retains up to this many live actor tokens and as many expired hashes.
export const MAX_CHAT_TOKENS = 1_000;

interface Held {
  token: string;
  sessionId: string;
  key: BindingKey;
}

export type ChatLookup = { works: { sessionId: string; key: BindingKey } } | { stale: true };

export interface ChatTokensDeps {
  db: Db;
  /** How an agent reaches the socket, and the shim's directory first on its PATH, as `CronTokens`'. */
  worker?: WorkerAccess;
  /** The roles, for a session's role's own PATH. */
  roles?: ReadonlyMap<string, Role>;
  max?: number;
}

/** Each instance has a separate token namespace. A wake token cannot authorize a chat query. */
export abstract class ChatTokens {
  protected readonly db: Db;
  readonly #worker: WorkerAccess | undefined;
  readonly #roles: ReadonlyMap<string, Role>;
  readonly #max: number;
  /** By hash, in the order minted. */
  readonly #byHash = new Map<string, Held>();
  /** A session's newest token's hash. */
  readonly #newest = new Map<string, string>();
  /** The hashes of tokens expired, in the order they were. */
  readonly #expired = new Set<string>();

  protected constructor(deps: ChatTokensDeps, private readonly variable: 'MT_WAKE_TOKEN' | 'MT_KANBAN_CHAT_TOKEN', private readonly telegramReads = false) {
    this.db = deps.db;
    this.#worker = deps.worker;
    this.#roles = deps.roles ?? new Map();
    this.#max = deps.max ?? MAX_CHAT_TOKENS;
  }

  /**
   * A chat session's environment, asked at each actor build: a new token, scoped
   * to the place the actor is built for, its predecessor expired. Only chat channels
   * can receive these. Telegram can opt in to reads only.
   */
  envFor(sessionId: string, key: BindingKey): Readonly<Record<string, string>> | undefined {
    if (key.channel !== 'lark' && !(this.telegramReads && key.channel === 'telegram' && this.variable === 'MT_KANBAN_CHAT_TOKEN')) return undefined;
    const previous = this.#newest.get(sessionId);
    if (previous !== undefined) this.#expire(previous);
    const token = mintToken();
    const hash = hashToken(token);
    addSecrets([token]);
    this.#byHash.set(hash, { token, sessionId, key });
    this.#newest.set(sessionId, hash);
    for (const oldest of this.#byHash.keys()) {
      if (this.#byHash.size <= this.#max) break;
      this.#expire(oldest);
    }
    return { ...chatAccess(this.db, this.#worker, this.#roles, sessionId), [this.variable]: token };
  }

  /** A held token no longer held: out of the masker, its hash kept as stale. */
  #expire(hash: string): void {
    const held = this.#byHash.get(hash);
    if (held === undefined) return;
    this.#byHash.delete(hash);
    removeSecrets([held.token]);
    if (this.#newest.get(held.sessionId) === hash) this.#newest.delete(held.sessionId);
    this.#expired.add(hash);
    for (const oldest of this.#expired) {
      if (this.#expired.size <= this.#max) break;
      this.#expired.delete(oldest);
    }
  }

  /**
   * What a token is now: `{works}` with its session and key while it is the
   * session's newest, the session is still bound at the key;
   * `{stale}` for one this process held that no longer works; nothing for a token
   * never held, or of another form. Subclasses check the turn before use.
   */
  protected bound(token: string): ChatLookup | undefined {
    if (!TOKEN_PATTERN.test(token)) return undefined;
    const hash = hashToken(token);
    const held = this.#byHash.get(hash);
    if (held === undefined) return this.#expired.has(hash) ? { stale: true } : undefined;
    if (this.#newest.get(held.sessionId) !== hash) return { stale: true };
    if (resolveBinding(this.db, held.key)?.sessionId !== held.sessionId) return { stale: true };
    return { works: { sessionId: held.sessionId, key: held.key } };
  }
}
