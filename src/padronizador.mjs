// Padronizador personalizável de nomenclatura de produtos (padrão NF-e ou vitrine).

export const OPCOES_PADRAO = {
  caixa: 'maiuscula',       // 'maiuscula' | 'titulo' | 'minuscula'
  semAcento: true,          // true (NF-e / térmica) | false
  medidaNoFim: true,        // move embalagem + medida para o fim do nome
  removerCaixaCompra: true, // em venda UN, remove multiplicador de caixa (25X68G -> 68G)
};

const PREFIXOS_SEGUROS = [
  [/^CERV\.?\s+/i, 'Cerveja '],
  [/^REFRIG?\.?\s+/i, 'Refrigerante '],
  [/^ENERG\.?\s+/i, 'Energético '],
  [/^BISC\.?\s+/i, 'Biscoito '],
  [/^CHOC\.?\s+/i, 'Chocolate '],
  [/^CIG\.?\s+/i, 'Cigarro '],
];

const SUBSTITUICOES_SEGURAS = [
  [/\s+-\s+/g, ' '],
  [/\bC\.CHOC\b/gi, 'Cobertura Chocolate'],
  // Pontuação colada entre palavras (ex.: NECTAR.CAJU -> NECTAR CAJU), preservando decimais (1.5L)
  [/([A-Za-zÀ-ÿ])\.(?=[A-Za-zÀ-ÿ])/g, '$1 '],
  [/\bC\/G\b/gi, 'Com Gás'],
  [/\bS\/G\b/gi, 'Sem Gás'],
  [/\bS\/ACUCAR\b/gi, 'Sem Açúcar'],
  [/\bS\/AÇÚCAR\b/gi, 'Sem Açúcar'],
  [/\bC\/\s*/gi, 'Com '],
  [/\bS\/\s*/gi, 'Sem '],
  [/\bP\/\s*/gi, 'Para '],
  [/\bLT\s+SLEEK\b/gi, 'Lata Sleek'],
  [/\bLT\b/gi, 'Lata'],
  [/\bTP\b/gi, 'Tetra Pak'],
  [/\bLN\b/gi, 'Long Neck'],
  [/\b(\d+(?:[.,]\d+)?)\s*LITROS?\b/gi, '$1L'],
  [/\b(\d+(?:[.,]\d+)?)\s*ML\b/gi, '$1ml'],
  [/\b(\d+(?:[.,]\d+)?)\s*GR\b/gi, '$1g'],
  [/\b(\d+(?:[.,]\d+)?)\s*G\b/gi, '$1g'],
  [/\b(\d+(?:[.,]\d+)?)\s*KG\b/gi, '$1kg'],
  [/\b(\d+(?:[.,]\d+)?)\s*L\b/gi, '$1L'],
];

const MINUSCULAS_PT = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'com', 'sem', 'para']);

function removerAcentos(str) {
  return str.normalize('NFD').replace(/\p{M}/gu, '');
}

function formatarMedida(token, caixa) {
  if (caixa === 'maiuscula') return token.toUpperCase();
  if (caixa === 'minuscula') return token.toLowerCase();
  return token.toLowerCase().replace(/(^|x)(\d+(?:[.,]\d+)?)l$/, '$1$2L');
}

export function aplicarEstiloTexto(str, opcoes = OPCOES_PADRAO) {
  const cfg = { ...OPCOES_PADRAO, ...opcoes };
  let s = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (cfg.semAcento) s = removerAcentos(s);

  if (cfg.caixa === 'maiuscula') return s.toLocaleUpperCase('pt-BR');
  if (cfg.caixa === 'minuscula') return s.toLocaleLowerCase('pt-BR');

  return s
    .split(' ')
    .map((p, idx) => {
      if (/^\d+(?:[.,]\d+)?(?:ml|g|kg|L|x\d+(?:[.,]\d+)?(?:ml|g|kg|L))$/i.test(p)) {
        return formatarMedida(p, 'titulo');
      }
      const low = p.toLocaleLowerCase('pt-BR');
      if (idx > 0 && MINUSCULAS_PT.has(low)) return low;
      return low.charAt(0).toLocaleUpperCase('pt-BR') + low.slice(1);
    })
    .join(' ');
}

export function padronizarDescricao(bruta, unidade = 'UN', opcoes = OPCOES_PADRAO) {
  const cfg = { ...OPCOES_PADRAO, ...opcoes };
  let s = String(bruta ?? '').trim().replace(/^\d{5,}\s*-\s*/, '').replace(/\s+/g, ' ');
  for (const [re, rep] of PREFIXOS_SEGUROS) s = s.replace(re, rep);
  for (const [re, rep] of SUBSTITUICOES_SEGURAS) s = s.replace(re, rep);

  const matchCaixa = s.match(/\b(\d+)\s*[xX]\s*(\d+(?:[.,]\d+)?(?:ml|g|kg|L))\b/i);
  let caixaRemovida = null;
  if (matchCaixa && unidade === 'UN' && cfg.removerCaixaCompra) {
    caixaRemovida = `${matchCaixa[1]}x${matchCaixa[2]}`.toUpperCase();
    s = s.replace(matchCaixa[0], matchCaixa[2]);
  }

  const reMedida = /\b(\d+(?:[.,]\d+)?(?:x\d+(?:[.,]\d+)?)?(?:ml|g|kg|L))\b/i;
  const matchMedida = s.match(reMedida);
  const medida = matchMedida ? matchMedida[1] : null;

  const reEmb = /\b(Lata Sleek|Long Neck|Tetra Pak|Lata|Pet|Vidro|Sache|Sachê|Garrafa)\b/i;
  const matchEmb = s.match(reEmb);
  const embalagem = matchEmb ? matchEmb[1] : null;

  if (cfg.medidaNoFim) {
    let corpo = s;
    if (medida) corpo = corpo.replace(reMedida, '');
    if (embalagem) corpo = corpo.replace(reEmb, '');
    corpo = corpo.replace(/\s+/g, ' ').trim();
    s = [corpo, embalagem, medida].filter(Boolean).join(' ');
  }

  return {
    nome: aplicarEstiloTexto(s, cfg),
    medida: medida ? formatarMedida(medida, cfg.caixa) : null,
    embalagem: embalagem ? removerAcentos(embalagem).toLowerCase().replace(/\s+/g, '_') : 'nao_informada',
    caixaRemovida,
  };
}
