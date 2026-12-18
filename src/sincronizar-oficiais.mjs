// Carrega as tabelas oficiais (NCM Siscomex + CST/cClassTrib IBS/CBS + IS Receita Federal) no banco.
// Uso:
//   node src/sincronizar-oficiais.mjs [--online] [--data 2026-12-18]

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { abrirBanco } from './banco.mjs';

export const DIR_REFERENCIAS = new URL('../data/referencias/', import.meta.url).pathname;
export const URL_BASE_RECEITA = 'https://piloto-cbs.tributos.gov.br/servico/calculadora-consumo/api/calculadora/dados-abertos';

// Capítulos/posições NCM legalmente elegíveis ao Imposto Seletivo (LC 214/2025, Art. 409):
// bebidas açucaradas (2202), alcoólicas (2203-2208), tabaco (24), minerais (26/2709/2711) e veículos/embarcações/aeronaves (87/88/89).
export function ehNcmCapituloIs(ncm) {
  const c = String(ncm || '').replace(/\D/g, '');
  if (c.length !== 8) return false;
  return /^(220[2-8]|24|26|2709|2711|87|88|89)/.test(c);
}

async function baixarJson(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  const contentType = res.headers?.get?.('content-type') || '';
  if (!res.ok) {
    const err = new Error(`Falha HTTP ${res.status} em ${url}`);
    err.status = res.status;
    err.retryAfter = Number(res.headers?.get?.('retry-after')) || null;
    throw err;
  }
  if (contentType && !contentType.includes('json')) {
    const body = await res.text();
    const err = new Error(`Resposta não-JSON (${contentType}) em ${url}`);
    err.wafRejeitado = /request rejected/i.test(body);
    throw err;
  }
  return res.json();
}

export async function baixarSnapshotsReceita(dataRef = new Date().toISOString().slice(0, 10), dir = DIR_REFERENCIAS) {
  mkdirSync(dir, { recursive: true });
  const arquivos = [
    ['classtrib-cbs-ibs.json', `${URL_BASE_RECEITA}/classificacoes-tributarias/cbs-ibs?data=${dataRef}`],
    ['cst-cbs-ibs.json', `${URL_BASE_RECEITA}/situacoes-tributarias/cbs-ibs?data=${dataRef}`],
    ['classtrib-is.json', `${URL_BASE_RECEITA}/classificacoes-tributarias/imposto-seletivo?data=${dataRef}`],
    ['cst-is.json', `${URL_BASE_RECEITA}/situacoes-tributarias/imposto-seletivo?data=${dataRef}`],
    ['fundamentacoes-legais.json', `${URL_BASE_RECEITA}/fundamentacoes-legais?data=${dataRef}`],
  ];
  for (const [nome, url] of arquivos) {
    const json = await baixarJson(url);
    writeFileSync(`${dir}/${nome}`, JSON.stringify(json));
  }
}

