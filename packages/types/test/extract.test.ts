import { expect, test } from 'bun:test';
import { WorkflowDocumentSchema } from '../src';

const fields = {
  name: {
    type: 'text',
  },
};
const MiB = 1024 * 1024;

function read(options: Record<string, unknown>) {
  return WorkflowDocumentSchema.safeParse({
    version: 1,
    root: {
      kind: 'extract',
      id: 'read',
      fields,
      ...options,
    },
  }).success;
}

function images(...sizes: number[]) {
  return Object.fromEntries(
    sizes.map((size, i) => [
      `scan-${i}`,
      {
        format: 'png',
        dataBase64: Buffer.alloc(size).toString('base64'),
      },
    ]),
  );
}

test('checks image count and decoded size around each limit', () => {
  for (const delta of [
    -1,
    0,
    1,
  ]) {
    expect(
      read({
        assets: images(...Array<number>(4 + delta).fill(3)),
      }),
    ).toBe(delta <= 0);
    expect(
      read({
        assets: images(4 * MiB + delta),
      }),
    ).toBe(delta <= 0);
    expect(
      read({
        assets: images(4 * MiB, 3 * MiB, MiB + delta),
      }),
    ).toBe(delta <= 0);
  }
});

test('checks precision, range and scale for extraction fields', () => {
  const accepts = (field: Record<string, unknown>) =>
    read({
      fields: {
        value: field,
      },
    });
  for (const decimals of [
    5,
    6,
    7,
  ]) {
    expect(
      accepts({
        type: 'number',
        decimals,
      }),
    ).toBe(decimals <= 6);
  }
  expect(
    accepts({
      type: 'number',
      integer: true,
      decimals: 1,
    }),
  ).toBe(false);
  expect(
    accepts({
      type: 'list',
      items: 'text',
      decimals: 0,
    }),
  ).toBe(false);
  expect(
    accepts({
      type: 'list',
      items: 'number',
      decimals: 0,
    }),
  ).toBe(true);
  for (const step of [
    2,
    3,
    4,
  ]) {
    expect(
      accepts({
        type: 'estimate',
        min: 1,
        max: 4,
        step,
      }),
    ).toBe(step <= 3);
    expect(
      accepts({
        type: 'estimate',
        min: '2026-12-01',
        max: '2026-12-04',
        step,
      }),
    ).toBe(step <= 3);
  }
  expect(
    accepts({
      type: 'estimate',
      min: 0,
      max: 3,
      scale: 'log',
    }),
  ).toBe(false);
  expect(
    accepts({
      type: 'estimate',
      min: 1,
      max: 3,
      scale: 'log',
    }),
  ).toBe(true);
  expect(
    accepts({
      type: 'estimate',
      min: 2,
      max: 1,
    }),
  ).toBe(false);
  expect(
    accepts({
      type: 'estimate',
      min: '2026-12-01',
      max: '2026-12-04',
      step: 'month',
    }),
  ).toBe(false);
  expect(
    accepts({
      type: 'estimate',
      min: '2026-12-01',
      max: '2027-01-01',
      step: 'month',
    }),
  ).toBe(true);
  for (const horizon of [
    63,
    64,
    65,
  ]) {
    expect(
      accepts({
        type: 'forecast',
        min: 1,
        max: 4,
        interval: 'day',
        horizon,
      }),
    ).toBe(horizon <= 64);
  }
});

test('checks image names in text and field instructions', () => {
  const assets = images(3, 3);
  expect(
    read({
      assets,
      state: 'Read scan-0 next to scan-1',
    }),
  ).toBe(true);
  expect(
    read({
      assets,
      state: 'Read scan-0',
    }),
  ).toBe(false);
  expect(
    read({
      assets,
      state: 'scan-0',
    }),
  ).toBe(false);
  expect(
    read({
      assets,
      fields: {
        name: {
          type: 'text',
          instructions: 'scan-1',
        },
      },
    }),
  ).toBe(false);
});
