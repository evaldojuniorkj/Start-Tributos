// Carrega um lote JSON de produtos no Start Tributos, enriquece NCMs na Receita Federal
// e roda o motor IBS/CBS + Imposto Seletivo (chamando o Jev apenas nos NCMs com exceção).
//
// Uso:
//   TYPESAFE_API_KEY=... node src/carregar-piloto.mjs data/piloto-express.json [--sem-jev]

import { readFileSync } from 'node:fs';
import { normalizarGtin } from '../catalogo.mjs';
import { abrirBanco } from './banco.mjs';
import { padronizarDescricao } from './padronizador.mjs';
import { DIR_REFERENCIAS, importarTabelasLocais, enriquecerNcmsReceita } from './sincronizar-oficiais.mjs';
import { analisarCandidatosNcm, montarPerguntasIbsCbs, decidirEnquadramentoIbsCbs, chamarJev } from './motor-ibs-cbs.mjs';

const DATA_VIGENCIA = '2026-12-18';

async function main() {
  const args = process.argv.slice(2);
  const arquivo = args.find((a) => !a.startsWith('--'));
  const semJev = args.includes('--sem-jev');
  const apiKey = process.env.TYPESAFE_API_KEY;
  if (!arquivo) {
    console.error('Uso: node src/carregar-piloto.mjs <arquivo.json> [--sem-jev]');
    process.exit(1);
  }
  if (!semJev && !apiKey) {
    console.error('Defina TYPESAFE_API_KEY ou rode com --sem-jev.');
    process.exit(1);
  }

  const db = abrirBanco();
  importarTabelasLocais(db, DIR_REFERENCIAS, DATA_VIGENCIA);

  const lista = JSON.parse(readFileSync(arquivo, 'utf8'));
  const agora = new Date().toISOString();

  // 1. Enriquece os NCMs únicos na API oficial de Dados Abertos da Receita Federal
  const statsNcm = await enriquecerNcmsReceita(db, lista.map((p) => p.ncm), DATA_VIGENCIA);
  console.error('NCMs enriquecidos na Receita Federal:', statsNcm);

  // 2. Upsert de produtos no catálogo
  const stmtFindGtin = db.prepare('SELECT id FROM produtos_catalogo WHERE gtin = ?');
  const stmtFindCod = db.prepare('SELECT id FROM produtos_catalogo WHERE codigo_origem = ? AND gtin IS NULL');
  const stmtIns = db.prepare(`
    INSERT INTO produtos_catalogo (gtin, codigo_origem, nome_original, nome_padronizado, categoria, embalagem, medida, ncm, criado_em, atualizado_em)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpd = db.prepare(`
    UPDATE produtos_catalogo
       SET codigo_origem = ?, nome_original = ?, nome_padronizado = ?, categoria = ?, embalagem = ?, medida = ?, ncm = ?, atualizado_em = ?
     WHERE id = ?
  `);

  const produtosDb = [];
  db.exec('BEGIN');
  try {
    for (const p of lista) {
      const gtin = normalizarGtin(p.gtin ?? '');
      const pad = padronizarDescricao(p.descricao, p.unidade || 'UN');
      const categoria = String(p.grupo || 'OUTROS').trim().toUpperCase();
      const ncm = String(p.ncm || '').replace(/\D/g, '') || null;

      let existing = gtin ? stmtFindGtin.get(gtin) : stmtFindCod.get(p.codigo);
      let id;
      if (existing) {
        id = existing.id;
        stmtUpd.run(p.codigo, p.descricao, pad.nome, categoria, pad.embalagem, pad.medida, ncm, agora, id);
      } else {
        const res = stmtIns.run(gtin, p.codigo, p.descricao, pad.nome, categoria, pad.embalagem, pad.medida, ncm, agora, agora);
        id = Number(res.lastInsertRowid);
      }
      produtosDb.push({
        id,
        gtin,
        codigo_origem: p.codigo,
        nome_padronizado: pad.nome,
        categoria,
        embalagem: pad.embalagem,
        medida: pad.medida,
        ncm,
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // 3. Classificação IBS/CBS + IS (determinística primeiro; Jev apenas quando exige julgamento)
  const stmtGetNcm = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?');
  const filasJev = [];
  const resultados = new Array(produtosDb.length);

  for (let i = 0; i < produtosDb.length; i++) {
    const prod = produtosDb[i];
    const ncmRow = prod.ncm ? stmtGetNcm.get(prod.ncm) : null;
    const analise = analisarCandidatosNcm(prod.ncm, ncmRow);
    if (analise.exigeJev && !semJev) {
      filasJev.push({ i, prod, ncmRow, analise });
    } else if (analise.exigeJev && semJev) {
      resultados[i] = {
        prod,
        dec: {
          ncm: prod.ncm,
          cstIbsCbs: '000',
          cClassTrib: '000001',
          sujeitoIsOrigem: Boolean(analise.isPeloNcm),
          cstIsVarejo: analise.isPeloNcm ? '200' : null,
          anexoLc214: analise.anexos[0]?.anexo ?? null,
          status: 'precisa_rotulo',
          confianca: 0.5,
          motivo: 'NCM possui exceção LC 214 / IS; rode sem --sem-jev para triagem com Jev.',
          atributos: {},
        },
        origem: 'deterministico',
        payload: null,
      };
    } else {
      resultados[i] = {
        prod,
        dec: decidirEnquadramentoIbsCbs(prod, ncmRow, analise, null),
        origem: 'deterministico',
        payload: { analise: analise.tipo },
      };
    }
  }

  let tokensIn = 0;
  let tokensOut = 0;
  let modelo = '';
  let next = 0;
  const CONCORRENCIA = 8;

  async function worker() {
    while (next < filasJev.length) {
      const { i, prod, ncmRow, analise } = filasJev[next++];
      const body = montarPerguntasIbsCbs(prod, ncmRow, analise);
      const resp = await chamarJev(body, apiKey);
      if (!modelo && resp.model) modelo = resp.model;
      tokensIn += resp.usage?.input_tokens ?? 0;
      tokensOut += resp.usage?.output_tokens ?? 0;
      resultados[i] = {
        prod,
        dec: decidirEnquadramentoIbsCbs(prod, ncmRow, analise, resp.answers),
        origem: 'jev_texto',
        payload: { model: resp.model, answers: resp.answers },
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCORRENCIA, filasJev.length) }, worker));

  // 4. Gravar enquadramentos (preservando linhas já marcadas como 'revisado')
  const stmtUpsertEnq = db.prepare(`
    INSERT INTO enquadramentos_ibs_cbs (
      produto_id, inicio_vigencia, ncm, cst_ibs_cbs, c_class_trib,
      sujeito_is_origem, cst_is_varejo, anexo_lc214, status, confianca, motivo, atualizado_em
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(produto_id, inicio_vigencia) DO UPDATE SET
      ncm = excluded.ncm,
      cst_ibs_cbs = excluded.cst_ibs_cbs,
      c_class_trib = excluded.c_class_trib,
      sujeito_is_origem = excluded.sujeito_is_origem,
      cst_is_varejo = excluded.cst_is_varejo,
      anexo_lc214 = excluded.anexo_lc214,
      status = excluded.status,
      confianca = excluded.confianca,
      motivo = excluded.motivo,
      atualizado_em = excluded.atualizado_em
    WHERE enquadramentos_ibs_cbs.status <> 'revisado'
  `);
  const stmtUpdAttr = db.prepare('UPDATE produtos_catalogo SET atributos_json = ? WHERE id = ?');
  const stmtEvid = db.prepare('INSERT INTO evidencias_classificacao (produto_id, origem, payload_json, criado_em) VALUES (?, ?, ?, ?)');

  const resumo = {
    total: resultados.length,
    semChamarJev: resultados.length - filasJev.length,
    chamadosJev: filasJev.length,
    modelo,
    tokens: { input: tokensIn, output: tokensOut },
    porStatus: {},
    porClassTrib: {},
    sujeitoIsOrigem: { sim: 0, nao: 0 },
  };

  db.exec('BEGIN');
  try {
    for (const { prod, dec, origem, payload } of resultados) {
      stmtUpsertEnq.run(
        prod.id,
        DATA_VIGENCIA,
        dec.ncm,
        dec.cstIbsCbs,
        dec.cClassTrib,
        dec.sujeitoIsOrigem ? 1 : 0,
        dec.cstIsVarejo,
        dec.anexoLc214,
        dec.status,
        dec.confianca,
        dec.motivo,
        agora,
      );
      stmtUpdAttr.run(JSON.stringify(dec.atributos ?? {}), prod.id);
      if (payload) stmtEvid.run(prod.id, origem, JSON.stringify(payload), agora);

      resumo.porStatus[dec.status] = (resumo.porStatus[dec.status] || 0) + 1;
      resumo.porClassTrib[dec.cClassTrib] = (resumo.porClassTrib[dec.cClassTrib] || 0) + 1;
      resumo.sujeitoIsOrigem[dec.sujeitoIsOrigem ? 'sim' : 'nao']++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  console.log(JSON.stringify(resumo, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
