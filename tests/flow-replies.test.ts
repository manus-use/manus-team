import { describe, expect, it } from 'vitest';
import { WORKFLOW_REPLY_MAX, renderInstance } from '../src/kanban/chat-render.js';
import { FLOW_TOO_LARGE, flowFor } from '../src/kanban/flow.js';
import type { Plan } from '../src/kanban/routing.js';
import { NOW } from './helpers/kanban.js';

/**
 * The flow diagram in a chat reply's head (flow diagram spec §3.3): kept whole
 * while the step list is cut, and replaced by the fallback line when the reply
 * with no list line kept would already be too long, so a reply never ends
 * inside an open code block.
 */

/** Fifty steps in a chain, each name long enough to fill its line. */
const NAMES = Array.from({ length: 50 }, (_, i) => `step-${String(i).padStart(2, '0')}-${'x'.repeat(40)}`);
const PLAN: Plan = {
  format: 1,
  steps: NAMES.map((step, i) => ({ step, made: 'start', parents: i === 0 ? [] : [NAMES[i - 1] ?? ''], outputs: {}, on_blocked: 'wait', on_gave_up: 'wait' })),
};
const STEPS = NAMES.map((step) => ({ step, mark: '✓', text: `${step}: done`, state: 'done', items: null, done: null, from: null }));

function view(params: Record<string, string>, routingFailed?: { at: number; error: string }) {
  return {
    instance: { instanceId: 'w_1', name: 'long', board: 'default', createdBy: 'operator:me', createdVia: { kind: 'operator' }, createdAt: NOW, plan: PLAN, dag: { params, tasks: [] } },
    description: 'd'.repeat(400),
    members: [],
    related: [],
    relatedInstances: [],
    status: 'done',
    done: 50,
    total: 50,
    blocked: 0,
    steps: STEPS,
    ...(routingFailed === undefined ? {} : { routingFailed }),
  };
}

describe("the diagram in a reply's head", () => {
  it('is kept whole in its code block while the step list is cut', () => {
    const text = renderInstance(view({}), 'default', () => 'nobody', () => undefined);
    const lines = text.split('\n');
    expect(lines[0]).toBe('```');
    expect(lines[1]).toBe(`● ✓ step-00-${'x'.repeat(26)}…`);
    expect(lines[51]).toBe('```');
    expect(lines.filter((l) => l === '```')).toHaveLength(2);
    expect(text.length).toBeLessThan(WORKFLOW_REPLY_MAX);
    expect(lines.at(-1)).toMatch(/^… and \d+ more lines: `mt kanban workflow show w_1` at the terminal gives every one\.$/);
  });

  it('is replaced by the fallback line, plain, when the reply with no list line kept would pass the limit', () => {
    const params = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`param-${String(n).padStart(2, '0')}-${'p'.repeat(30)}`, 'v'.repeat(300)]));
    // The graph itself is drawn: it is the reply's size that puts the fallback line in its place.
    expect(flowFor(PLAN, [], STEPS)).toHaveLength(50);
    const text = renderInstance(view(params, { at: NOW, error: 'e'.repeat(600) }), 'default', () => 'nobody', () => undefined);
    const lines = text.split('\n');
    expect(lines.slice(0, 3)).toEqual([FLOW_TOO_LARGE, '', '**long** `w_1`: done, 50 of 50 done']);
    expect(text).not.toContain('```');
    expect(text.length).toBeLessThan(WORKFLOW_REPLY_MAX);
  });
});
