// Padronização + auditoria NCM + triagem IBS/CBS/IS com Jev para produtos novos do catálogo.
// Idempotente e resumível: grava progresso em lotes de 50 no SQLite e pula itens já auditados por `jev_padronizacao`.
//
// Uso:
//   TYPESAFE_API_KEY=... node src/padronizar-lote-jev.mjs [--limit N] [--concorrencia 12]

import { abrirBanco } from './banco.mjs';
import { aplicarEstiloTexto, OPCOES_PADRAO, padronizarDescricao } from './padronizador.mjs';
import {
  analisarCandidatosNcm,
  chamarJev,
  decidirEnquadramentoIbsCbs,
  montarPerguntasIbsCbs,
} from './motor-ibs-cbs.mjs';

const DATA_REF = '2026-12-18';

const GRUPO_POR_CATEGORIA = {
  cerveja: 'CERVEJAS',
  refrigerante: 'REFRIGERANTES',
  energetico: 'ENERGETICOS',
  agua: 'AGUAS',
  suco_cha: 'SUCOS E CHAS',
  destilado: 'DESTILADOS',
  bebida_ice_mista: 'BEBIDAS ICE E MISTAS',
  gelo: 'GELO',
  salgadinho: 'SALGADINHOS',
  biscoito: 'BISCOITOS',
  chocolate_bombom: 'CHOCOLATES',
  bala_doce: 'BOMBONIERE',
  sorvete_gelado: 'SORVETES',
  mercearia_alimento: 'MERCEARIA',
  tabacaria: 'TABACARIA',
  higiene_limpeza: 'HIGIENE E LIMPEZA',
  lubrificante_automotivo: 'LUBRIFICANTES E AUTOMOTIVO',
  combustivel: 'COMBUSTIVEIS',
  utilidade_ferragem: 'UTILIDADES E FERRAGENS',
  telefonia_eletronico: 'TELEFONIA E ELETRONICOS',
  outro: 'OUTROS',
};

const PREFIXO_POR_CATEGORIA = {
  cerveja: 'CERVEJA',
  refrigerante: 'REFRIGERANTE',
  energetico: 'ENERGETICO',
  agua: 'AGUA',
  gelo: 'GELO',
  salgadinho: 'SALGADINHO',
  biscoito: 'BISCOITO',
  chocolate_bombom: 'CHOCOLATE',
  sorvete_gelado: 'SORVETE',
};

const PERGUNTAS_CATALOGO = {
  categoria: {
    type: 'choice',
    instructions: 'Qual é a categoria de varejo principal do produto em `produto.nome`?',
    criteria: {
      cerveja: 'Cerveja ou chope (com ou sem álcool).',
      refrigerante: 'Refrigerante ou água tônica.',
      energetico: 'Bebida energética (ex.: Red Bull, Monster, Red Horse, Baly).',
      agua: 'Água mineral, purificada ou água de coco.',
      suco_cha: 'Suco, néctar, refresco pronto, isotônico ou chá pronto.',
      destilado: 'Cachaça, vodka, gin, whisky, vinho, rum, conhaque ou licor.',
      bebida_ice_mista: 'Bebida alcoólica mista pronta para beber (ex.: Smirnoff Ice, Beats, Corote sabores).',
      gelo: 'Gelo em cubo, escama ou barra.',
      salgadinho: 'Salgadinho, batata chips, amendoim, pipoca ou snack salgado.',
      biscoito: 'Biscoito, bolacha ou wafer.',
      chocolate_bombom: 'Chocolate em barra, bombom ou trufa de chocolate.',
      bala_doce: 'Bala, chiclete, pirulito, paçoca, goma ou confeito.',
      sorvete_gelado: 'Sorvete, picolé, açaí congelado ou geladinho.',
      mercearia_alimento: 'Alimento de mercearia, arroz, feijão, macarrão, café, leite, molho, tempero, gelatina, pão ou lanche.',
      tabacaria: 'Cigarro, palheiro, charuto, fumo, seda, piteira ou isqueiro.',
      higiene_limpeza: 'Higiene pessoal, cosmético, preservativo, fralda ou produto de limpeza doméstica.',
      lubrificante_automotivo: 'Óleo lubrificante de motor, fluido automotivo, aditivo, filtro de óleo/ar ou peça/acessório automotivo.',
      combustivel: 'Gasolina, diesel, etanol ou gás GLP.',
      utilidade_ferragem: 'Utilidade doméstica, caixa térmica, ferramenta, material elétrico/hidráulico, carvão ou pesca.',
      telefonia_eletronico: 'Chip de celular, cabo, carregador, pilha, bateria ou acessório eletrônico.',
      outro: 'Produto que não se encaixa em nenhuma das categorias acima.',
    },
  },
  tem_categoria_no_nome: {
    type: 'noul',
    instructions: 'O texto `produto.nome` já nomeia explicitamente o tipo de produto (ex.: Cerveja, Refrigerante, Suco, Salgadinho, Chocolate, Biscoito, Filtro, Sabonete, Sorvete, Óleo, Molho)?',
    criteria: {
      true: 'O tipo do produto já está escrito no texto.',
      false: 'Traz apenas marca, modelo ou código sem dizer o tipo de produto (ex.: "HAVOLINE PRO 5W30", "RUFFLES SAL 68G", "DIAMANTE NEGRO 28G").',
    },
  },
  ncm_compativel_com_produto: {
    type: 'noul',
    instructions: 'A descrição oficial do NCM em `produto.ncm_oficial` é compatível com a mercadoria descrita em `produto.nome`?',
    criteria: {
      true: 'A mercadoria se enquadra razoavelmente na hierarquia oficial descrita em `produto.ncm_oficial`.',
      false: 'A hierarquia oficial em `produto.ncm_oficial` descreve uma mercadoria claramente diferente (ex.: água mineral para batata chips, wafer para sorvete, filtro de óleo para óleo lubrificante).',
    },
  },
};

