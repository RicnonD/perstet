import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/cli.js';
import { purgeHistory } from '../src/core/purge.js';
import type { Wait } from '../src/core/wait.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import type { Lease } from '../src/worker/queue.js';
import { ManualClock } from './support/clock.js';
import { readHistory } from './support/history.js';

const LEASE_MS = 30_000;

let directory: string;
let file: string;
let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dee-cli-'));
  file = join(directory, 'motor.db');
  clock = new ManualClock();
  db = openDatabase(file);
  store = createSqliteStore(db, { now: clock.now });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true });
});

const run = (...args: string[]) => runCli(args, clock.now);

/** Roda um comando que deve dar certo e devolve o que ele imprimiu. */
async function output(...args: string[]): Promise<string> {
  const result = await run(...args);
  expect(result).toMatchObject({ exitCode: 0, stderr: '' });
  return result.stdout;
}

function create(id: string, input: string | null = null, workflowVersion = 1): void {
  store.createExecution({ id, workflowName: 'pedido', workflowVersion, input });
}

function acquire(version = 1): Lease {
  const lease = store.acquire({ workflows: [{ name: 'pedido', version }], leaseMs: LEASE_MS, maxAttempts: 10 });
  if (lease === undefined) throw new Error('Nenhuma execução disponível.');
  return lease;
}

function deadLetter(id: string, message = 'CEP inválido'): void {
  create(id);
  acquire().deadLetter({ name: 'PermanentError', message, stack: `PermanentError: ${message}\n    at C:\\segredo.ts:1` });
}

/** Cria uma execução e a deixa suspensa em uma espera. */
function suspend(id: string, key: string, wait: Wait): void {
  create(id);
  const lease = acquire();
  lease.store.appendEvent(id, 3, { type: 'WAIT_STARTED', stepKey: key, payload: JSON.stringify(wait) });
  lease.store.settleWait(id, 4, key, wait);
}

describe('inspect <banco>', () => {
  it('lista cada execução com o que falta para ela andar', async () => {
    create('concluida');
    store.appendEvent('concluida', 2, { type: 'WORKFLOW_COMPLETED', payload: null });
    deadLetter('morta');
    create('vencida');
    acquire();
    clock.freeze(LEASE_MS);
    create('agendada');
    acquireById('agendada').retryIn(5_000, { name: 'Error', message: 'API fora do ar' });
    create('rodando');
    acquireById('rodando');
    create('nova');

    expect(await output('inspect', file)).toBe(
      [
        'EXECUÇÃO   WORKFLOW  VERSÃO  CRIADA EM (UTC)          ESTADO',
        'concluida  pedido    1       1970-01-01 00:16:40.000  COMPLETED',
        'morta      pedido    1       1970-01-01 00:16:40.000  DEAD_LETTER',
        'vencida    pedido    1       1970-01-01 00:16:40.000  PENDING: lease vencido em 1970-01-01 00:17:10.000, à espera de outro worker',
        'agendada   pedido    1       1970-01-01 00:17:10.000  PENDING: nova tentativa em 1970-01-01 00:17:15.000',
        'rodando    pedido    1       1970-01-01 00:17:10.000  PENDING: em andamento',
        'nova       pedido    1       1970-01-01 00:17:10.000  PENDING: na fila desde 1970-01-01 00:17:10.000',
        '',
        'WORKFLOW  VERSÃO  NA FILA  EM ANDAMENTO  À ESPERA  DEAD_LETTER  COMPLETED  NA FILA DESDE (UTC)',
        'pedido    1       2        1             1         1            1          1970-01-01 00:17:10.000',
        '',
        '6 execuções: 4 PENDING, 1 COMPLETED, 1 DEAD_LETTER.',
        '',
      ].join('\n'),
    );
  });

  it('diz o que cada execução suspensa espera e até quando', async () => {
    suspend('por-tempo', 'lembrete', { kind: 'sleep', until: clock.now() + 60_000 });
    suspend('por-sinal', 'aprovacao', { kind: 'signal', until: clock.now() + 90_000 });
    suspend('sem-prazo', 'aprovacao', { kind: 'signal', until: null });
    suspend('acordando', 'pausa', { kind: 'sleep', until: clock.now() + 1 });
    suspend('avisada', 'aprovacao', { kind: 'signal', until: null });
    store.recordSignal('avisada', 'aprovacao', 'true');
    clock.freeze(1);

    expect((await output('inspect', file)).split('\n').slice(1, 6)).toEqual([
      'por-tempo  pedido    1       1970-01-01 00:16:40.000  PENDING: espera "lembrete" até 1970-01-01 00:17:40.000',
      'por-sinal  pedido    1       1970-01-01 00:16:40.000  PENDING: espera o sinal "aprovacao" até 1970-01-01 00:18:10.000',
      'sem-prazo  pedido    1       1970-01-01 00:16:40.000  PENDING: espera o sinal "aprovacao", sem prazo',
      'acordando  pedido    1       1970-01-01 00:16:40.000  PENDING: na fila desde 1970-01-01 00:16:40.001',
      'avisada    pedido    1       1970-01-01 00:16:40.000  PENDING: na fila desde 1970-01-01 00:16:40.000',
    ]);
  });

  it('resume cada versão em uma linha, o que mostra se ainda há execuções da antiga', async () => {
    store.createExecution({ id: 'z', workflowName: 'estorno', workflowVersion: 1, input: null });
    for (const [id, version] of [['c', 10], ['b', 2], ['a', 1]] as const) create(id, null, version);
    acquire(1).deadLetter({ name: 'Error', message: 'falhou' });
    acquire(2);
    clock.freeze(5);
    create('d', null, 10);

    expect((await output('inspect', file)).split('\n').slice(7, 12)).toEqual([
      'WORKFLOW  VERSÃO  NA FILA  EM ANDAMENTO  À ESPERA  DEAD_LETTER  COMPLETED  NA FILA DESDE (UTC)',
      'estorno   1       1        0             0         0            0          1970-01-01 00:16:40.000',
      'pedido    1       0        0             0         1            0          -',
      'pedido    2       0        1             0         0            0          -',
      'pedido    10      2        0             0         0            0          1970-01-01 00:16:40.000',
    ]);
  });

  it('avisa quando o banco não tem execuções', async () => {
    expect(await output('inspect', file)).toBe('Nenhuma execução neste banco.\n');
  });

  /** A fila entrega a que espera há mais tempo. Aqui interessa uma específica. */
  function acquireById(id: string): Lease {
    const others = db.prepare("UPDATE executions SET status = 'COMPLETED' WHERE id <> ? AND status = 'PENDING' RETURNING id");
    const paused = others.pluck().all(id);
    const lease = acquire();
    const resume = db.prepare("UPDATE executions SET status = 'PENDING' WHERE id = ?");
    for (const other of paused) resume.run(other);
    return lease;
  }
});

