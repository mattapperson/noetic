import { describe, expect, it } from 'bun:test';
import { letsGoOfAgent } from '../src/index';

describe('letsGoOfAgent', () => {
  it.each([
    'turn_cut',
    'acp_link_lost',
    'lease_lost: another harness took the turn',
  ])('lets go for %j', (reason) => {
    expect(letsGoOfAgent(reason)).toBe(true);
  });

  it.each([
    'interrupted',
    'parked',
    'lease_lost',
    '',
    undefined,
    new Error('turn_cut'),
  ])('stops for %p', (reason) => {
    expect(letsGoOfAgent(reason)).toBe(false);
  });
});
