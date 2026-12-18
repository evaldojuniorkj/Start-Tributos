const texto = v => typeof v === 'string' ? v.trim() : '';
const comparavel = v => texto(v).normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('pt-BR');
const dataIso = v => {
  if (typeof v !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(v)) return false;
  const dt = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === v;
};
const ncmTexto = v => texto(v).replace(/\./g, '');

export function normalizarGtin(input) {
  const gtin = texto(input);
  if (!/^(?:\d{8}|\d{12,14})$/.test(gtin) || /^0+$/.test(gtin)) return null;
  const total = [...gtin.slice(0, -1)].reverse()
    .reduce((soma, d, i) => soma + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - total % 10) % 10 === Number(gtin.at(-1)) ? gtin : null;
}

function chaveGtin(gtin) { return normalizarGtin(gtin)?.padStart(14, '0') ?? ''; }

export function buscarProdutos(produtos, busca) {
  const termo = comparavel(busca);
  if (!termo) return [...produtos];
  const ncm = ncmTexto(termo);
  const gtin = chaveGtin(termo);
  return produtos.filter(p =>
    comparavel(p.nome).includes(termo) ||
    (/\d/.test(termo) && /^\d+$/.test(termo) && (texto(p.gtin).includes(termo) || !!gtin && chaveGtin(p.gtin) === gtin)) ||
    (/^\d+$/.test(ncm) && ncmTexto(p.ncm).includes(ncm))
  );
}

