import { describe, expect, it } from 'vitest';
import type {
  AcquiredEntry,
  EffectEntry,
  ErasingEntry,
  Evidence,
  InsistenceEntry,
  JournalEntry,
  SignalEntry,
  StoredEvent,
  StoredExecution,
  WaitEntry,
} from './chaos/evidence.js';
import { expectedOutput, SIGNAL_KEY, SLEEP_KEY } from './chaos/pedido.js';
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
    version: 1,
    stepKey,
    idempotencyKey: `chave-${stepKey}`,
    token,
    startedSeq,
    ownerToken: token,
    leaseExpiresAt: startedSeq * 1_000 + LEASE_MS,
    alreadyCompleted: false,
    purged: false,
    ...changes,
  };
}

/** Um worker que conhece as duas versões pegou a execução. */
function acquired(token: number, changes: Partial<AcquiredEntry> = {}): AcquiredEntry {
  return { type: 'acquired', executionId: 'p1', token, versions: [1, 2], at: token * 1_000, ...changes };
}

/**
 * Uma execução correta que passou por tudo: o worker 1 morreu entre o efeito de "cobrar" e a conclusão, o 2 registrou
 * uma falha em "enviar" e o 3 terminou.
 */
const execution: StoredExecution = {
  id: 'p1',
  workflowVersion: 1,
  status: 'COMPLETED',
  leaseToken: 3,
  leaseExpiresAt: null,
  purgedAt: null,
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
  acquired(1),
  acquired(2),
  acquired(3),
];

const killedWorker = { name: 'worker 1', killed: true, crashed: false, code: null, signal: 'SIGKILL', stderr: '' } as const;

const evidence: Evidence = {
  inputs: [input],
  executions: [execution],
  signals: [],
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

/** Troca a anotação de quem pegou a execução com este token. Sem `entry`, a apaga. */
function replaceAcquired(token: number, entry?: AcquiredEntry): Evidence {
  return {
    ...evidence,
    journal: journal.flatMap((other) => (other.type === 'acquired' && other.token === token ? (entry ?? []) : other)),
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
      suspensions: 0,
      wokenBySignal: 0,
      earlySignals: 0,
      timeouts: 0,
      duplicateSignals: 0,
      lateSignals: 0,
      interruptedWaits: 0,
      newVersion: 0,
      passedOver: 0,
      handedOver: 0,
      purged: 0,
      kept: 1,
      interruptedPurges: 0,
      purgedInsistences: 0,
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
      { ...evidence, corruption: ['row 7 missing from index executions_ready'] },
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
      'uma limpeza registra a própria queda, mas sobrevive e sai com erro',
      'unexpected-failure',
      { ...evidence, exits: [{ ...killedWorker, name: 'limpeza 1', killed: false, crashed: true, code: 70, signal: null }] },
    ],
    [
      'o worker avisa um erro que o teste não provocou',
      'unexpected-failure',
      addToJournal({ type: 'warning', name: 'TypeError', message: 'x is not a function' }),
    ],
    ['um passo roda com o código de outra versão', 'own-version', replaceEffect(8, { version: 2 })],
    ['a execução muda de versão no banco', 'own-version', withExecution({ workflowVersion: 2 })],
    [
      'um worker pega uma execução de uma versão que não conhece',
      'known-version',
      replaceAcquired(2, acquired(2, { versions: [2] })),
    ],
    [
      'uma tentativa grava algo, mas ninguém anotou quem a pegou',
      'known-version',
      replaceAcquired(3),
    ],
  ];

  it.each(cases)('%s', (_name, rule, altered) => {
    expect(brokenRules(altered)).toContain(rule);
  });
});

