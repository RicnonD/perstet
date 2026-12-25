import { describe, expect, it } from 'vitest';
import type { EffectEntry, Evidence, JournalEntry, StoredEvent, StoredExecution } from './chaos/evidence.js';
import { expectedOutput } from './chaos/pedido.js';
import { type Rule, verify } from './chaos/verify.js';

const input = { id: 'p1', valor: 5 };
const LEASE_MS = 600;

function event(seq: number, type: string, stepKey: string | null = null, payload: unknown = null): StoredEvent {
  // Um evento a cada 1000 ms: cada lease vence bem antes do evento seguinte.
  return { seq, type, stepKey, payload: payload === null ? null : JSON.stringify(payload), createdAt: seq * 1_000 };
}

function effect(stepKey: string, token: number, startedSeq: number, changes: Partial<EffectEntry> = {}): EffectEntry {
  return {
    type: 'effect',
    executionId: 'p1',
    stepKey,
    idempotencyKey: `chave-${stepKey}`,
    token,
    startedSeq,
    ownerToken: token,
    leaseExpiresAt: startedSeq * 1_000 + LEASE_MS,
    alreadyCompleted: false,
    ...changes,
  };
}

/**
 * Uma execução correta que passou por tudo: o worker 1 morreu entre o efeito de "cobrar" e a conclusão, o 2 registrou
 * uma falha em "enviar" e o 3 terminou.
 */
const execution: StoredExecution = {
  id: 'p1',
  status: 'COMPLETED',
  leaseToken: 3,
  leaseExpiresAt: null,
  events: [
    event(1, 'WORKFLOW_STARTED', null, input),
    event(2, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 1 }),
    event(3, 'STEP_STARTED', 'reservar'),
    event(4, 'STEP_COMPLETED', 'reservar', 156),
    event(5, 'STEP_STARTED', 'cobrar'),
    event(6, 'ATTEMPT_FAILED', null, { attempt: 1, error: { name: 'LeaseExpiredError' } }),
    event(7, 'ATTEMPT_STARTED', null, { attempt: 2, leaseToken: 2 }),
    event(8, 'STEP_STARTED', 'cobrar'),
    event(9, 'STEP_COMPLETED', 'cobrar', 4838),
    event(10, 'STEP_STARTED', 'enviar'),
    event(11, 'ATTEMPT_FAILED', null, { attempt: 1, error: { name: 'InjectedError' } }),
    event(12, 'ATTEMPT_STARTED', null, { attempt: 2, leaseToken: 3 }),
    event(13, 'STEP_STARTED', 'enviar'),
    event(14, 'STEP_COMPLETED', 'enviar', 149981),
    event(15, 'WORKFLOW_COMPLETED', null, expectedOutput(input)),
  ],
};

const journal: readonly JournalEntry[] = [
  effect('reservar', 1, 3),
  effect('cobrar', 1, 5),
  effect('cobrar', 2, 8),
  effect('enviar', 2, 10),
  { type: 'failed', executionId: 'p1', token: 2 },
  effect('enviar', 3, 13),
];

const killedWorker = { worker: 1, killed: true, code: null, signal: 'SIGKILL', stderr: '' } as const;

const evidence: Evidence = {
  inputs: [input],
  executions: [execution],
  journal,
  exits: [killedWorker],
  corruption: [],
};

function withExecution(changes: Partial<StoredExecution>): Evidence {
  return { ...evidence, executions: [{ ...execution, ...changes }] };
}

function withEvents(change: (events: readonly StoredEvent[]) => readonly StoredEvent[]): Evidence {
  return withExecution({ events: change(execution.events) });
}

/** Troca, tira ou acrescenta eventos e renumera, para que a única anomalia seja a do teste. */
function renumber(events: readonly StoredEvent[]): StoredEvent[] {
  return events.map((stored, index) => ({ ...stored, seq: index + 1 }));
}

function replaceEvent(seq: number, changes: Partial<StoredEvent>): Evidence {
  return withEvents((events) => events.map((stored) => (stored.seq === seq ? { ...stored, ...changes } : stored)));
}

function replaceEffect(startedSeq: number, changes: Partial<EffectEntry>): Evidence {
  return {
    ...evidence,
    journal: journal.map((entry) =>
      entry.type === 'effect' && entry.startedSeq === startedSeq ? { ...entry, ...changes } : entry,
    ),
  };
}

function addToJournal(...entries: JournalEntry[]): Evidence {
  return { ...evidence, journal: [...journal, ...entries] };
}

function brokenRules(altered: Evidence): Rule[] {
  return [...new Set(verify(altered).violations.map((violation) => violation.rule))];
}

