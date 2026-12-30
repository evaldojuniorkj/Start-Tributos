import test from 'node:test';
import assert from 'node:assert/strict';
import { abrirBanco } from '../src/banco.mjs';
import { criarServidorApi } from '../src/api.mjs';

const SENHA = 'uma senha comprida';

async function subir(t) {
  const db = abrirBanco(':memory:');
  const server = criarServidorApi(db, { adminKey: 'admin' });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const chamar = async (caminho, { corpo, ...cabecalhos } = {}) => {
    const r = await fetch(base + caminho, {
      method: corpo === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...cabecalhos },
      ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
    });
    return { status: r.status, cabecalhos: r.headers, json: await r.json() };
  };
  const entrar = async (email) => {
    const r = await chamar('/conta/criar', { corpo: { email, senha: SENHA } });
    assert.equal(r.status, 201);
    return r.cabecalhos.get('set-cookie').split(';')[0];
  };
  const lote = (chave) => chamar('/v1/consultar-lote', { 'X-API-Key': chave, corpo: { itens: [] } });
  return { db, chamar, entrar, lote };
}

test('o cliente cria a conta, cria a chave, usa, vê o uso e revoga', async (t) => {
  const { db, chamar, entrar, lote } = await subir(t);
  const cookie = await entrar(' Dev@Exemplo.com.br ');
  const criada = await chamar('/conta/chaves', { cookie, corpo: { nome: 'ERP', validade: '30' } });
  assert.equal(criada.status, 201);
  assert.match(criada.json.chave, /^st_live_[0-9a-f]{32}$/);

  const uso = await lote(criada.json.chave);
  assert.notEqual(uso.status, 401);
  assert.equal(uso.cabecalhos.get('x-ratelimit-limit'), '180');

  const { json } = await chamar('/conta/dados', { cookie });
  assert.equal(json.email, 'dev@exemplo.com.br');
  assert.equal(json.chaves[0].situacao, 'ativa');
  assert.ok(json.chaves[0].venceEm && json.chaves[0].ultimoUsoEm);
  assert.ok(!JSON.stringify(json).includes(criada.json.chave), 'a chave completa não volta');
  const { dias } = (await chamar('/conta/uso?dias=14', { cookie })).json;
  assert.equal(dias.length, 14);
  assert.equal(dias.at(-1).consultas, 1);

  db.prepare("UPDATE api_keys SET vence_em = '2020-01-01T00:00:00.000Z'").run();
  assert.equal((await lote(criada.json.chave)).status, 401, 'chave vencida não entra');
  db.prepare('UPDATE api_keys SET vence_em = NULL').run();
  assert.equal((await chamar(`/conta/chaves/${json.chaves[0].id}/revogar`, { cookie, corpo: {} })).status, 200);
  assert.equal((await lote(criada.json.chave)).status, 401);

  await chamar('/conta/sair', { cookie, corpo: {} });
  assert.equal((await chamar('/conta/dados', { cookie })).status, 401);
});

test('uma conta não vê nem revoga a chave da outra', async (t) => {
  const { db, chamar, entrar, lote } = await subir(t);
  const [a, b] = [await entrar('a@exemplo.com'), await entrar('b@exemplo.com')];
  const { chave } = (await chamar('/conta/chaves', { cookie: a, corpo: { nome: 'A' } })).json;
  await lote(chave);
  const { id } = db.prepare('SELECT id FROM api_keys').get();
  assert.deepEqual((await chamar('/conta/dados', { cookie: b })).json.chaves, []);
  assert.equal((await chamar(`/conta/chaves/${id}/revogar`, { cookie: b, corpo: {} })).status, 404);
  assert.ok((await chamar(`/conta/uso?chave=${id}`, { cookie: b })).json.dias.every((d) => d.consultas === 0));
});

test('o limite por minuto é da conta, somando as chaves, e a conta bloqueada para na hora', async (t) => {
  const { db, chamar, entrar, lote } = await subir(t);
  const cookie = await entrar('a@exemplo.com');
  const nova = async (nome) => (await chamar('/conta/chaves', { cookie, corpo: { nome } })).json.chave;
  const [k1, k2] = [await nova('1'), await nova('2')];
  db.prepare('UPDATE contas SET limite_por_minuto = 2').run();
  await lote(k1);
  assert.notEqual((await lote(k2)).status, 429);
  assert.equal((await lote(k1)).status, 429);
  assert.equal(db.prepare('SELECT sum(consultas) AS n FROM uso_por_dia').get().n, 2, 'a recusada não conta');
  db.prepare("UPDATE contas SET bloqueada_em = '2026-12-30'").run();
  assert.equal((await lote(k2)).status, 401);
  assert.equal((await chamar('/conta/dados', { cookie })).status, 401);
});

test('cada conta tem até 10 chaves ativas', async (t) => {
  const { chamar, entrar } = await subir(t);
  const cookie = await entrar('a@exemplo.com');
  for (let i = 0; i < 10; i++) assert.equal((await chamar('/conta/chaves', { cookie, corpo: { nome: `k${i}` } })).status, 201);
  assert.equal((await chamar('/conta/chaves', { cookie, corpo: { nome: 'k11' } })).status, 409);
});

