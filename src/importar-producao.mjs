// Importador deduplicado de GTINs agregados da produção para o Start Tributos.
// - Garante 0 duplicações (chave única por GTIN normalizado com dígito verificador válido).
// - Preserva itens já existentes (ex.: os 427 da Conveniência Express), atualizando apenas o preço sugerido.
// - Enriquece NCMs distintos na API pública da Receita Federal (/dados-abertos/ncm).
// - Classifica deterministicamente o que não exige Jev (0 tokens); marca conflitos e exceções para triagem.
//
// Uso:
//   node src/importar-producao.mjs data/export-producao-gtins.json

import { readFileSync } from 'node:fs';
import { normalizarGtin } from '../catalogo.mjs';
import { abrirBanco } from './banco.mjs';
import { padronizarDescricao } from './padronizador.mjs';
import { DIR_REFERENCIAS, importarTabelasLocais, enriquecerNcmsReceita } from './sincronizar-oficiais.mjs';
import { analisarCandidatosNcm, decidirEnquadramentoIbsCbs } from './motor-ibs-cbs.mjs';

const DATA_REF = '2026-12-18';
const FONTE_PRECO = 'Referência agregada de mercado (mediana Start-X)';

function normalizarGrupo(g) {
  const s = String(g || '').normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/\s+/g, ' ').trim();
  return s || 'OUTROS';
}

