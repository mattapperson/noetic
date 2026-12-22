/** The delay before connecting again, by failed attempt: 1 s, doubling to 30 s. */
export function backoffMs(attempt: number): number {
  return Math.min(3e4, 1e3 * 2 ** attempt);
}