describe('versões', () => {
  const newInput = { ...input, versao: 2 } as const;
  /** A versão 2 cobra antes de reservar. */
  const steps = ['cobrar', 'reservar', 'enviar'];
  const newExecution: StoredExecution = {
    ...execution,
    workflowVersion: 2,
    leaseToken: 1,
    events: renumber([
      event(1, 'WORKFLOW_STARTED', null, newInput),
      event(2, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 1 }),
      ...steps.flatMap((step) => [event(0, 'STEP_STARTED', step), event(0, 'STEP_COMPLETED', step, 1)]),
      event(9, 'WORKFLOW_COMPLETED', null, expectedOutput(newInput)),
    ]).map((stored) => ({ ...stored, createdAt: stored.seq * 1_000 })),
  };
  const correct: Evidence = {
    ...evidence,
    inputs: [newInput],
    executions: [newExecution],
    journal: [...steps.map((step, index) => effect(step, 1, 3 + 2 * index, { version: 2 })), acquired(1)],
  };
  /** Outra execução, pega por alguém enquanto a `p1` estava na fila, dos 1.000 aos 2.000 ms. */
  const elsewhere = (changes: Partial<AcquiredEntry>) => acquired(1, { executionId: 'p9', at: 1_500, ...changes });

  it('aceita uma execução da versão nova, que tem outra ordem de passos e outro resultado', () => {
    const verdict = verify(correct);

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ executions: 1, newVersion: 1, passedOver: 0, handedOver: 0 });
    expect(expectedOutput(newInput)).not.toBe(expectedOutput(input));
  });

  it('reprova uma execução da versão nova que terminou como a antiga', () => {
    expect(brokenRules({ ...evidence, inputs: [newInput] })).toEqual(expect.arrayContaining(['final-result', 'own-version']));
  });

  it.each([
    ['um worker que não conhece a versão pegou outra', { versions: [1] }, 1],
    ['um worker que a conhece pegou outra', { versions: [1, 2] }, 0],
    ['um worker que não a conhece pegou outra antes de ela nascer', { versions: [1], at: 999 }, 0],
    ['um worker que não a conhece pegou outra depois de ela sair da fila', { versions: [1], at: 2_001 }, 0],
  ])('conta como deixada para trás a execução na fila quando %s', (_name, changes, passedOver) => {
    const verdict = verify({ ...correct, journal: [...correct.journal, elsewhere(changes)] });

    expect(verdict.stats).toMatchObject({ passedOver });
  });

  it('conta a execução que passou por workers com conjuntos diferentes de versões', () => {
    const verdict = verify(replaceAcquired(1, acquired(1, { versions: [1] })));

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ handedOver: 1 });
  });
});

