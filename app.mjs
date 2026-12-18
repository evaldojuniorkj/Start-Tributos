import { buscarProdutos, consultarRegra, validarProduto, previsualizarCsv } from './catalogo.mjs';

const chaveLocal = 'start-tributos.catalogo.v1';
const fonteDemo = 'Cadastro fictício · protótipo';
const exemplos = [
  { id: 'demo-cafe', nome: 'Café torrado em pó 250 g', gtin: '2000000000015', ncm: '09012100', unidade: 'UN',
    fonte: fonteDemo, precoCentavos: 1490, precoFonte: 'Valor fictício · sem pesquisa de mercado', precoMunicipio: 'Boa Vista (RR)', precoData: '2026-11-23' },
  { id: 'demo-biscoito', nome: 'Biscoito de chocolate 120 g', gtin: '2000000000022', ncm: '19053100', unidade: 'UN',
    fonte: fonteDemo, precoCentavos: 599, precoFonte: 'Valor fictício · sem pesquisa de mercado', precoMunicipio: 'Boa Vista (RR)', precoData: '2026-11-23' },
  { id: 'demo-agua', nome: 'Água mineral sem gás 500 mL', gtin: '', ncm: '22011000', unidade: 'UN',
    fonte: fonteDemo, precoCentavos: null, precoFonte: '', precoMunicipio: '', precoData: '' },
];

const catalogoRegras = []; // Nenhuma regra fiscal é distribuída ou importada por este protótipo.
const regimesFiscais = [
  ['simples', 'Simples Nacional'],
  ['real', 'Lucro Real'],
  ['presumido', 'Lucro Presumido'],
];
const moedas = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const porId = id => document.getElementById(id);
const busca = porId('busca');
const lista = porId('produtos');
const ficha = porId('ficha');
const contexto = porId('contexto');
const cadastro = porId('novo-produto');
const entradaCsv = porId('texto-csv');
const arquivoCsv = porId('arquivo-csv');
const importarCsv = porId('importar-csv');
const painelPrevia = porId('previa-csv');
let produtos = lerLocal();
let selecionado = produtos[0]?.id ?? null;
let previa = null;
let leituraEmCurso = 0;

function elemento(tag, classe = '', texto = '') {
  const no = document.createElement(tag);
  if (classe) no.className = classe;
  if (texto !== '') no.textContent = texto;
  return no;
}

function mensagem(id, texto, falhou = false) {
  const no = porId(id);
  no.textContent = texto;
  no.hidden = !texto;
  no.classList.toggle('error', falhou);
}

function lerLocal() {
  try {
    const gravado = localStorage.getItem(chaveLocal);
    if (gravado === null) return [...exemplos];
    const dados = JSON.parse(gravado);
    if (!Array.isArray(dados)) throw new Error('Formato diferente do catálogo');
    const idVistos = new Set(), gtinsVistos = new Set();
    return dados.map(item => {
      if (!item || typeof item.id !== 'string' || !item.id || idVistos.has(item.id)) throw new Error('Cadastro local inconsistente');
      const { produto } = validarProduto(item);
      const chave = produto?.gtin.padStart(14, '0');
      if (!produto || (produto.gtin && gtinsVistos.has(chave))) throw new Error('Cadastro local inconsistente');
      idVistos.add(produto.id);
      if (produto.gtin) gtinsVistos.add(chave);
      return produto;
    });
  } catch {
    mensagem('aviso-dados', 'Não foi possível abrir o catálogo local. Os exemplos continuam visíveis. Para evitar sobrescrever seus dados, o cadastro e a importação ficam indisponíveis nesta sessão.', true);
    cadastro.querySelector('button[type=submit]').disabled = true;
    porId('prever-csv').disabled = true;
    return [...exemplos];
  }
}

function guardar(proximos) {
  try {
    localStorage.setItem(chaveLocal, JSON.stringify(proximos));
    produtos = proximos;
    return true;
  } catch {
    return false;
  }
}

const formatarPreco = p => p.precoCentavos === null ? 'Sem preço' : moedas.format(p.precoCentavos / 100);
const dataBr = data => data ? data.split('-').reverse().join('/') : 'Não informada';
const detalhesNcm = ncm => ncm ? ncm.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1.$2.$3') : 'Não informado';
const iniciais = nome => nome.trim().split(/\s+/).slice(0, 2).map(p => [...p][0]).join('').toLocaleUpperCase('pt-BR');