describe('aviso de execuções paradas', () => {
  const MINUTE = 60_000;
  /** O aviso, sem o resto da listagem, ou `undefined` se ele não apareceu. */
  const warning = async () => /\n(Atenção: [^]*)$/.exec(await output('inspect', file))?.[1];

  it('só aparece quando a mais antiga está pronta há 1 minuto', async () => {
    create('p1', null, 2);
    create('p2', null, 2);
    clock.freeze(MINUTE - 1);
    create('p3', null, 2);
    expect(await warning()).toBeUndefined();

    clock.freeze(1);

    expect(await warning()).toBe(
      [
        'Atenção: há execuções prontas há 1 minuto ou mais, e nenhuma da mesma versão está em andamento.',
        '  pedido, versão 2: 3 na fila, a mais antiga desde 1970-01-01 00:16:40.000',
        'Um worker livre pegaria cada uma em cerca de 1 segundo. Confira se há algum rodando e se ele registra essas versões.',
        '',
      ].join('\n'),
    );
  });

  it('conta uma execução com o lease vencido como parada, a partir do vencimento', async () => {
    create('p1');
    // Rodou por bem mais de 1 minuto antes de o worker morrer. Isso não é tempo parada.
    const lease = acquire();
    clock.freeze(10 * MINUTE);
    lease.renew();
    clock.freeze(LEASE_MS + MINUTE - 1);
    expect(await warning()).toBeUndefined();

    clock.freeze(1);

    expect(await warning()).toContain('  pedido, versão 1: 1 na fila, a mais antiga desde 1970-01-01 00:27:10.000\n');
  });

  it('não aparece se algum worker roda a mesma versão, porque a fila só está cheia', async () => {
    create('p1');
    create('p2');
    clock.freeze(MINUTE);
    acquire();

    expect(await warning()).toBeUndefined();
  });

  it('um worker de outra versão não esconde o problema, e só as paradas são citadas', async () => {
    create('p1', null, 1);
    create('p2', null, 2);
    clock.freeze(MINUTE);
    acquire(2);

    expect(await warning()).toContain('  pedido, versão 1: 1 na fila, a mais antiga desde 1970-01-01 00:16:40.000\n');
    expect(await warning()).not.toContain('versão 2');
  });

  it('não confunde com paradas as que esperam, as agendadas e as que já saíram da fila', async () => {
    suspend('por-tempo', 'pausa', { kind: 'sleep', until: clock.now() + 2 * MINUTE });
    suspend('sem-prazo', 'aprovacao', { kind: 'signal', until: null });
    deadLetter('morta');
    create('agendada');
    acquire().retryIn(2 * MINUTE, { name: 'Error', message: 'API fora do ar' });
    create('concluida');
    store.appendEvent('concluida', 2, { type: 'WORKFLOW_COMPLETED', payload: null });
    clock.freeze(2 * MINUTE - 1);

    expect(await warning()).toBeUndefined();
  });
});

