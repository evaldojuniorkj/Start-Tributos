// Motor de classificação IBS, CBS e Imposto Seletivo (LC 214/2025 + tabela oficial Receita Federal).
// Regra central: julgamentos atômicos no Jev; decisões, validações e publicação no código.

import { randomUUID } from 'node:crypto';
import { normalizarGtin } from '../catalogo.mjs';
import { aplicarEstiloTexto, OPCOES_PADRAO } from './padronizador.mjs';
import { diaDeBrasilia } from './conta.mjs';

const JEV_API_URL = 'https://api.typesafe.ai/v1/systemone';
const JEV_MODEL = 'jev-latest';

// NCMs de combustíveis sujeitos à tributação monofásica (CST 620 / cClassTrib 620006 na revenda)
const NCMS_COMBUSTIVEL_MONOFASICO = new Set([
  '27101259', // Gasolina
  '27101921', // Óleo diesel
  '22071010', // Etanol anidro
  '22071090', // Etanol hidratado
  '22072011', // Etanol combustível
  '27111910', // GLP
]);

// Prefixos NCM que aparecem nos Anexos da LC 214/2025 e exigem checagem de exceção textual/rótulo
const ANEXOS_CANDIDATOS = [
  {
    anexo: 'Anexo I (Cesta Básica Nacional — redução 100%)',
    cClassTrib: '200003',
    prefixos: ['0401', '0402', '04051000', '0406', '0713', '0901', '1006', '1101', '1102', '1507', '1701', '1902', '19059090', '2501'],
    regraHumana: 'Alimento básico listado no Anexo I da LC 214/2025 (ex.: arroz, feijão, leite fluido/pó, manteiga, café, pão francês até 200g; NÃO inclui salgados prontos, bolos, margarina ou bebida láctea).',
  },
  {
    anexo: 'Anexo VII (Alimentos consumo humano — redução 60%)',
    cClassTrib: '200034',
    prefixos: ['2009', '2002', '0409'],
    regraHumana: 'Suco natural de fruta/hortaliça SEM adição de açúcar ou edulcorantes e SEM conservantes, ou alimento específico listado no Anexo VII da LC 214/2025.',
  },
  {
    anexo: 'Anexo VIII (Higiene pessoal e limpeza — redução 60%)',
    cClassTrib: '200035',
    prefixos: ['3401', '3306', '3402', '28289011', '48181000', '9619'],
    regraHumana: 'Item básico de higiene pessoal ou limpeza doméstica listado no Anexo VIII da LC 214/2025 (sabonete, creme/escova dental, papel higiênico, água sanitária, detergente, absorvente; NÃO inclui perfume, desodorante ou preservativo).',
  },
];

// Analisa deterministicamente (0 tokens) se o NCM cai em regra direta ou exige julgamento do Jev
export function analisarCandidatosNcm(ncm, ncmRow) {
  const limpo = String(ncm ?? '').replace(/\D/g, '');
  if (!limpo || limpo.length !== 8 || !ncmRow) {
    return { tipo: 'ncm_invalido', exigeJev: false, anexos: [], isPeloNcm: false };
  }

  if (NCMS_COMBUSTIVEL_MONOFASICO.has(limpo)) {
    return {
      tipo: 'combustivel_monofasico',
      exigeJev: false,
      cClassTribDireto: '620006',
      anexo: 'Regime Específico de Combustíveis (art. 172 LC 214/2025)',
      isPeloNcm: Boolean(ncmRow.tributado_is),
      anexos: [],
    };
  }

  const anexos = ANEXOS_CANDIDATOS.filter((a) => a.prefixos.some((pref) => limpo.startsWith(pref)));
  const isPeloNcm = Boolean(ncmRow.tributado_is);
  const ehTabaco = limpo.startsWith('2402') || limpo.startsWith('2403');
  const ehBebidaAcucaradaOuMista = limpo.startsWith('2202');
  const ehBebidaAlcoolica = /^220[34568]/.test(limpo);

  // Tabaco: 100% determinístico (tributação integral IBS/CBS + sujeito a IS na origem)
  if (ehTabaco) {
    return {
      tipo: 'tabaco_is_direto',
      exigeJev: false,
      cClassTribDireto: '000001',
      isPeloNcm: true,
      sujeitoIsDireto: true,
      anexos: [],
    };
  }

  // Bebidas 2202 (refrigerante/refresco/energético/cerveja sem álcool): IS depende de ter açúcar adicionado
  // Bebidas alcoólicas 2203-2208: verificar se é sem álcool (ex.: 0.0%)
  // Qualquer NCM com anexo LC 214 candidato: verificar exceção textual
  const exigeJev = anexos.length > 0 || ehBebidaAcucaradaOuMista || (isPeloNcm && ehBebidaAlcoolica);

  if (!exigeJev) {
    return {
      tipo: 'tributacao_integral_direta',
      exigeJev: false,
      cClassTribDireto: '000001',
      isPeloNcm,
      sujeitoIsDireto: isPeloNcm,
      anexos: [],
    };
  }

  return {
    tipo: 'exige_julgamento',
    exigeJev: true,
    anexos,
    isPeloNcm,
    ehBebidaAcucaradaOuMista,
    ehBebidaAlcoolica,
  };
}

// Monta 1 chamada paralela ao Jev apenas com as perguntas necessárias para aquele NCM
export function montarPerguntasIbsCbs(produto, ncmRow, analise) {
  const questions = {};

  if (analise.ehBebidaAcucaradaOuMista) {
    questions.contem_adicao_acucar = {
      type: 'noul',
      instructions: 'A bebida em `produto.nome` é adoçada com açúcar (não é versão zero açúcar, diet ou sem açúcar)?',
      criteria: {
        true: 'Bebida regular/tradicional que normalmente contém adição de açúcar (ex.: Coca-Cola Original, Guaraná regular, Energético tradicional, Suco/Refresco adoçado).',
        false: 'Versão explicitamente sem açúcar, zero açúcar, diet, ou água pura sem açúcar.',
      },
    };
  }

  if (analise.ehBebidaAlcoolica || produto.ncm === '22029100') {
    questions.e_bebida_alcoolica = {
      type: 'noul',
      instructions: 'A bebida em `produto.nome` contém álcool (não é versão zero álcool / 0,0%)?',
      criteria: {
        true: 'Bebida alcoólica comum (cerveja tradicional, vinho, destilado, ice alcoólico).',
        false: 'Bebida explicitamente sem álcool (ex.: Corona Zero, Cero, 0.0%) ou não alcoólica.',
      },
    };
  }

  for (const an of analise.anexos) {
    questions[`anexo_${an.cClassTrib}`] = {
      type: 'noul',
      instructions: `O produto em \`produto.nome\` se enquadra na regra do ${an.anexo}: "${an.regraHumana}"?`,
      criteria: {
        true: `O produto atende claramente aos requisitos e não cai nas exclusões de ${an.anexo}.`,
        false: `O produto não atende aos requisitos, cai em exclusão expressa, ou é produto industrializado diferente do listado em ${an.anexo}.`,
      },
    };
  }

  return {
    model: JEV_MODEL,
    state: {
      produto: {
        nome: produto.nome_padronizado,
        categoria: produto.categoria,
        embalagem: produto.embalagem,
        medida: produto.medida || '(não informada)',
        ncm: produto.ncm,
        ncm_oficial: ncmRow.hierarquia,
        ncm_tributado_is_receita: Boolean(ncmRow.tributado_is),
      },
    },
    questions,
  };
}

