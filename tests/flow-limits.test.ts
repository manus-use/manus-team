import { describe, expect, it } from 'vitest';
import { FLOW_LINES, flowLines, type FlowGraph, type FlowNode } from '../src/kanban/flow.js';

/**
 * The flow diagram's limits (flow diagram spec §2.5): past 6 columns open at
 * once, past 60 lines, or with a line leaving its name fewer than 10
 * characters, the graph is not drawn.
 */

/** A node by name, after `parents`, with `marks`. */
const n = (name: string, parents: string[] = [], marks: string[] = []): FlowNode => ({ name, marks, parents });
const graph = (...nodes: FlowNode[]): FlowGraph => ({ nodes, handlers: [] });

describe('the limits', () => {
  it('is too large past 6 columns open at once', () => {
    const fan = (k: number): FlowGraph => graph(n('A'), ...Array.from({ length: k }, (_, i) => n(`B${i}`, ['A'])));
    expect(flowLines(fan(6))).toEqual(['● A', '├─┬─┬─┬─┬─╮', '● │ │ │ │ │ B0', '  ● │ │ │ │ B1', '    ● │ │ │ B2', '      ● │ │ B3', '        ● │ B4', '          ● B5']);
    expect(flowLines(fan(7))).toBe('too-large');
  });

  it('is too large past 60 lines, fork, join and handler lines counted', () => {
    const chain = (k: number): FlowNode[] => Array.from({ length: k }, (_, i) => n(`s${i}`, i === 0 ? [] : [`s${i - 1}`]));
    expect(flowLines(graph(...chain(FLOW_LINES)))).toHaveLength(60);
    expect(flowLines(graph(...chain(FLOW_LINES + 1)))).toBe('too-large');
    expect(flowLines({ nodes: chain(FLOW_LINES - 1), handlers: [{ name: 'h', from: ['s0'] }] })).toHaveLength(60);
    expect(flowLines({ nodes: chain(FLOW_LINES - 1), handlers: [{ name: 'h', from: ['s0'] }, { name: 'i', from: ['s1'] }] })).toBe('too-large');
  });

  it('is too large when a line leaves its name fewer than 10 characters', () => {
    const marks = ['×≤1000', '1000/1000', '?'];
    // 6 columns, 12 characters, and the state mark's 3: 15 and the marks' 19 leave the name 6.
    const deep: FlowGraph = graph(
      { name: 'A', marks: [], parents: [], state: '▶' },
      ...Array.from({ length: 5 }, (_, i): FlowNode => ({ name: `B${i}`, marks: [], parents: ['A'], state: '⏳' })),
      { name: 'last-one', marks, parents: ['A'], state: '▶' },
    );
    expect(flowLines(deep)).toBe('too-large');
    // Five columns, 10 characters: the name has 8; four columns: 10, the least it may have.
    expect(flowLines(graph(n('A'), ...Array.from({ length: 4 }, (_, i) => n(`B${i}`, ['A'])), { name: 'last-one', marks, parents: ['A'], state: '▶' }))).toBe('too-large');
    expect(flowLines(graph(n('A'), ...Array.from({ length: 3 }, (_, i) => n(`B${i}`, ['A'])), { name: 'last-one-is-long', marks, parents: ['A'], state: '▶' }))).toContain(
      '      ● ▶ last-one-… ×≤1000 1000/1000 ?',
    );
  });

  it('is too large when the marks alone pass 40 characters', () => {
    expect(flowLines(graph(n('A', [], ['×≤1000000', '1000000/1000000', '?', '?', '?', '?', '?'])))).toBe('too-large');
  });
});