describe('inspect <banco> <execução>', () => {
  it('mostra tentativas, falhas, passos e resultado na ordem em que aconteceram', async () => {
    create('p1', '{"valor":5}');
    const first = acquire();
    first.store.appendEvent('p1', 3, { type: 'STEP_STARTED', stepKey: 'reservar' });
    first.store.appendEvent('p1', 4, { type: 'STEP_COMPLETED', stepKey: 'reservar', payload: '"R-1"' });
    first.store.appendEvent('p1', 5, { type: 'STEP_STARTED', stepKey: 'cobrar' });
    clock.freeze(1_250);
    first.retryIn(2_000, {
      name: 'TypeError',
      message: 'fetch failed',
      cause: { name: 'Error', message: 'ECONNREFUSED' },
    });
    clock.freeze(2_000);
    const second = acquire();
    second.store.appendEvent('p1', 8, { type: 'STEP_STARTED', stepKey: 'cobrar' });
    second.store.appendEvent('p1', 9, { type: 'STEP_COMPLETED', stepKey: 'cobrar', payload: null });
    second.store.appendEvent('p1', 10, { type: 'WORKFLOW_COMPLETED', payload: '{"ok":true}' });

    expect(await output('inspect', file, 'p1')).toBe(
      [
        'Execução p1',
        '',
        '  Workflow    pedido, versão 1',
        '  Estado      COMPLETED',
        '  Criada em   1970-01-01 00:16:40.000',
        '  Tentativas  2, com 1 falha',
        '  Passos      2 concluídos',
        '  Entrada     {"valor":5}',
        '  Resultado   {"ok":true}',
        '',
        'Linha do tempo (UTC)',
        '',
        '   1  1970-01-01 00:16:40.000  WORKFLOW_STARTED',
        '   2  1970-01-01 00:16:40.000  ATTEMPT_STARTED     tentativa 1, lease 1',
        '   3  1970-01-01 00:16:40.000  STEP_STARTED        reservar',
        '   4  1970-01-01 00:16:40.000  STEP_COMPLETED      reservar → "R-1"',
        '   5  1970-01-01 00:16:40.000  STEP_STARTED        cobrar',
        '   6  1970-01-01 00:16:41.250  ATTEMPT_FAILED      tentativa 1, TypeError: fetch failed (causa: Error: ECONNREFUSED) (nova tentativa em 1970-01-01 00:16:43.250)',
        '   7  1970-01-01 00:16:43.250  ATTEMPT_STARTED     tentativa 2, lease 2',
        '   8  1970-01-01 00:16:43.250  STEP_STARTED        cobrar (2ª vez)',
        '   9  1970-01-01 00:16:43.250  STEP_COMPLETED      cobrar → undefined',
        '  10  1970-01-01 00:16:43.250  WORKFLOW_COMPLETED  {"ok":true}',
        '',
      ].join('\n'),
    );
  });

  it('sem resultado, diz quantos passos começaram e não terminaram', async () => {
    create('p1');
    acquire().store.appendEvent('p1', 3, { type: 'STEP_STARTED', stepKey: 'cobrar' });

    const text = await output('inspect', file, 'p1');

    expect(text).toContain('  Estado      PENDING: em andamento\n');
    expect(text).toContain('  Tentativas  1\n');
    expect(text).toContain('  Passos      0 concluídos, 1 sem conclusão\n');
    expect(text).toContain('  Entrada     undefined\n');
    expect(text).not.toContain('Resultado');
  });

  it('mostra cada espera, até quando ela ia e como terminou', async () => {
    create('p1');
    const waits = [
      ['lembrete', { kind: 'sleep', until: clock.now() + 1_000 }],
      ['aprovacao', { kind: 'signal', until: null }],
      ['estoque', { kind: 'signal', until: clock.now() + 2_000 }],
    ] as const;
    let seq = 3;
    for (const [key, wait] of waits) {
      const { store: held } = acquire();
      held.appendEvent('p1', seq++, { type: 'WAIT_STARTED', stepKey: key, payload: JSON.stringify(wait) });
      held.settleWait('p1', seq++, key, wait);
      if (key === 'aprovacao') store.recordSignal('p1', key, '{"ok":true}');
      else clock.freeze(1_000);
      acquire().store.settleWait('p1', ++seq, key, wait);
      clock.freeze(0);
      db.exec('UPDATE executions SET lease_expires_at = NULL');
      seq += 2;
    }

    const timeline = (await output('inspect', file, 'p1')).split('\n').filter((line) => /WAIT_|SUSPENDED/.test(line));
    expect(timeline.map((line) => line.replace(/^ +\d+  \S+ /, ''))).toEqual([
      '00:16:40.000  WAIT_STARTED       lembrete, até 1970-01-01 00:16:41.000',
      '00:16:40.000  ATTEMPT_SUSPENDED',
      '00:16:41.000  WAIT_COMPLETED     lembrete',
      '00:16:41.000  WAIT_STARTED       sinal aprovacao, sem prazo',
      '00:16:41.000  ATTEMPT_SUSPENDED',
      '00:16:41.000  WAIT_COMPLETED     sinal aprovacao → {"ok":true}',
      '00:16:41.000  WAIT_STARTED       sinal estoque, até 1970-01-01 00:16:42.000',
      '00:16:41.000  ATTEMPT_SUSPENDED',
      '00:16:42.000  WAIT_COMPLETED     sinal estoque: o prazo acabou',
    ]);
  });

  it('mostra os sinais guardados que ninguém recebeu, o que revela uma chave errada', async () => {
    suspend('p1', 'aprovacao', { kind: 'signal', until: null });
    store.recordSignal('p1', 'aprovacoa', '{"ok":true}');

    const text = await output('inspect', file, 'p1');

    expect(text).toContain('  Estado          PENDING: espera o sinal "aprovacao", sem prazo\n');
    expect(text).toContain('  Sinal guardado  aprovacoa, desde 1970-01-01 00:16:40.000: {"ok":true}\n');
  });

  it('uma queda não mostra a hora da nova tentativa, que começa em seguida', async () => {
    create('p1');
    acquire();
    clock.freeze(LEASE_MS);
    acquire();

    const text = await output('inspect', file, 'p1');
    expect(text).toContain('LeaseExpiredError');
    expect(text).not.toContain('nova tentativa');
  });

  it('mostra a passagem pela dead-letter e a volta à fila', async () => {
    deadLetter('p1');
    store.requeue('p1');

    expect((await output('inspect', file, 'p1')).split('\n').slice(-4)).toEqual([
      '  3  1970-01-01 00:16:40.000  ATTEMPT_FAILED          tentativa 1, PermanentError: CEP inválido',
      '  4  1970-01-01 00:16:40.000  WORKFLOW_DEAD_LETTERED',
      '  5  1970-01-01 00:16:40.000  WORKFLOW_REQUEUED',
      '',
    ]);
  });

  it('corta payloads e mensagens longas, avisando, e --full mostra tudo', async () => {
    const payload = JSON.stringify('x'.repeat(500));
    create('p1', payload);
    acquire().deadLetter({ name: 'Error', message: 'y'.repeat(300) });

    const short = await output('inspect', file, 'p1');
    expect(short).toContain(`  Entrada     "${'x'.repeat(199)}… [cortado: 200 de 502 caracteres; veja tudo com --full]\n`);
    expect(short).toContain(`Error: ${'y'.repeat(200)}… [cortado: 200 de 300 caracteres; veja tudo com --full]\n`);

    const full = await output('inspect', file, 'p1', '--full');
    expect(full).toContain(`  Entrada     ${payload}\n`);
    expect(full).toContain(`Error: ${'y'.repeat(300)}\n`);
    expect(full).not.toContain('cortado');
  });

  it('não parte ao meio um caractere que ocupa duas posições', async () => {
    create('p1', JSON.stringify(`${'x'.repeat(198)}😀fim da mensagem`));

    expect(await output('inspect', file, 'p1')).toContain(`"${'x'.repeat(198)}… [cortado: 199 de`);
  });

  it('só mostra a pilha do erro, com suas causas, quando --full é pedido', async () => {
    create('p1');
    const cause = { name: 'Error', message: 'ECONNREFUSED', stack: 'Error: ECONNREFUSED\n    at rede.ts:9' };
    acquire().deadLetter({ name: 'Error', message: 'falhou', stack: 'Error: falhou\n    at C:\\segredo.ts:1', cause });

    expect(await output('inspect', file, 'p1')).not.toMatch(/segredo|rede\.ts/);
    expect(await output('inspect', file, 'p1', '--full')).toContain(
      [
        'Error: falhou (causa: Error: ECONNREFUSED)',
        '       Error: falhou',
        '           at C:\\segredo.ts:1',
        '       Causa: Error: ECONNREFUSED',
        '           at rede.ts:9',
        '',
      ].join('\n'),
    );
  });
});