describe('esperas e sinais', () => {
  const waitingInput = { id: 'p2', valor: 5, esperas: { separacaoMs: 1_500, prazoMs: 5_000 } };
  const APPROVAL = 7;
  const waitEntry = (key: string, moment: WaitEntry['moment'], at: number, value?: number): WaitEntry => ({
    type: 'wait',
    executionId: 'p2',
    key,
    moment,
    at,
    ...(value !== undefined && { result: { received: true, value } }),
  });
  const signal = (changes: Partial<SignalEntry> = {}): SignalEntry => ({
    type: 'signal',
    executionId: 'p2',
    key: SIGNAL_KEY,
    value: APPROVAL,
    outcome: 'accepted',
    sentAt: 12_400,
    answeredAt: 12_500,
    ...changes,
  });
  const effectOf = (stepKey: string, token: number, startedSeq: number) =>
    effect(stepKey, token, startedSeq, { executionId: 'p2', idempotencyKey: `p2-${stepKey}` });

  /** O workflow dorme, acorda na hora e recebe a aprovação antes do prazo. Alguém ainda manda um segundo valor. */
  const waiting: StoredExecution = {
    id: 'p2',
    workflowVersion: 1,
    status: 'COMPLETED',
    leaseToken: 3,
    leaseExpiresAt: null,
    purgedAt: null,
    events: [
      event(1, 'WORKFLOW_STARTED', null, waitingInput),
      event(2, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 1 }),
      event(3, 'STEP_STARTED', 'reservar'),
      event(4, 'STEP_COMPLETED', 'reservar', 1),
      event(5, 'WAIT_STARTED', SLEEP_KEY, { kind: 'sleep', until: 6_500 }),
      event(6, 'ATTEMPT_SUSPENDED'),
      event(7, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 2 }),
      event(8, 'WAIT_COMPLETED', SLEEP_KEY),
      event(9, 'STEP_STARTED', 'cobrar'),
      event(10, 'STEP_COMPLETED', 'cobrar', 1),
      event(11, 'WAIT_STARTED', SIGNAL_KEY, { kind: 'signal', until: 16_000 }),
      event(12, 'ATTEMPT_SUSPENDED'),
      event(13, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 3 }),
      event(14, 'WAIT_COMPLETED', SIGNAL_KEY, { received: true, value: APPROVAL }),
      event(15, 'STEP_STARTED', 'enviar'),
      event(16, 'STEP_COMPLETED', 'enviar', 1),
      event(17, 'WORKFLOW_COMPLETED', null, expectedOutput(waitingInput, APPROVAL)),
    ],
  };
  const waitJournal: readonly JournalEntry[] = [
    effectOf('reservar', 1, 3),
    waitEntry(SLEEP_KEY, 'before', 5_000),
    waitEntry(SLEEP_KEY, 'before', 7_000),
    waitEntry(SLEEP_KEY, 'after', 8_000),
    effectOf('cobrar', 2, 9),
    waitEntry(SIGNAL_KEY, 'before', 11_000),
    signal(),
    signal({ value: 9, outcome: 'duplicate', sentAt: 12_600, answeredAt: 12_600 }),
    waitEntry(SLEEP_KEY, 'before', 13_000),
    waitEntry(SLEEP_KEY, 'after', 13_000),
    waitEntry(SIGNAL_KEY, 'before', 13_000),
    waitEntry(SIGNAL_KEY, 'after', 14_000, APPROVAL),
    effectOf('enviar', 3, 15),
    ...[1, 2, 3].map((token) => acquired(token, { executionId: 'p2' })),
  ];
  const correct: Evidence = {
    ...evidence,
    inputs: [waitingInput],
    executions: [waiting],
    signals: [{ executionId: 'p2', key: SIGNAL_KEY, payload: String(APPROVAL) }],
    journal: waitJournal,
  };

  const withEvent = (seq: number, changes: Partial<StoredEvent>, from = correct): Evidence => ({
    ...from,
    executions: from.executions.map((stored) => ({
      ...stored,
      events: stored.events.map((other) => (other.seq === seq ? { ...other, ...changes } : other)),
    })),
  });
  const withExtraEvent = (index: number, extra: StoredEvent): Evidence => ({
    ...correct,
    executions: [
      { ...waiting, events: renumber([...waiting.events.slice(0, index), extra, ...waiting.events.slice(index)]) },
    ],
  });
  const withJournal = (change: (entry: JournalEntry) => JournalEntry | undefined, from = correct): Evidence => ({
    ...from,
    journal: from.journal.flatMap((entry) => change(entry) ?? []),
  });
  const withSignal = (changes: Partial<SignalEntry> | undefined) =>
    withJournal((entry) => {
      if (entry.type !== 'signal' || entry.outcome !== 'accepted') return entry;
      return changes && { ...entry, ...changes };
    });
  const withResult = (result: WaitEntry['result'], at = 14_000, from = correct) =>
    withJournal(
      (entry) => (entry.type === 'wait' && entry.result !== undefined && result ? { ...entry, at, result } : entry),
      from,
    );
  /** A mesma execução, mas em que ninguém enviou nada e o prazo venceu. */
  const timedOut: Evidence = withEvent(
    17,
    { payload: String(expectedOutput(waitingInput)) },
    withEvent(
      14,
      { payload: JSON.stringify({ received: false }), createdAt: 16_100 },
      withEvent(
        13,
        { createdAt: 16_000 },
        withResult({ received: false }, 16_200, {
          ...withJournal((entry) => (entry.type === 'signal' ? undefined : entry)),
          signals: [],
        }),
      ),
    ),
  );

  it('aceita uma execução correta e conta o que aconteceu com ela', () => {
    const verdict = verify(correct);

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ suspensions: 2, wokenBySignal: 1, duplicateSignals: 1, timeouts: 0 });
  });

  it('aceita uma espera encerrada pelo prazo', () => {
    const verdict = verify(timedOut);

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ suspensions: 2, wokenBySignal: 0, timeouts: 1 });
  });

  it('conta um sinal que chegou antes da espera e uma espera interrompida por uma queda', () => {
    const early = verify(withSignal({ sentAt: 9_000, answeredAt: 9_000 }));
    const interrupted = verify(
      withEvent(6, { type: 'ATTEMPT_FAILED', payload: JSON.stringify({ error: { name: 'LeaseExpiredError' } }) }),
    );

    expect(early.stats).toMatchObject({ earlySignals: 1 });
    expect(interrupted.stats).toMatchObject({ interruptedWaits: 1 });
    expect(interrupted.violations).toEqual([]);
  });

  it('aceita um sinal recusado depois do prazo ou do fim', () => {
    const late = signal({ value: 9, outcome: 'late', sentAt: 15_999, answeredAt: 16_000 });
    const verdict = verify({ ...timedOut, journal: [...timedOut.journal, late] });

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ lateSignals: 1 });
  });

  const cases: readonly (readonly [string, Rule, Evidence])[] = [
    [
      'a hora gravada é menor do que a pedida',
      'wait-on-time',
      withEvent(5, { payload: JSON.stringify({ kind: 'sleep', until: 6_499 }) }),
    ],
    ['a execução volta à fila antes da hora', 'wait-on-time', withEvent(7, { createdAt: 6_499 })],
    [
      'a execução volta à fila antes do prazo e antes do sinal',
      'wait-on-time',
      withSignal({ sentAt: 13_100, answeredAt: 13_100 }),
    ],
    [
      'o workflow passa da espera antes da hora',
      'wait-on-time',
      withJournal((entry) => (entry.type === 'wait' && entry.at === 8_000 ? { ...entry, at: 6_499 } : entry)),
    ],
    ['o prazo é dado por vencido antes da hora', 'wait-on-time', withResult({ received: false }, 15_999, timedOut)],
    ['um sinal aceito não chega ao workflow', 'signal-delivered', withResult({ received: false }, 16_200)],
    ['o workflow recebe um valor que não é o do sinal aceito', 'signal-delivered', withResult({ received: true, value: 9 })],
    ['o workflow recebe um sinal que ninguém enviou', 'signal-delivered', withSignal(undefined)],
    ['um sinal aceito não está no banco', 'signal-delivered', { ...correct, signals: [] }],
    [
      'o banco guarda um sinal que foi recusado',
      'signal-delivered',
      { ...timedOut, signals: correct.signals },
    ],
    [
      'um sinal é recusado antes do prazo',
      'signal-delivered',
      { ...timedOut, journal: [...timedOut.journal, signal({ outcome: 'late' })] },
    ],
    ['um sinal é aceito depois do prazo', 'signal-delivered', withSignal({ sentAt: 16_000, answeredAt: 16_000 })],
    [
      'o workflow nunca passa da espera',
      'signal-delivered',
      withJournal((entry) => (entry.type === 'wait' && entry.result !== undefined ? undefined : entry)),
    ],
    [
      'uma espera some do histórico',
      'signal-delivered',
      { ...correct, executions: [{ ...waiting, events: renumber(waiting.events.filter(({ seq }) => seq !== 8)) }] },
    ],
    [
      'uma espera começa duas vezes',
      'wait-once',
      withExtraEvent(7, event(0, 'WAIT_STARTED', SLEEP_KEY, { kind: 'sleep', until: 8_500 })),
    ],
    [
      'uma espera termina duas vezes',
      'wait-once',
      withExtraEvent(14, event(0, 'WAIT_COMPLETED', SIGNAL_KEY, { received: true, value: APPROVAL })),
    ],
    [
      'dois sinais são aceitos para a mesma espera',
      'wait-once',
      { ...correct, journal: [...waitJournal, signal({ value: 9 })] },
    ],
    [
      'o resultado da espera muda entre duas rodadas',
      'wait-once',
      { ...correct, journal: [...waitJournal, waitEntry(SIGNAL_KEY, 'after', 14_500, 9)] },
    ],
    [
      'a execução grava algo enquanto está suspensa',
      'no-overlap',
      withExtraEvent(6, event(0, 'STEP_STARTED', 'cobrar')),
    ],
    [
      'o resultado final ignora a aprovação',
      'final-result',
      withEvent(17, { payload: String(expectedOutput(waitingInput)) }),
    ],
  ];

  it.each(cases)('detecta quando %s', (_name, rule, altered) => {
    expect(brokenRules(altered)).toContain(rule);
  });
});