function desenharCatalogo() {
  const filtrados = buscarProdutos(produtos, busca.value);
  porId('total').textContent = busca.value.trim()
    ? filtrados.length + ' de ' + produtos.length + ' produtos encontrados'
    : produtos.length + (produtos.length === 1 ? ' produto no catálogo local' : ' produtos no catálogo local');
  if (!filtrados.length) {
    lista.replaceChildren(elemento('p', 'product-empty', 'Nenhum produto encontrado. Tente outro nome, GTIN ou NCM.'));
    return;
  }
  const fragmento = document.createDocumentFragment();
  for (const p of filtrados) {
    const linha = elemento('button', 'product-row');
    linha.type = 'button';
    linha.dataset.produto = p.id;
    linha.setAttribute('aria-pressed', String(selecionado === p.id));
    const simbolo = elemento('span', 'product-avatar', iniciais(p.nome));
    simbolo.setAttribute('aria-hidden', 'true');
    const informacoes = elemento('span', 'product-text');
    informacoes.append(elemento('strong', '', p.nome), elemento('small', '', [p.gtin ? 'GTIN ' + p.gtin : 'Sem GTIN', 'NCM ' + detalhesNcm(p.ncm)].join(' · ')));
    linha.append(simbolo, informacoes, elemento('span', 'product-price', formatarPreco(p)));
    fragmento.append(linha);
  }
  lista.replaceChildren(fragmento);
}

function definicoes(pares) {
  const lista = elemento('dl', 'detail-dl');
  for (const [rotulo, valor] of pares) {
    const item = elemento('div');
    item.append(elemento('dt', '', rotulo), elemento('dd', '', valor));
    lista.append(item);
  }
  return lista;
}

function desenharFicha() {
  const atual = produtos.find(p => p.id === selecionado);
  porId('titulo-detalhe').textContent = atual?.nome ?? 'Selecione um produto';
  if (!atual) {
    ficha.replaceChildren(elemento('p', 'details-copy', 'Os dados do cadastro e, quando houver, a referência de preço aparecem aqui.'));
    return;
  }
  const dados = definicoes([
    ['GTIN', atual.gtin || 'Não informado'], ['NCM', detalhesNcm(atual.ncm)],
    ['Unidade', atual.unidade], ['Fonte do cadastro', atual.fonte],
  ]);
  const preco = elemento('div', 'price-box');
  preco.append(elemento('small', '', 'Preço sugerido interno'), elemento('strong', '', formatarPreco(atual)));
  if (atual.precoCentavos !== null) {
    preco.append(definicoes([
      ['Município', atual.precoMunicipio], ['Referência', dataBr(atual.precoData)], ['Fonte do preço', atual.precoFonte],
    ]));
  }
  ficha.replaceChildren(dados, preco);
}

function desenharRegimes() {
  const atual = produtos.find(p => p.id === selecionado);
  porId('produto-consulta').textContent = atual ? 'Produto: ' + atual.nome : 'Nenhum produto selecionado no catálogo.';
  const dados = Object.fromEntries(new FormData(contexto));
  const fragmento = document.createDocumentFragment();
  for (const [regime, nome] of regimesFiscais) {
    const resultado = consultarRegra(catalogoRegras, { ...dados, regime, produtoId: atual?.id ?? '' });
    const cartao = elemento('article', 'regime');
    cartao.append(elemento('h3', '', nome));
    if (resultado.status === 'incompleto') {
      cartao.append(elemento('span', 'pill', 'Contexto obrigatório'), elemento('p', '', 'Selecione um produto e preencha todos os campos da operação.'));
    } else {
      cartao.append(elemento('span', 'pill', 'Sem regra revisada'), elemento('p', '', 'Nenhum código, alíquota ou tributo foi sugerido para esta operação.'));
    }
    fragmento.append(cartao);
  }
  porId('regimes').replaceChildren(fragmento);
}

function selecionarDaLista(id = selecionado) {
  selecionado = id;
  desenharCatalogo();
  desenharFicha();
  desenharRegimes();
}

for (const nome of ['ufOrigem', 'ufDestino']) {
  const select = contexto.elements.namedItem(nome);
  for (const sigla of 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ')) {
    const op = elemento('option', '', sigla);
    op.value = sigla;
    select.append(op);
  }
}

