/** What `_decisions.ts`, by which `_two-hosts.ts` judges a closed call, takes for a reason. */

import { describe, expect, it } from 'bun:test';
import { Decisions } from './_decisions';

const CALL = 'a:ask-0@1.0';
const SKIPPED = 'Skipped: a new message arrived before this tool call ran.';
const CUT = 'Interrupted while it was running. It may have taken effect.';
const ONCE_BEGUN =
  'Skipped: a new message arrived while this tool call was open. It may have taken effect.';
const MAY_HAVE_RUN = `the model was told that ${CALL} may have run, which nobody had allowed`;
const UNSHOWN = `the model was told that ${CALL} was skipped, and shown no new message`;
const CLOSED = `A0 closed ${CALL}, which nobody had answered, for no reason`;

/** The model asked for the call when it had heard these. */
function asked(heard: ReadonlyArray<string>): {
  decisions: Decisions;
  problems: string[];
} {
  const problems: string[] = [];
  const decisions = new Decisions((problem) => problems.push(problem));
  decisions.ask(1, heard);
  return {
    decisions,
    problems,
  };
}

function close(
  decisions: Decisions,
  known: ReadonlyArray<string>,
  {
    copies = 1,
    isStopped = false,
  }: {
    copies?: number;
    isStopped?: boolean;
  } = {},
): void {
  decisions.skip(
    {
      host: 'A0',
      about: 'turn',
      steers: known.map((text) => ({
        text,
        copies,
      })),
      isStopped,
    },
    CALL,
  );
}

/** Another host took the turn up: what it stored for the call. */
function answerOnNext(decisions: Decisions): void {
  decisions.send('A1', [
    {
      type: 'noetic:decision',
      callId: CALL,
      action: 'deny',
    },
  ]);
  decisions.land('A1', 'turn', CALL, {
    resolution: {
      action: 'deny',
    },
  });
}

describe('a held call that a host closed before it died', () => {
  it('had no reason when there was no steer', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, []);
    expect(problems).toEqual([
      CLOSED,
    ]);
  });

  it('had no reason when the only steer was heard before the call was asked for', () => {
    const { decisions, problems } = asked([
      'ask-0',
      'say-1',
    ]);
    close(decisions, [
      'say-1',
    ]);
    expect(problems).toEqual([
      CLOSED,
    ]);
  });

  it('had no reason when the next host does not show the model the steer', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    decisions.tell(CALL, SKIPPED, [
      'ask-0',
    ]);
    expect(problems).toEqual([
      UNSHOWN,
    ]);
  });

  it('had one when the next host shows the steer', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    decisions.tell(CALL, SKIPPED, [
      'ask-0',
      'say-1',
    ]);
    decisions.checkEnd(() => false);
    expect(problems).toEqual([]);
  });

  it('had one when a second copy of a steer that was heard comes', () => {
    const { decisions, problems } = asked([
      'ask-0',
      'say-1',
    ]);
    close(
      decisions,
      [
        'say-1',
      ],
      {
        copies: 2,
      },
    );
    decisions.tell(CALL, SKIPPED, [
      'ask-0',
      'say-1',
      'say-1',
    ]);
    expect(problems).toEqual([]);
  });

  it('had one when the next host has no steer to show, and asks about the call again', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    answerOnNext(decisions);
    decisions.tell(CALL, 'Tool call denied', [
      'ask-0',
    ]);
    decisions.checkEnd(() => false);
    expect(problems).toEqual([]);
  });

  it('had no reason when no steer was known, also when the next host asks about it again', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, []);
    answerOnNext(decisions);
    decisions.tell(CALL, 'Tool call denied', [
      'ask-0',
    ]);
    expect(problems).toEqual([
      CLOSED,
    ]);
  });

  it('is asked for anew when the turn is to run from the top', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    decisions.restart('turn');
    decisions.checkEnd(() => false);
    expect(problems).toEqual([]);
  });

  it('is not explained by another turn that is to run from the top', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    decisions.restart('other');
    decisions.checkEnd(() => false);
    expect(problems).toEqual([
      CLOSED,
    ]);
  });

  it('had no reason when no steer was known, also when the turn then runs from the top', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, []);
    decisions.restart('turn');
    decisions.checkEnd(() => false);
    expect(problems).toEqual([
      CLOSED,
    ]);
  });

  it('had no reason when it was answered on the host that closed it', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    decisions.send('A0', [
      {
        type: 'noetic:decision',
        callId: CALL,
        action: 'deny',
      },
    ]);
    decisions.land('A0', 'turn', CALL, {
      resolution: {
        action: 'deny',
      },
    });
    expect(problems).toEqual([
      CLOSED,
    ]);
  });

  it.each([
    'Tool call denied',
    SKIPPED,
  ])('had no reason when an interrupt that its host was sent did not end the turn: %s', (told) => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [], {
      isStopped: true,
    });
    expect(problems).toEqual([]);
    decisions.tell(CALL, told, [
      'ask-0',
      'say-1',
    ]);
    expect(problems).toEqual([
      CLOSED,
    ]);
  });

  it('had one when an interrupt that its host was sent ended the turn', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [], {
      isStopped: true,
    });
    decisions.stop('turn');
    // The next turn tells of it, with the message that interrupted.
    decisions.tell(CALL, SKIPPED, [
      'ask-0',
      'say-1',
    ]);
    decisions.checkEnd((about) => about === 'turn');
    expect(problems).toEqual([]);
  });

  it('had one when the host died before it ended the turn, and the next host asks again', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [], {
      isStopped: true,
    });
    answerOnNext(decisions);
    decisions.tell(CALL, 'Tool call denied', [
      'ask-0',
    ]);
    decisions.checkEnd(() => false);
    expect(problems).toEqual([]);
  });

  it.each([
    CUT,
    ONCE_BEGUN,
  ])('may not be told to have run: %p', (output) => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    decisions.tell(CALL, output, [
      'ask-0',
      'say-1',
    ]);
    expect(problems).toEqual([
      MAY_HAVE_RUN,
    ]);
  });

  it('may be told to have run once a person has answered it', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    answerOnNext(decisions);
    decisions.tell(CALL, CUT, [
      'ask-0',
      'say-1',
    ]);
    expect(problems).toEqual([]);
  });

  it('had no reason when the model is told something else', () => {
    const { decisions, problems } = asked([
      'ask-0',
    ]);
    close(decisions, [
      'say-1',
    ]);
    decisions.tell(CALL, 'Tool call denied', [
      'ask-0',
      'say-1',
    ]);
    expect(problems).toEqual([
      CLOSED,
    ]);
  });
});

it('a call that nobody saw closed was not skipped when the model is shown no message', () => {
  const { decisions, problems } = asked([
    'ask-0',
  ]);
  decisions.tell(CALL, SKIPPED, [
    'ask-0',
  ]);
  expect(problems).toEqual([
    UNSHOWN,
  ]);
});
