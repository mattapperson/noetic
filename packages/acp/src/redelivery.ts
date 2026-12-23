/**
 * Handing a tool call from one host's bridge to the next (spec 27 § A local
 * agent outlives its host). The keeper holds the agent's request open when the
 * host answering it goes away, and sends it to the next host marked as one an
 * earlier host may already have acted on.
 */

/** Set by the keeper on a request an earlier host was already given. */
export const REDELIVERED_HEADER = 'x-noetic-redelivered';

/**
 * The event stream that answers one request, split so that only whole events go
 * on to the agent. Until the first real event has passed, nothing but comments
 * has, and another host can still give the answer on the same stream.
 */
export class AnswerStream {
  private pending = '';
  private readonly decoder = new TextDecoder();
  /** An event has been passed on: the answer is this host's to finish. */
  answered = false;

  /** The whole events (and comments) `chunk` completes. */
  push(chunk: Uint8Array): string {
    this.pending += this.decoder.decode(chunk, {
      stream: true,
    });
    const end = this.pending.lastIndexOf('\n\n');
    if (end < 0) {
      return '';
    }
    const whole = this.pending.slice(0, end + 2);
    this.pending = this.pending.slice(end + 2);
    this.answered ||= whole.split('\n').some((line) => line !== '' && !line.startsWith(':'));
    return whole;
  }
}
