import test from 'node:test';
import assert from 'node:assert/strict';
import { abrirBanco } from '../src/banco.mjs';
import { DIR_REFERENCIAS, ehNcmCapituloIs, enriquecerNcmsReceita, importarTabelasLocais } from '../src/sincronizar-oficiais.mjs';
import { padronizarDescricao } from '../src/padronizador.mjs';
import {
  analisarCandidatosNcm,
  decidirEnquadramentoIbsCbs,
  revisarEnquadramento,
  consultarTributacao,
} from '../src/motor-ibs-cbs.mjs';
import { criarServidorApi } from '../src/api.mjs';

function criarBancoTeste() {
  const db = abrirBanco(':memory:');
  importarTabelasLocais(db, DIR_REFERENCIAS, '2026-12-18');
  db.prepare('UPDATE ncm_oficial SET tributado_is = 1, aliquota_is_ad_valorem = 10.0 WHERE codigo = ?').run('22021000');
  db.prepare('UPDATE ncm_oficial SET tributado_is = 1, aliquota_is_ad_valorem = 3.0 WHERE codigo = ?').run('22030000');
  db.prepare('UPDATE ncm_oficial SET tributado_is = 1, aliquota_is_ad_valorem = 13.0, aliquota_is_ad_rem = 2.13, unidade_is = ? WHERE codigo = ?').run('VN', '24022000');
  db.prepare('UPDATE ncm_oficial SET tributado_is = 0 WHERE codigo IN (?, ?, ?)').run('20098921', '27101259', '19041000');
  return db;
}

test('padronizador respeita caixa maiúscula/título, acento, medida no fim e remoção de caixa de compra', () => {
  const nfe = padronizarDescricao('REFRI COCA COLA LT 350ML S/ACUCAR', 'UN');
  assert.equal(nfe.nome, 'REFRIGERANTE COCA COLA SEM ACUCAR LATA 350ML');
  assert.equal(nfe.embalagem, 'lata');
  assert.equal(nfe.medida, '350ML');

  const vitrine = padronizarDescricao('RUFFLES CEBOLA SALSA 25X68G', 'UN', { caixa: 'titulo', semAcento: false });
  assert.equal(vitrine.nome, 'Ruffles Cebola Salsa 68g');
  assert.equal(vitrine.caixaRemovida, '25X68G');

  const mantemCaixa = padronizarDescricao('RUFFLES CEBOLA SALSA 25X68G', 'UN', { caixa: 'maiuscula', removerCaixaCompra: false });
  assert.equal(mantemCaixa.nome, 'RUFFLES CEBOLA SALSA 25X68G');
  assert.equal(mantemCaixa.caixaRemovida, null);

  const abreviacoes = padronizarDescricao('NECTAR.CAJU.VALLE 1.5 LITROS S/ACUCAR', 'UN');
  assert.equal(abreviacoes.nome, 'NECTAR CAJU VALLE SEM ACUCAR 1.5L');
  assert.equal(abreviacoes.medida, '1.5L');

  const preposicoes = padronizarDescricao('BISC C.CHOC C/GOTAS P/CAFE S/LACTOSE 120GR', 'UN');
  assert.equal(preposicoes.nome, 'BISCOITO COBERTURA CHOCOLATE COM GOTAS PARA CAFE SEM LACTOSE 120G');
});