it('aceita uma execução correta e conta o que aconteceu com ela', () => {
  expect(verify(evidence)).toEqual({
    violations: [],
    stats: {
      executions: 1,
      completedSteps: 3,
      effects: 5,
      repeatedSteps: 2,
      staleEffects: 0,
      expiredLeases: 1,
      recordedFailures: 1,
      lostLeases: 0,
      busyWarnings: 0,
    },
  });
});

describe('falsificações que o verificador precisa detectar', () => {
  const cases: readonly (readonly [string, Rule, Evidence])[] = [
    [
      'um passo recomeça depois de concluído',
      'completed-step-reran',
      withEvents((events) => renumber([...events.slice(0, 14), event(0, 'STEP_STARTED', 'enviar'), ...events.slice(14)])),
    ],
    [
      'um passo é concluído duas vezes',
      'completed-step-reran',
      withEvents((events) =>
        renumber([...events.slice(0, 14), event(0, 'STEP_COMPLETED', 'enviar', 1), ...events.slice(14)]),
      ),
    ],
    [
      'o dono atual dispara o efeito de um passo já concluído',
      'completed-step-reran',
      replaceEffect(13, { alreadyCompleted: true }),
    ],
    [
      'um efeito se diz atrasado, mas seu token é o de quem concluiu o passo',
      'completed-step-reran',
      replaceEffect(8, { alreadyCompleted: true, ownerToken: 3 }),
    ],
    [
      'um efeito se diz atrasado, mas naquele instante o lease ainda era dele',
      'completed-step-reran',
      replaceEffect(5, { alreadyCompleted: true, ownerToken: 1 }),
    ],
    [
      'um efeito viu uma conclusão que sumiu do histórico',
      'completed-step-reran',
      {
        ...withEvents((events) => events.slice(0, 8)),
        journal: [...journal.slice(0, 2), effect('cobrar', 2, 8, { alreadyCompleted: true })],
      },
    ],
    [
      'a chave de idempotência muda entre as tentativas',
      'idempotency-key',
      replaceEffect(8, { idempotencyKey: 'outra' }),
    ],
    [
      'dois passos usam a mesma chave de idempotência',
      'idempotency-key',
      replaceEffect(3, { idempotencyKey: 'chave-enviar' }),
    ],
    [
      'um passo concluído não tem efeito registrado',
      'effects-match-history',
      { ...evidence, journal: journal.slice(1) },
    ],
    [
      'a tentativa que concluiu o passo não registrou efeito, embora uma anterior tenha registrado',
      'effects-match-history',
      { ...evidence, journal: journal.filter((entry) => !(entry.type === 'effect' && entry.startedSeq === 8)) },
    ],
    ['o log de efeitos está vazio', 'effects-match-history', { ...evidence, journal: [] }],
    ['um efeito aponta para uma posição sem evento', 'effects-match-history', replaceEffect(5, { startedSeq: 99 })],
    [
      'um efeito aponta para um evento que não é STEP_STARTED',
      'effects-match-history',
      replaceEffect(5, { startedSeq: 4 }),
    ],
    [
      'um efeito aponta para o STEP_STARTED de outro passo',
      'effects-match-history',
      replaceEffect(5, { stepKey: 'reservar' }),
    ],
    [
      'um efeito tem um token diferente do de seu STEP_STARTED',
      'effects-match-history',
      replaceEffect(5, { token: 2, ownerToken: 2 }),
    ],
    ['um STEP_STARTED dispara dois efeitos', 'effects-match-history', addToJournal(effect('enviar', 3, 13))],
    [
      'há efeito de uma execução que não existe',
      'effects-match-history',
      addToJournal(effect('enviar', 1, 3, { executionId: 'p9', idempotencyKey: 'p9' })),
    ],
    ['falta uma posição no histórico', 'gapless-seq', replaceEvent(15, { seq: 16 })],
    [
      'o token se repete',
      'token-grows',
      replaceEvent(12, { payload: JSON.stringify({ attempt: 2, leaseToken: 2 }) }),
    ],
    [
      'o token pula um número: houve uma aquisição sem registro',
      'token-grows',
      withExecution({
        leaseToken: 4,
        events: execution.events.map((stored) =>
          stored.seq === 12 ? { ...stored, payload: JSON.stringify({ attempt: 2, leaseToken: 4 }) } : stored,
        ),
      }),
    ],
    ['o token da fila não é o da última tentativa', 'token-grows', withExecution({ leaseToken: 4 })],
    ['um efeito viu um token menor que o seu', 'token-grows', replaceEffect(8, { ownerToken: 1 })],
    [
      'uma tentativa começa sem a anterior ter terminado',
      'no-overlap',
      withEvents((events) => events.map((stored) => (stored.seq === 6 ? event(6, 'STEP_STARTED', 'cobrar') : stored))),
    ],
    [
      'a anterior diz que devolveu a execução, mas já não tinha o lease',
      'no-overlap',
      {
        ...withEvents((events) =>
          events.map((stored) => (stored.seq === 6 ? event(6, 'STEP_STARTED', 'cobrar') : stored)),
        ),
        journal: [...journal, { type: 'release', executionId: 'p1', token: 1, held: false }],
      },
    ],
    [
      'um passo é gravado fora de qualquer tentativa',
      'no-overlap',
      withEvents((events) => renumber([...events.slice(0, 11), event(0, 'STEP_STARTED', 'enviar'), ...events.slice(11)])),
    ],
    ['um lease é tomado antes de vencer', 'no-overlap', replaceEffect(5, { leaseExpiresAt: 6_001 })],
    [
      'uma tentativa que perdeu o lease registra falha na tentativa de outra',
      'no-overlap',
      addToJournal({ type: 'failed', executionId: 'p1', token: 1 }),
    ],
    [
      'duas tentativas disputam a mesma posição do histórico',
      'no-overlap',
      addToJournal({ type: 'warning', name: 'HistoryConflictError', message: '' }),
    ],
    ['uma execução não termina', 'final-result', withExecution({ status: 'PENDING' })],
    ['uma execução termina com o lease preso', 'final-result', withExecution({ leaseExpiresAt: 1 })],
    ['o resultado final está errado', 'final-result', replaceEvent(15, { payload: '1' })],
    ['falta WORKFLOW_COMPLETED', 'final-result', withEvents((events) => events.slice(0, 14))],
    [
      'a execução termina sem passar por todos os passos',
      'final-result',
      withEvents((events) => renumber(events.filter((stored) => stored.stepKey !== 'enviar'))),
    ],
    ['uma execução pedida não existe no banco', 'final-result', { ...evidence, executions: [] }],
    ['existe uma execução que ninguém pediu', 'final-result', { ...evidence, inputs: [] }],
    [
      'o SQLite aponta corrupção',
      'integrity',
      { ...evidence, corruption: ['row 7 missing from index executions_pending'] },
    ],
    [
      'uma tentativa falha por um motivo que o teste não provocou',
      'unexpected-failure',
      replaceEvent(11, { payload: JSON.stringify({ attempt: 1, error: { name: 'TypeError', message: 'x' } }) }),
    ],
    [
      'um worker cai sozinho, embora a fila tenha esvaziado',
      'unexpected-failure',
      { ...evidence, exits: [killedWorker, { ...killedWorker, killed: false, code: 70, signal: null }] },
    ],
    [
      'um worker sai com erro antes de receber o SIGKILL',
      'unexpected-failure',
      { ...evidence, exits: [{ ...killedWorker, code: 70, signal: null }] },
    ],
    [
      'um worker é morto por outro programa',
      'unexpected-failure',
      { ...evidence, exits: [{ ...killedWorker, killed: false }] },
    ],
    [
      'o worker avisa um erro que o teste não provocou',
      'unexpected-failure',
      addToJournal({ type: 'warning', name: 'TypeError', message: 'x is not a function' }),
    ],
  ];

  it.each(cases)('%s', (_name, rule, altered) => {
    expect(brokenRules(altered)).toContain(rule);
  });
});