describe('dlq <banco>', () => {
  it('lista só as execuções em dead-letter, com o motivo e sem a pilha', async () => {
    create('na-fila');
    acquire().retryIn(LEASE_MS, { name: 'Error', message: 'outra' });
    deadLetter('p1');
    clock.freeze(1_000);
    deadLetter('p22', 'CPF inválido');

    expect(await output('dlq', file)).toBe(
      [
        'EXECUÇÃO  WORKFLOW  VERSÃO  FALHOU EM (UTC)          MOTIVO',
        'p1        pedido    1       1970-01-01 00:16:40.000  PermanentError: CEP inválido',
        'p22       pedido    1       1970-01-01 00:16:41.000  PermanentError: CPF inválido',
        '',
        '2 execuções em DEAD_LETTER. Use replay para devolver uma delas à fila.',
        '',
      ].join('\n'),
    );
  });

  it('avisa quando não há nenhuma', async () => {
    create('na-fila');

    expect(await output('dlq', file)).toBe('Nenhuma execução em DEAD_LETTER.\n');
  });
});

describe('replay <banco> <execução>', () => {
  it('devolve a execução à fila e diz que versão o próximo worker precisa registrar', async () => {
    deadLetter('p1');
    clock.freeze(60_000);

    expect(await output('replay', file, 'p1')).toBe(
      'A execução "p1" voltou à fila. O próximo worker livre que registre a versão 1 de "pedido" a retoma, sem repetir os passos concluídos.\n',
    );

    expect(readHistory(store, 'p1').at(-1)).toBe('WORKFLOW_REQUEUED');
    expect(acquire().currentAttempt()).toBe(1);
  });

  it.each<[state: string, prepare: () => void]>([
    ['nova na fila', () => {}],
    ['em andamento', () => void acquire()],
    [
      'com o lease vencido',
      () => {
        acquire();
        clock.freeze(LEASE_MS);
      },
    ],
    ['à espera de nova tentativa', () => acquire().retryIn(5_000, { name: 'Error', message: 'API fora do ar' })],
    [
      'suspensa em uma espera',
      () => void acquire().store.settleWait('p1', 3, 'a', { kind: 'signal', until: null }),
    ],
    ['concluída', () => store.appendEvent('p1', 2, { type: 'WORKFLOW_COMPLETED', payload: null })],
  ])('recusa uma execução %s, sem mudar nada', async (_state, prepare) => {
    create('p1');
    prepare();
    const readAll = () => [
      db.prepare('SELECT * FROM executions').all(),
      db.prepare('SELECT * FROM events ORDER BY seq').all(),
    ];
    const before = readAll();

    expect(await run('replay', file, 'p1')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Erro: A execução "p1" não está em dead-letter.\n',
    });
    expect(readAll()).toEqual(before);
  });

  it('não cria tabelas no banco de outro programa', async () => {
    const path = join(directory, 'outro.db');
    const other = openDatabase(path);
    other.exec('CREATE TABLE clientes (nome TEXT)');
    other.close();
    const before = readFileSync(path);

    expect(await run('replay', path, 'p1')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('não é um banco') });
    expect(readFileSync(path)).toEqual(before);
  });

  it('não migra um banco de uma versão anterior', async () => {
    db.pragma('user_version = 1');

    expect(await run('replay', file, 'p1')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('versão 1') });
    expect(db.pragma('user_version', { simple: true })).toBe(1);
  });
});

