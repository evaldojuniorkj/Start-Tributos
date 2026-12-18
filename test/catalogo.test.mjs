import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizarGtin, buscarProdutos, consultarRegra } from '../catalogo.mjs';

const ctx = {
  produtoId: 'exemplo', regime: 'simples', data: '2026-11-23',
  ufOrigem: 'RR', ufDestino: 'RR', operacao: 'venda',
  finalidade: 'consumo', perfilDestinatario: 'nao-contribuinte',
  origemMercadoria: 'nacional',
};
const { data, ...chave } = ctx;
const revisada = {
  ...chave, inicio: '2026-01-01', fim: '2026-12-31', status: 'revisado',
  fonte: 'https://example.com/regra-ficticia-para-teste', tributos: { observacao: 'fixture, não usar' },
};

test('preserva zeros iniciais e rejeita GTIN inválido', () => {
  assert.equal(normalizarGtin(' 012345678905 '), '012345678905');
  assert.equal(normalizarGtin('012345678904'), null);
  assert.equal(normalizarGtin(12345678905), null);
});
test('busca por nome sem acento, GTIN e NCM', () => {
  const p = [{ id: 'a', nome: 'Café de exemplo', gtin: '012345678905', ncm: '09012100' }];
  for (const termo of ['cafe', '012345678905', '0901.21.00']) assert.deepEqual(buscarProdutos(p, termo), p);
  assert.deepEqual(buscarProdutos(p, 'outro'), []);
});
test('consulta não supõe informação, nem usa regra de outro regime, UF ou período', () => {
  for (const parcial of [{ ...ctx, ufDestino: '' }, { ...ctx, data: '2026-02-31' }]) {
    const r = consultarRegra([revisada], parcial);
    assert.equal(r.status, 'incompleto');
    assert.equal(r.regra, undefined);
  }
  for (const diferente of [{ ...ctx, ufDestino: 'AM' }, { ...ctx, regime: 'real' }, { ...ctx, data: '2027-01-01' }]) {
    const r = consultarRegra([revisada], diferente);
    assert.equal(r.status, 'pendente');
    assert.equal(r.regra, undefined);
  }
});
test('exige fonte e revisão, e não escolhe entre regras conflitantes', () => {
  for (const regra of [{ ...revisada, fonte: '' }, { ...revisada, status: 'rascunho' }]) {
    const r = consultarRegra([regra], ctx);
    assert.equal(r.status, 'pendente');
    assert.equal(r.regra, undefined);
  }
  const conflito = consultarRegra([revisada, { ...revisada, tributos: { observacao: 'conflito' } }], ctx);
  assert.equal(conflito.status, 'conflito');
  assert.equal(conflito.regra, undefined);
  const r = consultarRegra([revisada], ctx);
  assert.equal(r.status, 'revisado');
  assert.deepEqual(r.regra, revisada);
});

test('vigência corrompida ou tributos sem valor não liberam regra', () => {
  for (const regra of [{ ...revisada, fim: false }, { ...revisada, fim: 0 }, { ...revisada, tributos: { ICMS: null } }]) {
    assert.equal(consultarRegra([regra], ctx).status, 'pendente');
  }
  assert.equal(consultarRegra([{ ...revisada, fim: null }], ctx).status, 'revisado');
});