const camposChave = ['produtoId', 'regime', 'ufOrigem', 'ufDestino', 'operacao', 'finalidade', 'perfilDestinatario', 'origemMercadoria'];
const regimes = new Set(['simples', 'real', 'presumido']);
const ufs = new Set('AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' '));
function fonteHttps(input) {
  try { const u = new URL(input); return u.protocol === 'https:' && !u.username && !u.password; }
  catch { return false; }
}

export function consultarRegra(regras, contexto = {}) {
  const c = contexto ?? {};
  if (!camposChave.every(k => texto(c[k])) || !regimes.has(c.regime) ||
      !ufs.has(c.ufOrigem) || !ufs.has(c.ufDestino) || !dataIso(c.data)) {
    return { status: 'incompleto' };
  }
  const candidatas = regras.filter(r => r && r.status === 'revisado' &&
    camposChave.every(k => r[k] === c[k]) && dataIso(r.inicio) &&
    (r.fim == null || dataIso(r.fim) && r.fim >= r.inicio) &&
    r.inicio <= c.data && (r.fim == null || c.data <= r.fim) &&
    fonteHttps(r.fonte) && r.tributos && typeof r.tributos === 'object' &&
    !Array.isArray(r.tributos) && Object.values(r.tributos).length > 0 &&
    Object.values(r.tributos).every(v => typeof v === 'string' && v.trim() || typeof v === 'number' && Number.isFinite(v)));
  if (!candidatas.length) return { status: 'pendente' };
  if (candidatas.length > 1) return { status: 'conflito' };
  return { status: 'revisado', regra: candidatas[0] };
}

export function validarProduto(input = {}) {
  const erros = [];
  const nome = texto(input.nome), unidade = texto(input.unidade), fonte = texto(input.fonte);
  const gtin = normalizarGtin(input.gtin), ncm = ncmTexto(input.ncm);
  for (const [campo, valor, limite] of [['Nome', nome, 180], ['Unidade', unidade, 24], ['Fonte', fonte, 240]]) {
    if (!valor || valor.length > limite) erros.push(campo + ' é obrigatório (máximo ' + limite + ' caracteres).');
  }
  if (input.gtin != null && input.gtin !== '' && !gtin) erros.push('GTIN inválido; informe os dígitos como texto, sem remover zeros.');
  if (texto(input.ncm) && !/^\d{8}$/.test(ncm)) erros.push('NCM deve ter oito dígitos.');
  const precoFonte = texto(input.precoFonte), precoMunicipio = texto(input.precoMunicipio), precoData = texto(input.precoData);
  const bruto = input.precoCentavos;
  const informado = bruto != null && bruto !== '';
  const preco = typeof bruto === 'number' ? bruto : /^\d+$/.test(texto(bruto)) ? Number(bruto) : NaN;
  if (informado) {
    if (!Number.isSafeInteger(preco) || preco <= 0 || preco > 999999999) erros.push('Preço deve ser um valor positivo em centavos.');
    if (!precoFonte || precoFonte.length > 240 || !precoMunicipio || precoMunicipio.length > 100 || !dataIso(precoData)) {
      erros.push('Preço exige fonte, município e data válida.');
    }
  } else if (precoFonte || precoMunicipio || precoData) {
    erros.push('Informe o preço ou deixe em branco todos os campos de preço.');
  }
  if (erros.length) return { produto: null, erros };
  return { produto: {
    id: texto(input.id) || globalThis.crypto.randomUUID(),
    nome, gtin: gtin ?? '', ncm, unidade, fonte,
    precoCentavos: informado ? preco : null, precoFonte, precoMunicipio, precoData,
  }, erros };
}

const colunas = {
  nome: 'nome', gtin: 'gtin', ncm: 'ncm', unidade: 'unidade', fonte: 'fonte',
  precocentavos: 'precoCentavos', precofonte: 'precoFonte', precomunicipio: 'precoMunicipio', precodata: 'precoData',
};

function registrosCsv(text) {
  const cabecalho = text.split(/\r?\n/, 1)[0];
  const sep = cabecalho.includes(';') ? ';' : ',';
  const linhas = [];
  let campos = [], campo = '', linha = 1, inicio = 1, estado = 'campo';
  const fecharCampo = () => { campos.push(campo); campo = ''; estado = 'campo'; };
  const fecharLinha = () => {
    fecharCampo();
    if (campos.some(v => v.trim())) linhas.push({ linha: inicio, campos });
    campos = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (estado === 'aspas') {
      if (c === '"') {
        if (text[i + 1] === '"') { campo += '"'; i++; }
        else estado = 'fechou';
      } else {
        campo += c;
        if (c === '\n' || c === '\r' && text[i + 1] !== '\n') linha++;
      }
    } else if (c === sep) {
      fecharCampo();
    } else if (c === '\n' || c === '\r') {
      fecharLinha();
      if (c === '\r' && text[i + 1] === '\n') i++;
      linha++;
      inicio = linha;
    } else if (c === '"' && estado === 'campo' && campo === '') {
      estado = 'aspas';
    } else if (c === '"' || estado === 'fechou') {
      return { erro: { linha, mensagem: 'Aspas inválidas no CSV.' } };
    } else {
      campo += c;
    }
  }
  if (estado === 'aspas') return { erro: { linha: inicio, mensagem: 'Campo com aspas não fechadas.' } };
  fecharLinha();
  return { linhas };
}

export function previsualizarCsv(input, existentes = []) {
  if (typeof input !== 'string' || !input.trim() || input.length > 2_000_000) {
    return { validos: [], erros: [{ linha: 1, mensagem: 'CSV vazio ou acima do limite de 2 milhões de caracteres.' }] };
  }
  const r = registrosCsv(input.replace(/^\uFEFF/, ''));
  if (r.erro) return { validos: [], erros: [r.erro] };
  const [cab, ...dados] = r.linhas;
  const nomes = cab?.campos.map(k => colunas[comparavel(k)]) ?? [];
  if (!['nome', 'unidade', 'fonte'].every(k => nomes.includes(k)) ||
      nomes.filter(Boolean).length !== new Set(nomes.filter(Boolean)).size) {
    return { validos: [], erros: [{ linha: cab?.linha ?? 1, mensagem: 'Cabeçalho deve incluir nome, unidade e fonte, sem colunas repetidas.' }] };
  }
  const usados = new Set(existentes.map(p => chaveGtin(p.gtin)).filter(Boolean));
  const validos = [], erros = [];
  for (const { linha, campos } of dados) {
    if (campos.length !== nomes.length) {
      erros.push({ linha, mensagem: 'Quantidade de colunas diferente do cabeçalho.' });
      continue;
    }
    const obj = Object.fromEntries(nomes.map((k, i) => [k, campos[i]]).filter(([k]) => k));
    const validacao = validarProduto(obj);
    if (!validacao.produto) {
      erros.push({ linha, mensagem: validacao.erros.join(' ') });
      continue;
    }
    const chave = chaveGtin(validacao.produto.gtin);
    if (chave && usados.has(chave)) {
      erros.push({ linha, mensagem: 'GTIN duplicado. O produto existente não foi alterado.' });
      continue;
    }
    if (chave) usados.add(chave);
    validos.push(validacao.produto);
  }
  if (!dados.length) erros.push({ linha: cab.linha, mensagem: 'CSV não contém registros.' });
  return { validos, erros };
}