busca.addEventListener('input', desenharCatalogo);
lista.addEventListener('click', evento => {
  const botao = evento.target.closest('[data-produto]');
  if (!botao) return;
  selecionado = botao.dataset.produto;
  for (const linha of lista.querySelectorAll('[data-produto]')) linha.setAttribute('aria-pressed', String(linha === botao));
  desenharFicha();
  desenharRegimes();
});
contexto.addEventListener('submit', e => e.preventDefault());
contexto.addEventListener('change', desenharRegimes);

function limparPrevia() {
  previa = null;
  importarCsv.disabled = true;
  painelPrevia.replaceChildren();
  mensagem('resultado-csv', '');
}

cadastro.addEventListener('submit', evento => {
  evento.preventDefault();
  const { produto, erros } = validarProduto(Object.fromEntries(new FormData(cadastro)));
  if (!produto) {
    mensagem('resultado-produto', erros.join(' '), true);
    return;
  }
  if (produto.gtin && produtos.some(outro => outro.gtin && outro.gtin.padStart(14, '0') === produto.gtin.padStart(14, '0'))) {
    mensagem('resultado-produto', 'Este GTIN já está no catálogo. O produto existente não foi alterado.', true);
    return;
  }
  if (!guardar([...produtos, produto])) {
    mensagem('resultado-produto', 'Não foi possível salvar neste navegador. O catálogo não foi alterado.', true);
    return;
  }
  cadastro.reset();
  busca.value = '';
  selecionarDaLista(produto.id);
  limparPrevia();
  mensagem('resultado-produto', 'Produto salvo neste navegador.');
});

entradaCsv.addEventListener('input', () => {
  leituraEmCurso++;
  arquivoCsv.value = '';
  limparPrevia();
});

arquivoCsv.addEventListener('change', async () => {
  const leitura = ++leituraEmCurso;
  const arquivo = arquivoCsv.files?.[0];
  limparPrevia();
  if (!arquivo) return;
  entradaCsv.value = '';
  if (arquivo.size > 8_000_000) {
    mensagem('resultado-csv', 'Arquivo grande demais para este protótipo.', true);
    return;
  }
  try {
    const dados = await arquivo.text();
    if (leitura !== leituraEmCurso) return;
    entradaCsv.value = dados;
    mensagem('resultado-csv', 'Arquivo lido. Revise a prévia antes de importar.');
  } catch {
    if (leitura === leituraEmCurso) mensagem('resultado-csv', 'Não foi possível ler o arquivo.', true);
  }
});

function desenharPrevia(dados, legenda) {
  const secoes = elemento('div', 'preview-sections');
  for (const [rotulo, itens, classe] of [
    [legenda, dados.validos.map(p => [p.nome, p.gtin || 'Sem GTIN', detalhesNcm(p.ncm)].join(' · ')), ''],
    ['Rejeitados', dados.erros.map(erro => 'Linha ' + erro.linha + ': ' + erro.mensagem), 'rejected'],
  ]) {
    secoes.append(elemento('h4', classe, rotulo + ' (' + itens.length + ')'));
    const listaDeItens = elemento('ul', classe);
    for (const texto of itens) listaDeItens.append(elemento('li', '', texto));
    if (itens.length) secoes.append(listaDeItens);
  }
  painelPrevia.replaceChildren(secoes);
}

porId('prever-csv').addEventListener('click', () => {
  previa = previsualizarCsv(entradaCsv.value, produtos);
  importarCsv.disabled = !previa.validos.length;
  desenharPrevia(previa, 'Aptos para importar');
  mensagem('resultado-csv', previa.validos.length ? 'Prévia pronta. Somente os produtos aptos serão importados.' : 'Nenhum produto apto para importar.', !previa.validos.length);
});

importarCsv.addEventListener('click', () => {
  if (!previa?.validos.length) return;
  const dados = previa;
  if (!guardar([...produtos, ...dados.validos])) {
    mensagem('resultado-csv', 'Não foi possível gravar o CSV neste navegador. O catálogo não foi alterado.', true);
    return;
  }
  previa = null;
  importarCsv.disabled = true;
  entradaCsv.value = '';
  arquivoCsv.value = '';
  busca.value = '';
  selecionarDaLista(dados.validos[0].id);
  desenharPrevia(dados, 'Importados');
  mensagem('resultado-csv', dados.validos.length + ' produtos importados. ' + dados.erros.length + ' linhas rejeitadas.');
});

selecionarDaLista();