// Tabela-verdade determinística: converte análise + respostas do Jev em enquadramento IBS/CBS + IS
export function decidirEnquadramentoIbsCbs(produto, ncmRow, analise, jevAnswers = null) {
  if (analise.tipo === 'ncm_invalido') {
    return {
      ncm: produto.ncm || '',
      cstIbsCbs: '000',
      cClassTrib: '000001',
      sujeitoIsOrigem: false,
      cstIsVarejo: null,
      cClassTribIsVarejo: null,
      anexoLc214: null,
      status: 'conflito',
      confianca: 0,
      motivo: 'NCM ausente ou inexistente na tabela oficial Siscomex.',
      atributos: {},
    };
  }

  // Casos 100% determinísticos (sem precisar chamar Jev)
  if (!analise.exigeJev) {
    const sujeitoIs = Boolean(analise.sujeitoIsDireto ?? analise.isPeloNcm);
    const cClassTrib = analise.cClassTribDireto || '000001';
    return {
      ncm: produto.ncm,
      cstIbsCbs: cClassTrib.slice(0, 3),
      cClassTrib,
      sujeitoIsOrigem: sujeitoIs,
      cstIsVarejo: sujeitoIs ? '200' : null,
      cClassTribIsVarejo: null,
      anexoLc214: analise.anexo ?? null,
      status: 'triagem_jev',
      confianca: 0.95,
      motivo:
        analise.tipo === 'combustivel_monofasico'
          ? 'Combustível monofásico (CST 620 / 620006 na revenda).'
          : analise.tipo === 'tabaco_is_direto'
            ? 'Tabaco: tributação integral IBS/CBS (000001) + Imposto Seletivo na origem.'
            : 'NCM fora dos anexos de redução/isenção e sem exceção de Imposto Seletivo (tributação integral 000001).',
      atributos: { sujeito_is_origem: sujeitoIs },
    };
  }

  // Casos com julgamento do Jev
  const atributos = {};
  const motivos = [];
  let precisaRotulo = false;
  let menorMargem = 1;

  // 1. Imposto Seletivo (IS)
  let sujeitoIsOrigem = Boolean(analise.isPeloNcm);
  if (jevAnswers?.contem_adicao_acucar) {
    const pAcucar = jevAnswers.contem_adicao_acucar.noul;
    atributos.p_adicao_acucar = Number(pAcucar.toFixed(2));
    menorMargem = Math.min(menorMargem, Math.abs(pAcucar - 0.5) * 2);
    if (pAcucar >= 0.7) {
      atributos.adicao_acucar = true;
      sujeitoIsOrigem = Boolean(analise.isPeloNcm);
      motivos.push(`Bebida adoçada (p=${pAcucar.toFixed(2)}): incide IS na origem.`);
    } else if (pAcucar <= 0.3) {
      atributos.adicao_acucar = false;
      sujeitoIsOrigem = false;
      motivos.push(`Versão sem açúcar (p=${pAcucar.toFixed(2)}): fora do IS de bebidas açucaradas.`);
    } else {
      precisaRotulo = true;
      motivos.push(`Dúvida se contém adição de açúcar (p=${pAcucar.toFixed(2)}): conferir rótulo.`);
    }
  }

  if (jevAnswers?.e_bebida_alcoolica) {
    const pAlc = jevAnswers.e_bebida_alcoolica.noul;
    atributos.p_alcoolica = Number(pAlc.toFixed(2));
    menorMargem = Math.min(menorMargem, Math.abs(pAlc - 0.5) * 2);
    if (pAlc >= 0.7) {
      atributos.alcoolico = true;
      sujeitoIsOrigem = Boolean(analise.isPeloNcm);
      motivos.push(`Bebida alcoólica (p=${pAlc.toFixed(2)}): incide IS na origem.`);
    } else if (pAlc <= 0.3) {
      atributos.alcoolico = false;
      if (!atributos.adicao_acucar) sujeitoIsOrigem = false;
      motivos.push(`Bebida sem álcool (p=${pAlc.toFixed(2)}): fora do IS de bebidas alcoólicas.`);
    } else {
      precisaRotulo = true;
      motivos.push(`Dúvida sobre teor alcoólico (p=${pAlc.toFixed(2)}): conferir rótulo.`);
    }
  }

  // 2. Anexos LC 214/2025 (Cesta Básica / Redução 60%)
  let cClassTrib = '000001';
  let anexoLc214 = null;
  for (const an of analise.anexos) {
    const ans = jevAnswers?.[`anexo_${an.cClassTrib}`];
    if (!ans) continue;
    const pAn = ans.noul;
    atributos[`p_${an.cClassTrib}`] = Number(pAn.toFixed(2));
    menorMargem = Math.min(menorMargem, Math.abs(pAn - 0.5) * 2);
    if (pAn >= 0.7) {
      cClassTrib = an.cClassTrib;
      anexoLc214 = an.anexo;
      motivos.push(`Enquadrado em ${an.anexo} (p=${pAn.toFixed(2)}).`);
      break;
    } else if (pAn > 0.3) {
      precisaRotulo = true;
      motivos.push(`Zona cinza para ${an.anexo} (p=${pAn.toFixed(2)}): conferir rótulo/composição.`);
    } else {
      motivos.push(`Fora do ${an.anexo} (p=${pAn.toFixed(2)}) -> tributação integral 000001.`);
    }
  }

  return {
    ncm: produto.ncm,
    cstIbsCbs: cClassTrib.slice(0, 3),
    cClassTrib,
    sujeitoIsOrigem,
    cstIsVarejo: sujeitoIsOrigem ? '200' : null,
    cClassTribIsVarejo: null,
    anexoLc214,
    status: precisaRotulo ? 'precisa_rotulo' : 'triagem_jev',
    confianca: Number(Math.max(0, Math.min(1, menorMargem)).toFixed(2)),
    motivo: motivos.join(' ') || 'Triagem concluída.',
    atributos,
  };
}