test('motor IBS/CBS + IS separa casos determinísticos (combustível/tabaco/integral) de exceções Jev', () => {
  const db = criarBancoTeste();

  // Combustível monofásico -> 620006 sem chamar Jev
  const ncmGas = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?').get('27101259');
  const anGas = analisarCandidatosNcm('27101259', ncmGas);
  assert.equal(anGas.exigeJev, false);
  const decGas = decidirEnquadramentoIbsCbs({ ncm: '27101259' }, ncmGas, anGas);
  assert.equal(decGas.cstIbsCbs, '620');
  assert.equal(decGas.cClassTrib, '620006');

  // Tabaco -> 000001 + IS na origem sem chamar Jev
  const ncmCig = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?').get('24022000');
  const anCig = analisarCandidatosNcm('24022000', ncmCig);
  assert.equal(anCig.exigeJev, false);
  const decCig = decidirEnquadramentoIbsCbs({ ncm: '24022000' }, ncmCig, anCig);
  assert.equal(decCig.cClassTrib, '000001');
  assert.equal(decCig.sujeitoIsOrigem, true);

  // Coca-Cola Original (IS=true) vs Sem Açúcar (IS=false) vs Zona cinza (precisa_rotulo)
  const ncmRefri = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?').get('22021000');
  const anRefri = analisarCandidatosNcm('22021000', ncmRefri);
  assert.equal(anRefri.exigeJev, true);

  const cocaOrig = decidirEnquadramentoIbsCbs({ ncm: '22021000' }, ncmRefri, anRefri, { contem_adicao_acucar: { noul: 0.96 } });
  assert.equal(cocaOrig.sujeitoIsOrigem, true);
  assert.equal(cocaOrig.status, 'triagem_jev');

  const cocaZero = decidirEnquadramentoIbsCbs({ ncm: '22021000' }, ncmRefri, anRefri, { contem_adicao_acucar: { noul: 0.04 } });
  assert.equal(cocaZero.sujeitoIsOrigem, false);
  assert.equal(cocaZero.status, 'triagem_jev');

  const bebidaDuvida = decidirEnquadramentoIbsCbs({ ncm: '22021000' }, ncmRefri, anRefri, { contem_adicao_acucar: { noul: 0.5 } });
  assert.equal(bebidaDuvida.status, 'precisa_rotulo');

  // Suco natural Anexo VII (200034 redução 60%)
  const ncmSuco = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?').get('20098921');
  const anSuco = analisarCandidatosNcm('20098921', ncmSuco);
  const decSuco = decidirEnquadramentoIbsCbs({ ncm: '20098921' }, ncmSuco, anSuco, { anexo_200034: { noul: 0.92 } });
  assert.equal(decSuco.cstIbsCbs, '200');
  assert.equal(decSuco.cClassTrib, '200034');
});

