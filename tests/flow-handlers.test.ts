import { describe, expect, it } from 'vitest';
import { flowLines, type FlowGraph, type FlowNode } from '../src/kanban/flow.js';

/**
 * The flow diagram's handlers (flow diagram spec §2.2): a line each under the
 * flow, a preview's with the steps that route to it, `show`'s with where it was
 * last routed from or `·` before it was; the name cut first, then the rest. The
 * first picture is the spec's section 1, exactly.
 */

/** A node by name, after `parents`, with `marks`. */
const n = (name: string, parents: string[] = [], marks: string[] = []): FlowNode => ({ name, marks, parents });
const flow = (): FlowNode[] => [n('find'), n('eval', ['find'])];

describe('the handlers', () => {
  it("draws vuln-pipeline-v1's preview exactly as the spec's section 1 does", () => {
    const g: FlowGraph = {
      nodes: [
        n('find'),
        n('eval', ['find']),
        n('gate', ['eval'], ['?']),
        n('impact', ['gate'], ['?']),
        n('submit-direct', ['gate'], ['×≤50']),
        n('submit-reviewed', ['impact'], ['×≤50']),
        n('audit', ['submit-direct', 'submit-reviewed']),
      ],
      handlers: [{ name: 'recover', from: ['find', 'eval', 'gate', 'impact'] }],
    };
    expect(flowLines(g)).toEqual([
      '● find',
      '● eval',
      '● gate ?',
      '├─╮',
      '● │ impact ?',
      '│ ● submit-direct ×≤50',
      '● │ submit-reviewed ×≤50',
      '├─╯',
      '● audit',
      '↪ recover ◀ find, eval, gate, impact',
    ]);
  });

  it("draws show's forms: routed to, from its last step; never routed to, with ·", () => {
    const g: FlowGraph = {
      nodes: flow(),
      handlers: [
        { name: 'recover', from: ['find', 'eval'], routed: 'eval' },
        { name: 'escalate', from: ['eval'], routed: null },
      ],
    };
    expect(flowLines(g)).toEqual(['● find', '● eval', '↪ recover ◀ from eval', '· escalate ◀ eval']);
  });

  it('cuts the name to 20 first, then the list at a name boundary, or to … alone, and the step after from', () => {
    const g: FlowGraph = {
      nodes: flow(),
      handlers: [
        { name: 'a-handler-with-a-long-name', from: ['find', 'evaluate-the-findings', 'gate'] },
        { name: 'short', from: ['a-step-whose-name-takes-the-whole-line'] },
        { name: 'routed-with-a-long-name-too', from: ['find'], routed: 'a-step-whose-name-is-long' },
      ],
    };
    expect(flowLines(g)).toEqual([
      '● find',
      '● eval',
      '↪ a-handler-with-a-lo… ◀ find, …',
      '↪ short ◀ …',
      '↪ routed-with-a-long-… ◀ from a-step-wh…',
    ]);
  });
});