test('a senha certa entra, a errada não, e nem a senha nem a sessão ficam legíveis no banco', async (t) => {
  const { db, chamar, entrar } = await subir(t);
  const cookie = await entrar('a@exemplo.com');
  const tentar = (email, senha) => chamar('/conta/entrar', { corpo: { email, senha } });
  assert.equal((await tentar('A@exemplo.com', SENHA)).status, 200);
  const [errada, semConta] = [await tentar('a@exemplo.com', 'outra senha qualquer'), await tentar('x@exemplo.com', SENHA)];
  assert.equal(errada.status, 400);
  assert.deepEqual(errada.json, semConta.json, 'a resposta não diz quem tem conta');
  const guardado = JSON.stringify([db.prepare('SELECT * FROM contas').all(), db.prepare('SELECT * FROM sessoes').all()]);
  assert.ok(!guardado.includes(SENHA) && !guardado.includes(cookie.split('=')[1]));
  for (let i = 0; i < 3; i++) await tentar('a@exemplo.com', 'outra senha qualquer');
  assert.equal((await tentar('a@exemplo.com', SENHA)).status, 429, 'trava por e-mail');
});

test('recusa conta repetida, senha curta, contas em série, outra origem e corpo nulo', async (t) => {
  const { db, chamar } = await subir(t);
  const criar = (email, senha = SENHA, resto = {}) => chamar('/conta/criar', { ...resto, corpo: { email, senha } }).then((r) => r.status);
  assert.equal(await criar('sem-arroba'), 400);
  assert.equal(await criar('a@x.com', 'curta'), 400);
  assert.equal(await criar('a@x.com', SENHA, { origin: 'https://outro.exemplo' }), 403);
  assert.equal((await chamar('/conta/criar', { corpo: null })).status, 400);
  assert.deepEqual((await Promise.all([criar('a@x.com'), criar('a@x.com')])).sort(), [201, 409]);
  for (const nome of ['b', 'c', 'd']) assert.equal(await criar(`${nome}@x.com`), 201);
  assert.equal(await criar('e@x.com'), 429);
  assert.equal(db.prepare('SELECT count(*) AS n FROM contas').get().n, 4);
});

test('recupera a senha pelo código que a API do Start X retira, e derruba quem estava dentro', async (t) => {
  const { db, chamar, entrar } = await subir(t);
  const antiga = await entrar('a@exemplo.com');
  const esqueci = (email) => chamar('/conta/esqueci', { corpo: { email } }).then((r) => r.status);
  const retirar = () => chamar('/v1/recuperacoes/retirar', { authorization: 'Bearer admin', corpo: {} });
  const nova = (codigo, senha = 'outra senha comprida') => chamar('/conta/nova-senha', { 'x-real-ip': '10.0.0.2', corpo: { email: 'a@exemplo.com', codigo, senha } });

  assert.equal(await esqueci('a@exemplo.com'), 503, 'ninguém para enviar');
  assert.equal((await chamar('/v1/recuperacoes/retirar', { corpo: {} })).status, 401);
  assert.deepEqual((await retirar()).json.itens, []);
  assert.equal(await esqueci('a@exemplo.com'), 200);
  assert.equal(await esqueci('nao-existe@exemplo.com'), 200, 'não diz quem tem conta');
  assert.equal(await esqueci('a@exemplo.com'), 429);
  const { itens } = (await retirar()).json;
  assert.equal(itens.length, 1);
  assert.equal(itens[0].email, 'a@exemplo.com');
  assert.deepEqual((await retirar()).json.itens, [], 'sai uma vez só');
  const { codigo } = itens[0];
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM codigos_de_recuperacao').all()).includes(codigo));

  assert.equal((await nova(codigo === '000000' ? '111111' : '000000')).status, 400);
  assert.equal((await nova(codigo, 'curta')).status, 400);
  db.prepare('UPDATE codigos_de_recuperacao SET tentativas = 5').run();
  assert.equal((await nova(codigo)).status, 400, 'esgotado');
  db.prepare('UPDATE codigos_de_recuperacao SET tentativas = 0, expira_em = 1').run();
  assert.equal((await nova(codigo)).status, 400, 'vencido');
  db.prepare('UPDATE codigos_de_recuperacao SET expira_em = ?').run(Date.now() + 60_000);
  assert.equal((await nova(codigo)).status, 200);
  assert.equal((await nova(codigo)).status, 400, 'usado');
  assert.equal((await chamar('/conta/dados', { cookie: antiga })).status, 401);
  assert.equal((await chamar('/conta/entrar', { corpo: { email: 'a@exemplo.com', senha: SENHA } })).status, 400);
  assert.equal((await chamar('/conta/entrar', { corpo: { email: 'a@exemplo.com', senha: 'outra senha comprida' } })).status, 200);
});

test('banco antigo ganha as colunas novas sem perder a chave da equipe', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const { tmpdir } = await import('node:os');
  const pasta = mkdtempSync(`${tmpdir()}/tributos-`);
  t.after(() => rmSync(pasta, { recursive: true }));
  const antigo = new DatabaseSync(`${pasta}/b.sqlite`);
  antigo.exec(`CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, prefixo TEXT NOT NULL, hash_sha256 TEXT NOT NULL UNIQUE,
    limite_por_minuto INTEGER NOT NULL DEFAULT 180, ativo INTEGER NOT NULL DEFAULT 1, total_consultas INTEGER NOT NULL DEFAULT 0, ultimo_uso_em TEXT, criado_em TEXT NOT NULL, revogado_em TEXT);
    INSERT INTO api_keys (nome, prefixo, hash_sha256, criado_em) VALUES ('Start X', 'st_live_a', 'h', '2026-12-22');`);
  antigo.close();
  abrirBanco(`${pasta}/b.sqlite`).close();
  const db = abrirBanco(`${pasta}/b.sqlite`);
  assert.deepEqual({ ...db.prepare('SELECT nome, conta_id, vence_em FROM api_keys').get() }, { nome: 'Start X', conta_id: null, vence_em: null });
  db.close();
});
