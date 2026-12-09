import { afterEach, describe, expect, it } from 'vitest';
import { ASCII_GLYPHS, flowLines, type FlowGraph, type FlowNode } from '../src/kanban/flow.js';
import { addSecrets, clearSecrets } from '../src/secrets.js';

/**
 * The flow diagram's layout (flow diagram spec §2.2 to §2.4): its columns, its
 * fork and join lines, each node's marks and state, a name's cut and its
 * masking. The pictures are the spec's appendix, exactly.
 */

afterEach(() => clearSecrets());

/** A node by name, after `parents`, with `marks`. */
const n = (name: string, parents: string[] = [], marks: string[] = []): FlowNode => ({ name, marks, parents });
const graph = (...nodes: FlowNode[]): FlowGraph => ({ nodes, handlers: [] });

describe('the layout', () => {
  it('draws a chain one line a node', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['B'])))).toEqual(['● A', '● B', '● C']);
  });

  it('draws a fork, the first child in its parent column', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A'])))).toEqual(['● A', '├─╮', '● │ B', '  ● C']);
  });

  it('draws two roots joining', () => {
    expect(flowLines(graph(n('A'), n('B'), n('C', ['A', 'B'])))).toEqual(['● A', '│ ● B', '├─╯', '● C']);
  });

  it('draws a diamond', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['B', 'C'])))).toEqual(['● A', '├─╮', '● │ B', '│ ● C', '├─╯', '● D']);
  });

  it('draws a long edge passing a step', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A', 'B'])))).toEqual(['● A', '├─╮', '● │ B', '├─╯', '● C']);
  });

  it('draws a three-way fork and a three-way join', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'C', 'D'])))).toEqual([
      '● A',
      '├─┬─╮',
      '● │ │ B',
      '│ ● │ C',
      '│ │ ● D',
      '├─┴─╯',
      '● E',
    ]);
  });

  it('frees a column while one to its right stays open, never shifting it', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['C'])))).toEqual(['● A', '├─╮', '● │ B', '  ● C', '  ● D']);
  });

  it('crosses an open column on a fork line', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['B']), n('E', ['B'])))).toEqual([
      '● A',
      '├─╮',
      '● │ B',
      '├─┼─╮',
      '│ ● │ C',
      '●   │ D',
      '    ● E',
    ]);
  });

  it('draws a join over a free column', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'D'])))).toEqual([
      '● A',
      '├─┬─╮',
      '● │ │ B',
      '│ ● │ C',
      '│   ● D',
      '├───╯',
      '● E',
    ]);
  });

  it('draws a lopsided join, one lane running longer than the other', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['C']), n('E', ['D']), n('F', ['B', 'E'])))).toEqual([
      '● A',
      '├─╮',
      '● │ B',
      '│ ● C',
      '│ ● D',
      '│ ● E',
      '├─╯',
      '● F',
    ]);
  });

  it('draws a node that joins and forks in three lines', () => {
    expect(flowLines(graph(n('A'), n('B'), n('C', ['A', 'B']), n('D', ['C']), n('E', ['C'])))).toEqual([
      '● A',
      '│ ● B',
      '├─╯',
      '● C',
      '├─╮',
      '● │ D',
      '  ● E',
    ]);
  });

  it('draws a join crossing an open column', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'D']), n('F', ['C', 'E'])))).toEqual([
      '● A',
      '├─┬─╮',
      '● │ │ B',
      '│ ● │ C',
      '│ │ ● D',
      '├─┼─╯',
      '● │ E',
      '├─╯',
      '● F',
    ]);
  });

  it('draws the same rules with the ASCII table', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'D']), n('F', ['C', 'E'])), ASCII_GLYPHS)).toEqual([
      '* A',
      '|-+-\\',
      '* | | B',
      '| * | C',
      '| | * D',
      '|-|-/',
      '* | E',
      '|-/',
      '* F',
    ]);
  });

  it('draws nothing for an empty graph', () => {
    expect(flowLines(graph())).toEqual([]);
  });
});

describe("a node's line", () => {
  it('gives its marks after its name, separated by single spaces', () => {
    expect(flowLines(graph(n('gate', [], ['?']), n('submit', ['gate'], ['?', '×≤50']), n('each', ['submit'], ['×3'])))).toEqual([
      '● gate ?',
      '● submit ? ×≤50',
      '● each ×3',
    ]);
  });

  it("gives show's state mark after the columns and before the name, and a fan-out's progress after its mark", () => {
    const nodes: FlowNode[] = [
      { name: 'find', marks: [], parents: [], state: '✓' },
      { name: 'submit', marks: ['×≤50', '3/7'], parents: ['find'], state: '▶' },
      { name: 'check', marks: ['?'], parents: ['find'], state: '⏭' },
      { name: 'audit', marks: [], parents: ['submit', 'check'], state: '⏳' },
      { name: 'ship', marks: [], parents: ['audit'], state: '⛔' },
    ];
    expect(flowLines(graph(...nodes))).toEqual(['● ✓ find', '├─╮', '● │ ▶ submit ×≤50 3/7', '│ ● ⏭ check ?', '├─╯', '● ⏳ audit', '● ⛔ ship']);
  });

  it('cuts a long name with … to fit 40 characters, the state mark counting 2, its marks never cut', () => {
    const long = 'a-step-with-a-name-far-too-long-for-a-phone';
    expect(flowLines(graph(n(long, [], ['×≤50'])))).toEqual(['● a-step-with-a-name-far-too-long-… ×≤50']);
    const shown = flowLines(graph({ name: long, marks: ['×≤50'], parents: [], state: '✓' }));
    expect(shown).toEqual(['● ✓ a-step-with-a-name-far-too-lo… ×≤50']);
    // 39 code points: 40 characters with the state mark's 2.
    expect([...(shown[0] ?? '')]).toHaveLength(39);
  });

  it('masks a name: control characters stripped, a known secret masked, nothing escaped', () => {
    addSecrets(['sk-flow-secret-1']);
    expect(flowLines(graph(n('a\u0007_b*c'), n('sk-flow-secret-1', ['a\u0007_b*c'])))).toEqual(['● a_b*c', '● ••••']);
  });
});