describe('signal <banco> <execução> <chave> [json]', () => {
  const signals = () => db.prepare('SELECT signal_key, payload FROM signals').all();

  it('envia o sinal e acorda a execução que espera por ele', async () => {
    suspend('p1', 'aprovacao', { kind: 'signal', until: null });

    expect(await output('signal', file, 'p1', 'aprovacao', '{"ok":true}')).toBe(
      'O sinal "aprovacao" foi gravado, e a execução "p1" voltou à fila para recebê-lo.\n',
    );

    expect(signals()).toEqual([{ signal_key: 'aprovacao', payload: '{"ok":true}' }]);
    expect(acquire()).toMatchObject({ executionId: 'p1' });
  });

  it('avisa quando a execução ainda não espera por esse sinal, que fica guardado', async () => {
    suspend('p1', 'aprovacao', { kind: 'signal', until: null });

    expect(await output('signal', file, 'p1', 'aprovacoa')).toBe(
      'O sinal "aprovacoa" foi gravado. A execução "p1" ainda não esperava por ele e só o receberá se chegar a uma espera com essa chave.\n',
    );
    expect(signals()).toEqual([{ signal_key: 'aprovacoa', payload: null }]);
  });

  it('um sinal repetido é avisado como falha, porque o valor novo foi descartado', async () => {
    create('p1');
    await run('signal', file, 'p1', 'aprovacao', 'true');

    expect(await run('signal', file, 'p1', 'aprovacao', 'false')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Erro: A execução "p1" já tinha um sinal "aprovacao". Vale o primeiro, e este foi descartado.\n',
    });
    expect(signals()).toEqual([{ signal_key: 'aprovacao', payload: 'true' }]);
  });

  it('usa o relógio para recusar um sinal depois do prazo', async () => {
    suspend('p1', 'aprovacao', { kind: 'signal', until: clock.now() + 10 });
    clock.freeze(10);

    expect(await run('signal', file, 'p1', 'aprovacao')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Erro: O sinal "aprovacao" não foi aceito pela execução "p1": o prazo da espera acabou.\n',
    });
    expect(signals()).toEqual([]);
  });

  it.each(['{ok:true}', 'sim', '', '{"ok":'])('recusa %j, que não é JSON, e explica as aspas', async (value) => {
    create('p1');

    const result = await run('signal', file, 'p1', 'aprovacao', value);

    expect(result).toMatchObject({ exitCode: 2, stdout: '' });
    expect(result.stderr).toContain(`O valor do sinal não é um JSON válido: ${value}\n`);
    expect(result.stderr).toContain(`'{\\"ok\\":true}'`);
    expect(signals()).toEqual([]);
  });

  it('não migra um banco de uma versão anterior', async () => {
    db.pragma('user_version = 2');

    expect(await run('signal', file, 'p1', 'a')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('versão 2') });
    expect(db.pragma('user_version', { simple: true })).toBe(2);
  });
});