function combinarPerguntas(prod, ncmRow, analise) {
  const baseIbs = analise.exigeJev ? montarPerguntasIbsCbs(prod, ncmRow, analise) : null;
  const questions = {
    ...PERGUNTAS_CATALOGO,
    ...(baseIbs?.questions ?? {}),
  };
  return {
    model: 'jev-latest',
    state: {
      produto: {
        nome: prod.nome_padronizado,
        grupo_atual: prod.categoria,
        embalagem: prod.embalagem,
        medida: prod.medida || '(não informada)',
        ncm: prod.ncm || '(vazio)',
        ncm_oficial: ncmRow?.hierarquia || '(NCM ausente ou inexistente na tabela Siscomex)',
        ncm_tributado_is_receita: Boolean(ncmRow?.tributado_is),
      },
    },
    questions,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;
  const concIdx = args.indexOf('--concorrencia');
  const concorrencia = concIdx >= 0 ? Number(args[concIdx + 1]) : 12;
  const apiKey = process.env.TYPESAFE_API_KEY;
  if (!apiKey) {
    console.error('Defina TYPESAFE_API_KEY no ambiente.');
    process.exit(1);
  }

  const db = abrirBanco();

  // Seleciona produtos novos (sem codigo_origem da Conveniência Express) ainda não auditados por jev_padronizacao,
  // priorizando conflito -> precisa_rotulo -> triagem_jev
  const pendentes = db.prepare(`
    SELECT p.id, p.gtin, p.nome_original, p.nome_padronizado, p.categoria, p.embalagem, p.medida, p.ncm,
           e.status AS status_atual, e.motivo AS motivo_atual
      FROM produtos_catalogo p
      JOIN enquadramentos_ibs_cbs e ON e.produto_id = p.id
     WHERE p.codigo_origem IS NULL
       AND e.status <> 'revisado'
       AND NOT EXISTS (
         SELECT 1 FROM evidencias_classificacao ev
          WHERE ev.produto_id = p.id AND ev.origem = 'jev_padronizacao'
       )
     ORDER BY CASE e.status WHEN 'conflito' THEN 0 WHEN 'precisa_rotulo' THEN 1 ELSE 2 END, p.id
     LIMIT ?
  `).all(Number.isFinite(limit) ? limit : 100000);

  console.error(`Pendentes para padronização + auditoria Jev: ${pendentes.length}`);
  if (pendentes.length === 0) {
    console.log(JSON.stringify({ processados: 0 }));
    return;
  }

  const stmtGetNcm = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?');
  const stmtUpdProd = db.prepare(`
    UPDATE produtos_catalogo
       SET nome_padronizado = ?, categoria = ?, embalagem = ?, medida = ?, atributos_json = ?, atualizado_em = ?
     WHERE id = ?
  `);
  const stmtUpdEnq = db.prepare(`
    UPDATE enquadramentos_ibs_cbs
       SET cst_ibs_cbs = ?, c_class_trib = ?, sujeito_is_origem = ?, cst_is_varejo = ?,
           anexo_lc214 = ?, status = ?, confianca = ?, motivo = ?, atualizado_em = ?
     WHERE produto_id = ? AND status <> 'revisado'
  `);
  const stmtEvid = db.prepare(`
    INSERT INTO evidencias_classificacao (produto_id, origem, payload_json, criado_em)
    VALUES (?, 'jev_padronizacao', ?, ?)
  `);

  let nextIdx = 0;
  let concluidos = 0;
  let errosApi = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let ncmConflitoDetectado = 0;
  let nomesAjustados = 0;
  let gruposAjustados = 0;
  const buffer = [];

  function descarregarLote() {
    if (buffer.length === 0) return;
    const itens = buffer.splice(0, buffer.length);
    const agora = new Date().toISOString();
    db.exec('BEGIN');
    try {
      for (const it of itens) {
        stmtUpdProd.run(
          it.nomeFinal,
          it.grupoFinal,
          it.embalagem,
          it.medida,
          JSON.stringify(it.atributos),
          agora,
          it.id,
        );
        stmtUpdEnq.run(
          it.dec.cstIbsCbs,
          it.dec.cClassTrib,
          it.dec.sujeitoIsOrigem ? 1 : 0,
          it.dec.cstIsVarejo,
          it.dec.anexoLc214,
          it.dec.status,
          it.dec.confianca,
          it.dec.motivo,
          agora,
          it.id,
        );
        stmtEvid.run(it.id, JSON.stringify(it.evidencia), agora);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  async function worker() {
    while (nextIdx < pendentes.length) {
      const p = pendentes[nextIdx++];
      try {
        // Reaplica Camada 1 atualizada (C/, P/, LITROS, pontuação colada)
        const pad = padronizarDescricao(p.nome_original, 'UN');
        const prodLimpo = {
          ...p,
          nome_padronizado: pad.nome,
          embalagem: pad.embalagem,
          medida: pad.medida,
        };
        const ncmRow = p.ncm ? stmtGetNcm.get(p.ncm) : null;
        const analise = analisarCandidatosNcm(p.ncm, ncmRow);
        const body = combinarPerguntas(prodLimpo, ncmRow, analise);
        const resp = await chamarJev(body, apiKey);

        tokensIn += resp.usage?.input_tokens ?? 0;
        tokensOut += resp.usage?.output_tokens ?? 0;

        const ans = resp.answers || {};
        const cat = ans.categoria?.choice || 'outro';
        const grupoFinal = GRUPO_POR_CATEGORIA[cat] || 'OUTROS';
        const pTemCat = ans.tem_categoria_no_nome?.noul ?? 1;
        const pNcmOk = ans.ncm_compativel_com_produto?.noul ?? 0.5;

        let nomeFinal = pad.nome;
        const prefixo = PREFIXO_POR_CATEGORIA[cat];
        if (pTemCat < 0.3 && prefixo && !nomeFinal.startsWith(`${prefixo} `) && nomeFinal !== prefixo) {
          nomeFinal = aplicarEstiloTexto(`${prefixo} ${nomeFinal}`, OPCOES_PADRAO);
        }

        const dec = decidirEnquadramentoIbsCbs(prodLimpo, ncmRow, analise, ans);
        const motivos = [dec.motivo];

        // Se o NCM cadastrado em produção claramente não bate com o produto, promove para conflito!
        if (p.ncm && ncmRow && pNcmOk < 0.3 && dec.status !== 'conflito') {
          dec.status = 'conflito';
          dec.confianca = Number(pNcmOk.toFixed(2));
          motivos.unshift(`NCM ${p.ncm} incompatível com a descrição segundo Jev (p=${pNcmOk.toFixed(2)}).`);
          ncmConflitoDetectado++;
        } else if (p.status_atual === 'conflito' && p.motivo_atual?.includes('Divergência de NCM entre redes')) {
          if (pNcmOk < 0.7) {
            dec.status = 'conflito';
            motivos.unshift(`${p.motivo_atual} (p_ncm=${pNcmOk.toFixed(2)}).`);
          } else {
            motivos.push(`Consenso majoritário de NCM confirmado pelo Jev (p=${pNcmOk.toFixed(2)}).`);
          }
        }
        dec.motivo = motivos.join(' ');

        if (nomeFinal !== p.nome_padronizado) nomesAjustados++;
        if (grupoFinal !== p.categoria) gruposAjustados++;

        buffer.push({
          id: p.id,
          nomeFinal,
          grupoFinal,
          embalagem: pad.embalagem,
          medida: pad.medida,
          dec,
          atributos: {
            ...(dec.atributos || {}),
            p_ncm_compativel: Number(pNcmOk.toFixed(2)),
            categoria_jev: cat,
          },
          evidencia: { model: resp.model, categoria: cat, p_ncm: Number(pNcmOk.toFixed(2)), answers: ans },
        });

        concluidos++;
        if (buffer.length >= 50) descarregarLote();
        if (concluidos % 250 === 0 || concluidos === pendentes.length) {
          console.error(`Progresso Jev: ${concluidos}/${pendentes.length} (erros=${errosApi}, ncm_conflito=${ncmConflitoDetectado})`);
        }
      } catch (err) {
        errosApi++;
        console.error(`Erro no item ${p.gtin}: ${err.message}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concorrencia, pendentes.length) }, worker));
  descarregarLote();

  const filasTotais = db.prepare('SELECT status, count(*) AS n FROM enquadramentos_ibs_cbs GROUP BY status ORDER BY n DESC').all();
  const gruposTop = db.prepare('SELECT categoria, count(*) AS n FROM produtos_catalogo GROUP BY categoria ORDER BY n DESC LIMIT 25').all();
  console.log(
    JSON.stringify(
      {
        processados: concluidos,
        errosApi,
        nomesAjustados,
        gruposAjustados,
        ncmConflitoDetectado,
        tokens: { input: tokensIn, output: tokensOut },
        filasTotais,
        gruposTop,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