export async function chamarJev(body, apiKey, tentativa = 1, headersExtras = {}) {
  const res = await fetch(JEV_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...headersExtras,
    },
    body: JSON.stringify(body),
  });
  if ((res.status === 429 || res.status >= 500) && tentativa < 4) {
    await new Promise((r) => setTimeout(r, 800 * tentativa));
    return chamarJev(body, apiKey, tentativa + 1, headersExtras);
  }
  if (!res.ok) throw new Error(`TypeSafe HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

const FORMATOS_IMAGEM_ACEITOS = new Set(['jpg', 'jpeg', 'png']);
const LIMITE_IMAGEM_BYTES = 16 * 1024 * 1024;

// Monta requisição Jev Images + Box (TypeSafe-Danger-Zone-Images: true) para analisar foto do rótulo
export function montarRequisicaoRotulo(produto, ncmRow, analise, { format, dataBase64 }) {
  const fmt = String(format ?? '').toLowerCase();
  if (!FORMATOS_IMAGEM_ACEITOS.has(fmt)) {
    throw Object.assign(new Error('Formato de imagem inválido: envie PNG ou JPEG estático.'), { statusCode: 400 });
  }
  const limpoB64 = String(dataBase64 ?? '').replace(/^data:image\/[a-z+]+;base64,/i, '').replace(/\s+/g, '');
  if (!limpoB64) {
    throw Object.assign(new Error('dataBase64 da imagem é obrigatório.'), { statusCode: 400 });
  }
  const bytesEstimados = Math.floor((limpoB64.length * 3) / 4);
  if (bytesEstimados > LIMITE_IMAGEM_BYTES) {
    throw Object.assign(new Error('Imagem excede o limite de 16 MiB da API TypeSafe.'), { statusCode: 413 });
  }

  const refImagem = `rotulo-${randomUUID()}`;
  const base = montarPerguntasIbsCbs(produto, ncmRow, analise);
  const questions = {
    ...base.questions,
    rotulo_legivel: {
      type: 'noul',
      instructions: 'O texto principal do produto ou do rótulo em `rotulo` está legível para conferência?',
      criteria: {
        true: 'Dá para ler o nome do produto, indicações nutricionais ou ingredientes em `rotulo`.',
        false: 'A imagem está borrada, cortada, muito escura ou não mostra um rótulo de produto.',
      },
    },
    ingredientes_visiveis: {
      type: 'noul',
      instructions: 'Há uma lista de ingredientes ou tabela nutricional visível em `rotulo`?',
      criteria: {
        true: 'A seção de ingredientes ou tabela nutricional aparece visível na imagem.',
        false: 'A imagem mostra apenas a frente da embalagem ou não contém ingredientes/tabela nutricional.',
      },
    },
    box_ingredientes: {
      type: 'box',
      instructions: 'a lista de ingredientes ou tabela nutricional em `rotulo`',
    },
    tem_conservante: {
      type: 'noul',
      instructions: 'O rótulo ou lista de ingredientes em `rotulo` indica presença de conservantes ou aditivos artificiais?',
      criteria: {
        true: 'Menciona conservante, antioxidante sintético (ex.: INS 223, benzoato, sorbato) ou aditivo.',
        false: 'Declara 100% natural / sem conservantes, ou lista apenas o ingrediente natural sem aditivos.',
      },
    },
  };

  // Se o NCM não disparou contem_adicao_acucar pelo nome, ainda vale checar no rótulo para bebidas/alimentos
  if (!questions.contem_adicao_acucar) {
    questions.contem_adicao_acucar = {
      type: 'noul',
      instructions: 'Pelo rótulo em `rotulo`, o produto contém adição de açúcar?',
      criteria: {
        true: 'Indica açúcar nos ingredientes ou é versão tradicional adoçada.',
        false: 'Declara "sem adição de açúcar", "zero açúcar", "diet" ou não contém açúcar.',
      },
    };
  }

  return {
    headers: { 'TypeSafe-Danger-Zone-Images': 'true' },
    body: {
      model: JEV_MODEL,
      state: {
        ...base.state,
        rotulo: refImagem,
      },
      assets: {
        [refImagem]: { type: 'image', format: fmt, data_base64: limpoB64 },
      },
      questions,
    },
  };
}

// Analisa foto de rótulo via Jev Images + Box e atualiza a triagem (sem liberar para emissão automática)
export async function analisarRotuloPorImagem(
  db,
  gtinInput,
  { format, dataBase64, data },
  { apiKey = process.env.TYPESAFE_API_KEY, chamarApi = chamarJev } = {},
) {
  const gtin = normalizarGtin(gtinInput);
  if (!gtin) throw Object.assign(new Error('GTIN inválido.'), { statusCode: 400 });

  const prod = db.prepare('SELECT * FROM produtos_catalogo WHERE gtin = ?').get(gtin);
  if (!prod) throw Object.assign(new Error(`Produto não encontrado para GTIN ${gtin}.`), { statusCode: 404 });
  if (!apiKey) throw Object.assign(new Error('TYPESAFE_API_KEY não configurada no servidor Start Tributos.'), { statusCode: 503 });

  const ncmRow = prod.ncm ? db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?').get(prod.ncm) : null;
  const analise = analisarCandidatosNcm(prod.ncm, ncmRow);
  const req = montarRequisicaoRotulo(prod, ncmRow || { hierarquia: '', tributado_is: 0 }, analise, { format, dataBase64 });

  const resp = await chamarApi(req.body, apiKey, 1, req.headers);
  const ans = resp.answers || {};
  const pLegivel = ans.rotulo_legivel?.noul ?? 0;
  const pIngVisivel = ans.ingredientes_visiveis?.noul ?? 0;
  const boxIngredientes = pIngVisivel >= 0.5 && ans.box_ingredientes?.box
    ? { ...ans.box_ingredientes.box, confidence: ans.box_ingredientes.confidence ?? null }
    : null;

  const dataVig = data || new Date().toISOString().slice(0, 10);
  const agora = new Date().toISOString();

  let dec;
  if (pLegivel < 0.5) {
    dec = {
      ncm: prod.ncm || '',
      cstIbsCbs: '000',
      cClassTrib: '000001',
      sujeitoIsOrigem: Boolean(ncmRow?.tributado_is),
      cstIsVarejo: ncmRow?.tributado_is ? '200' : null,
      anexoLc214: null,
      status: 'precisa_rotulo',
      confianca: Number(pLegivel.toFixed(2)),
      motivo: `Foto do rótulo pouco legível (p=${pLegivel.toFixed(2)}): envie uma imagem mais nítida.`,
      atributos: { rotulo_legivel: false, p_rotulo_legivel: Number(pLegivel.toFixed(2)) },
    };
  } else {
    // Reavalia com as respostas visuais (se NCM tem exceção, aplica tabela-verdade; caso contrário preserva classificação atual)
    dec = decidirEnquadramentoIbsCbs(prod, ncmRow, analise, ans);
    dec.atributos = {
      ...dec.atributos,
      rotulo_legivel: true,
      ingredientes_visiveis: pIngVisivel >= 0.5,
      p_conservante: ans.tem_conservante ? Number(ans.tem_conservante.noul.toFixed(2)) : null,
      box_ingredientes: boxIngredientes,
    };
  }

  db.exec('BEGIN');
  try {
    db.prepare('UPDATE produtos_catalogo SET atributos_json = ?, atualizado_em = ? WHERE id = ?').run(
      JSON.stringify(dec.atributos),
      agora,
      prod.id,
    );
    db.prepare(`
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
    `).run(
      prod.id,
      dataVig,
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
    db.prepare(`
      INSERT INTO evidencias_classificacao (produto_id, origem, payload_json, criado_em)
      VALUES (?, 'jev_imagem', ?, ?)
    `).run(prod.id, JSON.stringify({ model: resp.model, usage: resp.usage, answers: ans }), agora);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    gtin,
    modelo: resp.model ?? JEV_MODEL,
    rotuloLegivel: pLegivel >= 0.5,
    ingredientesVisiveis: pIngVisivel >= 0.5,
    boxIngredientes,
    consultaAtualizada: consultarTributacao(db, { gtin, data: dataVig }),
  };
}

function fonteHttpsValida(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

// Promove um enquadramento para `revisado` após validação cruzada das tabelas oficiais
export function revisarEnquadramento(db, gtinInput, dados) {
  const gtin = normalizarGtin(gtinInput);
  if (!gtin) throw new Error('GTIN inválido.');

  const prod = db.prepare('SELECT id, nome_padronizado FROM produtos_catalogo WHERE gtin = ?').get(gtin);
  if (!prod) throw new Error(`Produto não encontrado para GTIN ${gtin}.`);

  const ncm = String(dados.ncm ?? '').replace(/\D/g, '');
  const ncmRow = db.prepare('SELECT codigo, hierarquia FROM ncm_oficial WHERE codigo = ?').get(ncm);
  if (!ncmRow) throw new Error(`NCM ${ncm} não consta na tabela oficial Siscomex.`);

  const cClassTrib = String(dados.cClassTrib ?? '').trim();
  const cstIbsCbs = String(dados.cstIbsCbs ?? '').trim();
  if (!/^\d{6}$/.test(cClassTrib) || !/^\d{3}$/.test(cstIbsCbs) || !cClassTrib.startsWith(cstIbsCbs)) {
    throw new Error('CST deve corresponder exatamente aos 3 primeiros dígitos do cClassTrib.');
  }
  const ctRow = db.prepare('SELECT codigo, referencia_normativa FROM classtrib_ibs_cbs WHERE codigo = ?').get(cClassTrib);
  if (!ctRow) throw new Error(`cClassTrib ${cClassTrib} não existe na tabela oficial da Receita Federal.`);

  if (!fonteHttpsValida(dados.fonteUrl)) throw new Error('fonteUrl HTTPS oficial é obrigatória para aprovar regra.');
  const revisadoPor = String(dados.revisadoPor ?? '').trim();
  if (!revisadoPor) throw new Error('revisadoPor é obrigatório.');

  const inicioVigencia = dados.inicioVigencia || diaDeBrasilia();
  const agora = new Date().toISOString();
  const sujeitoIs = dados.sujeitoIsOrigem ? 1 : 0;

  db.exec('BEGIN');
  try {
    // Trocar só o NCM não perde o anexo da lei que a triagem achou para a mesma classificação.
    const anexo = dados.anexoLc214 ?? db.prepare(`
      SELECT anexo_lc214 FROM enquadramentos_ibs_cbs WHERE produto_id = ? AND c_class_trib = ? ORDER BY inicio_vigencia DESC LIMIT 1
    `).get(prod.id, cClassTrib)?.anexo_lc214 ?? null;
    db.prepare('UPDATE produtos_catalogo SET ncm = ?, atualizado_em = ? WHERE id = ?').run(ncm, agora, prod.id);
    // A revisão anterior termina na véspera: duas revisadas valendo no mesmo dia fariam a consulta responder conflito.
    db.prepare(`
      UPDATE enquadramentos_ibs_cbs SET fim_vigencia = date(?, '-1 day'), atualizado_em = ?
       WHERE produto_id = ? AND status = 'revisado' AND inicio_vigencia < ? AND (fim_vigencia IS NULL OR fim_vigencia >= ?)
    `).run(inicioVigencia, agora, prod.id, inicioVigencia, inicioVigencia);
    db.prepare(`
      INSERT INTO enquadramentos_ibs_cbs (
        produto_id, inicio_vigencia, fim_vigencia, ncm, cst_ibs_cbs, c_class_trib,
        sujeito_is_origem, cst_is_varejo, anexo_lc214, status, confianca, motivo,
        fonte_url, fundamento_legal, revisado_por, revisado_em, atualizado_em
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'revisado', 1.0, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(produto_id, inicio_vigencia) DO UPDATE SET
        fim_vigencia = excluded.fim_vigencia,
        ncm = excluded.ncm,
        cst_ibs_cbs = excluded.cst_ibs_cbs,
        c_class_trib = excluded.c_class_trib,
        sujeito_is_origem = excluded.sujeito_is_origem,
        cst_is_varejo = excluded.cst_is_varejo,
        anexo_lc214 = excluded.anexo_lc214,
        status = 'revisado',
        confianca = 1.0,
        motivo = excluded.motivo,
        fonte_url = excluded.fonte_url,
        fundamento_legal = excluded.fundamento_legal,
        revisado_por = excluded.revisado_por,
        revisado_em = excluded.revisado_em,
        atualizado_em = excluded.atualizado_em
    `).run(
      prod.id,
      inicioVigencia,
      dados.fimVigencia ?? null,
      ncm,
      cstIbsCbs,
      cClassTrib,
      sujeitoIs,
      sujeitoIs ? '200' : null,
      anexo,
      dados.motivo ?? 'Aprovado por revisão fiscal.',
      dados.fonteUrl,
      dados.fundamentoLegal ?? ctRow.referencia_normativa ?? null,
      revisadoPor,
      agora,
      agora,
    );
    db.prepare(`
      INSERT INTO evidencias_classificacao (produto_id, origem, payload_json, criado_em)
      VALUES (?, 'revisao_humana', ?, ?)
    `).run(prod.id, JSON.stringify({ ...dados, ncm, cstIbsCbs, cClassTrib }), agora);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return consultarTributacao(db, { gtin, data: inicioVigencia });
}

// Consulta pública/API estilo IMendes: só libera regra oficial para emissão quando status = 'revisado'
const UF_PARA_IBGE = {
  RO: '11', AC: '12', AM: '13', RR: '14', PA: '15', AP: '16', TO: '17',
  MA: '21', PI: '22', CE: '23', RN: '24', PB: '25', PE: '26', AL: '27', SE: '28', BA: '29',
  MG: '31', ES: '32', RJ: '33', SP: '35', PR: '41', SC: '42', RS: '43',
  MS: '50', MT: '51', GO: '52', DF: '53',
};

// Alíquotas-base da transição 2026 (EC 132/2023 + LC 214/2025: CBS 0,9% + IBS 0,1% teste;
// quando a tabela aliquotas_referencia estiver carregada com dados da Receita, ela prevalece).
const ALIQUOTAS_PADRAO_ANO = {
  2026: { cbs: 0.9, ibsUf: 0.1, ibsMun: 0.0, fase: 'Teste 2026 (0,9% CBS + 0,1% IBS compensável)' },
  2027: { cbs: 8.8, ibsUf: 0.1, ibsMun: 0.0, fase: 'Transição 2027 (CBS plena; extinção PIS/COFINS)' },
};

function obterAliquotasBase(db, data, uf = 'RR') {
  const ano = Number(String(data).slice(0, 4)) || 2026;
  const ibgeUf = UF_PARA_IBGE[String(uf || 'RR').toUpperCase()] || '14';
  const rowUniao = db.prepare('SELECT aliquota_referencia, aliquota_propria FROM aliquotas_referencia WHERE chave = ?').get(`uniao:${data}`);
  const rowUf = db.prepare('SELECT aliquota_referencia FROM aliquotas_referencia WHERE chave = ?').get(`uf:${ibgeUf}:${data}`);
  const padrao = ALIQUOTAS_PADRAO_ANO[ano] || ALIQUOTAS_PADRAO_ANO[2026];
  return {
    cbsBase: rowUniao ? Number(rowUniao.aliquota_propria ?? rowUniao.aliquota_referencia) : padrao.cbs,
    ibsUfBase: rowUf ? Number(rowUf.aliquota_referencia) : padrao.ibsUf,
    ibsMunBase: padrao.ibsMun,
    fase: padrao.fase,
    uf: String(uf || 'RR').toUpperCase(),
  };
}

export function calcularTributacaoPorRegime(enq, regime = 'simples_nacional', aliqBase, papelOperacao = 'varejo_revenda') {
  const reg = String(regime || 'simples_nacional').toLowerCase();
  const ehRegimeRegular = reg === 'lucro_real' || reg === 'lucro_presumido' || reg === 'simples_regular';
  const fatorCbs = 1 - Number(enq.reducao_cbs ?? 0) / 100;
  const fatorIbsUf = 1 - Number(enq.reducao_ibs_uf ?? 0) / 100;
  const fatorIbsMun = 1 - Number(enq.reducao_ibs_mun ?? 0) / 100;
  const arred = (n) => Number(n.toFixed(4));

  const cbsEfetiva = ehRegimeRegular ? arred(aliqBase.cbsBase * fatorCbs) : 0;
  const ibsUfEfetiva = ehRegimeRegular ? arred(aliqBase.ibsUfBase * fatorIbsUf) : 0;
  const ibsMunEfetiva = ehRegimeRegular ? arred(aliqBase.ibsMunBase * fatorIbsMun) : 0;
  const sujeitoIs = Boolean(enq.sujeito_is_origem);
  const destacaIsSaida = sujeitoIs && papelOperacao === 'fabricante_importador';

  return {
    regime: reg,
    modoIbsCbs: ehRegimeRegular ? 'regime_regular_nao_cumulativo' : 'simples_unificado_das',
    destacarIbsCbsPorFora: ehRegimeRegular,
    apropriaCreditoEntrada: ehRegimeRegular && Boolean(enq.apropria_credito_cbs || enq.apropria_credito_ibs),
    aliquotasEfetivas: {
      cbs: cbsEfetiva,
      ibsUf: ibsUfEfetiva,
      ibsMun: ibsMunEfetiva,
      totalIbsCbs: arred(cbsEfetiva + ibsUfEfetiva + ibsMunEfetiva),
      referenciaFase: aliqBase.fase,
      ufDestino: aliqBase.uf,
    },
    destacarIsSaida: destacaIsSaida,
    nota:
      reg === 'simples_nacional'
        ? 'Simples Nacional (DAS): classificação nacional única do produto; recolhimento padrão dentro do DAS (sem crédito pleno na entrada).'
        : reg === 'simples_regular'
          ? 'Simples Nacional (opção regime regular): destaca IBS/CBS por fora com não cumulatividade plena para transferir crédito B2B.'
          : `${reg === 'lucro_real' ? 'Lucro Real' : 'Lucro Presumido'} (Regime Regular): destaca IBS/CBS por fora com não cumulatividade plena; Lucro Presumido e Real seguem a mesma mecânica no IBS/CBS.`,
  };
}

function registrarCuradoriaGtin(db, gtin, ncmInformado, descricaoInformada) {
  if (!gtin) return;
  const agora = new Date().toISOString();
  db.prepare(`
    INSERT INTO fila_curadoria_gtin (gtin, ncm_informado, descricao_informada, consultas, primeira_consulta_em, ultima_consulta_em)
    VALUES (?, ?, ?, 1, ?, ?)
    ON CONFLICT(gtin) DO UPDATE SET
      ncm_informado = COALESCE(excluded.ncm_informado, fila_curadoria_gtin.ncm_informado),
      descricao_informada = COALESCE(excluded.descricao_informada, fila_curadoria_gtin.descricao_informada),
      consultas = fila_curadoria_gtin.consultas + 1,
      ultima_consulta_em = excluded.ultima_consulta_em
  `).run(gtin, ncmInformado || null, descricaoInformada || null, agora, agora);
}

// Fallback oficial quando o produto não tem GTIN ou o GTIN ainda não está no catálogo:
// consulta direto a tabela Siscomex + Receita Federal (/dados-abertos/ncm) + anexos LC 214/2025.
export function consultarPorNcm(db, ncmInput, { data, regime, uf, papelOperacao, gtinNaoEncontrado = null }) {
  const ncm = String(ncmInput ?? '').replace(/\D/g, '');
  if (ncm.length !== 8) {
    return { status: 'incompleto', origemConsulta: 'ncm', motivo: 'NCM deve conter 8 dígitos.' };
  }
  const ncmRow = db.prepare('SELECT * FROM ncm_oficial WHERE codigo = ?').get(ncm);
  if (!ncmRow) {
    return { status: 'nao_encontrado', origemConsulta: 'ncm', motivo: `NCM ${ncm} não encontrado na tabela oficial Siscomex.` };
  }

  const analise = analisarCandidatosNcm(ncm, ncmRow);
  const aliqBase = obterAliquotasBase(db, data, uf);
  const cClassTribPadrao = analise.cClassTribDireto || '000001';
  const ctRow = db.prepare('SELECT * FROM classtrib_ibs_cbs WHERE codigo = ?').get(cClassTribPadrao);
  const sujeitoIs = Boolean(analise.sujeitoIsDireto ?? analise.isPeloNcm);

  const enqSintetico = {
    ncm,
    cst_ibs_cbs: cClassTribPadrao.slice(0, 3),
    c_class_trib: cClassTribPadrao,
    sujeito_is_origem: sujeitoIs ? 1 : 0,
    cst_is_varejo: sujeitoIs ? '200' : null,
    anexo_lc214: analise.anexo ?? null,
    reducao_ibs_uf: ctRow?.reducao_ibs_uf ?? 0,
    reducao_ibs_mun: ctRow?.reducao_ibs_mun ?? 0,
    reducao_cbs: ctRow?.reducao_cbs ?? 0,
    apropria_credito_ibs: ctRow?.apropria_credito_ibs ?? 1,
    apropria_credito_cbs: ctRow?.apropria_credito_cbs ?? 1,
  };

  const requerConfirmacao = Boolean(analise.exigeJev);
  const candidatosAnexo = analise.anexos.map((a) => ({
    cClassTrib: a.cClassTrib,
    cst: a.cClassTrib.slice(0, 3),
    anexo: a.anexo,
    regra: a.regraHumana,
  }));

  return {
    status: requerConfirmacao ? 'precisa_rotulo' : 'triagem_ncm',
    origemConsulta: 'ncm',
    liberadoParaEmissao: false,
    requerConfirmacaoAtributos: requerConfirmacao,
    gtinEnfileiradoCuradoria: Boolean(gtinNaoEncontrado),
    produto: {
      gtin: gtinNaoEncontrado,
      nome: null,
      categoria: null,
      embalagem: 'nao_informada',
      medida: null,
      ncm,
    },
    motivo: requerConfirmacao
      ? 'Consulta por NCM com exceção legal na LC 214/2025 ou Imposto Seletivo: confirme os atributos do produto/rótulo.'
      : 'Classificação padrão obtida diretamente pela tabela oficial Siscomex + Receita Federal (sem GTIN revisado na base).',
    candidatosAnexo,
    previaTriagem: {
      ncm,
      ncmDescricao: ncmRow.hierarquia,
      ibsCbs: {
        cst: enqSintetico.cst_ibs_cbs,
        descricaoCst: ctRow?.descricao_cst ?? 'Tributação integral',
        cClassTrib: enqSintetico.c_class_trib,
        descricao: ctRow?.descricao ?? 'Situações tributadas integralmente pelo IBS e CBS.',
        tratamento: ctRow?.tratamento ?? 'Tributação integral',
        reducaoIbsUf: enqSintetico.reducao_ibs_uf,
        reducaoIbsMun: enqSintetico.reducao_ibs_mun,
        reducaoCbs: enqSintetico.reducao_cbs,
        apropriaCreditoIbs: Boolean(enqSintetico.apropria_credito_ibs),
        apropriaCreditoCbs: Boolean(enqSintetico.apropria_credito_cbs),
      },
      impostoSeletivo: {
        sujeitoNaOrigem: sujeitoIs,
        cstVarejo: enqSintetico.cst_is_varejo,
        aliquotaAdValoremOrigem: sujeitoIs ? ncmRow.aliquota_is_ad_valorem : null,
        aliquotaAdRemOrigem: sujeitoIs ? ncmRow.aliquota_is_ad_rem : null,
        unidade: sujeitoIs ? ncmRow.unidade_is : null,
        notaVarejo: sujeitoIs
          ? 'IS monofásico na origem (fabricante/importador); sem novo débito na revenda varejista.'
          : 'Mercadoria não sujeita ao Imposto Seletivo.',
      },
      aplicacaoRegime: calcularTributacaoPorRegime(enqSintetico, regime, aliqBase, papelOperacao),
      anexoLc214: enqSintetico.anexo_lc214,
      fundamentoLegal: ctRow?.referencia_normativa ?? null,
      vigencia: { inicio: data, fim: null },
    },
  };
}

export function consultarTributacao(db, params = {}) {
  const data = params.data || new Date().toISOString().slice(0, 10);
  const regime = params.regime || 'simples_nacional';
  const uf = params.uf || params.ufDestino || 'RR';
  const papelOperacao = params.papelOperacao || 'varejo_revenda';
  const aliqBase = obterAliquotasBase(db, data, uf);
  const estilo = {
    ...OPCOES_PADRAO,
    ...(params.caixa ? { caixa: params.caixa } : {}),
    ...(params.semAcento !== undefined ? { semAcento: Boolean(params.semAcento) } : {}),
  };

  let prod = null;
  let gtinValido = null;
  if (params.gtin) {
    gtinValido = normalizarGtin(params.gtin);
    if (!gtinValido && !params.ncm) {
      return { status: 'incompleto', origemConsulta: 'gtin', motivo: 'GTIN inválido (comprimento ou dígito verificador).' };
    }
    if (gtinValido) {
      prod = db.prepare('SELECT * FROM produtos_catalogo WHERE gtin = ?').get(gtinValido);
    }
  } else if (params.codigo) {
    prod = db.prepare('SELECT * FROM produtos_catalogo WHERE codigo_origem = ?').get(String(params.codigo));
  } else if (!params.ncm) {
    return { status: 'incompleto', motivo: 'Informe gtin, codigo ou ncm para consulta.' };
  }

  // Fallback por NCM (e enfileiramento automático de GTIN desconhecido para curadoria)
  if (!prod) {
    if (gtinValido) registrarCuradoriaGtin(db, gtinValido, params.ncm || params.ncmAtual, params.descricaoAtual);
    const ncmFallback = params.ncm || params.ncmAtual;
    if (ncmFallback) {
      return consultarPorNcm(db, ncmFallback, { data, regime, uf, papelOperacao, gtinNaoEncontrado: gtinValido });
    }
    return {
      status: 'nao_encontrado',
      origemConsulta: 'gtin',
      gtinEnfileiradoCuradoria: Boolean(gtinValido),
      motivo: 'Produto não cadastrado na base Start Tributos (GTIN enfileirado para curadoria).',
    };
  }

  const enqs = db.prepare(`
    SELECT e.*, c.descricao_cst, c.descricao AS classtrib_descricao, c.tratamento,
           c.reducao_ibs_uf, c.reducao_ibs_mun, c.reducao_cbs,
           c.apropria_credito_ibs, c.apropria_credito_cbs, c.referencia_normativa,
           n.hierarquia AS ncm_hierarquia, n.aliquota_is_ad_valorem, n.aliquota_is_ad_rem, n.unidade_is
      FROM enquadramentos_ibs_cbs e
      JOIN classtrib_ibs_cbs c ON c.codigo = e.c_class_trib
      LEFT JOIN ncm_oficial n ON n.codigo = e.ncm
     WHERE e.produto_id = ?
       AND e.inicio_vigencia <= ?
       AND (e.fim_vigencia IS NULL OR e.fim_vigencia >= ?)
     ORDER BY e.inicio_vigencia DESC
  `).all(prod.id, data, data);

  const revisados = enqs.filter((e) => e.status === 'revisado');
  const precoSugerido =
    prod.preco_sugerido_centavos != null
      ? {
          medianaCentavos: prod.preco_sugerido_centavos,
          minimoCentavos: prod.preco_min_centavos ?? prod.preco_sugerido_centavos,
          maximoCentavos: prod.preco_max_centavos ?? prod.preco_sugerido_centavos,
          observacoes: prod.preco_observacoes ?? 0,
          uf: prod.preco_uf ?? null,
          data: prod.preco_data ?? null,
          fonte: prod.preco_fonte ?? null,
          nota: 'Preço sugerido de referência (não é valor fiscal nem tabela oficial).',
        }
      : null;

  const produtoOut = {
    gtin: prod.gtin,
    nome: aplicarEstiloTexto(prod.nome_padronizado, estilo),
    categoria: prod.categoria,
    embalagem: prod.embalagem,
    medida: prod.medida,
    ncm: prod.ncm,
    precoSugerido,
  };

  if (revisados.length > 1) {
    return { status: 'conflito', origemConsulta: 'gtin', produto: produtoOut, motivo: 'Mais de uma regra revisada vigente para a mesma data.' };
  }

  const montarBlocoFiscal = (e) => ({
    ncm: e.ncm,
    ncmDescricao: e.ncm_hierarquia,
    ibsCbs: {
      cst: e.cst_ibs_cbs,
      descricaoCst: e.descricao_cst,
      cClassTrib: e.c_class_trib,
      descricao: e.classtrib_descricao,
      tratamento: e.tratamento,
      reducaoIbsUf: e.reducao_ibs_uf,
      reducaoIbsMun: e.reducao_ibs_mun,
      reducaoCbs: e.reducao_cbs,
      apropriaCreditoIbs: Boolean(e.apropria_credito_ibs),
      apropriaCreditoCbs: Boolean(e.apropria_credito_cbs),
    },
    impostoSeletivo: {
      sujeitoNaOrigem: Boolean(e.sujeito_is_origem),
      cstVarejo: e.cst_is_varejo,
      aliquotaAdValoremOrigem: e.sujeito_is_origem ? e.aliquota_is_ad_valorem : null,
      aliquotaAdRemOrigem: e.sujeito_is_origem ? e.aliquota_is_ad_rem : null,
      unidade: e.sujeito_is_origem ? e.unidade_is : null,
      notaVarejo: e.sujeito_is_origem
        ? 'IS monofásico na origem (fabricante/importador); sem novo débito na revenda varejista.'
        : 'Mercadoria não sujeita ao Imposto Seletivo.',
    },
    aplicacaoRegime: calcularTributacaoPorRegime(e, regime, aliqBase, papelOperacao),
    anexoLc214: e.anexo_lc214,
    fundamentoLegal: e.fundamento_legal || e.referencia_normativa,
    vigencia: { inicio: e.inicio_vigencia, fim: e.fim_vigencia },
  });

  if (revisados.length === 1) {
    const r = revisados[0];
    return {
      status: 'revisado',
      origemConsulta: 'gtin',
      liberadoParaEmissao: true,
      requerConfirmacaoAtributos: false,
      produto: produtoOut,
      tributacao: montarBlocoFiscal(r),
      auditoria: { fonteUrl: r.fonte_url, revisadoPor: r.revisado_por, revisadoEm: r.revisado_em },
    };
  }

  const triagem = enqs[0];
  return {
    status: triagem ? triagem.status : 'pendente',
    origemConsulta: 'gtin',
    liberadoParaEmissao: false,
    requerConfirmacaoAtributos: triagem?.status === 'precisa_rotulo',
    produto: produtoOut,
    motivo: triagem
      ? `Aguardando revisão fiscal (${triagem.status}): ${triagem.motivo}`
      : 'Sem enquadramento IBS/CBS cadastrado para esta data.',
    previaTriagem: triagem ? montarBlocoFiscal(triagem) : null,
  };
}

// Consulta em lote para integração com Start-Loja / Start-Posto / ERPs externos (devolve diff célula a célula)
export function consultarLote(db, body = {}) {
  const itens = Array.isArray(body.itens) ? body.itens : [];
  if (itens.length === 0) throw new Error('Informe um array itens não vazio.');
  if (itens.length > 200) throw new Error('Limite máximo de 200 itens por lote.');

  const filial = body.filial || {};
  const data = body.data || new Date().toISOString().slice(0, 10);
  const regime = filial.regime || body.regime || 'simples_nacional';
  const uf = filial.uf || body.uf || 'RR';
  const papelOperacao = filial.papelOperacao || body.papelOperacao || 'varejo_revenda';
  const opcoesNome = body.opcoesNome || {};

  const resumo = { total: itens.length, sem_divergencia: 0, divergente: 0, pendente_revisao: 0, nao_encontrado: 0 };
  const resultados = [];

  for (const item of itens) {
    const consulta = consultarTributacao(db, {
      gtin: item.gtin,
      codigo: item.codigo,
      ncm: item.ncm ?? item.ncmAtual,
      ncmAtual: item.ncmAtual,
      descricaoAtual: item.descricaoAtual,
      data,
      regime,
      uf,
      papelOperacao,
      caixa: opcoesNome.caixa,
      semAcento: opcoesNome.semAcento,
    });

    if (consulta.status === 'nao_encontrado' || consulta.status === 'incompleto') {
      resumo.nao_encontrado++;
      resultados.push({
        referencia: item.produtoId ?? item.referencia ?? item.gtin ?? item.codigo ?? null,
        gtin: item.gtin ?? null,
        origemConsulta: consulta.origemConsulta ?? 'gtin',
        situacao: 'nao_encontrado',
        camposDivergentes: [],
        diferencas: [],
        motivo: consulta.motivo,
      });
      continue;
    }

    const fiscal = consulta.tributacao || consulta.previaTriagem;
    const diferencas = [];
    const ncmAtual = String(item.ncmAtual ?? '').replace(/\D/g, '');
    if (ncmAtual && fiscal?.ncm && ncmAtual !== fiscal.ncm) {
      diferencas.push({ campo: 'ncm', atual: ncmAtual, sugerido: fiscal.ncm });
    }
    if (item.descricaoAtual && consulta.produto?.nome && item.descricaoAtual.trim() !== consulta.produto.nome) {
      diferencas.push({ campo: 'descricao', atual: item.descricaoAtual.trim(), sugerido: consulta.produto.nome });
    }
    if (item.grupoAtual && consulta.produto?.categoria && item.grupoAtual.trim().toUpperCase() !== consulta.produto.categoria) {
      diferencas.push({ campo: 'categoria', atual: item.grupoAtual.trim(), sugerido: consulta.produto.categoria });
    }
    if (item.cstIbsCbsAtual && fiscal?.ibsCbs?.cst && item.cstIbsCbsAtual !== fiscal.ibsCbs.cst) {
      diferencas.push({ campo: 'cstIbsCbs', atual: item.cstIbsCbsAtual, sugerido: fiscal.ibsCbs.cst });
    }
    if (item.cClassTribAtual && fiscal?.ibsCbs?.cClassTrib && item.cClassTribAtual !== fiscal.ibsCbs.cClassTrib) {
      diferencas.push({ campo: 'cClassTrib', atual: item.cClassTribAtual, sugerido: fiscal.ibsCbs.cClassTrib });
    }
    if (item.sujeitoIsAtual !== undefined && fiscal?.impostoSeletivo && Boolean(item.sujeitoIsAtual) !== Boolean(fiscal.impostoSeletivo.sujeitoNaOrigem)) {
      diferencas.push({ campo: 'sujeitoIsOrigem', atual: Boolean(item.sujeitoIsAtual), sugerido: Boolean(fiscal.impostoSeletivo.sujeitoNaOrigem) });
    }

    const camposDivergentes = diferencas.map((d) => d.campo);

    let situacao;
    if (diferencas.length > 0) {
      situacao = consulta.liberadoParaEmissao ? 'divergente' : 'pendente_revisao';
      resumo[situacao]++;
    } else if (!consulta.liberadoParaEmissao) {
      situacao = 'pendente_revisao';
      resumo.pendente_revisao++;
    } else {
      situacao = 'sem_divergencia';
      resumo.sem_divergencia++;
    }

    resultados.push({
      referencia: item.produtoId ?? item.referencia ?? item.gtin ?? item.codigo ?? null,
      gtin: consulta.produto.gtin,
      origemConsulta: consulta.origemConsulta,
      situacao,
      liberadoParaEmissao: consulta.liberadoParaEmissao,
      requerConfirmacaoAtributos: Boolean(consulta.requerConfirmacaoAtributos),
      camposDivergentes,
      diferencas,
      produto: consulta.produto,
      tributacao: fiscal,
    });
  }

  return {
    contexto: { data, regime, uf, papelOperacao },
    resumo,
    itens: resultados,
  };
}

// Aprovação fiscal em lote para itens já triados (promove de triagem_jev -> revisado com validação oficial)
export function aprovarLote(db, { gtins, fonteUrl, revisadoPor, inicioVigencia }) {
  if (!Array.isArray(gtins) || gtins.length === 0) throw new Error('Informe gtins para aprovação em lote.');
  if (gtins.length > 200) throw new Error('Máximo de 200 GTINs por aprovação em lote.');
  const aprovados = [];
  const erros = [];
  for (const g of gtins) {
    try {
      const gtin = normalizarGtin(g);
      if (!gtin) throw new Error(`GTIN inválido: ${g}`);
      const row = db.prepare(`
        SELECT e.ncm, e.cst_ibs_cbs, e.c_class_trib, e.sujeito_is_origem, e.anexo_lc214, e.motivo
          FROM produtos_catalogo p
          JOIN enquadramentos_ibs_cbs e ON e.produto_id = p.id
         WHERE p.gtin = ?
         ORDER BY e.inicio_vigencia DESC LIMIT 1
      `).get(gtin);
      if (!row) throw new Error(`Sem triagem para GTIN ${gtin}`);
      revisarEnquadramento(db, gtin, {
        ncm: row.ncm,
        cstIbsCbs: row.cst_ibs_cbs,
        cClassTrib: row.c_class_trib,
        sujeitoIsOrigem: Boolean(row.sujeito_is_origem),
        anexoLc214: row.anexo_lc214,
        motivo: row.motivo,
        fonteUrl,
        revisadoPor,
        inicioVigencia,
      });
      aprovados.push(gtin);
    } catch (err) {
      erros.push({ gtin: g, erro: err.message });
    }
  }
  return { aprovados: aprovados.length, erros };
}
