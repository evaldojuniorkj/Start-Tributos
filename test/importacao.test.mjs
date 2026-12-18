import test from 'node:test';
import assert from 'node:assert/strict';
import { previsualizarCsv, validarProduto } from '../catalogo.mjs';

test('prévia aceita aspas, ponto e vírgula, GTIN com zero e preço documentado', () => {
  const csv = '\ufeffnome;gtin;ncm;unidade;fonte;precoCentavos;precoFonte;precoMunicipio;precoData\r\n"Café; 250 g";012345678905;0901.21.00;UN;Fornecedor A;1225;Pesquisa interna;Boa Vista;2026-11-23';
  const { validos, erros } = previsualizarCsv(csv, []);
  assert.deepEqual(erros, []);
  assert.equal(validos[0].nome, 'Café; 250 g');
  assert.equal(validos[0].gtin, '012345678905');
  assert.equal(validos[0].ncm, '09012100');
  assert.equal(validos[0].precoCentavos, 1225);
});
test('prévia não sobrescreve código, rejeita inválidos e separa os registros válidos', () => {
  const csv = 'nome,gtin,unidade,ncm,fonte\nRepetido,012345678905,UN,,CSV\nInválido,012345678904,UN,,CSV\nProduto novo,,UN,,CSV';
  const { validos, erros } = previsualizarCsv(csv, [{ gtin: '012345678905' }]);
  assert.deepEqual(validos.map(p => p.nome), ['Produto novo']);
  assert.deepEqual(erros.map(e => e.linha), [2, 3]);
});
test('preço exige fonte, município e data válida; ausência não vira zero', () => {
  const entrada = { nome: 'Produto', unidade: 'UN', fonte: 'Cadastro próprio' };
  assert.equal(validarProduto(entrada).produto.precoCentavos, null);
  assert.equal(validarProduto({ ...entrada, precoCentavos: 0 }).produto, null);
  assert.equal(validarProduto({ ...entrada, precoCentavos: '1e3', precoFonte: 'x', precoMunicipio: 'x', precoData: '2026-11-23' }).produto, null);
});
test('CSV inválido não retorna linhas parcialmente importáveis', () => {
  const r = previsualizarCsv('nome,unidade,fonte\n"abriu aspas,UN,CSV', []);
  assert.equal(r.validos.length, 0);
  assert.equal(r.erros[0].linha, 2);
});
