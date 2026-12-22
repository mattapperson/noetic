import { expect, it } from 'bun:test';
import { connectionCeilingOf, setConnectionCeiling } from '../../src/builders/connection-ceiling';
import { runCode } from '../../src/builders/step-builders';
import { stepMark } from '../../src/util/step-mark';

const plain = () =>
  runCode({
    id: 'a',
    execute: async () => 'a',
  });

it('keeps a mark on a copy of the step, apart from other marks and from its fields', () => {
  const mark = stepMark<string>('one');
  const other = stepMark<string>('one');
  const step = plain();
  mark.set(step, 'kept');
  const copy = {
    ...step,
    id: 'b',
  };
  expect(mark.of(copy)).toBe('kept');
  expect(other.of(copy)).toBeUndefined();
  expect(Object.keys(copy)).toEqual(Object.keys(plain()));
  expect(mark.of(plain())).toBeUndefined();
});

it('keeps the ceiling on a document node’s connections when the node is copied', () => {
  const step = plain();
  setConnectionCeiling(step, []);
  expect(
    connectionCeilingOf({
      ...step,
    }),
  ).toEqual([]);
});