describe('situações permitidas', () => {
  it('um worker que já perdeu o lease dispara o efeito tarde, e isso é contado à parte (ADR 0003)', () => {
    const result = verify(replaceEffect(5, { ownerToken: 2, alreadyCompleted: true }));

    expect(result.violations).toEqual([]);
    expect(result.stats.staleEffects).toBe(1);
  });

  it('um worker devolve a execução à fila, e outro começa sem que haja uma falha registrada', () => {
    const released: Evidence = {
      ...withEvents((events) =>
        renumber([
          ...events.slice(0, 2),
          event(0, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 2 }),
          ...events.slice(2, 5),
          event(0, 'STEP_COMPLETED', 'cobrar', 4838),
          event(0, 'STEP_STARTED', 'enviar'),
          event(0, 'STEP_COMPLETED', 'enviar', 149981),
          ...events.slice(14),
        ]),
      ),
      journal: [
        { type: 'release', executionId: 'p1', token: 1, held: true },
        effect('reservar', 2, 4),
        effect('cobrar', 2, 6),
        effect('enviar', 2, 8),
      ],
    };

    expect(verify({ ...released, executions: released.executions.map((e) => ({ ...e, leaseToken: 2 })) })).toMatchObject(
      { violations: [] },
    );
  });

  it('avisos de lease perdido e de banco ocupado são contados', () => {
    const result = verify(
      addToJournal(
        { type: 'warning', name: 'LeaseLostError', message: '' },
        { type: 'warning', name: 'StoreBusyError', message: '' },
      ),
    );

    expect(result.violations).toEqual([]);
    expect(result.stats).toMatchObject({ lostLeases: 1, busyWarnings: 1 });
  });
});