describe('purge <banco> <dias>', () => {
  const DAY = 24 * 60 * 60 * 1_000;
  const PREVIEW_ADVICE = [
    '',
    'A entrada, os passos, o resultado e os sinais somem, e não há como desfazer. O ID continua ocupado.',
    'Para guardar uma cópia, pare os workers e copie o arquivo do banco antes.',
    '',
    'Para apagar, repita o comando com --confirm no fim. No PowerShell, escreva \'--\' entre aspas logo depois de',
    'npm run cli, ou a opção não chega aqui, e esta prévia aparece de novo.',
    '',
  ];
  const purgedIds = () => db.prepare('SELECT id FROM executions WHERE purged_at IS NOT NULL ORDER BY rowid').pluck().all();

  function complete(id: string): void {
    create(id);
    store.appendEvent(id, 2, { type: 'WORKFLOW_COMPLETED', payload: '"ok"' });
  }

  beforeEach(() => {
    complete('antiga-1');
    complete('antiga-2');
    deadLetter('morta');
    create('pendente');
    clock.freeze(2 * DAY);
    complete('recente');
    clock.freeze(1);
  });

  it('sem --confirm, conta o que sairia e explica como apagar', async () => {
    expect(await output('purge', file, '2')).toBe(
      ['Sairia do banco o histórico de 2 execuções concluídas há mais de 2 dias. Nada foi apagado.', ...PREVIEW_ADVICE].join('\n'),
    );
    expect((await output('purge', file, '1')).split('\n')[0]).toContain('de 2 execuções concluídas há mais de 1 dia. Nada');
    expect((await output('purge', file, '0')).split('\n')[0]).toContain('de 3 execuções concluídas. Nada');
    expect(purgedIds()).toEqual([]);
  });

  it('sem --confirm, não altera nem um byte do banco, com a conexão de outro processo aberta ou não', async () => {
    const files = ['', '-wal'].map((suffix) => file + suffix);
    const before = files.map((path) => readFileSync(path));
    await output('purge', file, '0');
    expect(files.map((path) => readFileSync(path))).toEqual(before);

    db.close();
    const closed = readFileSync(file);
    await output('purge', file, '0');
    expect(readFileSync(file)).toEqual(closed);
  });

  it('com --confirm, apaga, diz quantas e avisa que o arquivo não encolhe', async () => {
    expect(await output('purge', file, '2', '--confirm')).toBe(
      [
        'O histórico de 2 execuções foi apagado. Os IDs continuam ocupados.',
        'O arquivo do banco não encolhe: as próximas gravações reaproveitam o espaço livre.',
        '',
      ].join('\n'),
    );
    expect(purgedIds()).toEqual(['antiga-1', 'antiga-2']);
    expect(readHistory(store, 'antiga-1')).toEqual([]);
    expect(readHistory(store, 'recente')).toEqual(['WORKFLOW_STARTED', 'WORKFLOW_COMPLETED']);
  });

  it('com zero dias, alcança todas as concluídas, e só elas', async () => {
    expect(await output('purge', '--confirm', file, '0')).toContain('O histórico de 3 execuções foi apagado.');
    expect(purgedIds()).toEqual(['antiga-1', 'antiga-2', 'recente']);
  });

  it.each([[[]], [['--confirm']]])('avisa quando não há nada para apagar: %j', async (options) => {
    expect(await output('purge', file, '3', ...options)).toBe(
      'Não há histórico para apagar de execuções concluídas há mais de 3 dias.\n',
    );
    await output('purge', file, '0', '--confirm');
    expect(await output('purge', file, '0', ...options)).toBe('Não há histórico para apagar de execuções concluídas.\n');
  });

  // Number('') e Number(' ') dão 0, o que apagaria tudo.
  it.each(['', ' ', '\t', '1e3', '0x10', '1.5', '1,5', '-1', '+1', '1_000', ' 7', '7 ', '7\n', '٣', 'trinta', 'NaN', 'Infinity', '36501', '9'.repeat(400)])(
    'recusa %j como número de dias, sem apagar nada',
    async (days) => {
      // Sem um `--` antes, `-1` é lido como uma opção.
      const expected =
        days === '-1'
          ? /^Erro: (O número de dias precisa|Opção desconhecida)/
          : /^Erro: O número de dias precisa ser um inteiro de 0 a 36500: .+\n\nUso:\n/;
      for (const args of [['purge', file, days, '--confirm'], ['purge', '--confirm', '--', file, days], ['purge', '--', file, days]]) {
        const result = await run(...args);

        expect(result).toMatchObject({ exitCode: 2, stdout: '' });
        expect(result.stderr).toMatch(expected);
      }
      expect(purgedIds()).toEqual([]);
    },
  );

  it('aceita até 100 anos', async () => {
    expect(await output('purge', file, '36500')).toContain('há mais de 36500 dias');
  });

  it.each([[[]], [['--confirm']]])('não migra um banco de uma versão anterior: %j', async (options) => {
    db.pragma('user_version = 4');

    expect(await run('purge', file, '0', ...options)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining('versão 4'),
    });
    expect(db.pragma('user_version', { simple: true })).toBe(4);
    expect(purgedIds()).toEqual([]);
  });

  it('se o banco fica ocupado durante a limpeza, avisa que ela parou antes do fim', async () => {
    let calls = 0;
    // A segunda consulta ao relógio é a da limpeza, com o banco já aberto.
    const now = () => {
      if (++calls === 2) db.exec('BEGIN IMMEDIATE');
      return clock.now();
    };

    expect(await runCli(['purge', file, '0', '--confirm'], now)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Erro: O banco está ocupado, e a limpeza parou antes do fim. Rode de novo para apagar o que falta.\n',
    });
    db.exec('COMMIT');
    expect(purgedIds()).toEqual([]);
  });
});

