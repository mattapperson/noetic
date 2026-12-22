/**
 * Between an ACP audio block's media type (`audio/mpeg`) and the format an
 * `input_audio` part names (`mp3`).
 */

const MPEG_SUBTYPE = 'mpeg';
const MP3_FORMAT = 'mp3';

/** The format of an audio media type: its subtype, without parameters or an `x-` prefix. */
export function audioFormatOf(mimeType: string): string {
  const [type = ''] = mimeType.toLowerCase().split(';');
  const subtype = type.trim().replace(/^audio\/(x-)?/, '');
  return subtype === MPEG_SUBTYPE ? MP3_FORMAT : subtype;
}

/** The media type of an audio format. */
export function audioMimeTypeOf(format: string): string {
  return `audio/${format === MP3_FORMAT ? MPEG_SUBTYPE : format}`;
}
