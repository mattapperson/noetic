import { describe, expect, it } from 'bun:test';
import type { Item } from '@noetic-tools/types';
import { estimateItemTokens, frameworkCast } from '@noetic-tools/types';
import { history } from '../src/context/layers/history';
import { assembleView } from '../src/context/projector';
import {
  neededInGroups,
  stripToFit,
  stripUnresolvedToolCalls,
  withoutLoneReasoning,
} from '../src/context/strip-unresolved';

/** `r1` reasoning, `c1` a call, `o1` its result, `a` the model's text, `u` a user's, `n` one of the framework's. */
const itemsOf = (line: string): Item[] =>
  line
    .split(' ')
    .filter(Boolean)
    .map((id) => {
      const [kind] = id;
      const shape =
        {
          r: {
            type: 'reasoning',
          },
          c: {
            type: 'function_call',
          },
          o: {
            type: 'function_call_output',
          },
          a: {
            type: 'message',
            role: 'assistant',
          },
          n: {
            type: 'noetic:connection_event',
          },
        }[kind ?? ''] ??
        ({
          type: 'message',
          role: 'user',
        } as const);
      return frameworkCast<Item>({
        ...shape,
        id,
        callId: id.slice(1, 2),
      });
    });
const lineOf = (items: ReadonlyArray<Item>): string =>
  items.map((item) => ('id' in item ? item.id : '')).join(' ');

describe('withoutLoneReasoning', () => {
  it.each([
    [
      'r1 c1 r2 c2 o1 o2',
      'r1 c1 r2 c2 o1 o2',
    ],
    [
      'r1 r2 a',
      'r1 r2 a',
    ],
    [
      'r1 c1 r2',
      'r1 c1',
    ],
    [
      'r1 c1 r2 o1',
      'r1 c1 o1',
    ],
    [
      'r1 r2 u',
      'u',
    ],
    [
      'u r1 n u',
      'u n u',
    ],
    [
      'r1 n a',
      'r1 n a',
    ],
    [
      '',
      '',
    ],
  ])('makes %p into %p', (items, kept) => {
    expect(lineOf(withoutLoneReasoning(itemsOf(items)))).toBe(kept);
  });

  it.each([
    [
      'r1 c1 c2 o2',
      'r1 c2 o2',
    ],
    [
      'r1 c1 r2 c2 o2',
      'r2 c2 o2',
    ],
    [
      'r2 c2 r1 c1 o2',
      'r2 c2 o2',
    ],
    [
      'r1 c1 u',
      'u',
    ],
  ])('makes %p without the first call into %p', (items, kept) => {
    expect(
      lineOf(
        withoutLoneReasoning(
          itemsOf(items),
          (item) => item.type === 'function_call' && item.callId === '1',
        ),
      ),
    ).toBe(kept);
  });
});

describe('stripUnresolvedToolCalls', () => {
  it.each([
    [
      'r1 c1 o1 a',
      'r1 c1 o1 a',
    ],
    [
      'r1 c1 r2 c2 o2',
      'r2 c2 o2',
    ],
    [
      'o1 r2 u',
      'u',
    ],
    // The id comes again, and only the later call has a result left.
    [
      'c1a c1b o1b',
      'c1b o1b',
    ],
    [
      'c1a o1a o1b',
      'c1a o1a',
    ],
    // A result is one of the last call before it, not of one that an earlier round left open.
    [
      'c1a u c1b o1b o1c',
      'u c1b o1b',
    ],
    [
      'c1a o2 c1b o1b o1c',
      'c1b o1b',
    ],
    // Two calls of one round can have the same id.
    [
      'c1a c1b o1a o1b',
      'c1a c1b o1a o1b',
    ],
    [
      'c1a n c1b o1a o1b',
      'c1a n c1b o1a o1b',
    ],
    // What a slice of the history can begin with: a result, and its id again in a later call.
    [
      'o1a r2 c1b o1b',
      'r2 c1b o1b',
    ],
    [
      'c1a o1a c1b u',
      'c1a o1a u',
    ],
    // Of what the same reasoning led to, something stays: so does the call, with a result.
    [
      'r1 c1 c2 o2',
      'r1 c1 c2 no-result-1 o2',
    ],
    [
      'r1 c1 c2 o1',
      'r1 c1 c2 no-result-2 o1',
    ],
    [
      'r1 a c1 u',
      'r1 a c1 no-result-1 u',
    ],
    [
      'r1 r2 c1 n c2 c3 n o2 u',
      'r1 r2 c1 n c2 c3 no-result-1 no-result-3 n o2 u',
    ],
    [
      'r1 c1 o9 c2 o2',
      'r1 c1 c2 no-result-1 o2',
    ],
    // Nothing of the group stays, or no reasoning led to it.
    [
      'r1 c1 c2 u',
      'u',
    ],
    [
      'c1 c2 o2',
      'c2 o2',
    ],
    [
      'u a c1 u',
      'u a u',
    ],
    [
      'r1 c1 o1 c2 u',
      'r1 c1 o1 u',
    ],
    // Its id comes again, with a result of its own.
    [
      'r1 c1a c2 o2 u r2 c1b o1b',
      'r1 c1a c2 no-result-1 o2 u r2 c1b o1b',
    ],
  ])('makes %p into %p', (items, kept) => {
    expect(lineOf(stripUnresolvedToolCalls(itemsOf(items)))).toBe(kept);
  });
});

