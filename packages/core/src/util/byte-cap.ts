/**
 * Whether `json` fits `cap` UTF-8 bytes. A UTF-16 code unit encodes to between 1 and 3
 * UTF-8 bytes (a surrogate pair is 2 units → 4 bytes, i.e. 2 per unit), so string
 * length brackets the byte count and decides most calls without encoding a megabyte
 * of output just to measure it.
 */
export function fitsByteCap(json: string, cap: number): boolean {
  if (json.length > cap) {
    return false;
  }
  if (json.length * 3 <= cap) {
    return true;
  }
  return new TextEncoder().encode(json).length <= cap;
}