export function importarTabelasLocais(db, dir = DIR_REFERENCIAS, dataRef = '2026-12-18') {
  const agora = new Date().toISOString();

  // 1. NCM Siscomex (mantém dados já enriquecidos da Receita sobre IS se o NCM já existir)
  const ncmJson = JSON.parse(readFileSync(`${dir}/ncm.json`, 'utf8'));
  const descPorCod = new Map(ncmJson.itens.map(([cod, desc]) => [cod, desc]));
  const stmtNcm = db.prepare(`
    INSERT INTO ncm_oficial (codigo, descricao, hierarquia)
    VALUES (?, ?, ?)
    ON CONFLICT(codigo) DO UPDATE SET descricao = excluded.descricao, hierarquia = excluded.hierarquia
  `);

  db.exec('BEGIN');
  try {
    let ncm8Count = 0;
    for (const [cod, desc] of ncmJson.itens) {
      if (cod.length !== 8) continue;
      const partes = [];
      for (const tam of [2, 4, 5, 6, 7, 8]) {
        const d = descPorCod.get(cod.slice(0, tam));
        if (d && partes.at(-1) !== d) partes.push(d);
      }
      stmtNcm.run(cod, desc, partes.join(' > '));
      ncm8Count++;
    }

    // 2. CST + cClassTrib IBS/CBS + Fundamentações Legais
    const cstList = JSON.parse(readFileSync(`${dir}/cst-cbs-ibs.json`, 'utf8'));
    const cstDescMap = new Map(cstList.map((c) => [c.codigo, c.descricao]));

    const fundList = JSON.parse(readFileSync(`${dir}/fundamentacoes-legais.json`, 'utf8'));
    const fundMap = new Map(fundList.map((f) => [f.codigoClassificacaoTributaria, f]));

    const ctList = JSON.parse(readFileSync(`${dir}/classtrib-cbs-ibs.json`, 'utf8'));
    const stmtCt = db.prepare(`
      INSERT INTO classtrib_ibs_cbs (
        codigo, cst, descricao_cst, descricao, tratamento,
        reducao_ibs_uf, reducao_ibs_mun, reducao_cbs,
        apropria_credito_ibs, apropria_credito_cbs,
        tipo_aliquota, referencia_normativa, texto_curto, data_atualizacao
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(codigo) DO UPDATE SET
        cst = excluded.cst,
        descricao_cst = excluded.descricao_cst,
        descricao = excluded.descricao,
        tratamento = excluded.tratamento,
        reducao_ibs_uf = excluded.reducao_ibs_uf,
        reducao_ibs_mun = excluded.reducao_ibs_mun,
        reducao_cbs = excluded.reducao_cbs,
        apropria_credito_ibs = excluded.apropria_credito_ibs,
        apropria_credito_cbs = excluded.apropria_credito_cbs,
        tipo_aliquota = excluded.tipo_aliquota,
        referencia_normativa = excluded.referencia_normativa,
        texto_curto = excluded.texto_curto,
        data_atualizacao = excluded.data_atualizacao
    `);

    for (const c of ctList) {
      const cst = c.codigo.slice(0, 3);
      const fund = fundMap.get(c.codigo);
      stmtCt.run(
        c.codigo,
        cst,
        cstDescMap.get(cst) ?? fund?.descricaoSituacaoTributaria ?? null,
        c.descricao,
        c.descricaoTratamentoTributario ?? null,
        Number(c.percentualReducaoIbsUf ?? 0),
        Number(c.percentualReducaoIbsMun ?? 0),
        Number(c.percentualReducaoCbs ?? 0),
        c.indicaApropriacaoCreditoAdquirenteIbs ? 1 : 0,
        c.indicaApropriacaoCreditoAdquirenteCbs ? 1 : 0,
        c.tipoAliquota ?? null,
        fund?.referenciaNormativa ?? null,
        fund?.textoCurto ?? null,
        c.dataAtualizacao ?? dataRef,
      );
    }

    // 3. CST + cClassTrib Imposto Seletivo
    const cstIsList = JSON.parse(readFileSync(`${dir}/cst-is.json`, 'utf8'));
    const cstIsDescMap = new Map(cstIsList.map((c) => [c.codigo, c.descricao]));
    const ctIsList = JSON.parse(readFileSync(`${dir}/classtrib-is.json`, 'utf8'));
    const stmtIs = db.prepare(`
      INSERT INTO classtrib_is (codigo, cst, descricao_cst, descricao, tratamento, tipo_aliquota)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(codigo) DO UPDATE SET
        cst = excluded.cst,
        descricao_cst = excluded.descricao_cst,
        descricao = excluded.descricao,
        tratamento = excluded.tratamento,
        tipo_aliquota = excluded.tipo_aliquota
    `);

    for (const c of ctIsList) {
      const cst = c.codigo.slice(0, 3);
      stmtIs.run(
        c.codigo,
        cst,
        cstIsDescMap.get(cst) ?? null,
        c.descricao,
        c.descricaoTratamentoTributario ?? null,
        c.tipoAliquota ?? null,
      );
    }

    const stmtMeta = db.prepare(`
      INSERT INTO tabelas_oficiais_meta (chave, fonte, url, data_referencia, total_registros, atualizado_em)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(chave) DO UPDATE SET
        fonte = excluded.fonte,
        url = excluded.url,
        data_referencia = excluded.data_referencia,
        total_registros = excluded.total_registros,
        atualizado_em = excluded.atualizado_em
    `);
    stmtMeta.run('ncm', ncmJson.fonte, ncmJson.url ?? null, ncmJson.obtidoEm ?? dataRef, ncm8Count, agora);
    stmtMeta.run('classtrib_ibs_cbs', 'Receita Federal — Calculadora RTC (Dados Abertos)', `${URL_BASE_RECEITA}/classificacoes-tributarias/cbs-ibs`, dataRef, ctList.length, agora);
    stmtMeta.run('classtrib_is', 'Receita Federal — Calculadora RTC (Dados Abertos)', `${URL_BASE_RECEITA}/classificacoes-tributarias/imposto-seletivo`, dataRef, ctIsList.length, agora);

    db.exec('COMMIT');
    return { ncm8Count, classtribIbsCbs: ctList.length, classtribIs: ctIsList.length };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// Consulta /dados-abertos/ncm na Receita Federal só para os NCMs ainda não cacheados.
// Interrompe imediatamente se o WAF da Receita/Serpro rejeitar a conexão (HTTP 200 HTML "Request Rejected").
export async function enriquecerNcmsReceita(db, ncms, dataRef = '2026-12-18', opcoes = {}) {
  const intervaloMs = opcoes.intervaloMs ?? 1500;
  const maxTentativas = opcoes.maxTentativas ?? 2;
  const somenteCapitulosIs = opcoes.somenteCapitulosIs ?? false;
  const fetchImpl = opcoes.fetchImpl ?? fetch;

  const unicos = [...new Set(ncms.map((n) => String(n || '').replace(/\D/g, '')).filter((n) => n.length === 8))];
  const elegiveis = somenteCapitulosIs ? unicos.filter(ehNcmCapituloIs) : unicos;
  const pendentes = elegiveis.filter((cod) => {
    const row = db.prepare('SELECT consultado_receita_em FROM ncm_oficial WHERE codigo = ?').get(cod);
    return row && !row.consultado_receita_em;
  });

  const stmtUpd = db.prepare(`
    UPDATE ncm_oficial
       SET tributado_is = ?,
           aliquota_is_ad_valorem = ?,
           aliquota_is_ad_rem = ?,
           unidade_is = ?,
           consultado_receita_em = ?
     WHERE codigo = ?
  `);

  let consultados = 0;
  let erros = 0;
  let bloqueadoWaf = false;
  const comImpostoSeletivo = [];

  for (let i = 0; i < pendentes.length; i++) {
    const cod = pendentes[i];
    if (i > 0 && intervaloMs > 0) await dormir(intervaloMs);

    let ok = false;
    for (let tent = 1; tent <= maxTentativas; tent++) {
      try {
        const info = await baixarJson(`${URL_BASE_RECEITA}/ncm?ncm=${cod}&data=${dataRef}`, fetchImpl);
        const ehIs = Boolean(info.tributadoPeloImpostoSeletivo);
        stmtUpd.run(
          ehIs ? 1 : 0,
          info.temAliquotaAdValorem ? Number(info.aliquotaAdValorem ?? 0) : null,
          info.temAliquotaAdRem ? Number(info.aliquotaAdRem ?? 0) : null,
          info.unidade ?? null,
          new Date().toISOString(),
          cod,
        );
        consultados++;
        if (ehIs) comImpostoSeletivo.push(cod);
        ok = true;
        break;
      } catch (err) {
        if (err.wafRejeitado) {
          bloqueadoWaf = true;
          console.error(`WAF da Receita/Serpro rejeitou a consulta no NCM ${cod}; interrompendo para respeitar o limite.`);
          break;
        }
        if ((err.status === 429 || err.status === 503) && tent < maxTentativas) {
          const esperaMs = Math.max((err.retryAfter || 65) * 1000, 15000);
          console.error(`Rate limit HTTP ${err.status} no NCM ${cod}; aguardando ${Math.round(esperaMs / 1000)}s...`);
          await dormir(esperaMs);
          continue;
        }
        break;
      }
    }
    if (bloqueadoWaf) {
      erros += pendentes.length - i;
      break;
    }
    if (!ok) erros++;
    if ((i + 1) % 50 === 0 || i + 1 === pendentes.length) {
      console.error(`Receita NCM: ${i + 1}/${pendentes.length} (consultados=${consultados}, IS=${comImpostoSeletivo.length}, erros=${erros})`);
    }
  }

  return {
    totalUnicos: unicos.length,
    elegiveis: elegiveis.length,
    consultadosAgora: consultados,
    jaEmCache: elegiveis.length - pendentes.length,
    comImpostoSeletivo,
    bloqueadoWaf,
    erros,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dataIdx = args.indexOf('--data');
  const dataRef = dataIdx >= 0 ? args[dataIdx + 1] : '2026-12-18';
  (async () => {
    const db = abrirBanco();
    if (args.includes('--enriquecer-ncms')) {
      const somenteCapitulosIs = args.includes('--somente-is');
      const ncms = db.prepare('SELECT DISTINCT ncm FROM produtos_catalogo WHERE ncm IS NOT NULL').all().map((r) => r.ncm);
      const res = await enriquecerNcmsReceita(db, ncms, dataRef, { somenteCapitulosIs });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (args.includes('--online')) {
      await baixarSnapshotsReceita(dataRef);
    }
    const res = importarTabelasLocais(db, DIR_REFERENCIAS, dataRef);
    console.log('Tabelas oficiais carregadas:', res);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
