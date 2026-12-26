import type { SqliteDatabase } from './database.js';

/**
 * Migrações em ordem. O `user_version` do banco guarda quantas já foram aplicadas, então uma migração
 * publicada não muda mais: alterações no schema entram como um novo item no fim da lista.
 */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE executions (
    id            TEXT    NOT NULL PRIMARY KEY,
    workflow_name TEXT    NOT NULL,
    created_at    INTEGER NOT NULL
  ) STRICT;

  -- Histórico append-only. payload NULL representa undefined; o texto 'null' representa null.
  CREATE TABLE events (
    execution_id TEXT    NOT NULL REFERENCES executions (id),
    seq          INTEGER NOT NULL,
    type         TEXT    NOT NULL,
    step_key     TEXT,
    payload      TEXT,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, seq)
  ) STRICT;

  CREATE UNIQUE INDEX events_step_completed_once
    ON events (execution_id, step_key) WHERE type = 'STEP_COMPLETED';

  CREATE TRIGGER events_reject_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'events é append-only'); END;

  CREATE TRIGGER events_reject_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events é append-only'); END;
  `,
  `
  -- Estado operacional da fila. Ao contrário de events, é atualizado no lugar (ADR 0001).
  -- PENDING inclui a execução em andamento: quem diz se ela tem dono é lease_expires_at.
  ALTER TABLE executions ADD COLUMN status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'COMPLETED', 'DEAD_LETTER'));
  -- Tentativas seguidas sem concluir nenhum passo, contando a que está em andamento.
  ALTER TABLE executions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE executions ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
  -- Cresce a cada aquisição e nunca volta. O lease só vale enquanto lease_expires_at não é NULL.
  ALTER TABLE executions ADD COLUMN lease_token INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE executions ADD COLUMN lease_expires_at INTEGER;

  UPDATE executions SET
    next_attempt_at = created_at,
    status = CASE
      WHEN EXISTS (SELECT 1 FROM events WHERE execution_id = executions.id AND type = 'WORKFLOW_COMPLETED')
      THEN 'COMPLETED' ELSE 'PENDING'
    END;

  CREATE INDEX executions_pending ON executions (next_attempt_at) WHERE status = 'PENDING';
  `,
  `
  -- Espera em que a execução está suspensa. Ela continua PENDING, e next_attempt_at diz quando volta à fila.
  -- O CHECK garante que quem espera não prende um worker.
  ALTER TABLE executions ADD COLUMN wait_key TEXT CHECK (wait_key IS NULL OR lease_expires_at IS NULL);

  CREATE UNIQUE INDEX events_wait_once
    ON events (execution_id, step_key, type) WHERE type IN ('WAIT_STARTED', 'WAIT_COMPLETED');

  -- Sinais recebidos de fora. Só o dono do lease grava em events, então eles chegam por aqui, e a própria execução
  -- copia o valor para o histórico. A chave primária faz valer o primeiro de cada chave.
  CREATE TABLE signals (
    execution_id TEXT    NOT NULL REFERENCES executions (id),
    signal_key   TEXT    NOT NULL,
    payload      TEXT,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, signal_key)
  ) STRICT;

  CREATE TRIGGER signals_reject_update BEFORE UPDATE ON signals
    BEGIN SELECT RAISE(ABORT, 'signals é append-only'); END;

  CREATE TRIGGER signals_reject_delete BEFORE DELETE ON signals
    BEGIN SELECT RAISE(ABORT, 'signals é append-only'); END;
  `,
  `
  -- A mudança de nome é uma proteção (ADR 0009). Um worker da versão 3 que já esteja com o banco aberto filtra a fila por
  -- workflow_name, sem olhar a versão. Sem esta coluna, a consulta dele falha em vez de entregar o que ele não conhece.
  ALTER TABLE executions RENAME COLUMN workflow_name TO workflow;
  -- As execuções que já existem nasceram do código sem versão declarada, que equivale à 1.
  ALTER TABLE executions ADD COLUMN workflow_version INTEGER NOT NULL DEFAULT 1 CHECK (workflow_version >= 1);

  -- Cada worker busca só as versões que conhece. As outras, por mais que se acumulem, ficam fora do caminho.
  DROP INDEX executions_pending;
  CREATE INDEX executions_ready ON executions (workflow, workflow_version, next_attempt_at) WHERE status = 'PENDING';
  `,
  `
  -- Hora em que o histórico da execução foi apagado (ADR 0010). A linha fica, porque é ela que guarda o ID.
  ALTER TABLE executions ADD COLUMN purged_at INTEGER CHECK (purged_at IS NULL OR status = 'COMPLETED');

  CREATE TRIGGER executions_purge_is_final BEFORE UPDATE OF purged_at ON executions WHEN OLD.purged_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'a limpeza do histórico não pode ser desfeita'); END;

  -- Enquanto há eventos, a chave estrangeira também impede isto. Depois da limpeza, só estes gatilhos.
  CREATE TRIGGER executions_reject_delete BEFORE DELETE ON executions
    BEGIN SELECT RAISE(ABORT, 'a linha da execução guarda o ID, que não pode ser usado de novo'); END;

  CREATE TRIGGER executions_reject_new_id BEFORE UPDATE OF id ON executions
    BEGIN SELECT RAISE(ABORT, 'a linha da execução guarda o ID, que não pode ser usado de novo'); END;

  -- NOT EXISTS nunca dá NULL: na dúvida, como em um evento sem execução, recusa.
  DROP TRIGGER events_reject_delete;
  CREATE TRIGGER events_reject_delete BEFORE DELETE ON events
    WHEN NOT EXISTS (SELECT 1 FROM executions WHERE id = OLD.execution_id AND purged_at IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'events é append-only'); END;

  DROP TRIGGER signals_reject_delete;
  CREATE TRIGGER signals_reject_delete BEFORE DELETE ON signals
    WHEN NOT EXISTS (SELECT 1 FROM executions WHERE id = OLD.execution_id AND purged_at IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'signals é append-only'); END;

  -- Um processo da versão 4 que já esteja com o banco aberto não conhece purged_at. Ele vê um histórico vazio e tentaria
  -- recomeçar o workflow. Aqui, a gravação de STEP_STARTED falha antes de o passo rodar.
  CREATE TRIGGER events_reject_purged BEFORE INSERT ON events
    WHEN EXISTS (SELECT 1 FROM executions WHERE id = NEW.execution_id AND purged_at IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'o histórico desta execução foi apagado'); END;

  CREATE TRIGGER signals_reject_purged BEFORE INSERT ON signals
    WHEN EXISTS (SELECT 1 FROM executions WHERE id = NEW.execution_id AND purged_at IS NOT NULL)
    BEGIN SELECT RAISE(ABORT, 'o histórico desta execução foi apagado'); END;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Cria ou atualiza o schema. Se qualquer parte falhar, o banco fica como estava. */
export function migrate(db: SqliteDatabase): void {
  // IMMEDIATE: se dois processos abrirem um banco novo juntos, o segundo espera e lê a versão já atualizada.
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true }) as number;
    if (version > SCHEMA_VERSION) {
      throw new Error(
        `O banco "${db.name}" está na versão ${version} do schema, mas este motor só conhece até a ${SCHEMA_VERSION}.`,
      );
    }
    for (const migration of MIGRATIONS.slice(version)) db.exec(migration);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}
