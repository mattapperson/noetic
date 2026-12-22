/**
 * Between an ACP audio block's media type (`audio/mpeg`) and the format an
 * `input_audio` part names (`mp3`).
 */

/** Audio subtypes that name a format otherwise than models do, by subtype. */
const FORMAT_OF_SUBTYPE: Record<string, string> = {
  mpeg: 'mp3',
  mpeg3: 'mp3',
  wave: 'wav',
  'vnd.wave': 'wav',
  mp4: 'm4a',
};

/** The registered subtype of each format that is not one itself. */
const SUBTYPE_OF_FORMAT: Record<string, string> = {
  mp3: 'mpeg',
  m4a: 'mp4',
};

/** `key`'s own entry in `table`, or `key` itself. */
function lookUp(table: Record<string, string>, key: string): string {
  return Object.hasOwn(table, key) ? (table[key] ?? key) : key;
}

/** The format of an audio media type: its subtype, without parameters or an `x-` prefix. */
export function audioFormatOf(mimeType: string): string {
  const [type = ''] = mimeType.toLowerCase().split(';');
  const subtype = type.trim().replace(/^audio\/(x-)?/, '');
  return lookUp(FORMAT_OF_SUBTYPE, subtype);
}

/** The media type of an audio format. */
export function audioMimeTypeOf(format: string): string {
  return `audio/${lookUp(SUBTYPE_OF_FORMAT, format)}`;
}