describe('inspect depois de uma limpeza', () => {
  function complete(id: string): void {
    create(id, '"segredo"');
    store.appendEvent(id, 2, { type: 'WORKFLOW_COMPLETED', payload: '"segredo"' });
  }

  it('as limpas saem da lista, para não esconder o que ainda importa, mas continuam na conta', async () => {
    complete('limpa-1');
    complete('limpa-2');
    clock.freeze(1);
    await purgeHistory(store, { olderThanMs: 0 });
    complete('recente');
    create('nova');

    expect(await output('inspect', file)).toBe(
      [
        'EXECUÇÃO  WORKFLOW  VERSÃO  CRIADA EM (UTC)          ESTADO',
        'recente   pedido    1       1970-01-01 00:16:40.001  COMPLETED',
        'nova      pedido    1       1970-01-01 00:16:40.001  PENDING: na fila desde 1970-01-01 00:16:40.001',
        '',
        'WORKFLOW  VERSÃO  NA FILA  EM ANDAMENTO  À ESPERA  DEAD_LETTER  COMPLETED  NA FILA DESDE (UTC)',
        'pedido    1       1        0             0         0            3          1970-01-01 00:16:40.001',
        '',
        '4 execuções: 1 PENDING, 3 COMPLETED.',
        'Fora da lista: 2 execuções COMPLETED com o histórico apagado. Para conferir um ID, use inspect com ele.',
        '',
      ].join('\n'),
    );
  });

  it('se todas foram limpas, mostra só o resumo', async () => {
    complete('limpa');
    clock.freeze(1);
    await purgeHistory(store, { olderThanMs: 0 });

    expect(await output('inspect', file)).toBe(
      [
        'WORKFLOW  VERSÃO  NA FILA  EM ANDAMENTO  À ESPERA  DEAD_LETTER  COMPLETED  NA FILA DESDE (UTC)',
        'pedido    1       0        0             0         0            1          -',
        '',
        '1 execução: 1 COMPLETED.',
        'Fora da lista: 1 execução COMPLETED com o histórico apagado. Para conferir um ID, use inspect com ele.',
        '',
      ].join('\n'),
    );
  });

  it.each([[[]], [['--full']]])('com o ID, diz que o histórico foi apagado e quando: %j', async (options) => {
    complete('limpa');
    clock.freeze(1_500);
    await purgeHistory(store, { olderThanMs: 0 });

    expect(await output('inspect', file, 'limpa', ...options)).toBe(
      [
        'Execução limpa',
        '',
        '  Workflow   pedido, versão 1',
        '  Estado     COMPLETED',
        '  Criada em  1970-01-01 00:16:40.000',
        '  Histórico  apagado em 1970-01-01 00:16:41.500',
        '',
        'A entrada, os passos, o resultado e os sinais não estão mais no banco. O ID continua ocupado.',
        '',
      ].join('\n'),
    );
  });
});

