import type { BindingKey, Event, EventType } from '../types.js';
import type { StatusView } from './status.js';

export const CHAT_QUIET_MS = 180_000;

// Only fixed labels cross into chat. Never retain an event's payload or tool title.
const activity: Partial<Record<EventType, string>> = {
  agent_message_chunk: 'Reply update',
  agent_thought_chunk: 'Agent activity',
  tool_call: 'Tool started',
  tool_call_update: 'Tool update',
  plan: 'Plan update',
  approval_requested: 'Approval requested',
  approval_resolved: 'Approval answered',
};

interface Prompt {
  binding: BindingKey;
  acceptedAt: number;
  wake: boolean;
  replyTo: string | undefined;
}

interface Running {
  turnId: string;
  generation: number;
  startedAt: number;
  activityAt: number;
  last: string | undefined;
  warned: boolean;
}

function age(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/** A bounded view of the actor's FIFO. It never schedules or owns work. */
export class ChatQueue {
  readonly #prompts: Prompt[] = [];
  #running: Running | undefined;

  get size(): number {
    return this.#prompts.length;
  }

  accept(prompt: Prompt): () => void {
    this.#prompts.push(prompt);
    // Duplicate and refused turns can settle without a turn_submitted event.
    return () => {
      if (this.#prompts[0] === prompt) this.#finish();
    };
  }

  #finish(): void {
    this.#prompts.shift();
    this.#running = undefined;
  }

  observe({ type, ts, turnId, generation }: Event): void {
    if (type === 'turn_submitted' && turnId !== null) {
      this.#running = { turnId, generation, startedAt: ts, activityAt: ts, last: undefined, warned: false };
      return;
    }
    const turn = this.#running;
    if (!turn || turn.turnId !== turnId || turn.generation !== generation) return;
    if (type === 'turn_ended') {
      this.#finish();
      return;
    }
    const label = activity[type];
    if (label !== undefined) {
      turn.activityAt = ts;
      turn.last = label;
    }
  }

  delivered(now: number): void {
    if (this.#running) this.#running.activityAt = now;
  }

  progress(view: StatusView, now: number): string {
    const turn = this.#running;
    if (!turn || turn.generation !== view.generation) return view.detail;
    const subject = this.#prompts[0]?.wake ? 'Board update' : 'Current turn';
    const elapsed = age(now - turn.startedAt);
    const quiet = now - turn.activityAt;
    const since = age(quiet);
    const last = turn.last ? `${turn.last} ${since} ago.` : `No agent update for ${since}.`;
    if (view.label === 'waiting-for-you') {
      return `${subject} has been open for ${elapsed}. Waiting for approval. ${last}`;
    }
    if (view.label !== 'starting' && view.label !== 'working') return view.detail;
    const state = view.label === 'starting' ? 'starting' : 'running';
    const caution = quiet >= CHAT_QUIET_MS ? ' It may be stalled.' : '';
    return `${subject} ${state} for ${elapsed}. ${last}${caution}`;
  }

  summary(now: number, idleAt?: number): string {
    const offset = this.#running ? 1 : 0;
    const first = this.#prompts[offset];
    const oldest = first ? ` · oldest waiting for ${age(now - first.acceptedAt)}` : '';
    const idle = idleAt === undefined ? '' : ` · last agent activity ${age(now - idleAt)} ago`;
    return `${this.size - offset} waiting${oldest}${idle}`;
  }

  // Cheap check before consulting the database on the housekeeping tick.
  warningDue(now: number) {
    const turn = this.#running;
    const head = this.#prompts[0];
    if (!turn || !head || turn.warned || now - turn.activityAt < CHAT_QUIET_MS) return undefined;

    // A session can be attached in more than one place. A wake only warrants
    // a notice when a person in the wake's own conversation is waiting.
    const { binding } = head;
    const human = this.#prompts.find((p) => !p.wake &&
      p.binding.channel === binding.channel && p.binding.appId === binding.appId &&
      p.binding.conversationId === binding.conversationId && p.binding.threadId === binding.threadId);
    if (!human) return undefined;
    return {
      turnId: turn.turnId, generation: turn.generation, binding, replyTo: human.replyTo,
      reserve: () => { turn.warned = true; },
    };
  }
}
