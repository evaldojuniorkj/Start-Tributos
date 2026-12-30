// Camada de persistência do Start Tributos (IBS/CBS + Imposto Seletivo).
// shortcut: SQLite local via node:sqlite (zero dependências), migrar para Postgres quando a API tiver múltiplas instâncias.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CAMINHO_BANCO_PADRAO =
  process.env.START_TRIBUTOS_DB || new URL('../data/tributos.sqlite', import.meta.url).pathname;

export function abrirBanco(caminho = CAMINHO_BANCO_PADRAO) {
  if (caminho !== ':memory:') {
    mkdirSync(dirname(caminho), { recursive: true });
  }
  const db = new DatabaseSync(caminho);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (caminho !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  garantirSchema(db);
  return db;
}

export function garantirSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tabelas_oficiais_meta (
      chave TEXT PRIMARY KEY,
      fonte TEXT NOT NULL,
      url TEXT,
      data_referencia TEXT NOT NULL,
      total_registros INTEGER NOT NULL,
      atualizado_em TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ncm_oficial (
      codigo TEXT PRIMARY KEY,
      descricao TEXT NOT NULL,
      hierarquia TEXT NOT NULL,
      tributado_is INTEGER,
      aliquota_is_ad_valorem REAL,
      aliquota_is_ad_rem REAL,
      unidade_is TEXT,
      consultado_receita_em TEXT
    );

    CREATE TABLE IF NOT EXISTS classtrib_ibs_cbs (
      codigo TEXT PRIMARY KEY,
      cst TEXT NOT NULL,
      descricao_cst TEXT,
      descricao TEXT NOT NULL,
      tratamento TEXT,
      reducao_ibs_uf REAL NOT NULL DEFAULT 0,
      reducao_ibs_mun REAL NOT NULL DEFAULT 0,
      reducao_cbs REAL NOT NULL DEFAULT 0,
      apropria_credito_ibs INTEGER NOT NULL DEFAULT 0,
      apropria_credito_cbs INTEGER NOT NULL DEFAULT 0,
      tipo_aliquota TEXT,
      referencia_normativa TEXT,
      texto_curto TEXT,
      data_atualizacao TEXT
    );

    CREATE TABLE IF NOT EXISTS classtrib_is (
      codigo TEXT PRIMARY KEY,
      cst TEXT NOT NULL,
      descricao_cst TEXT,
      descricao TEXT NOT NULL,
      tratamento TEXT,
      tipo_aliquota TEXT
    );

    CREATE TABLE IF NOT EXISTS produtos_catalogo (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gtin TEXT UNIQUE,
      codigo_origem TEXT,
      nome_original TEXT NOT NULL,
      nome_padronizado TEXT NOT NULL,
      categoria TEXT NOT NULL,
      embalagem TEXT NOT NULL DEFAULT 'nao_informada',
      medida TEXT,
      ncm TEXT,
      preco_sugerido_centavos INTEGER,
      preco_min_centavos INTEGER,
      preco_max_centavos INTEGER,
      preco_observacoes INTEGER NOT NULL DEFAULT 0,
      preco_uf TEXT,
      preco_data TEXT,
      preco_fonte TEXT,
      atributos_json TEXT NOT NULL DEFAULT '{}',
      criado_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_produtos_ncm ON produtos_catalogo(ncm);
    CREATE INDEX IF NOT EXISTS idx_produtos_categoria ON produtos_catalogo(categoria);

    CREATE TABLE IF NOT EXISTS enquadramentos_ibs_cbs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      produto_id INTEGER NOT NULL REFERENCES produtos_catalogo(id) ON DELETE CASCADE,
      inicio_vigencia TEXT NOT NULL,
      fim_vigencia TEXT,
      ncm TEXT NOT NULL,
      cst_ibs_cbs TEXT NOT NULL,
      c_class_trib TEXT NOT NULL REFERENCES classtrib_ibs_cbs(codigo),
      sujeito_is_origem INTEGER NOT NULL DEFAULT 0,
      cst_is_varejo TEXT,
      c_class_trib_is_varejo TEXT,
      anexo_lc214 TEXT,
      status TEXT NOT NULL CHECK (status IN ('rascunho','triagem_jev','precisa_rotulo','conflito','revisado')),
      confianca REAL,
      motivo TEXT,
      fonte_url TEXT,
      fundamento_legal TEXT,
      revisado_por TEXT,
      revisado_em TEXT,
      atualizado_em TEXT NOT NULL,
      UNIQUE (produto_id, inicio_vigencia)
    );

    CREATE INDEX IF NOT EXISTS idx_enq_status ON enquadramentos_ibs_cbs(status);
    CREATE INDEX IF NOT EXISTS idx_enq_classtrib ON enquadramentos_ibs_cbs(c_class_trib);

    CREATE TABLE IF NOT EXISTS evidencias_classificacao (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      produto_id INTEGER NOT NULL REFERENCES produtos_catalogo(id) ON DELETE CASCADE,
      origem TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      criado_em TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aliquotas_referencia (
      chave TEXT PRIMARY KEY,
      esfera TEXT NOT NULL,
      codigo_ente TEXT,
      data_referencia TEXT NOT NULL,
      aliquota_referencia REAL NOT NULL,
      aliquota_propria REAL,
      fonte TEXT NOT NULL,
      atualizado_em TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fila_curadoria_gtin (
      gtin TEXT PRIMARY KEY,
      ncm_informado TEXT,
      descricao_informada TEXT,
      consultas INTEGER NOT NULL DEFAULT 1,
      primeira_consulta_em TEXT NOT NULL,
      ultima_consulta_em TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      prefixo TEXT NOT NULL,
      hash_sha256 TEXT NOT NULL UNIQUE,
      limite_por_minuto INTEGER NOT NULL DEFAULT 180,
      ativo INTEGER NOT NULL DEFAULT 1,
      total_consultas INTEGER NOT NULL DEFAULT 0,
      ultimo_uso_em TEXT,
      criado_em TEXT NOT NULL,
      revogado_em TEXT
    );

    CREATE TABLE IF NOT EXISTS contas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      senha TEXT NOT NULL,
      limite_por_minuto INTEGER NOT NULL DEFAULT 180,
      bloqueada_em TEXT,
      criado_em TEXT NOT NULL,
      ultimo_acesso_em TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessoes (
      hash TEXT PRIMARY KEY,
      conta_id INTEGER NOT NULL REFERENCES contas(id),
      expira_em INTEGER NOT NULL -- em milissegundos
    );

    CREATE TABLE IF NOT EXISTS codigos_de_recuperacao (
      conta_id INTEGER PRIMARY KEY REFERENCES contas(id),
      hash TEXT NOT NULL,
      tentativas INTEGER NOT NULL DEFAULT 0,
      expira_em INTEGER NOT NULL -- em milissegundos
    );

    CREATE TABLE IF NOT EXISTS uso_por_dia (
      chave_id INTEGER NOT NULL REFERENCES api_keys(id),
      dia TEXT NOT NULL,
      consultas INTEGER NOT NULL,
      PRIMARY KEY (chave_id, dia)
    ) WITHOUT ROWID;
  `);

  // A chave criada pela equipe segue sem conta, com o limite dela.
  const colunasDaChave = new Set(db.prepare('PRAGMA table_info(api_keys)').all().map((c) => c.name));
  if (!colunasDaChave.has('conta_id')) db.exec('ALTER TABLE api_keys ADD COLUMN conta_id INTEGER REFERENCES contas(id);');
  if (!colunasDaChave.has('vence_em')) db.exec('ALTER TABLE api_keys ADD COLUMN vence_em TEXT;');
  db.exec('CREATE INDEX IF NOT EXISTS api_keys_por_conta ON api_keys (conta_id);');

  // Migração aditiva segura para bancos SQLite já criados antes das colunas de preço sugerido
  const cols = new Set(db.prepare('PRAGMA table_info(produtos_catalogo)').all().map((c) => c.name));
  const novas = [
    ['preco_sugerido_centavos', 'INTEGER'],
    ['preco_min_centavos', 'INTEGER'],
    ['preco_max_centavos', 'INTEGER'],
    ['preco_observacoes', 'INTEGER NOT NULL DEFAULT 0'],
    ['preco_uf', 'TEXT'],
    ['preco_data', 'TEXT'],
    ['preco_fonte', 'TEXT'],
  ];
  for (const [col, tipo] of novas) {
    if (!cols.has(col)) db.exec(`ALTER TABLE produtos_catalogo ADD COLUMN ${col} ${tipo};`);
  }
}
