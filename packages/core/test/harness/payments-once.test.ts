/**
 * Nothing that has a lasting effect is done twice unless a person said so, whatever way the code
 * comes back to it (spec 23a § Actions that no step came to): programs of steps, agents and tools
 * whose hosts die.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { Death, Play } from './_payments';
import { faultsOf, play, randomCoder, randomOf, randomProgram } from './_payments';
import { quickLooks } from './_worker';

quickLooks();

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

interface Case {
  readonly name: string;
  readonly program: string;
  readonly deaths: ReadonlyArray<Death>;
  /** How many payments go out, and how many questions are asked, if each is answered with `output`. */
  readonly paid: number;
  readonly asked: number;
}

const CASES: ReadonlyArray<Case> = [
  {
    name: 'an agent with a new prompt, whose tool was cut off',
    program: 'agent1~i[tool2=ann]',
    deaths: [
      {
        paid: 2,
      },
    ],
    paid: 1,
    asked: 1,
  },
  {
    name: 'an agent with a new prompt, whose tool runs a step that was cut off',
    program: 'agent1~i[code2[tool3=ann]]',
    deaths: [
      {
        paid: 3,
      },
    ],
    paid: 1,
    asked: 1,
  },
  {
    name: 'an agent with a new prompt, whose tool runs a step that finished',
    program: 'agent1~i[code2[tool3=ann]]',
    deaths: [
      {
        done: 3,
      },
    ],
    paid: 1,
    asked: 0,
  },
  {
    name: 'an agent with a new prompt that had finished',
    program: 'agent1~i[tool2=ann code3[tool4=bob once5=eve]]',
    deaths: [
      {
        done: 1,
      },
    ],
    paid: 3,
    asked: 0,
  },
  {
    name: 'two tools side by side in a step with a new input, both cut off',
    program: 'paths1~i{code2[tool3=ann] code4[tool5=bob]}',
    deaths: [
      {
        paid: 5,
      },
    ],
    paid: 2,
    asked: 2,
  },
  {
    name: 'two tools in a step with a new input, both finished',
    program: 'code1~i[tool2=ann tool3=bob]',
    deaths: [
      {
        done: 3,
      },
    ],
    paid: 2,
    asked: 0,
  },
  {
    name: 'a `once` operation that was refused, beneath a step that fails',
    program: 'code1^retry[once2=ann!]',
    deaths: [],
    paid: 1,
    asked: 0,
  },
  {
    name: 'a round with a tool and one that runs a step, whose second host has another prompt',
    program: 'code1[agent2~i[tool3=ann code4[tool5=bob]]]',
    deaths: [
      {
        done: 5,
      },
      {
        done: 2,
      },
    ],
    paid: 2,
    asked: 0,
  },
];