describe('erros', () => {
  it.each([
    ['inspect'],
    ['dlq'],
    ['inspect', 'p1'],
    ['replay', 'p1'],
    ['signal', 'p1', 'a'],
    ['purge', '0'],
    ['purge', '0', '--confirm'],
  ])(
    '%s %s em um banco inexistente falha sem criar o arquivo',
    async (command, ...execution) => {
      const path = join(directory, 'nao-existe.db');

      expect(await run(command, path, ...execution)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Erro: Não existe um banco em "${path}".\n`,
      });
      expect(existsSync(path)).toBe(false);
    },
  );

  it.each([['inspect'], ['replay'], ['signal', 'a']])('%s de uma execução inexistente', async (command, ...rest) => {
    expect(await run(command, file, 'p1', ...rest)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Erro: Não existe execução com o ID "p1".\n',
    });
  });

  it.each<[string, string[]]>([
    ['sem comando', []],
    ['comando desconhecido', ['apagar', 'x.db']],
    ['nome herdado de Object', ['constructor', 'x.db']],
    ['inspect sem banco', ['inspect']],
    ['dlq com execução', ['dlq', 'x.db', 'p1']],
    ['replay sem execução', ['replay', 'x.db']],
    ['signal sem execução', ['signal', 'x.db']],
    ['signal sem chave', ['signal', 'x.db', 'p1']],
    ['signal com um valor partido em dois', ['signal', 'x.db', 'p1', 'a', '{"a":', '1}']],
    ['argumentos demais', ['inspect', 'x.db', 'p1', 'p2']],
    ['opção desconhecida', ['inspect', 'x.db', '--json']],
    ['--full sem execução', ['inspect', 'x.db', '--full']],
    ['--full em outro comando', ['dlq', 'x.db', '--full']],
    ['purge sem banco', ['purge']],
    ['purge sem dias', ['purge', 'x.db']],
    ['purge sem dias, com --confirm', ['purge', 'x.db', '--confirm']],
    ['purge com argumentos demais', ['purge', 'x.db', '30', '40']],
    ['purge com --full', ['purge', 'x.db', '30', '--full']],
    ['--confirm com valor', ['purge', 'x.db', '30', '--confirm=não']],
    ['--confirm em inspect', ['inspect', 'x.db', '--confirm']],
    ['--confirm em dlq', ['dlq', 'x.db', '--confirm']],
    ['--confirm em replay', ['replay', 'x.db', 'p1', '--confirm']],
    ['--confirm em signal', ['signal', 'x.db', 'p1', 'a', '--confirm']],
  ])('uso incorreto, com o código 2 e as instruções: %s', async (_name, args) => {
    const result = await run(...args);

    expect(result).toMatchObject({ exitCode: 2, stdout: '' });
    expect(result.stderr).toMatch(/^Erro: .+\n\nUso:\n/);
  });

  it.each([[['help']], [['--help']], [['replay', '-h']]])('%j mostra as instruções como saída normal', async (args) => {
    expect(await output(...args)).toMatch(/^Uso:\n/);
  });

  it('um banco corrompido gera uma mensagem com o código do SQLite', async () => {
    create('p1', JSON.stringify('x'.repeat(50_000)));
    db.close();
    const path = join(directory, 'cortado.db');
    writeFileSync(path, readFileSync(file).subarray(0, 8 * 4096));

    expect(await run('inspect', path, 'p1')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Erro: O SQLite não conseguiu ler ou gravar o banco: .+ \(SQLITE_CORRUPT\w*\)\.\n$/),
    });
  });

  it('um erro que a CLI não conhece é propagado, para não esconder um defeito', async () => {
    create('p1');
    db.exec("INSERT INTO events VALUES ('p1', 2, 'EVENTO_NOVO', NULL, NULL, 0)");

    await expect(run('inspect', file, 'p1')).rejects.toThrow('Tipo de evento desconhecido');
  });
});

it('caracteres de controle vindos do banco não chegam ao terminal', async () => {
  deadLetter('p\u001b[2J1', 'linha 1\nlinha 2\u001b]0;título\u0007\u202e');

  store.recordSignal('p\u001b[2J1', 'chave\u001b[2J', '"valor\u202e"');
  suspend('outra', 'espera\u001b[2J', { kind: 'signal', until: null });

  for (const text of [
    await output('inspect', file),
    await output('inspect', file, 'p\u001b[2J1', '--full'),
    await output('dlq', file),
    (await run('replay', file, 'x\u001b[2J')).stderr,
    await output('inspect', file, 'outra'),
    await output('signal', file, 'outra', 'nova\u001b[2J'),
    (await run('signal', file, 'outra', 'nova\u001b[2J')).stderr,
    (await run('signal', file, 'outra', 'a', '\u001b[2J')).stderr,
  ]) {
    expect(text.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\u202e]/u);
  }
  expect(await output('dlq', file)).toContain('p\\u001b[2J1');
  expect(await output('dlq', file)).toContain('linha 1\\nlinha 2\\u001b]0;título\\u0007\\u202e');
});
