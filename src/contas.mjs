// A gestão das contas e chaves, para o Start Admin. Quem confere o token de admin é a rota.

const POR_PAGINA = 50;

const recusa = (statusCode, mensagem) => Object.assign(new Error(mensagem), { statusCode });

/** As contas dos clientes e, junto, as chaves da equipe, que não têm conta. */
const LINHAS = `
  SELECT 'conta' AS tipo, c.id, c.email AS nome, c.limite_por_minuto, c.bloqueada_em IS NOT NULL AS bloqueada, c.criado_em
    FROM contas c
  UNION ALL
  SELECT 'chave', k.id, k.nome, k.limite_por_minuto, 0, k.criado_em FROM api_keys k WHERE k.conta_id IS NULL AND k.ativo = 1`;
const DA_LINHA = `((l.tipo = 'conta' AND k.conta_id = l.id) OR (l.tipo = 'chave' AND k.id = l.id))`;
const ATIVA = `k.ativo = 1 AND (k.vence_em IS NULL OR k.vence_em > $agora)`;

export function listarContas(db, { busca = '', situacao = '', pagina = 1 } = {}) {
  const agora = new Date().toISOString();
  const filtro = { $busca: busca.trim().toLowerCase(), $situacao: situacao, $agora: agora };
  const where = `
    WHERE ($situacao = '' OR l.bloqueada = ($situacao = 'bloqueada'))
      AND ($busca = '' OR instr(lower(l.nome), $busca) OR EXISTS (SELECT 1 FROM api_keys k WHERE ${DA_LINHA} AND ${ATIVA} AND instr(k.prefixo, $busca)))`;
  const total = db.prepare(`SELECT count(*) AS n FROM (${LINHAS}) l ${where}`).get(filtro).n;
  const itens = db.prepare(`
    SELECT l.*,
           (SELECT coalesce(sum(k.total_consultas), 0) FROM api_keys k WHERE ${DA_LINHA}) AS consultas,
           (SELECT max(k.ultimo_uso_em) FROM api_keys k WHERE ${DA_LINHA}) AS ultimo_uso_em,
           (SELECT json_group_array(k.prefixo) FROM api_keys k WHERE ${DA_LINHA} AND ${ATIVA}) AS chaves
      FROM (${LINHAS}) l ${where}
     ORDER BY l.tipo, l.criado_em DESC, l.id DESC LIMIT ${POR_PAGINA} OFFSET $pular
  `).all({ ...filtro, $pular: (pagina - 1) * POR_PAGINA });
  const resumo = db.prepare(`
    SELECT (SELECT count(*) FROM contas) AS contas,
           (SELECT count(*) FROM contas WHERE bloqueada_em IS NOT NULL) AS bloqueadas,
           (SELECT count(*) FROM api_keys k WHERE ${ATIVA}) AS chavesAtivas
  `).get({ $agora: agora });
  return {
    resumo: { ...resumo },
    total,
    pagina,
    paginas: Math.max(1, Math.ceil(total / POR_PAGINA)),
    itens: itens.map((l) => ({
      tipo: l.tipo,
      id: l.id,
      nome: l.nome,
      chaves: JSON.parse(l.chaves),
      limitePorMinuto: l.limite_por_minuto,
      consultas: l.consultas,
      ultimoUsoEm: l.ultimo_uso_em,
      bloqueada: Boolean(l.bloqueada),
    })),
  };
}

/** Responde o que era e o que ficou, para a auditoria do Start X. */
export function mudarLimite(db, tabela, id, limite) {
  if (!Number.isInteger(limite) || limite < 30 || limite > 2000) throw recusa(400, 'O limite vai de 30 a 2000 consultas por minuto.');
  const linha = tabela === 'contas'
    ? db.prepare('SELECT email AS nome, limite_por_minuto AS n FROM contas WHERE id = ?').get(id)
    : db.prepare('SELECT nome, limite_por_minuto AS n FROM api_keys WHERE id = ? AND conta_id IS NULL AND ativo = 1').get(id);
  if (!linha) throw recusa(404, 'Conta ou chave não encontrada.');
  db.prepare(`UPDATE ${tabela === 'contas' ? 'contas' : 'api_keys'} SET limite_por_minuto = ? WHERE id = ?`).run(limite, id);
  return { nome: linha.nome, antes: linha.n, depois: limite };
}

/** A conta bloqueada não entra no painel, e as chaves dela param na consulta seguinte. */
export function bloquearConta(db, id, bloquear) {
  const conta = db.prepare('SELECT email, bloqueada_em FROM contas WHERE id = ?').get(id);
  if (!conta) throw recusa(404, 'Conta não encontrada.');
  if (Boolean(conta.bloqueada_em) !== bloquear) {
    db.prepare('UPDATE contas SET bloqueada_em = ? WHERE id = ?').run(bloquear ? new Date().toISOString() : null, id);
  }
  return { nome: conta.email, antes: Boolean(conta.bloqueada_em), depois: bloquear };
}
