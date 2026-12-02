/** Digest an ordered JSON record without storing the data it names. */
export async function jsonDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A JSON round-trip copy of `value`, or `ok: false` when it does not survive one. */
export function jsonCopy(value: unknown):
  | {
      ok: true;
      value: unknown;
    }
  | {
      ok: false;
    } {
  try {
    const json = JSON.stringify(value);
    return json === undefined
      ? {
          ok: false,
        }
      : {
          ok: true,
          value: JSON.parse(json),
        };
  } catch {
    return {
      ok: false,
    };
  }
}