async function main() {
  const arquivo = process.argv[2];
  if (!arquivo) {
    console.error('Uso: node src/importar-producao.mjs <arquivo.json>');
    process.exit(1);
  }

  const db = abrirBanco();
  importarTabelasLocais(db, DIR_REFERENCIAS, DATA_REF);

  const brutos = JSON.parse(readFileSync(arquivo, 'utf8'));
  const agora = new Date().toISOString();

  // 1. Filtrar e deduplicar rigorosamente por GTIN normalizado com dígito verificador válido
  const porGtin = new Map();
  let rejeitadosDigito = 0;
  let duplicadosMesclados = 0;

  for (const r of brutos) {
    const gtin = normalizarGtin(r.gtin ?? '');
    if (!gtin) {
      rejeitadosDigito++;
      continue;
    }
    if (porGtin.has(gtin)) {
      duplicadosMesclados++;
      continue;
    }
    porGtin.set(gtin, { ...r, gtin });
  }

  const validos = [...porGtin.values()];
  console.error(`GTINs válidos únicos: ${validos.length} (rejeitados por dígito inválido: ${rejeitadosDigito}, duplicados mesclados: ${duplicadosMesclados})`);

  // 2. Enriquecer NCMs únicos na API oficial da Receita Federal (cacheado em ncm_oficial)
  const statsNcm = await enriquecerNcmsReceita(db, validos.map((x) => x.ncm), DATA_REF);
  console.error('Enriquecimento NCM Receita Federal:', statsNcm);

  // 3. Upsert sem sobrescrever itens já saneados (só completa preço sugerido nos já existentes)
  const stmtExist = db.prepare('SELECT id, nome_padronizado FROM produtos_catalogo WHERE gtin = ?');
  const stmtUpdPreco = db.prepare(`
    UPDATE produtos_catalogo
       SET preco_sugerido_centavos = ?,
           preco_min_centavos = ?,
           preco_max_centavos = ?,
           preco_observacoes = ?,
           preco_uf = ?,
           preco_data = ?,
           preco_fonte = ?,
           atualizado_em = ?
     WHERE id = ?
  `);
  const stmtInsProd = db.prepare(`
    INSERT INTO produtos_catalogo (
      gtin, nome_original, nome_padronizado, categoria, embalagem, medida, ncm,
      preco_sugerido_centavos, preco_min_centavos, preco_max_centavos, preco_observacoes,
      preco_uf, preco_data, preco_fonte, criado_em, atualizado_em
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtGetNcm = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?');
  const stmtInsEnq = db.prepare(`
    INSERT OR IGNORE INTO enquadramentos_ibs_cbs (
      produto_id, inicio_vigencia, ncm, cst_ibs_cbs, c_class_trib,
      sujeito_is_origem, cst_is_varejo, anexo_lc214, status, confianca, motivo, atualizado_em
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtEvid = db.prepare('INSERT INTO evidencias_classificacao (produto_id, origem, payload_json, criado_em) VALUES (?, ?, ?, ?)');

  const resumo = {
    gtinsValidosEntrada: validos.length,
    rejeitadosDigitoInvalido: rejeitadosDigito,
    jaExistentesAtualizadosPreco: 0,
    novosInseridos: 0,
    comPrecoSugerido: 0,
    novosPorStatus: {},
    novosPorClassTrib: {},
  };

  db.exec('BEGIN');
  try {
    for (const r of validos) {
      const temPreco = Number(r.preco_obs || 0) > 0 && Number.isFinite(r.preco_mediana_centavos);
      const pMed = temPreco ? Math.round(r.preco_mediana_centavos) : null;
      const pMin = temPreco ? Math.round(r.preco_min_centavos) : null;
      const pMax = temPreco ? Math.round(r.preco_max_centavos) : null;
      const pObs = temPreco ? Number(r.preco_obs) : 0;
      const pUf = temPreco ? (r.uf || 'RR') : null;
      const pData = temPreco ? DATA_REF : null;
      const pFonte = temPreco ? FONTE_PRECO : null;
      if (temPreco) resumo.comPrecoSugerido++;

      const existente = stmtExist.get(r.gtin);
      if (existente) {
        if (temPreco) {
          stmtUpdPreco.run(pMed, pMin, pMax, pObs, pUf, pData, pFonte, agora, existente.id);
        }
        resumo.jaExistentesAtualizadosPreco++;
        continue;
      }

      const pad = padronizarDescricao(r.descricao, r.unidade || 'UN');
      const ncmLimpo = String(r.ncm || '').replace(/\D/g, '');
      const ncmRow = ncmLimpo.length === 8 ? stmtGetNcm.get(ncmLimpo) : null;
      const ncmValido = ncmRow ? ncmLimpo : null;

      const ins = stmtInsProd.run(
        r.gtin,
        r.descricao,
        pad.nome,
        normalizarGrupo(r.grupo),
        pad.embalagem,
        pad.medida,
        ncmValido,
        pMed,
        pMin,
        pMax,
        pObs,
        pUf,
        pData,
        pFonte,
        agora,
        agora,
      );
      const prodId = Number(ins.lastInsertRowid);
      resumo.novosInseridos++;

      const analise = analisarCandidatosNcm(ncmValido, ncmRow);
      let dec;
      if (!ncmValido) {
        dec = {
          ncm: ncmLimpo || '00000000',
          cstIbsCbs: '000',
          cClassTrib: '000001',
          sujeitoIsOrigem: false,
          cstIsVarejo: null,
          anexoLc214: null,
          status: 'conflito',
          confianca: 0,
          motivo: 'NCM ausente ou inexistente na tabela oficial Siscomex.',
        };
      } else if (Number(r.ncms_distintos || 0) > 1) {
        dec = {
          ncm: ncmValido,
          cstIbsCbs: (analise.cClassTribDireto || '000001').slice(0, 3),
          cClassTrib: analise.cClassTribDireto || '000001',
          sujeitoIsOrigem: Boolean(analise.sujeitoIsDireto ?? analise.isPeloNcm),
          cstIsVarejo: analise.isPeloNcm ? '200' : null,
          anexoLc214: analise.anexo ?? null,
          status: 'conflito',
          confianca: 0.4,
          motivo: `Divergência de NCM entre redes (${r.ncms_distintos} NCMs distintos para este GTIN): revisar antes de publicar.`,
        };
      } else if (analise.exigeJev) {
        dec = {
          ncm: ncmValido,
          cstIbsCbs: '000',
          cClassTrib: '000001',
          sujeitoIsOrigem: Boolean(analise.isPeloNcm),
          cstIsVarejo: analise.isPeloNcm ? '200' : null,
          anexoLc214: analise.anexos[0]?.anexo ?? null,
          status: 'precisa_rotulo',
          confianca: 0.5,
          motivo: 'NCM com exceção da LC 214/2025 ou Imposto Seletivo: aguarda triagem Jev ou conferência de rótulo.',
        };
      } else {
        dec = decidirEnquadramentoIbsCbs({ ncm: ncmValido }, ncmRow, analise, null);
      }

      stmtInsEnq.run(
        prodId,
        DATA_REF,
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
      stmtEvid.run(
        prodId,
        'consenso_producao',
        JSON.stringify({ ncms_distintos: r.ncms_distintos, preco_obs: pObs, analise: analise.tipo }),
        agora,
      );

      resumo.novosPorStatus[dec.status] = (resumo.novosPorStatus[dec.status] || 0) + 1;
      resumo.novosPorClassTrib[dec.cClassTrib] = (resumo.novosPorClassTrib[dec.cClassTrib] || 0) + 1;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const totalFinal = db.prepare('SELECT count(*) AS total, count(DISTINCT gtin) AS gtins_unicos FROM produtos_catalogo').get();
  const filasTotais = db.prepare('SELECT status, count(*) AS n FROM enquadramentos_ibs_cbs GROUP BY status ORDER BY n DESC').all();
  console.log(JSON.stringify({ resumo, totalFinal, filasTotais }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