describe('limpeza do histórico', () => {
  const OLDER_THAN_MS = 1_500;
  const APPROVAL = 7;
  const purgedInput = { id: 'p1', valor: 5, esperas: { separacaoMs: 0, prazoMs: 60_000 } };
  const whole: StoredExecution = {
    ...execution,
    leaseToken: 1,
    events: [
      event(1, 'WORKFLOW_STARTED', null, purgedInput),
      event(2, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 1 }),
      event(3, 'STEP_STARTED', 'reservar'),
      event(4, 'STEP_COMPLETED', 'reservar', 1),
      event(5, 'WAIT_STARTED', SLEEP_KEY, { kind: 'sleep', until: 5_000 }),
      event(6, 'WAIT_COMPLETED', SLEEP_KEY),
      event(7, 'STEP_STARTED', 'cobrar'),
      event(8, 'STEP_COMPLETED', 'cobrar', 1),
      event(9, 'WAIT_STARTED', SIGNAL_KEY, { kind: 'signal', until: 69_000 }),
      event(10, 'WAIT_COMPLETED', SIGNAL_KEY, { received: true, value: APPROVAL }),
      event(11, 'STEP_STARTED', 'enviar'),
      event(12, 'STEP_COMPLETED', 'enviar', 1),
      event(13, 'WORKFLOW_COMPLETED', null, expectedOutput(purgedInput, APPROVAL)),
    ],
  };
  const FINISHED_AT = 13_000;
  const PURGED_AT = FINISHED_AT + OLDER_THAN_MS + 1;
  const approval = { key: SIGNAL_KEY, payload: String(APPROVAL) };
  const wait = (key: string, moment: WaitEntry['moment'], at: number, result?: WaitEntry['result']): WaitEntry => ({
    type: 'wait',
    executionId: 'p1',
    key,
    moment,
    at,
    ...(result && { result }),
  });
  const running: readonly JournalEntry[] = [
    acquired(1),
    effect('reservar', 1, 3),
    wait(SLEEP_KEY, 'before', 5_000),
    wait(SLEEP_KEY, 'after', 6_000),
    effect('cobrar', 1, 7),
    { type: 'signal', executionId: 'p1', ...approval, value: APPROVAL, outcome: 'accepted', sentAt: 8_000, answeredAt: 8_000 },
    wait(SIGNAL_KEY, 'before', 9_000),
    wait(SIGNAL_KEY, 'after', 10_000, { received: true, value: APPROVAL }),
    effect('enviar', 1, 11),
  ];
  /** O que uma limpeza anota antes de apagar: cada evento e, depois, o sinal. */
  const erasing = (purger: number, at = PURGED_AT): ErasingEntry[] => {
    const entry = { type: 'erasing', purger, olderThanMs: OLDER_THAN_MS, executionId: 'p1', at } as const;
    return [...whole.events.map((stored) => ({ ...entry, event: stored })), { ...entry, signal: approval }];
  };
  const insistence = (
    call: InsistenceEntry['call'],
    answer: string,
    purged: { before: boolean; after: boolean },
    ran: readonly string[] = [],
  ): InsistenceEntry => ({
    type: 'insistence',
    executionId: 'p1',
    call,
    answer,
    purgedBefore: purged.before,
    purgedAfter: purged.after,
    ran,
  });
  const BEFORE = { before: false, after: false };
  const DURING = { before: false, after: true };
  const AFTER = { before: true, after: true };
  const RESULT = String(expectedOutput(purgedInput, APPROVAL));

  /** A limpeza 1 morreu com 5 linhas anotadas, e nada saiu do banco. A 2 apagou tudo. */
  const purged: Evidence = {
    ...evidence,
    inputs: [purgedInput],
    executions: [{ ...whole, purgedAt: PURGED_AT, events: [] }],
    journal: [...running, ...erasing(1).slice(0, 5), ...erasing(2)],
  };
  /** Só a limpeza 1 passou por aqui, e morreu: tudo continua no banco. */
  const intact: Evidence = {
    ...purged,
    executions: [whole],
    signals: [{ executionId: 'p1', ...approval }],
    journal: [...running, ...erasing(1).slice(0, 5)],
  };
  const add = (from: Evidence, ...entries: JournalEntry[]): Evidence => ({ ...from, journal: [...from.journal, ...entries] });
  const withRow = (from: Evidence, changes: Partial<StoredExecution>): Evidence => ({
    ...from,
    executions: from.executions.map((stored) => ({ ...stored, ...changes })),
  });
  /** Troca o que as limpezas anotaram. Sem retorno, a linha some do registro, como se ninguém a tivesse anotado. */
  const withErasing = (change: (entry: ErasingEntry) => ErasingEntry | undefined, from = purged): Evidence => ({
    ...from,
    journal: from.journal.flatMap((entry) => (entry.type === 'erasing' ? (change(entry) ?? []) : entry)),
  });
  const withErasedEvent = (seq: number, changes: Partial<StoredEvent>, purger?: number) =>
    withErasing((entry) =>
      'event' in entry && entry.event.seq === seq && entry.purger === (purger ?? entry.purger)
        ? { ...entry, event: { ...entry.event, ...changes } }
        : entry,
    );

  it('junta o que as limpezas anotaram e confere a execução limpa como qualquer outra', () => {
    const verdict = verify(purged);

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ executions: 1, completedSteps: 3, earlySignals: 1, purged: 1, kept: 0 });
  });

  it('aceita uma execução inteira que uma limpeza morta chegou a anotar', () => {
    const verdict = verify(intact);

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ executions: 1, completedSteps: 3, purged: 0, kept: 1 });
  });

  it('aceita as respostas certas a quem insiste, e conta só as dadas por uma execução já limpa', () => {
    const verdict = verify(
      add(
        purged,
        insistence('runExecution', RESULT, BEFORE),
        insistence('startExecution', 'ExecutionAlreadyExistsError', BEFORE),
        insistence('sendSignal', 'duplicate', BEFORE),
        ...[DURING, AFTER].flatMap((moment) => [
          insistence('runExecution', 'HistoryPurgedError', moment),
          insistence('startExecution', 'ExecutionAlreadyExistsError', moment),
          insistence('sendSignal', 'SignalTooLateError', moment),
        ]),
        insistence('runExecution', RESULT, DURING),
        insistence('sendSignal', 'duplicate', DURING),
      ),
    );

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ purgedInsistences: 3, duplicateSignals: 0, lateSignals: 0 });
  });

  it('em uma execução que nunca recebeu um sinal, a resposta certa é a recusa, e não o repetido', () => {
    expect(brokenRules(add(evidence, insistence('sendSignal', 'SignalTooLateError', BEFORE)))).toEqual([]);
    expect(brokenRules(add(evidence, insistence('sendSignal', 'duplicate', BEFORE)))).toEqual(['never-runs-again']);
  });

  it('aceita que um worker sem o lease dispare o efeito depois da limpeza (ADR 0003)', () => {
    const late: Evidence = {
      ...evidence,
      executions: [{ ...execution, purgedAt: 20_000, events: [] }],
      journal: [
        ...journal.map((entry) =>
          entry.type === 'effect' && entry.startedSeq === 5 ? { ...entry, ownerToken: 3, purged: true } : entry,
        ),
        ...execution.events.map((stored) => ({ ...(erasing(1, 20_000)[0] as ErasingEntry), event: stored })),
      ],
    };

    expect(verify(late)).toMatchObject({ violations: [], stats: { staleEffects: 1 } });
  });

  it('conta uma limpeza que se matou no meio da transação, com a saída de cada sistema', () => {
    const crashed = { ...killedWorker, name: 'limpeza 1', killed: false, crashed: true };
    const verdict = verify({ ...purged, exits: [killedWorker, crashed, { ...crashed, code: 1, signal: null }] });

    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({ interruptedPurges: 2 });
  });

  const cases: readonly (readonly [string, Rule, Evidence])[] = [
    [
      'um evento é apagado sem registro',
      'gapless-seq',
      withErasing((entry) => ('event' in entry && entry.event.seq === 8 ? undefined : entry)),
    ],
    [
      'o último evento é apagado sem registro',
      'final-result',
      withErasing((entry) => ('event' in entry && entry.event.seq === 13 ? undefined : entry)),
    ],
    [
      'um sinal é apagado sem registro',
      'signal-delivered',
      withErasing((entry) => ('signal' in entry ? undefined : entry)),
    ],
    ['um histórico inteiro é apagado sem registro', 'purge-whole', withErasing(() => undefined)],
    [
      'um passo de uma execução limpa foi concluído sem efeito',
      'effects-match-history',
      { ...purged, journal: purged.journal.filter((entry) => !(entry.type === 'effect' && entry.stepKey === 'cobrar')) },
    ],
    ['o resultado de uma execução limpa estava errado', 'final-result', withErasedEvent(13, { payload: '1' })],
    ['duas limpezas anotam a mesma linha de formas diferentes', 'purge-whole', withErasedEvent(4, { payload: '2' }, 1)],
    [
      'duas limpezas anotam o mesmo sinal de formas diferentes',
      'purge-whole',
      add(purged, { ...(erasing(1).at(-1) as ErasingEntry), signal: { ...approval, payload: '9' } } as ErasingEntry),
    ],
    [
      'o banco e a limpeza têm versões diferentes da mesma linha',
      'purge-whole',
      withErasing(
        (entry) => ('event' in entry && entry.event.seq === 4 ? { ...entry, event: { ...entry.event, payload: '2' } } : entry),
        intact,
      ),
    ],
    [
      'cada limpeza apaga uma parte, e nenhuma apaga tudo',
      'purge-whole',
      withErasing((entry) => (entry.purger === 2 && 'event' in entry && entry.event.seq <= 5 ? undefined : entry)),
    ],
    ['sobram eventos em uma execução limpa', 'purge-whole', withRow(purged, { events: whole.events.slice(8) })],
    ['sobra um sinal em uma execução limpa', 'purge-whole', { ...purged, signals: intact.signals }],
    ['o histórico some, e a execução não está marcada', 'purge-whole', withRow(purged, { purgedAt: null })],
    ['o sinal some, e a execução não está marcada', 'purge-whole', { ...add(intact, ...erasing(1)), signals: [] }],
    ['a linha da execução some junto com o histórico', 'purge-whole', { ...purged, executions: [] }],
    ['a marca é posta no instante exato do prazo', 'purge-on-time', withRow(purged, { purgedAt: PURGED_AT - 1 })],
    [
      'uma limpeza começa a apagar no instante exato do prazo, mesmo que morra depois',
      'purge-on-time',
      { ...intact, journal: [...running, ...erasing(1, PURGED_AT - 1).slice(0, 5)] },
    ],
    [
      'a limpeza alcança uma execução que não terminou',
      'purge-on-time',
      { ...withErasedEvent(13, { type: 'ATTEMPT_SUSPENDED', payload: null }), exits: [] },
    ],
    [
      'uma limpeza começa a apagar uma execução que não terminou',
      'purge-on-time',
      { ...intact, executions: [{ ...whole, events: whole.events.slice(0, 12) }] },
    ],
    [
      'uma execução limpa volta para a fila',
      'purge-on-time',
      withRow(purged, { status: 'PENDING' }),
    ],
    [
      'um evento é gravado depois da limpeza',
      'never-runs-again',
      withRow(purged, { events: [{ ...event(1, 'STEP_STARTED', 'reservar'), createdAt: PURGED_AT }] }),
    ],
    [
      'o último dono dispara um efeito depois da limpeza',
      'never-runs-again',
      {
        ...purged,
        journal: purged.journal.map((entry) =>
          entry.type === 'effect' && entry.stepKey === 'enviar' ? { ...entry, purged: true } : entry,
        ),
      },
    ],
    ...(
      [
        ['runExecution devolve um resultado errado', 'runExecution', '1', BEFORE],
        ['runExecution diz que foi limpa uma execução inteira', 'runExecution', 'HistoryPurgedError', BEFORE],
        ['runExecution devolve o resultado depois da limpeza', 'runExecution', RESULT, AFTER],
        ['runExecution recomeça uma execução limpa e para na espera', 'runExecution', 'ExecutionSuspendedError', AFTER],
        ['startExecution aceita um ID já limpo', 'startExecution', 'p1', AFTER],
        ['startExecution aceita um ID já usado', 'startExecution', 'p1', BEFORE],
        ['uma execução limpa aceita um sinal', 'sendSignal', 'accepted', AFTER],
        ['uma execução limpa ainda reconhece um sinal repetido', 'sendSignal', 'duplicate', AFTER],
        ['uma execução inteira esquece o sinal que aceitou', 'sendSignal', 'SignalTooLateError', BEFORE],
      ] as const
    ).map(([name, call, answer, moment]) => [name, 'never-runs-again', add(purged, insistence(call, answer, moment))] as const),
    [
      'um passo roda por causa de uma insistência, mesmo com a resposta certa',
      'never-runs-again',
      add(purged, insistence('runExecution', 'HistoryPurgedError', AFTER, ['reservar'])),
    ],
  ];

  it.each(cases)('detecta quando %s', (_name, rule, altered) => {
    expect(brokenRules(altered)).toContain(rule);
  });

  it('a única anomalia de um resto em uma execução limpa é o resto', () => {
    expect(brokenRules(withRow(purged, { events: whole.events.slice(8) }))).toEqual(['purge-whole']);
    expect(brokenRules({ ...purged, signals: intact.signals })).toEqual(['purge-whole']);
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
        acquired(2),
      ],
    };

    expect(verify({ ...released, executions: released.executions.map((e) => ({ ...e, leaseToken: 2 })) })).toMatchObject(
      { violations: [] },
    );
  });

  it('um worker morre logo depois de pegar a execução, antes de anotar que a pegou', () => {
    const result = verify({
      ...withExecution({
        leaseToken: 4,
        events: renumber([
          ...execution.events.slice(0, 1),
          event(0, 'ATTEMPT_STARTED', null, { attempt: 1, leaseToken: 1 }),
          event(0, 'ATTEMPT_FAILED', null, { attempt: 1, error: { name: 'LeaseExpiredError' } }),
          ...execution.events.slice(1).map((stored) => {
            if (stored.type !== 'ATTEMPT_STARTED') return stored;
            const { attempt, leaseToken } = JSON.parse(stored.payload ?? '{}') as { attempt: number; leaseToken: number };
            return { ...stored, payload: JSON.stringify({ attempt, leaseToken: leaseToken + 1 }) };
          }),
        ]),
      }),
      // As anotações das outras tentativas, com o token e a posição que passaram a ter.
      journal: journal.map((entry) => {
        if (entry.type === 'effect') {
          const { token, startedSeq, ownerToken, leaseExpiresAt } = entry;
          return { ...entry, token: token + 1, startedSeq: startedSeq + 2, ownerToken: ownerToken + 1, leaseExpiresAt };
        }
        return entry.type === 'acquired' || entry.type === 'failed' ? { ...entry, token: entry.token + 1 } : entry;
      }),
    });

    expect(result.violations).toEqual([]);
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