describe('a payment whose code comes back another way', () => {
  it.each(
    CASES.flatMap((one) =>
      [
        0,
        6e4,
      ].map((graceMs) => ({
        ...one,
        graceMs,
      })),
    ),
  )('is made once: $name, with a grace of $graceMs', async ({
    program,
    deaths,
    paid,
    asked,
    graceMs,
  }) => {
    const played = await play({
      program,
      deaths,
      graceMs,
      answers: 'output',
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.paid).toHaveLength(paid);
    expect(played.asked).toHaveLength(asked);
  });

  it.each(CASES)('is made again as often as a person allowed it: $name', async ({
    program,
    deaths,
    paid,
    asked,
  }) => {
    const played = await play({
      program,
      deaths,
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.paid).toHaveLength(paid + asked);
    expect(played.asked).toHaveLength(asked);
  });

  it.each([
    'effect',
    'once',
  ])('is made again once a person allowed its path, in a graph with a new input: %s', async (kind) => {
    const program = `code1~i[graph2[${kind}3=ann]]`;
    const played = await play({
      program,
      deaths: [
        {
          paid: 3,
        },
      ],
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.allowedPaths).toBe(1);
    expect(played.paid).toHaveLength(2);
  });

  it('is sent with a key of its own, when an allowed path makes it with a new time', async () => {
    const program = 'graph1[once2=ann@t]';
    const played = await play({
      program,
      deaths: [
        {
          paid: 2,
        },
        {
          paid: 2,
        },
      ],
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.paid).toHaveLength(3);
  });

  it('is asked about when the agent that a person answered for runs once more', async () => {
    const program = 'code1^retry[agent2~i[tool3=ann]]';
    const played = await play({
      program,
      deaths: [
        {
          paid: 3,
        },
      ],
      answers: 'output',
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.paid).toEqual([
      'ann',
    ]);
  });

  it('ends a run whose graph still has paths under way when the code around it fails', async () => {
    const program = 'effect1=ann graph2[agent3[once4=bob]]';
    const played = await play({
      program: `code5{${program}}`,
      deaths: [
        {
          paid: 1,
        },
      ],
    });
    expect(played.end).toContain('connection_outcome_unknown');
  });

  it('gives a payment with a new time its own result, though the step around it is run again', async () => {
    const program = 'code1^retry[child2[once3=ann@t]]';
    const played = await play({
      program,
      deaths: [
        {
          done: 2,
        },
      ],
    });
    expect(faultsOf(program, played)).toEqual([]);
  });

  it('does not pay again when the host dies as soon as a person allowed the payment', async () => {
    const program = 'code1^retry{agent2[tool3=ann once4=bob@t]}';
    for (const answers of [
      'allow',
      'output',
    ] as const) {
      const played = await play({
        program,
        answers,
        deaths: [
          {
            answered: 1,
          },
        ],
      });
      expect(faultsOf(program, played)).toEqual([]);
    }
  });
});

/** A payment, and one that is equal to it, each in a step of its own, whose code comes to the other first. */
const EQUAL = [
  'tool2=both tool3=both',
  'once2=both once3=both',
  'effect2=both effect3=both',
  'tool2=same tool3=same',
  'code2[tool4=both] code3[tool5=both]',
  'child2[once4=both] child3[once5=both]',
  'paths2[effect4=both] paths3[effect5=both]',
  'checks2[tool4=both] checks3[tool5=both]',
  'checks2[once4=both] checks3[once5=both]',
  'agent2[tool4=both] agent3[tool5=both]',
  'agent2[tool4=both] agent3~i[tool5=both]',
  'once2/post=both once3=both',
  'effect2=both effect3/post=both',
] as const;

describe('equal payments of two steps', () => {
  it.each(
    EQUAL.flatMap((parts) =>
      [
        [
          2,
        ],
        [
          3,
        ],
        [
          2,
          3,
        ],
        [
          2,
          2,
          3,
        ],
      ].flatMap((done) =>
        [
          'code1~r',
          'code1~i~r',
        ].map((code) => ({
          program: `${code}[${parts}]`,
          done,
        })),
      ),
    ),
  )('are both made, whichever comes first: $program, hosts die after $done', async ({
    program,
    done,
  }) => {
    const played = await play({
      program,
      deaths: done.map((n) => ({
        done: n,
      })),
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.end).toStartWith('all ');
    expect(played.paid).toHaveLength(2);
    expect(played.asked).toEqual([]);
  });

  it.each(
    EQUAL,
  )('are both made when the first was cut off, and a person knows of it: %s', async (parts) => {
    const program = `code1~r[${parts}]`;
    const [first] = /(?<=(?:tool|once|effect))\d/.exec(parts) ?? [];
    for (const answers of [
      'allow',
      'output',
    ] as const) {
      const played = await play({
        program,
        deaths: [
          {
            paid: Number(first),
          },
        ],
        answers,
      });
      expect(faultsOf(program, played)).toEqual([]);
    }
  });
});

/** What a model calls such a tool by has other characters. */
const WRAPS = [
  'once',
  'effect',
  'gated',
] as const;
const STORED = [
  'plain',
  'swap',
  'guarded',
] as const;

const TOOL_NAMES = [
  'bank/pay',
  'bank.pay',
  'bank pay',
  'bank:pay',
] as const;

describe.each(TOOL_NAMES)("a tool named '%s'", (payTool) => {
  it.each([
    {
      deaths: [
        {
          paid: 2,
        },
      ],
      asked: 1,
    },
    {
      deaths: [
        {
          done: 1,
        },
      ],
      asked: 0,
    },
    {
      deaths: [
        {
          done: 1,
        },
        {
          done: 1,
        },
      ],
      asked: 0,
    },
  ])('pays once for a model that is asked anew: $deaths', async ({ deaths, asked }) => {
    const program = 'agent1~i[tool2=ann]';
    const played = await play({
      program,
      deaths,
      payTool,
      answers: 'output',
    });
    expect(faultsOf(program, played, payTool)).toEqual([]);
    expect(played.paid).toHaveLength(1);
    expect(played.asked).toHaveLength(asked);
  });
});

describe('a payment that gives nothing back', () => {
  it.each([
    'agent1~i[tool2=ann]',
    'agent1[tool2=ann]',
    'code1~i[tool2=ann]',
    'code1~i[once2=ann]',
    'code1~i[effect2=ann]',
    'checks1~i[tool2=ann]',
  ])('is not made again: %s', async (program) => {
    const played = await play({
      program,
      deaths: [
        {
          done: 1,
        },
      ],
      isVoid: true,
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.end).toStartWith('all ');
    expect(played.paid).toHaveLength(1);
    expect(played.asked).toEqual([]);
  });
});

describe('a payment that a person tells the result of', () => {
  it.each(
    [
      'agent1~i[tool2=ann]',
      'agent1[tool2=ann]',
      'code1~i[tool2=ann]',
      'code1~i[agent2~i[tool3=ann]]',
      'paths1~i{tool2=ann tool3=bob}',
      'graph1{code2~i[tool3=ann]}',
    ].flatMap((program) =>
      [
        {
          answered: 1,
        },
        {
          done: 1,
        },
        {
          done: 2,
        },
        {
          done: 3,
        },
      ].map((death) => ({
        program,
        death,
      })),
    ),
  )('is not made again, and told once: $program, the host dies after $death', async ({
    program,
    death,
  }) => {
    const played = await play({
      program,
      deaths: [
        death,
      ],
      isHeld: true,
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.end).toStartWith('all ');
    const due = program.match(/tool/g);
    expect(played.paid).toHaveLength(due?.length ?? 0);
    expect(played.asked).toEqual([]);
    // A question that is still open is there for each host that shows it.
    expect(new Set(played.confirmed).size).toBe(due?.length ?? 0);
  });
});

describe('a step that went on with what another had paid', () => {
  it.each(
    [
      'code1~i^retry[tool2=ann tool3~i=bob]',
      'code1~i^retry[effect2=ann tool3~i=bob]',
      'paths1~i^retry{tool2=ann tool3~i=bob}',
      'agent1~i[code2~i^retry[tool3=ann tool4~i=bob]]',
    ].flatMap((program) =>
      Array.from(
        {
          length: 9,
        },
        (_none, at) => ({
          program,
          write: 30 + at * 3,
        }),
      ),
    ),
  )('does not pay unasked when it is tried again: $program, the host dies at write $write', async ({
    program,
    write,
  }) => {
    const played = await play({
      program,
      deaths: [
        {
          write,
        },
      ],
      answers: 'output',
    });
    // `ann` was paid for good before that, and a person can have said that `bob` was.
    expect(faultsOf(program, played)).toEqual([]);
  });
});

describe('a payment in a verification', () => {
  it.each([
    {
      program: 'child1[checks2[tool3=ann]]',
      deaths: [
        {
          done: 1,
        },
      ],
    },
    {
      program: 'paths1{checks2[effect3=ann]}',
      deaths: [
        {
          done: 1,
        },
      ],
    },
    {
      program: 'child1[checks2[tool3=ann] code4[once5=bob]]',
      deaths: [
        {
          done: 2,
        },
        {
          done: 4,
        },
      ],
    },
    {
      program: 'checks1[tool2=ann] graph3{tool4=bob}',
      deaths: [],
    },
    {
      program: 'checks1[tool2=ann] paths3{checks4[tool5=bob]}',
      deaths: [
        {
          done: 3,
        },
      ],
    },
  ])('is not made again in a child or a path: $program, hosts die after $deaths', async ({
    program,
    deaths,
  }) => {
    const played = await play({
      program,
      deaths,
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.end).toStartWith('all ');
    expect(played.paid).toHaveLength(program.match(/ann|bob/g)?.length ?? 0);
    expect(played.asked).toEqual([]);
  });

  it('is made again once a person allowed it, and once only', async () => {
    const program = 'child1^retry[checks2[tool3~i=ann]]';
    const played = await play({
      program,
      deaths: [
        {
          done: 1,
        },
      ],
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.paid).toHaveLength(2);
    expect(played.asked).toHaveLength(1);
  });
});

/** `SEEDS=4000:200` runs others, 200 from the one with the number 4000. */
const [FIRST, COUNT] = (process.env.SEEDS ?? '1:60').split(':').map(Number);

describe('a payment that a coding agent calls for', () => {
  it.each([
    // The agent is asked anew, in a session that gives its calls other ids.
    {
      program: 'coder1~i[tool2=ann once3=bob]',
      part: 3,
      paid: 2,
      asked: 0,
    },
    {
      program: 'coder1~i[tool2=ann once3=bob]',
      part: 2,
      paid: 2,
      asked: 1,
    },
    {
      program: 'coder1~i[code2[tool3=ann effect4=bob]]',
      part: 3,
      paid: 2,
      asked: 1,
    },
    {
      program: 'code1~i[coder2~i[tool3=ann]]',
      part: 3,
      paid: 1,
      asked: 1,
    },
  ])('is made once, though its host died: $program, as part $part was paid', async ({
    program,
    part,
    paid,
    asked,
  }) => {
    const played = await play({
      program,
      deaths: [
        {
          paid: part,
        },
      ],
      answers: 'output',
    });
    expect({
      faults: faultsOf(program, played),
      paid: played.paid.length,
      asked: played.asked.length,
    }).toEqual({
      faults: [],
      paid,
      asked,
    });
  });

  it('goes on at once when a person lets its path run again', async () => {
    const program = 'graph1[coder2[effect3=ann]]';
    const played = await play({
      program,
      deaths: [
        {
          paid: 3,
        },
      ],
    });
    expect(faultsOf(program, played)).toEqual([]);
    expect(played.end).toStartWith('all ');
    // They are asked about the agent, and then about its payment.
    expect(played.allowedPaths).toBe(2);
  });

  it('is there at once for the step above, which waits for nobody', async () => {
    const start = Date.now();
    await play({
      program: 'coder1~i[tool2=ann]',
      deaths: [
        {
          paid: 2,
        },
      ],
      answers: 'output',
    });
    expect(Date.now() - start).toBeLessThan(5e3);
  });
});

/** Equal calls of one agent, whose step is then taken again: by its code, on another host, or both. */
describe.each(STORED)('equal payments that one coding agent calls for, on storage %s', (stored) => {
  const rows = [
    'tool3=both',
    'tool3=both tool4=both',
    'tool3=both tool4=both tool5=both',
  ].flatMap((payments, at) =>
    [
      'allow',
      'output',
    ].flatMap((answers) => [
      {
        program: `code1^retry[coder2[${payments}]]`,
        due: at + 1,
        deaths: [],
        answers,
      },
      ...[
        3,
        4,
        5,
      ]
        .slice(0, at + 1)
        .map((done) => ({
          program: `code1^retry[coder2[${payments}]]`,
          due: at + 1,
          deaths: [
            {
              done,
            },
          ],
          answers,
        })),
    ]),
  );

  it.each(rows)('are each asked about: $program, hosts die after $deaths, $answers', async ({
    program,
    due,
    deaths,
    answers,
  }) => {
    const isAllowed = answers === 'allow';
    const played = await play({
      program,
      deaths,
      answers: isAllowed ? 'allow' : 'output',
      stored,
    });
    expect({
      faults: faultsOf(program, played),
      paid: played.paid.length,
      asked: played.asked.length,
    }).toEqual({
      faults: [],
      paid: isAllowed ? 2 * due : due,
      asked: due,
    });
  });
});

/** A host dies between any two writes, so also after a payment took effect and before that is on record. */
describe.each(STORED)('equal payments of which one is cut off, on storage %s', (stored) => {
  const rows = [
    'tool8=both tool9=both',
    'tool7=both tool8=both tool9=both',
  ].flatMap((payments) => [
    `coder2[${payments}]`,
    `coder2[code3[coder4[${payments}]]]`,
    `agent2[${payments}]`,
    `agent2[code3[coder4[${payments}]]]`,
    payments,
  ]);
  // One of an agent's own, after an equal one of an agent beneath it.
  rows.push('coder2[code3[coder4[tool8=both]] tool9=both]');

  it.each(
    rows.flatMap((parts) => [
      `code1~i[${parts}]`,
      `code1[${parts}]`,
    ]),
  )('are paid again only if a person says so: %s', async (program) => {
    const deaths: Death[] = [
      ...[
        7,
        8,
        9,
      ].flatMap((n) => [
        {
          paid: n,
        },
        {
          done: n,
        },
      ]),
      ...Array.from(
        {
          length: 90,
        },
        (_none, at) => ({
          write: at + 30,
        }),
      ),
    ];
    const faults = await Promise.all(
      deaths.map(async (death) => {
        const played = await play({
          program,
          deaths: [
            death,
          ],
          stored,
        });
        return faultsOf(program, played).map((fault) => `${JSON.stringify(death)}: ${fault}`);
      }),
    );
    expect(faults.flat()).toEqual([]);
  }, 3e4);
});

/** A person lets the path of a payment run again, as the code around its graph failed. Then the host dies. */
describe.each(
  STORED,
)('a payment made again in a path that a person allowed, on storage %s', (stored) => {
  it.each(
    [
      'effect3=ann',
      'gated3=ann',
      'once3=ann',
    ].flatMap((payment) => [
      `code1~i^retry[graph2[${payment}]]`,
      `code1^retry[graph2[${payment}]]`,
    ]),
  )('is on record for the next host: %s', async (program) => {
    const deaths = Array.from(
      {
        length: 290,
      },
      (_none, at): Death => ({
        write: at + 10,
      }),
    );
    const faults = await Promise.all(
      deaths.map(async (death) => {
        const played = await play({
          program,
          deaths: [
            death,
          ],
          stored,
        });
        return faultsOf(program, played).map((fault) => `${JSON.stringify(death)}: ${fault}`);
      }),
    );
    expect(faults.flat()).toEqual([]);
  }, 3e4);
});

describe.each(STORED)('a path that a person lets run again, on storage %s', (stored) => {
  const programs = [
    'paths',
    'graph',
    'loop',
    'code',
  ].flatMap((kind) =>
    [
      '',
      '~i',
    ].flatMap((anew) =>
      [
        'effect3=ann',
        'effect3=ann effect4=bob',
        'effect3~i=ann effect4=bob',
        'once3=ann once4=bob',
      ].flatMap((payments) => [
        {
          program: `graph1{${kind}2${anew}{${payments}}}`,
          deaths: [
            {
              paid: 3,
            },
          ],
        },
        {
          program: `graph1{${kind}2${anew}^retry{${payments}}}`,
          deaths: [],
        },
      ]),
    ),
  );

  it.each(
    programs,
  )('ends, and pays no more than was allowed: $program, hosts die after $deaths', async ({
    program,
    deaths,
  }) => {
    const played = await play({
      program,
      deaths,
      stored,
    });
    expect({
      faults: faultsOf(program, played),
      end: played.end.slice(0, 4),
    }).toEqual({
      faults: [],
      end: 'all ',
    });
  });
});

/** The tool's call and the one in its body are both on record, for one payment. */
describe.each(STORED)('a tool that pays with a call of its own, on storage %s', (stored) => {
  const rows = [
    'code1~i[tool2=both tool3=both]',
    'code1~i[child4[tool2=both] child5[tool3=both]]',
    'agent1~i[tool2=both tool3=both]',
    'agent1~i[tool2=both] agent4[tool3=both]',
    'coder1~i[tool2=both tool3=both]',
    'code1~i[coder4[tool2=both tool3=both tool5=both]]',
    'code1~i^retry[coder4[tool2=both tool3=both]]',
    'code1^retry[agent4[tool2=both tool3=both]]',
  ].flatMap((program) =>
    WRAPS.flatMap((wraps) =>
      [
        'allow',
        'output',
      ].map((answers) => ({
        program,
        wraps,
        answers,
      })),
    ),
  );

  it.each(rows)('makes each that it tells of: $program, $wraps, $answers', async ({
    program,
    wraps,
    answers,
  }) => {
    const deaths = [
      {
        done: 2,
      },
      {
        paid: 2,
      },
      ...Array.from(
        {
          length: 14,
        },
        (_none, at) => ({
          write: 12 + 6 * at,
        }),
      ),
    ];
    const plays = await Promise.all(
      deaths.map(async (death) => {
        const played = await play({
          program,
          deaths: [
            death,
          ],
          answers: answers === 'allow' ? 'allow' : 'output',
          stored,
          wraps,
        });
        return faultsOf(program, played).map((fault) => `${JSON.stringify(death)}: ${fault}`);
      }),
    );
    expect(plays.flat()).toEqual([]);
  }, 3e4);
});

describe('a payment that a person allowed', () => {
  it.each([
    'gated1=ann',
    'gated1~i=ann',
    'code1~i[gated2=ann]',
    'child1[gated2=ann]',
    'agent1[code2[gated3=ann]]',
    'coder1~i[gated2=ann]',
    'paths1{gated2=ann gated3/post=bob}',
  ])('is made on the next host, which does not ask again: %s', async (program) => {
    const played = await play({
      program,
      deaths: [
        {
          answered: 1,
        },
      ],
      answers: 'output',
    });
    expect({
      faults: faultsOf(program, played),
      end: played.end.slice(0, 4),
    }).toEqual({
      faults: [],
      end: 'all ',
    });
  });
});

describe('a random program', () => {
  it.each(
    Array.from(
      {
        length: COUNT ?? 1,
      },
      (_none, at) => (FIRST ?? 1) + at,
    ),
  )('pays once, and asks no more often than it acted: seed %i', async (seed) => {
    const random = randomOf(seed);
    const start = randomProgram(random);
    const deaths = Array.from(
      {
        length: 2,
      },
      (): Death =>
        random() < 0.15
          ? {
              taken: 1 + Math.floor(random() * 8),
            }
          : random() < 0.5
            ? {
                write: 3 + Math.floor(random() * 50),
              }
            : {
                ...(random() < 0.4
                  ? {
                      answered: 1 + Math.floor(random() * 2),
                    }
                  : {
                      [random() < 0.6 ? 'paid' : 'done']: 1 + Math.floor(random() * 8),
                    }),
              },
    );
    const payTool = random() < 0.5 ? 'pay' : TOOL_NAMES[Math.floor(random() * TOOL_NAMES.length)];
    const stored = STORED[Math.floor(random() * STORED.length)];
    const options = {
      deaths,
      payTool,
      // Without `swap` nothing keeps a host from a turn that another one has taken over.
      stored: stored === 'plain' && deaths.some(({ taken }) => taken) ? 'swap' : stored,
      isVoid: random() < 0.25,
      isHeld: random() < 0.15,
      graceMs: random() < 0.5 ? 0 : 20,
      hasSameIds: random() < 0.5,
      answers: () => (random() < 0.5 ? 'allow' : 'output'),
      ...(random() < 0.3 && {
        versions: [
          'v1',
          'v2',
          'v3',
        ],
      }),
    } satisfies Omit<Play, 'program'>;
    const program = random() < 0.3 ? `${start} ${randomCoder(random)}` : start;
    const played = await play({
      ...options,
      program,
      wraps: random() < 0.25 ? WRAPS[Math.floor(random() * WRAPS.length)] : undefined,
    });
    expect({
      program,
      deaths,
      faults: faultsOf(program, played, payTool),
    }).toEqual({
      program,
      deaths,
      faults: [],
    });
  }, 3e4);
});