test('API independente exige revisão fiscal para liberar emissão e valida CST/cClassTrib/fonte', async () => {
  const db = criarBancoTeste();
  const agora = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO produtos_catalogo (
      gtin, codigo_origem, nome_original, nome_padronizado, categoria, embalagem, medida, ncm,
      preco_sugerido_centavos, preco_min_centavos, preco_max_centavos, preco_observacoes, preco_uf, preco_data, preco_fonte,
      criado_em, atualizado_em
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 600, 500, 700, 3, 'RR', '2026-12-18', 'Referência agregada', ?, ?)
  `).run('7894900010015', '000154', 'REFRI COCA COLA LT 350ML ORIGINAL', 'REFRIGERANTE COCA COLA ORIGINAL LATA 350ML', 'REFRIGERANTES', 'lata', '350ML', '22021000', agora, agora);

  db.prepare(`
    INSERT INTO enquadramentos_ibs_cbs (produto_id, inicio_vigencia, ncm, cst_ibs_cbs, c_class_trib, sujeito_is_origem, cst_is_varejo, status, confianca, motivo, atualizado_em)
    VALUES (?, '2026-12-18', '22021000', '000', '000001', 1, '200', 'triagem_jev', 0.95, 'Triagem Jev', ?)
  `).run(Number(ins.lastInsertRowid), agora);

  const server = criarServidorApi(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Health
    const h = await (await fetch(`${base}/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.totalProdutos, 1);

    // 2. Consulta antes de revisar -> não libera para emissão
    const c1 = await (await fetch(`${base}/v1/consultar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gtin: '7894900010015', data: '2026-12-18' }),
    })).json();
    assert.equal(c1.status, 'triagem_jev');
    assert.equal(c1.liberadoParaEmissao, false);

    // 3. Revisão com CST incompatível com cClassTrib -> 400
    const bad = await fetch(`${base}/v1/produtos/7894900010015/revisar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ncm: '22021000',
        cstIbsCbs: '200',
        cClassTrib: '000001',
        fonteUrl: 'https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm',
        revisadoPor: 'Evaldo',
      }),
    });
    assert.equal(bad.status, 400);

    // 4. Revisão válida -> promove para revisado e libera emissão
    const ok = await fetch(`${base}/v1/produtos/7894900010015/revisar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ncm: '22021000',
        cstIbsCbs: '000',
        cClassTrib: '000001',
        sujeitoIsOrigem: true,
        inicioVigencia: '2026-12-18',
        fonteUrl: 'https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm',
        revisadoPor: 'Evaldo',
      }),
    });
    assert.equal(ok.status, 200);

    // 5. Consulta pós-revisão com estilo de caixa personalizado (titulo) e regime lucro_real
    const c2 = await (await fetch(`${base}/v1/consultar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gtin: '7894900010015', data: '2026-12-18', regime: 'lucro_real', uf: 'RR', caixa: 'titulo' }),
    })).json();
    assert.equal(c2.status, 'revisado');
    assert.equal(c2.liberadoParaEmissao, true);
    assert.equal(c2.produto.nome, 'Refrigerante Coca Cola Original Lata 350ml');
    assert.equal(c2.produto.precoSugerido.medianaCentavos, 600);
    assert.equal(c2.produto.precoSugerido.observacoes, 3);
    assert.equal(c2.tributacao.ibsCbs.cClassTrib, '000001');
    assert.equal(c2.tributacao.impostoSeletivo.sujeitoNaOrigem, true);
    assert.equal(c2.tributacao.impostoSeletivo.aliquotaAdValoremOrigem, 10);
    assert.equal(c2.tributacao.aplicacaoRegime.destacarIbsCbsPorFora, true);
    assert.equal(c2.tributacao.aplicacaoRegime.aliquotasEfetivas.cbs, 0.9);
    assert.equal(c2.tributacao.aplicacaoRegime.aliquotasEfetivas.ibsUf, 0.1);

    // 6. Consulta em lote (modo Start-Loja) detecta divergência por célula + diferença de regime
    const lote = await (await fetch(`${base}/v1/consultar-lote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filial: { uf: 'RR', regime: 'simples_nacional' },
        data: '2026-12-18',
        itens: [
          { produtoId: 'p1', gtin: '7894900010015', ncmAtual: '99999999', descricaoAtual: 'REFRI COCA COLA' },
          { produtoId: 'p2', gtin: '7891991294942' },
          { produtoId: 'p3', ncm: '27101259' },
        ],
      }),
    })).json();
    assert.equal(lote.resumo.divergente, 1);
    assert.equal(lote.resumo.nao_encontrado, 1);
    assert.equal(lote.resumo.pendente_revisao, 1);
    assert.deepEqual(lote.itens[0].camposDivergentes, ['ncm', 'descricao']);
    assert.equal(lote.itens[0].tributacao.aplicacaoRegime.destacarIbsCbsPorFora, false);
    assert.equal(lote.itens[2].origemConsulta, 'ncm');
    assert.equal(lote.itens[2].tributacao.ibsCbs.cClassTrib, '620006');

    // 7. GTIN desconhecido (7891991294942) entrou automaticamente na fila de curadoria
    const cur = await (await fetch(`${base}/v1/curadoria`)).json();
    assert.equal(cur.total, 1);
    assert.equal(cur.itens[0].gtin, '7891991294942');

    // 8. Consulta pública por NCM com exceção sinaliza requerConfirmacaoAtributos
    const respNcm = await fetch(`${base}/v1/consultar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ncm: '22021000', data: '2026-12-18', regime: 'lucro_presumido' }),
    });
    assert.equal(respNcm.headers.get('access-control-allow-origin'), '*');
    const ncmBody = await respNcm.json();
    assert.equal(ncmBody.origemConsulta, 'ncm');
    assert.equal(ncmBody.requerConfirmacaoAtributos, true);

    // 9. Painel HTML servido em /painel
    const painel = await fetch(`${base}/painel`);
    assert.equal(painel.status, 200);
    assert.match(await painel.text(), /Start Tributos/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('modo público exige Bearer START_TRIBUTOS_ADMIN_KEY para rotas de revisão', async () => {
  const db = criarBancoTeste();
  const server = criarServidorApi(db, { adminKey: 'segredo-teste-123', host: '0.0.0.0' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Leitura continua pública
    const h = await fetch(`${base}/health`);
    assert.equal(h.status, 200);
    assert.equal((await h.json()).escritaProtegida, true);

    // Escrita sem token -> 401
    const semToken = await fetch(`${base}/v1/produtos/aprovar-lote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gtins: ['7894900010015'], revisadoPor: 'Evaldo', fonteUrl: 'https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm' }),
    });
    assert.equal(semToken.status, 401);

    // Escrita com token válido passa da autenticação
    const comToken = await fetch(`${base}/v1/produtos/aprovar-lote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer segredo-teste-123' },
      body: JSON.stringify({ gtins: ['7894900010015'], revisadoPor: 'Evaldo', fonteUrl: 'https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm' }),
    });
    assert.equal(comToken.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('analisar-rotulo envia header TypeSafe-Danger-Zone-Images + Box e tira item de precisa_rotulo', async () => {
  const db = criarBancoTeste();
  const agora = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO produtos_catalogo (gtin, codigo_origem, nome_original, nome_padronizado, categoria, embalagem, medida, ncm, criado_em, atualizado_em)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('7896828000482', '000173', 'AGUA COCO KERO COCO 330ML', 'AGUA COCO KERO COCO 330ML', 'AGUAS', 'tetra_pak', '330ML', '20098921', agora, agora);

  db.prepare(`
    INSERT INTO enquadramentos_ibs_cbs (produto_id, inicio_vigencia, ncm, cst_ibs_cbs, c_class_trib, sujeito_is_origem, status, confianca, motivo, atualizado_em)
    VALUES (?, '2026-12-18', '20098921', '000', '000001', 0, 'precisa_rotulo', 0.14, 'Zona cinza Anexo VII', ?)
  `).run(Number(ins.lastInsertRowid), agora);

  let chamadaRecebida = null;
  const server = criarServidorApi(db, {
    adminKey: 'admin-rotulo',
    typesafeApiKey: 'chave-fake',
    chamarJev: async (body, _key, _tent, headersExtras) => {
      chamadaRecebida = { body, headersExtras };
      return {
        model: 'jev-1.14.0',
        usage: { input_tokens: 410, output_tokens: 52 },
        answers: {
          rotulo_legivel: { type: 'noul', noul: 0.96 },
          ingredientes_visiveis: { type: 'noul', noul: 0.91 },
          box_ingredientes: { type: 'box', box: { top: 0.2, bottom: 0.65, left: 0.1, right: 0.9 }, confidence: 0.88 },
          tem_conservante: { type: 'noul', noul: 0.08 },
          contem_adicao_acucar: { type: 'noul', noul: 0.05 },
          anexo_200034: { type: 'noul', noul: 0.93 },
        },
      };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Sem token -> 401
    const unauth = await fetch(`${base}/v1/produtos/7896828000482/analisar-rotulo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'jpg', dataBase64: '/9j/4AAQ' }),
    });
    assert.equal(unauth.status, 401);

    // Formato inválido (webp) -> 400
    const badFmt = await fetch(`${base}/v1/produtos/7896828000482/analisar-rotulo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-rotulo' },
      body: JSON.stringify({ format: 'webp', dataBase64: 'UklGR' }),
    });
    assert.equal(badFmt.status, 400);

    // Imagem válida -> envia header Danger Zone + Box e atualiza para Anexo VII (200034)
    const ok = await fetch(`${base}/v1/produtos/7896828000482/analisar-rotulo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-rotulo' },
      body: JSON.stringify({ format: 'jpg', dataBase64: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==', data: '2026-12-18' }),
    });
    assert.equal(ok.status, 200);
    const json = await ok.json();

    assert.equal(chamadaRecebida.headersExtras['TypeSafe-Danger-Zone-Images'], 'true');
    assert.equal(chamadaRecebida.body.questions.box_ingredientes.type, 'box');
    assert.equal(json.rotuloLegivel, true);
    assert.equal(json.ingredientesVisiveis, true);
    assert.equal(json.boxIngredientes.top, 0.2);
    assert.equal(json.consultaAtualizada.status, 'triagem_jev');
    assert.equal(json.consultaAtualizada.previaTriagem.ibsCbs.cClassTrib, '200034');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('enriquecerNcmsReceita filtra capítulos do Imposto Seletivo e interrompe ao detectar WAF', async () => {
  assert.equal(ehNcmCapituloIs('22041010'), true);
  assert.equal(ehNcmCapituloIs('24022000'), true);
  assert.equal(ehNcmCapituloIs('07133319'), false);

  const db = criarBancoTeste();
  let chamadas = 0;
  const res = await enriquecerNcmsReceita(
    db,
    ['07133319', '22041010', '22060010'],
    '2026-12-18',
    {
      somenteCapitulosIs: true,
      intervaloMs: 0,
      fetchImpl: async () => {
        chamadas++;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/html' }),
          text: async () => '<html><head><title>Request Rejected</title></head></html>',
        };
      },
    },
  );
  assert.equal(res.elegiveis, 2);
  assert.equal(res.bloqueadoWaf, true);
  assert.equal(chamadas, 1);
});

test('documentação (/docs + /openapi.json), API keys gratuitas, cache LRU e rate limit anti-abuso', async () => {
  const db = criarBancoTeste();
  const server = criarServidorApi(db, { adminKey: 'admin-segredo', host: '127.0.0.1', maxReqAnonimoPorMinuto: 2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. Documentação pública (/docs e /openapi.json)
    const docs = await fetch(`${base}/docs`);
    assert.equal(docs.status, 200);
    assert.match(await docs.text(), /Start Tributos — Documentação da API/);

    const spec = await (await fetch(`${base}/openapi.json`)).json();
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/v1/consultar']);
    assert.ok(spec.paths['/v1/consultar-lote']);

    // 2. Consulta unitária anônima funciona, usa cache e aplica rate limit (2/min no teste)
    const r1 = await fetch(`${base}/v1/consultar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ncm: '27101259', data: '2026-12-18' }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-cache'), 'MISS');
    assert.equal(r1.headers.get('x-ratelimit-limit'), '2');

    const r2 = await fetch(`${base}/v1/consultar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ncm: '27101259', data: '2026-12-18' }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-cache'), 'HIT');

    const r3 = await fetch(`${base}/v1/consultar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ncm: '27101259', data: '2026-12-18' }),
    });
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get('retry-after')) >= 1);

    // 3. Listagem do catálogo e consulta em lote exigem autenticação em modo protegido
    const prodSemAuth = await fetch(`${base}/v1/produtos`);
    assert.equal(prodSemAuth.status, 401);

    const loteSemChave = await fetch(`${base}/v1/consultar-lote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itens: [{ produtoId: '1', ncm: '27101259' }] }),
    });
    assert.equal(loteSemChave.status, 401);

    // 4. Admin gera chave gratuita st_live_... -> libera lote e limite próprio -> revogar bloqueia
    const criadaResp = await fetch(`${base}/v1/chaves`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-segredo' },
      body: JSON.stringify({ nome: 'Start-Loja Teste', limitePorMinuto: 180 }),
    });
    assert.equal(criadaResp.status, 201);
    const criada = await criadaResp.json();
    assert.match(criada.chave, /^st_live_[0-9a-f]{32}$/);

    const loteComChave = await fetch(`${base}/v1/consultar-lote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': criada.chave },
      body: JSON.stringify({ itens: [{ produtoId: '1', ncm: '27101259' }] }),
    });
    assert.equal(loteComChave.status, 200);
    assert.equal(loteComChave.headers.get('x-ratelimit-limit'), '180');

    const rev = await fetch(`${base}/v1/chaves/${criada.id}/revogar`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-segredo' },
    });
    assert.equal(rev.status, 200);

    const aposRevogar = await fetch(`${base}/v1/consultar-lote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': criada.chave },
      body: JSON.stringify({ itens: [{ produtoId: '1', ncm: '27101259' }] }),
    });
    assert.equal(aposRevogar.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
