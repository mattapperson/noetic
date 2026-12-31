/**
 * JSON-RPC batches. A 2025-03-26 server may put several messages in one JSON
 * array, and the SDK reads one message at a time, so an array is taken apart
 * before the SDK sees it. No other version sends one. The bridge never sends a
 * batch: a tool call goes out alone, so that it can be recorded alone.
 */

import { ReadBuffer, STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/client';
import { z } from 'zod';

//#region Helpers

const BatchSchema = z.array(z.unknown()).min(1);

const NEWLINE = 0x0a;
const OPEN_BRACKET = 0x5b;

/** The messages of a batch as JSON texts, or `undefined` when `text` is no batch. */
function messagesOf(text: string): string[] | undefined {
  if (!text.trimStart().startsWith('[')) {
    return undefined;
  }
  try {
    return BatchSchema.parse(JSON.parse(text)).map((message) => JSON.stringify(message));
  } catch {
    return undefined;
  }
}

/** Where the first event that ends at or after `from` ends, separator included. */
function eventEnd(text: string, from: number): number | undefined {
  // Two line ends in a row, of any kind. `\r\n` is one.
  const separator = /(?:\r\n|\n|\r(?!\n)){2}/g;
  separator.lastIndex = from;
  return separator.test(text) ? separator.lastIndex : undefined;
}

/** One server-sent event as one for each message of its batch, or as it is. */
function splitEvent(event: string): string {
  if (!/^data: ?\[/m.test(event)) {
    return event;
  }
  const lines = event.split(/\r\n|\n|\r/).filter((line) => line !== '');
  const isData = (line: string): boolean => line.startsWith('data:');
  const messages = messagesOf(
    lines
      .filter(isData)
      .map((line) => line.slice('data:'.length).replace(/^ /, ''))
      .join('\n'),
  );
  if (messages === undefined) {
    return event;
  }
  const fields = lines.filter((line) => !isData(line));
  const isId = (line: string): boolean => line.startsWith('id:');
  return messages
    .map((message, index) => {
      // A stream resumes after the event it names, so only the last of the batch names it.
      const own = index === messages.length - 1 ? fields : fields.filter((line) => !isId(line));
      return `${[
        ...own,
        `data: ${message}`,
      ].join('\n')}\n\n`;
    })
    .join('');
}

/** Takes the text of an event stream in pieces, and gives back each event once it is whole. */
class EventSplitter {
  private pending = '';
  private searched = 0;
  /**
   * Set when an event was given back at a `\r`, so as not to wait for a `\n` that
   * may never come: what to give back if it does.
   */
  private lateNewline: string | undefined;

  take(chunk: string): string {
    let split = '';
    if (this.lateNewline !== undefined && chunk.startsWith('\n')) {
      split = this.lateNewline;
      this.pending = chunk.slice(1);
    } else {
      this.pending += chunk;
    }
    if (chunk !== '') {
      this.lateNewline = undefined;
    }
    let end = eventEnd(this.pending, this.searched);
    while (end !== undefined) {
      const event = this.pending.slice(0, end);
      split += splitEvent(event);
      this.pending = this.pending.slice(end);
      if (this.pending === '' && event.endsWith('\r')) {
        this.lateNewline = split.endsWith('\r') ? '\n' : '';
      }
      end = eventEnd(this.pending, 0);
    }
    // A separator is at most four characters, so three of one may be here already.
    this.searched = Math.max(0, this.pending.length - 3);
    return split;
  }

  /** What is left of an event that never ended. */
  rest(): string {
    return this.pending;
  }
}

/** The same event stream, read only as fast as it is asked for. */
function splitStream(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const events = new EventSplitter();
  return new ReadableStream({
    async pull(controller): Promise<void> {
      let text = '';
      while (text === '') {
        const { done, value } = await reader.read();
        if (done) {
          controller.enqueue(encoder.encode(events.take(decoder.decode()) + events.rest()));
          controller.close();
          return;
        }
        text = events.take(
          decoder.decode(value, {
            stream: true,
          }),
        );
      }
      controller.enqueue(encoder.encode(text));
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

//#endregion

//#region Public API

/** A response whose event stream carries one message in each event. */
export function withoutBatches(response: Response): Response {
  const isStream = response.headers.get('content-type')?.includes('text/event-stream') === true;
  if (!response.ok || response.body === null || !isStream) {
    return response;
  }
  return new Response(splitStream(response.body), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** The SDK's buffer for a stdio server's output, with each batch as one line for each message. */
export class BatchReadBuffer extends ReadBuffer {
  /** The start of a line whose end has not arrived. */
  private pending: Buffer[] = [];
  private pendingLength = 0;

  /** @throws Error when a line is longer than the SDK's own limit. */
  override append(chunk: Buffer): void {
    const end = chunk.lastIndexOf(NEWLINE) + 1;
    if (end > 0) {
      const lines = Buffer.concat([
        ...this.pending,
        chunk.subarray(0, end),
      ]);
      this.pending = [];
      this.pendingLength = 0;
      super.append(splitLines(lines));
    }
    if (end < chunk.length) {
      this.pending.push(chunk.subarray(end));
      this.pendingLength += chunk.length - end;
    }
    if (this.pendingLength > STDIO_DEFAULT_MAX_BUFFER_SIZE) {
      this.clear();
      throw new Error(`A message is longer than ${STDIO_DEFAULT_MAX_BUFFER_SIZE} bytes`);
    }
  }

  override clear(): void {
    this.pending = [];
    this.pendingLength = 0;
    super.clear();
  }
}

/** Whole lines, with each that is a batch taken apart. */
function splitLines(lines: Buffer): Buffer {
  const holdsBatch = lines[0] === OPEN_BRACKET || lines.includes('\n[');
  if (!holdsBatch) {
    return lines;
  }
  return Buffer.from(
    lines
      .toString('utf8')
      .split('\n')
      .flatMap((line) => messagesOf(line) ?? line)
      .join('\n'),
  );
}

//#endregion
