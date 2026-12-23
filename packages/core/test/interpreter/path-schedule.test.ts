// The order in which the paths of an `inParallel` get their places.
// See specs/03-control-flow § Open Graphs.

import { describe, expect, it } from 'bun:test';
import type { PathOutcome, PathSlot } from '../../src/interpreter/path-schedule';
import { runPaths } from '../../src/interpreter/path-schedule';
import type { Gate } from './_path-fixtures';
import { eventually, gate } from './_path-fixtures';

/** A graph an earlier run had left, whose paths each run until their gate opens. */
function resume(opts: {
  dependsOn: ReadonlyArray<ReadonlyArray<number>>;
  started: number[];
  concurrency: number;
  onRun?: (index: number, slot: PathSlot) => Promise<void>;
}) {
  const gates: Gate[] = opts.dependsOn.map(() => gate());
  const running = new Set<number>();
  const outcomes = new Array<PathOutcome<number> | undefined>(opts.dependsOn.length);
  let most = 0;
  const done = runPaths<number>({
    indices: opts.dependsOn.map((_needs, index) => index),
    concurrency: opts.concurrency,
    dependsOn: opts.dependsOn,
    outcomes,
    async run(index, slot) {
      await opts.onRun?.(index, slot);
      running.add(index);
      most = Math.max(most, running.size);
      await gates[index].promise;
      running.delete(index);
      return {
        status: 'fulfilled',
        value: index,
      };
    },
    started: opts.started,
    open: {
      attach: () => {},
      isGrowing: () => false,
      close: async () => new Map(),
    },
  });
  return {
    done,
    running,
    open: (index: number) => gates[index].open(),
    most: () => most,
  };
}

describe('the paths of a graph that resumes', () => {
  it('keep their places while what they depend on replays', async () => {
    // 1 and 3 were running, and need 0, which completed and replays; 2 had not started.
    const graph = resume({
      dependsOn: [
        [],
        [
          0,
        ],
        [],
        [
          0,
        ],
      ],
      started: [
        0,
        1,
        3,
      ],
      concurrency: 2,
    });
    await eventually(() => graph.running.has(0));
    expect([
      ...graph.running,
    ]).toEqual([
      0,
    ]);
    graph.open(0);
    await eventually(() => graph.running.size === 2);
    expect([
      ...graph.running,
    ]).toEqual([
      1,
      3,
    ]);
    graph.open(1);
    await eventually(() => graph.running.has(2));
    graph.open(2);
    graph.open(3);
    await graph.done;
    expect(graph.most()).toBe(2);
  });

  it('keep no place when what they depend on waits for a person', async () => {
    const person = gate();
    const graph = resume({
      dependsOn: [
        [],
        [
          0,
        ],
        [],
      ],
      started: [
        0,
        1,
      ],
      concurrency: 1,
      onRun: async (index, slot) => {
        if (index === 0) {
          slot.give();
          await person.promise;
          await slot.take();
        }
      },
    });
    await eventually(() => graph.running.has(2));
    graph.open(2);
    person.open();
    graph.open(0);
    graph.open(1);
    await graph.done;
    expect(graph.most()).toBe(1);
  });

  it('looks at each path once, however many ways lead to it', async () => {
    const layers = 40;
    const width = 4;
    const all = Array.from(
      {
        length: layers * width,
      },
      (_path, index) => index,
    );
    const layerOf = (index: number): number => Math.floor(index / width);
    // The last had not started, so every place for it is weighed against those to keep.
    const graph = resume({
      dependsOn: [
        ...all.map((index) => all.filter((other) => layerOf(other) === layerOf(index) - 1)),
        [],
      ],
      started: all,
      concurrency: width,
    });
    for (const index of all) {
      graph.open(index);
    }
    await eventually(() => graph.running.has(all.length));
    graph.open(all.length);
    await graph.done;
    expect(graph.most()).toBe(width);
  });
});