describe('a result that is added', () => {
  it('says that nothing is on record, and that the call may have taken effect', () => {
    expect(stripUnresolvedToolCalls(itemsOf('r1 c1 c2 o2'))[3]).toEqual({
      id: 'no-result-1',
      type: 'function_call_output',
      status: 'incomplete',
      callId: '1',
      output: 'No result is on record. It may have taken effect.',
    });
  });

  it('is not needed once the real one is there', () => {
    const line = 'r1 c1 c2 o2 o1';
    expect(lineOf(stripUnresolvedToolCalls(itemsOf(line)))).toBe(line);
  });

  // Every history of up to six of these. An id can come twice, as call and as result.
  it('comes once, however often a history is read, and leaves each call one result', () => {
    const parts = [
      'r1',
      'c1',
      'c2',
      'o1',
      'o2',
      'a',
      'u',
    ].map((id) => itemsOf(id)[0]);
    const count = parts.length ** 6;
    for (let n = 0; n < count; n += 1) {
      const items: Item[] = [];
      for (let rest = n; rest > 0; rest = Math.floor(rest / parts.length)) {
        const part = parts[rest % parts.length];
        items.push(
          frameworkCast<Item>({
            ...part,
          }),
        );
      }
      const once = stripUnresolvedToolCalls(items);
      const twice = stripUnresolvedToolCalls(once);
      if (twice.length !== once.length || twice.some((item, at) => item !== once[at])) {
        expect(`${lineOf(items)}: ${lineOf(twice)}`).toBe(`${lineOf(items)}: ${lineOf(once)}`);
      }
      const isOf = (type: string) => once.filter((item) => item.type === type).length;
      if (isOf('function_call') !== isOf('function_call_output')) {
        expect(lineOf(items)).toBe('a history with one result for each call');
      }
      if (neededInGroups(items, (item) => !once.includes(item)).size > 0) {
        expect(lineOf(items)).toBe('a history with whole groups');
      }
    }
  });
});

describe('stripToFit', () => {
  it('ends with nothing when nothing fits', () => {
    expect(stripToFit(itemsOf('r1 c1 c2 o2 u'), () => false)).toEqual([]);
  });

  it('drops no more than it must', () => {
    const items = itemsOf('u a r1 c1 c2 o2');
    const line = (limit: number) => lineOf(stripToFit(items, (view) => view.length <= limit));
    expect(line(7)).toBe('u a r1 c1 c2 no-result-1 o2');
    expect(line(6)).toBe('a r1 c1 c2 no-result-1 o2');
    expect(line(5)).toBe('r1 c1 c2 no-result-1 o2');
    // Without its reasoning nothing needs the call.
    expect(line(4)).toBe('c2 o2');
  });
});

