import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/cli.js';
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
function output(...args: string[]): string {
  const result = run(...args);
  expect(result).toMatchObject({ exitCode: 0, stderr: '' });
  return result.stdout;
}

function create(id: string, input: string | null = null): void {
  store.createExecution({ id, workflowName: 'pedido', input });
}

function acquire(): Lease {
  const lease = store.acquire({ workflowNames: ['pedido'], leaseMs: LEASE_MS, maxAttempts: 10 });
  if (lease === undefined) throw new Error('Nenhuma execução disponível.');
  return lease;
}

function deadLetter(id: string, message = 'CEP inválido'): void {
  create(id);
  acquire().deadLetter({ name: 'PermanentError', message, stack: `PermanentError: ${message}\n    at C:\\segredo.ts:1` });
}

describe('inspect <banco>', () => {
  it('lista cada execução com o que falta para ela andar', () => {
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

    expect(output('inspect', file)).toBe(
      [
        'EXECUÇÃO   WORKFLOW  CRIADA EM (UTC)          ESTADO',
        'concluida  pedido    1970-01-01 00:16:40.000  COMPLETED',
        'morta      pedido    1970-01-01 00:16:40.000  DEAD_LETTER',
        'vencida    pedido    1970-01-01 00:16:40.000  PENDING: lease vencido, à espera de outro worker',
        'agendada   pedido    1970-01-01 00:17:10.000  PENDING: nova tentativa em 1970-01-01 00:17:15.000',
        'rodando    pedido    1970-01-01 00:17:10.000  PENDING: em andamento',
        'nova       pedido    1970-01-01 00:17:10.000  PENDING: na fila',
        '',
        '6 execuções: 4 PENDING, 1 COMPLETED, 1 DEAD_LETTER.',
        '',
      ].join('\n'),
    );
  });

  it('avisa quando o banco não tem execuções', () => {
    expect(output('inspect', file)).toBe('Nenhuma execução neste banco.\n');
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

describe('inspect <banco> <execução>', () => {
  it('mostra tentativas, falhas, passos e resultado na ordem em que aconteceram', () => {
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

    expect(output('inspect', file, 'p1')).toBe(
      [
        'Execução p1',
        '',
        '  Workflow    pedido',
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

  it('sem resultado, diz quantos passos começaram e não terminaram', () => {
    create('p1');
    acquire().store.appendEvent('p1', 3, { type: 'STEP_STARTED', stepKey: 'cobrar' });

    const text = output('inspect', file, 'p1');

    expect(text).toContain('  Estado      PENDING: em andamento\n');
    expect(text).toContain('  Tentativas  1\n');
    expect(text).toContain('  Passos      0 concluídos, 1 sem conclusão\n');
    expect(text).toContain('  Entrada     undefined\n');
    expect(text).not.toContain('Resultado');
  });

  it('uma queda não mostra a hora da nova tentativa, que começa em seguida', () => {
    create('p1');
    acquire();
    clock.freeze(LEASE_MS);
    acquire();

    const text = output('inspect', file, 'p1');
    expect(text).toContain('LeaseExpiredError');
    expect(text).not.toContain('nova tentativa');
  });

  it('mostra a passagem pela dead-letter e a volta à fila', () => {
    deadLetter('p1');
    store.requeue('p1');

    expect(output('inspect', file, 'p1').split('\n').slice(-4)).toEqual([
      '  3  1970-01-01 00:16:40.000  ATTEMPT_FAILED          tentativa 1, PermanentError: CEP inválido',
      '  4  1970-01-01 00:16:40.000  WORKFLOW_DEAD_LETTERED',
      '  5  1970-01-01 00:16:40.000  WORKFLOW_REQUEUED',
      '',
    ]);
  });

  it('corta payloads e mensagens longas, avisando, e --full mostra tudo', () => {
    const payload = JSON.stringify('x'.repeat(500));
    create('p1', payload);
    acquire().deadLetter({ name: 'Error', message: 'y'.repeat(300) });

    const short = output('inspect', file, 'p1');
    expect(short).toContain(`  Entrada     "${'x'.repeat(199)}… [cortado: 200 de 502 caracteres; veja tudo com --full]\n`);
    expect(short).toContain(`Error: ${'y'.repeat(200)}… [cortado: 200 de 300 caracteres; veja tudo com --full]\n`);

    const full = output('inspect', file, 'p1', '--full');
    expect(full).toContain(`  Entrada     ${payload}\n`);
    expect(full).toContain(`Error: ${'y'.repeat(300)}\n`);
    expect(full).not.toContain('cortado');
  });

  it('não parte ao meio um caractere que ocupa duas posições', () => {
    create('p1', JSON.stringify(`${'x'.repeat(198)}😀fim da mensagem`));

    expect(output('inspect', file, 'p1')).toContain(`"${'x'.repeat(198)}… [cortado: 199 de`);
  });

  it('só mostra a pilha do erro, com suas causas, quando --full é pedido', () => {
    create('p1');
    const cause = { name: 'Error', message: 'ECONNREFUSED', stack: 'Error: ECONNREFUSED\n    at rede.ts:9' };
    acquire().deadLetter({ name: 'Error', message: 'falhou', stack: 'Error: falhou\n    at C:\\segredo.ts:1', cause });

    expect(output('inspect', file, 'p1')).not.toMatch(/segredo|rede\.ts/);
    expect(output('inspect', file, 'p1', '--full')).toContain(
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
  it('lista só as execuções em dead-letter, com o motivo e sem a pilha', () => {
    create('na-fila');
    acquire().retryIn(LEASE_MS, { name: 'Error', message: 'outra' });
    deadLetter('p1');
    clock.freeze(1_000);
    deadLetter('p22', 'CPF inválido');

    expect(output('dlq', file)).toBe(
      [
        'EXECUÇÃO  WORKFLOW  FALHOU EM (UTC)          MOTIVO',
        'p1        pedido    1970-01-01 00:16:40.000  PermanentError: CEP inválido',
        'p22       pedido    1970-01-01 00:16:41.000  PermanentError: CPF inválido',
        '',
        '2 execuções em DEAD_LETTER. Use replay para devolver uma delas à fila.',
        '',
      ].join('\n'),
    );
  });

  it('avisa quando não há nenhuma', () => {
    create('na-fila');

    expect(output('dlq', file)).toBe('Nenhuma execução em DEAD_LETTER.\n');
  });
});

describe('replay <banco> <execução>', () => {
  it('devolve a execução à fila, pronta para o próximo worker', () => {
    deadLetter('p1');
    clock.freeze(60_000);

    expect(output('replay', file, 'p1')).toBe(
      'A execução "p1" voltou à fila. O próximo worker livre a retoma, sem repetir os passos concluídos.\n',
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
    ['concluída', () => store.appendEvent('p1', 2, { type: 'WORKFLOW_COMPLETED', payload: null })],
  ])('recusa uma execução %s, sem mudar nada', (_state, prepare) => {
    create('p1');
    prepare();
    const readAll = () => [
      db.prepare('SELECT * FROM executions').all(),
      db.prepare('SELECT * FROM events ORDER BY seq').all(),
    ];
    const before = readAll();

    expect(run('replay', file, 'p1')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Erro: A execução "p1" não está em dead-letter.\n',
    });
    expect(readAll()).toEqual(before);
  });

  it('não cria tabelas no banco de outro programa', () => {
    const path = join(directory, 'outro.db');
    const other = openDatabase(path);
    other.exec('CREATE TABLE clientes (nome TEXT)');
    other.close();
    const before = readFileSync(path);

    expect(run('replay', path, 'p1')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('não é um banco') });
    expect(readFileSync(path)).toEqual(before);
  });

  it('não migra um banco de uma versão anterior', () => {
    db.pragma('user_version = 1');

    expect(run('replay', file, 'p1')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('versão 1') });
    expect(db.pragma('user_version', { simple: true })).toBe(1);
  });
});

describe('erros', () => {
  it.each([['inspect'], ['dlq'], ['inspect', 'p1'], ['replay', 'p1']])(
    '%s %s em um banco inexistente falha sem criar o arquivo',
    (command, ...execution) => {
      const path = join(directory, 'nao-existe.db');

      expect(run(command, path, ...execution)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Erro: Não existe um banco em "${path}".\n`,
      });
      expect(existsSync(path)).toBe(false);
    },
  );

  it.each(['inspect', 'replay'])('%s de uma execução inexistente', (command) => {
    expect(run(command, file, 'p1')).toEqual({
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
    ['argumentos demais', ['inspect', 'x.db', 'p1', 'p2']],
    ['opção desconhecida', ['inspect', 'x.db', '--json']],
    ['--full sem execução', ['inspect', 'x.db', '--full']],
    ['--full em outro comando', ['dlq', 'x.db', '--full']],
  ])('uso incorreto, com o código 2 e as instruções: %s', (_name, args) => {
    const result = run(...args);

    expect(result).toMatchObject({ exitCode: 2, stdout: '' });
    expect(result.stderr).toMatch(/^Erro: .+\n\nUso:\n/);
  });

  it.each([[['help']], [['--help']], [['replay', '-h']]])('%j mostra as instruções como saída normal', (args) => {
    expect(output(...args)).toMatch(/^Uso:\n/);
  });

  it('um banco corrompido gera uma mensagem com o código do SQLite', () => {
    create('p1', JSON.stringify('x'.repeat(50_000)));
    db.close();
    const path = join(directory, 'cortado.db');
    writeFileSync(path, readFileSync(file).subarray(0, 8 * 4096));

    expect(run('inspect', path, 'p1')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Erro: O SQLite não conseguiu ler ou gravar o banco: .+ \(SQLITE_CORRUPT\w*\)\.\n$/),
    });
  });

  it('um erro que a CLI não conhece é propagado, para não esconder um defeito', () => {
    create('p1');
    db.exec("INSERT INTO events VALUES ('p1', 2, 'EVENTO_NOVO', NULL, NULL, 0)");

    expect(() => run('inspect', file, 'p1')).toThrow('Tipo de evento desconhecido');
  });
});

it('caracteres de controle vindos do banco não chegam ao terminal', () => {
  deadLetter('p\u001b[2J1', 'linha 1\nlinha 2\u001b]0;título\u0007\u202e');

  for (const text of [
    output('inspect', file),
    output('inspect', file, 'p\u001b[2J1', '--full'),
    output('dlq', file),
    run('replay', file, 'x\u001b[2J').stderr,
  ]) {
    expect(text.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\u202e]/u);
  }
  expect(output('dlq', file)).toContain('p\\u001b[2J1');
  expect(output('dlq', file)).toContain('linha 1\\nlinha 2\\u001b]0;título\\u0007\\u202e');
});
