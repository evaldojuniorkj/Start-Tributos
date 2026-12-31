import test from 'node:test';
import assert from 'node:assert/strict';
import { abrirBanco } from '../src/banco.mjs';
import { criarChaveApi, criarServidorApi } from '../src/api.mjs';

async function subir(t) {
  const db = abrirBanco(':memory:');
  const server = criarServidorApi(db, { adminKey: 'admin' });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const chamar = async (caminho, corpo, token = 'admin') => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${caminho}`, {
      method: corpo === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
    });
    return { status: r.status, json: await r.json() };
  };
  return { db, chamar };
}

test('a equipe vê contas e chaves, muda o limite, bloqueia e desbloqueia', async (t) => {
  const { db, chamar } = await subir(t);
  const conta = (email) => Number(db.prepare("INSERT INTO contas (email, senha, criado_em, ultimo_acesso_em) VALUES (?, 'x', '2026-12-30', '2026-12-30')").run(email).lastInsertRowid);
  const [a, b] = [conta('a@exemplo.com'), conta('b@exemplo.com')];
  const daA = criarChaveApi(db, { nome: 'ERP', contaId: a });
  criarChaveApi(db, { nome: 'Vencida', contaId: a, venceEm: '2020-01-01T00:00:00.000Z' });
  const daEquipe = criarChaveApi(db, { nome: 'Start X', limitePorMinuto: 600 });
  db.prepare('UPDATE api_keys SET total_consultas = 7 WHERE conta_id = ?').run(a);

  for (const caminho of ['/v1/contas', `/v1/contas/${a}/limite`, `/v1/contas/${a}/bloquear`, `/v1/chaves/${daEquipe.id}/limite`]) {
    assert.equal((await chamar(caminho, caminho === '/v1/contas' ? undefined : {}, daA.chave)).status, 401, caminho);
  }

  const { json } = await chamar('/v1/contas');
  assert.deepEqual(json.resumo, { contas: 2, bloqueadas: 0, chavesAtivas: 2 });
  assert.deepEqual(json.itens.map((i) => i.nome), ['Start X', 'b@exemplo.com', 'a@exemplo.com']);
  assert.deepEqual(json.itens[2], { tipo: 'conta', id: a, nome: 'a@exemplo.com', chaves: [daA.prefixo], limitePorMinuto: 180, consultas: 14, ultimoUsoEm: null, bloqueada: false });
  assert.ok(!JSON.stringify(json).includes(daA.chave));
  assert.deepEqual((await chamar(`/v1/contas?busca=${daA.prefixo}`)).json.itens.map((i) => i.id), [a]);

  assert.deepEqual((await chamar(`/v1/contas/${a}/limite`, { limitePorMinuto: 500 })).json, { nome: 'a@exemplo.com', antes: 180, depois: 500 });
  assert.equal((await chamar(`/v1/chaves/${daEquipe.id}/limite`, { limitePorMinuto: 900 })).json.antes, 600);
  assert.equal((await chamar(`/v1/chaves/${daA.id}/limite`, { limitePorMinuto: 900 })).status, 404, 'o limite do cliente é o da conta');
  for (const limitePorMinuto of [0, 2001, 1.5, '180', null]) assert.equal((await chamar(`/v1/contas/${a}/limite`, { limitePorMinuto })).status, 400);

  assert.notEqual((await chamar('/v1/consultar-lote', { itens: [] }, daA.chave)).status, 401);
  assert.deepEqual((await chamar(`/v1/contas/${a}/bloquear`, {})).json, { nome: 'a@exemplo.com', antes: false, depois: true });
  assert.equal((await chamar('/v1/consultar-lote', { itens: [] }, daA.chave)).status, 401);
  assert.deepEqual((await chamar('/v1/contas?situacao=bloqueada')).json.itens.map((i) => i.id), [a]);
  assert.equal((await chamar('/v1/contas?situacao=ativa')).json.total, 2);
  await chamar(`/v1/contas/${a}/desbloquear`, {});
  assert.notEqual((await chamar('/v1/consultar-lote', { itens: [] }, daA.chave)).status, 401);
  assert.equal((await chamar(`/v1/contas/${b + 99}/bloquear`, {})).status, 404);
});

test('o produto aprovado sai da fila, e revisar de novo em outro dia não vira conflito', async (t) => {
  const { db, chamar } = await subir(t);
  db.exec(`
    INSERT INTO ncm_oficial (codigo, descricao, hierarquia) VALUES ('04029900', 'Outros', 'Leite'), ('22030000', 'Cervejas de malte', 'Cervejas');
    INSERT INTO classtrib_ibs_cbs (codigo, cst, descricao) VALUES ('000001', '000', 'Integral');
    INSERT INTO produtos_catalogo (id, gtin, nome_original, nome_padronizado, categoria, ncm, criado_em, atualizado_em)
      VALUES (1, '7891000100103', 'x', 'CAFE COM LEITE 395G', 'X', '22030000', '2026', '2026'), (2, '7894900010015', 'y', 'OUTRO', 'X', '22030000', '2026', '2026');
    INSERT INTO enquadramentos_ibs_cbs (produto_id, inicio_vigencia, ncm, cst_ibs_cbs, c_class_trib, anexo_lc214, status, motivo, atualizado_em)
      VALUES (1, '2026-01-01', '22030000', '000', '000001', 'I', 'conflito', 'NCM', '2026'), (2, '2026-01-01', '22030000', '000', '000001', NULL, 'conflito', 'NCM', '2026');`);
  const fila = async (resto = '') => (await chamar(`/v1/produtos?status=conflito${resto}`)).json;
  assert.deepEqual([(await fila()).total, (await fila('&limit=1')).paginas, (await fila('&limit=1&pagina=2')).itens[0].nome], [2, 2, 'OUTRO']);
  assert.equal((await fila('&busca=caf%C3%A9')).itens[0].ncm_descricao, 'Cervejas de malte');
  assert.equal((await fila('&busca=2203.00.00')).total, 2);

  const revisar = (inicioVigencia) => chamar('/v1/produtos/7891000100103/revisar', {
    ncm: '04029900', cstIbsCbs: '000', cClassTrib: '000001', fonteUrl: 'https://www.planalto.gov.br/', revisadoPor: 'Equipe', ...(inicioVigencia && { inicioVigencia }),
  });
  assert.equal((await revisar('2026-12-01')).json.status, 'revisado');
  assert.deepEqual((await fila()).itens.map((i) => i.nome), ['OUTRO']);
  const { json } = await revisar();
  assert.equal(json.status, 'revisado');
  assert.equal(json.tributacao.anexoLc214, 'I');
  assert.equal((await chamar('/v1/consultar', { gtin: '7891000100103', data: '2026-12-15' })).json.status, 'revisado', 'a de antes vale até a véspera');
});