describe('a history that must stay within a limit', () => {
  const tokensOf = (items: ReadonlyArray<Item>): number =>
    items.reduce((sum, item) => sum + estimateItemTokens(item), 0);
  const view = (line: string, tokenBudget: number, windowSize?: number): Item[] =>
    assembleView({
      systemPromptItems: [],
      layerOutputItems: [],
      historyItems: itemsOf(line),
      policy: {
        tokenBudget,
        responseReserve: 0,
        overflow: 'sliding_window',
        windowSize,
      },
    });
  const OPEN = 'u r1 c1 c2 o2';
  const WHOLE = 'u r1 c1 c2 no-result-1 o2';
  const needed = tokensOf(stripUnresolvedToolCalls(itemsOf(OPEN)));

  it.each([
    [
      1,
      WHOLE,
    ],
    [
      0,
      WHOLE,
    ],
    [
      -1,
      'r1 c1 c2 no-result-1 o2',
    ],
  ])('makes room in the budget for the result, with %p tokens to spare', (spare, line) => {
    const items = view(OPEN, needed + spare);
    expect(lineOf(items)).toBe(line);
    expect(tokensOf(items)).toBeLessThanOrEqual(needed + spare);
  });

  it.each([
    [
      7,
      WHOLE,
    ],
    [
      6,
      WHOLE,
    ],
    [
      5,
      'r1 c1 c2 no-result-1 o2',
    ],
  ])('makes room for it in a window of %p items', (windowSize, line) => {
    expect(lineOf(view(OPEN, 1e6, windowSize))).toBe(line);
  });

  it('leaves the call out when its group is larger than the whole budget', () => {
    const group = tokensOf(stripUnresolvedToolCalls(itemsOf('r1 c1 c2 o2')));
    expect(lineOf(view('r1 c1 c2 o2', group))).toBe('r1 c1 c2 no-result-1 o2');
    expect(lineOf(view('r1 c1 c2 o2', group - 1))).toBe('c2 o2');
    expect(view('r1 c1 c2 o2', 1)).toEqual([]);
  });

  it('keeps the view of a history that needs no result as it was', () => {
    const items = itemsOf('u r1 c1 c2 o1 o2 a u r2 a');
    for (let budget = 0; budget <= tokensOf(items) + 1; budget += 1) {
      // The most recent items that fit, as they are but for what lost its pair.
      let start = items.length;
      while (start > 0 && tokensOf(items.slice(start - 1)) <= budget) {
        start -= 1;
      }
      const isAlone = (item: Item): boolean =>
        item.type === 'function_call_output' && start > (item.callId === '1' ? 2 : 3);
      expect(lineOf(view(lineOf(items), budget))).toBe(
        lineOf(withoutLoneReasoning(items.slice(start), isAlone)),
      );
    }
  });

  it('leaves nothing to add to the request, whatever the budget', () => {
    const line = 'u r1 c1 c2 o2 a u r3 a c3 u r4 c4 c5 c6 o5';
    for (let budget = 0; budget <= 600; budget += 1) {
      const items = view(line, budget);
      expect(tokensOf(items)).toBeLessThanOrEqual(budget);
      expect(stripUnresolvedToolCalls(items)).toEqual(items);
    }
  });

  // At most four times `maxItems`: the only message of the model is the first item.
  it.each([
    [
      'a u1 u2 r1 c1 c2 o2',
      'a u1 u2 r1 c1 c2 no-result-1 o2',
    ],
    [
      'a u1 u2 u3 r1 c1 c2 o2',
      'u1 u2 u3 r1 c1 c2 no-result-1 o2',
    ],
    [
      'a u1 u2 u3 u4 r1 c1 c2 o2',
      'u2 u3 u4 r1 c1 c2 no-result-1 o2',
    ],
  ])('keeps the bound of the history layer, 8 items: %p', async (line, kept) => {
    const { hooks } = history({
      maxItems: 2,
    });
    const result = await hooks.projectHistory?.(
      frameworkCast({
        items: itemsOf(line),
        state: null,
      }),
    );
    expect(lineOf(result?.items ?? [])).toBe(kept);
  });
});

describe('assembleView', () => {
  // Whatever number of items the budget or the window leaves, from the end.
  const history = itemsOf('u r1 c1a o1a a r2 c1b r3 c2 o1b o2 r4');
  const valid = [
    '',
    '',
    '',
    '',
    'c2 o2',
    'r3 c2 o2',
    'c1b r3 c2 o1b o2',
    'r2 c1b r3 c2 o1b o2',
    'a r2 c1b r3 c2 o1b o2',
    'a r2 c1b r3 c2 o1b o2',
    'c1a o1a a r2 c1b r3 c2 o1b o2',
    'r1 c1a o1a a r2 c1b r3 c2 o1b o2',
    'u r1 c1a o1a a r2 c1b r3 c2 o1b o2',
  ];
  it.each(
    valid
      .map(
        (view, count) =>
          [
            count,
            view,
          ] as const,
      )
      .slice(1),
  )('has a valid history when the window leaves %p items', (windowSize, view) => {
    const items = assembleView({
      systemPromptItems: [],
      layerOutputItems: [],
      historyItems: history,
      policy: {
        tokenBudget: 1e6,
        responseReserve: 0,
        overflow: 'sliding_window',
        windowSize,
      },
    });
    expect(lineOf(items)).toBe(view);
  });
});
