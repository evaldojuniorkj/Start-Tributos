// Conta gratuita do cliente: entra com e-mail e senha, e cria, acompanha e revoga as próprias chaves.
// Este serviço não manda e-mail: o código de recuperação espera aqui, e a API do Start X vem buscar e envia pela conta
// da plataforma. Assim a senha do SMTP não sai da produção, e a produção não abre porta nenhuma.

import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const CONTA_URL = new URL('./conta.html', import.meta.url);
const HORA = 3_600_000;
const VALIDADE_DA_SESSAO = 30 * 24 * HORA;
const SENHA_MINIMA = 10;
const SENHA_MAXIMA = 128;
const ENTRADAS_POR_MINUTO_E_EMAIL = 5;
/** O limite de consultas é da conta: sem este freio, bastaria criar contas em série para furá-lo. */
const CONTAS_POR_HORA_E_IP = 5;
const VALIDADE_DO_CODIGO = 600_000;
/** Com 5 códigos por hora, são 25 palpites em 1 milhão para quem tenta a conta alheia. */
const TENTATIVAS_POR_CODIGO = 5;
const CODIGOS_POR_HORA_E_EMAIL = 5;
/** Protege a conta de envio de virar disparador de spam. */
const CODIGOS_POR_HORA_NO_TOTAL = 100;
/** A API do Start X vem a cada 10 s. Passado isto sem ela, é melhor dizer que está fora do que prometer um e-mail. */
const SEM_QUEM_ENVIE = 60_000;
const CHAVES_ATIVAS_POR_CONTA = 10;
const VALIDADES_DA_CHAVE = { nunca: null, 30: 30, 90: 90, 365: 365 };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const hash = (texto) => createHash('sha256').update(texto, 'utf8').digest('hex');
const derivar = promisify(scrypt);
/** 16 MB por conferência: o serviço tem 256 MB no total. */
const CUSTO = { N: 2 ** 14, r: 8, p: 5 };

async function guardarSenha(senha) {
  const sal = randomBytes(16);
  return `${sal.toString('hex')}:${(await derivar(senha, sal, 32, CUSTO)).toString('hex')}`;
}
async function senhaConfere(senha, guardada) {
  const [sal, esperado] = guardada.split(':').map((parte) => Buffer.from(parte, 'hex'));
  return timingSafeEqual(await derivar(senha, sal, 32, CUSTO), esperado);
}
/** Comparada quando o e-mail não existe: sem ela, a resposta mais rápida diria quem tem conta. */
const SENHA_DE_NINGUEM = `${'0'.repeat(32)}:${'0'.repeat(64)}`;

const recusa = (statusCode, mensagem) => Object.assign(new Error(mensagem), { statusCode });

/** O dia é o de Brasília, e não o do servidor. */
export const diaDeBrasilia = (data = new Date()) => data.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });

function lerSessao(db, req) {
  const token = /(?:^|;\s*)st_conta=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  if (!token) return null;
  const conta = db.prepare(`
    SELECT c.id, c.email, c.limite_por_minuto, s.hash AS sessao
      FROM sessoes s JOIN contas c ON c.id = s.conta_id
     WHERE s.hash = ? AND s.expira_em > ? AND c.bloqueada_em IS NULL
  `).get(hash(token), Date.now());
  return conta ?? null;
}

function cookie(req, valor, segundos) {
  const seguro = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `st_conta=${valor}; Path=/conta; HttpOnly; SameSite=Strict; Max-Age=${segundos}${seguro}`;
}

/** Outro subdomínio nosso é "same-site" para o cookie; só a própria página pode gravar. */
function exigirMesmaOrigem(req) {
  const origem = req.headers.origin;
  if (origem && (!URL.canParse(origem) || new URL(origem).host !== req.headers.host)) throw recusa(403, 'Origem não permitida.');
}

/** `tratarConta` responde `true` quando a rota era da conta. */
export function criarRotasDaConta({ db, enviarJson, lerJsonBody, checarLimite, checarPorHora, extrairIpCliente, criarChaveApi }) {
  /** Só em memória: o código em claro não vai para o banco. Reiniciou, a pessoa pede outro. */
  let aEnviar = [];
  let ultimaRetirada = 0;

  function retirarRecuperacoes() {
    const agora = Date.now();
    ultimaRetirada = agora;
    const itens = aEnviar.filter((item) => item.expiraEm > agora).map(({ email, codigo }) => ({ email, codigo }));
    aEnviar = [];
    return itens;
  }

  function exigirSenhaBoa(senha) {
    if (senha.length < SENHA_MINIMA) throw recusa(400, `A senha precisa de pelo menos ${SENHA_MINIMA} caracteres.`);
    if (senha.length > SENHA_MAXIMA) throw recusa(400, `A senha pode ter até ${SENHA_MAXIMA} caracteres.`);
  }

  function esqueci(res, corpo) {
    const { email } = lerAcesso(corpo);
    const agora = Date.now();
    if (email.length > 254 || !EMAIL.test(email)) throw recusa(400, 'Informe um e-mail válido.');
    if (agora - ultimaRetirada > SEM_QUEM_ENVIE) throw recusa(503, 'A recuperação de senha está fora do ar. Tente mais tarde.');
    if (!checarLimite(`esqueci:${hash(email)}`, 1).permitido) throw recusa(429, 'Espere 1 minuto para pedir outro código.');
    if (!checarPorHora(`esqueci:${hash(email)}`, CODIGOS_POR_HORA_E_EMAIL).permitido) throw recusa(429, 'Muitos códigos pedidos. Tente de novo em 1 hora.');
    const conta = db.prepare('SELECT id FROM contas WHERE email = ? AND bloqueada_em IS NULL').get(email);
    if (conta) {
      if (!checarPorHora('esqueci', CODIGOS_POR_HORA_NO_TOTAL).permitido) throw recusa(503, 'Muitos pedidos agora. Tente de novo mais tarde.');
      const codigo = String(randomInt(1_000_000)).padStart(6, '0');
      const expiraEm = agora + VALIDADE_DO_CODIGO;
      db.prepare('INSERT OR REPLACE INTO codigos_de_recuperacao (conta_id, hash, expira_em) VALUES (?, ?, ?)').run(conta.id, hash(`${conta.id}:${codigo}`), expiraEm);
      aEnviar.push({ email, codigo, expiraEm });
    }
    enviarJson(res, 200, { ok: true });
  }

  async function novaSenha(req, res, corpo) {
    const { email, senha } = lerAcesso(corpo);
    exigirSenhaBoa(senha);
    const conta = db.prepare('SELECT id FROM contas WHERE email = ? AND bloqueada_em IS NULL').get(email);
    // Conta a tentativa antes de comparar: pedidos juntos não ganham palpites de graça.
    const linha = conta && db.prepare('UPDATE codigos_de_recuperacao SET tentativas = tentativas + 1 WHERE conta_id = ? AND expira_em > ? AND tentativas < ? RETURNING hash')
      .get(conta.id, Date.now(), TENTATIVAS_POR_CODIGO);
    if (!linha || linha.hash !== hash(`${conta.id}:${String(corpo.codigo || '').trim()}`)) throw recusa(400, 'Código errado ou vencido. Confira o e-mail ou peça outro.');
    db.prepare('DELETE FROM codigos_de_recuperacao WHERE conta_id = ?').run(conta.id);
    db.prepare('UPDATE contas SET senha = ? WHERE id = ?').run(await guardarSenha(senha), conta.id);
    // Quem entrou com a senha antiga sai.
    db.prepare('DELETE FROM sessoes WHERE conta_id = ?').run(conta.id);
    abrirSessao(req, res, 200, conta.id);
  }

  function lerAcesso(corpo) {
    return { email: String(corpo.email || '').trim().toLowerCase(), senha: String(corpo.senha || '') };
  }

  function abrirSessao(req, res, status, contaId) {
    const agora = Date.now();
    db.prepare('DELETE FROM sessoes WHERE expira_em < ?').run(agora);
    db.prepare('UPDATE contas SET ultimo_acesso_em = ? WHERE id = ?').run(new Date(agora).toISOString(), contaId);
    const token = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessoes (hash, conta_id, expira_em) VALUES (?, ?, ?)').run(hash(token), contaId, agora + VALIDADE_DA_SESSAO);
    enviarJson(res, status, { ok: true }, { 'Set-Cookie': cookie(req, token, VALIDADE_DA_SESSAO / 1000) });
  }

  async function criarConta(req, res, corpo, ip) {
    const { email, senha } = lerAcesso(corpo);
    if (email.length > 254 || !EMAIL.test(email)) throw recusa(400, 'Informe um e-mail válido.');
    exigirSenhaBoa(senha);
    if (db.prepare('SELECT 1 FROM contas WHERE email = ?').get(email)) throw recusa(409, 'Já existe uma conta com este e-mail. Entre com a sua senha.');
    if (!checarPorHora(`contas:${ip}`, CONTAS_POR_HORA_E_IP).permitido) throw recusa(429, 'Muitas contas criadas daqui. Tente de novo em 1 hora.');
    const guardada = await guardarSenha(senha);
    const quando = new Date().toISOString();
    // Dois pedidos juntos passam pela conferência acima; quem decide é o UNIQUE.
    const { changes, lastInsertRowid } = db.prepare('INSERT INTO contas (email, senha, criado_em, ultimo_acesso_em) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(email, guardada, quando, quando);
    if (!changes) throw recusa(409, 'Já existe uma conta com este e-mail. Entre com a sua senha.');
    abrirSessao(req, res, 201, Number(lastInsertRowid));
  }

  async function entrar(req, res, corpo) {
    const { email, senha } = lerAcesso(corpo);
    const limite = checarLimite(`senha:${hash(email)}`, ENTRADAS_POR_MINUTO_E_EMAIL);
    if (!limite.permitido) throw recusa(429, `Muitas tentativas. Espere ${limite.resetSegundos}s.`);
    const conta = db.prepare('SELECT id, senha, bloqueada_em FROM contas WHERE email = ?').get(email);
    const confere = await senhaConfere(senha.slice(0, SENHA_MAXIMA + 1), conta?.senha ?? SENHA_DE_NINGUEM);
    if (!conta || !confere) throw recusa(400, 'E-mail ou senha errados.');
    if (conta.bloqueada_em) throw recusa(403, 'Esta conta está bloqueada. Fale com a Start X.');
    abrirSessao(req, res, 200, conta.id);
  }

  function dados(res, conta) {
    const chaves = db.prepare(`
      SELECT id, nome, prefixo, ativo, vence_em AS venceEm, criado_em AS criadoEm, ultimo_uso_em AS ultimoUsoEm
        FROM api_keys WHERE conta_id = ? ORDER BY id DESC
    `).all(conta.id);
    const agora = new Date().toISOString();
    enviarJson(res, 200, {
      email: conta.email,
      limitePorMinuto: conta.limite_por_minuto,
      chaves: chaves.map(({ ativo, ...c }) => ({ ...c, situacao: !ativo ? 'revogada' : c.venceEm && c.venceEm <= agora ? 'vencida' : 'ativa' })),
    });
  }

  function criarChave(res, conta, corpo) {
    const nome = String(corpo.nome || '').trim();
    if (!nome) throw recusa(400, 'Dê um nome para a chave.');
    const validade = String(corpo.validade ?? 'nunca');
    if (!Object.hasOwn(VALIDADES_DA_CHAVE, validade)) throw recusa(400, 'Escolha a validade da chave.');
    const agora = Date.now();
    const ativas = db.prepare('SELECT count(*) AS n FROM api_keys WHERE conta_id = ? AND ativo = 1 AND (vence_em IS NULL OR vence_em > ?)')
      .get(conta.id, new Date(agora).toISOString()).n;
    if (ativas >= CHAVES_ATIVAS_POR_CONTA) throw recusa(409, `Cada conta tem até ${CHAVES_ATIVAS_POR_CONTA} chaves ativas. Revogue uma para criar outra.`);
    const dias = VALIDADES_DA_CHAVE[validade];
    const { chave } = criarChaveApi(db, { nome, contaId: conta.id, venceEm: dias ? new Date(agora + dias * 24 * HORA).toISOString() : null });
    enviarJson(res, 201, { chave });
  }

  function uso(res, conta, busca) {
    const quantos = busca.get('dias') === '30' ? 30 : 14;
    const chaveId = Number(busca.get('chave')) || null;
    // Meio-dia UTC: somar dias inteiros a partir daí nunca troca o dia de Brasília.
    const hoje = Date.parse(`${diaDeBrasilia()}T12:00:00Z`);
    const dias = Array.from({ length: quantos }, (_, i) => new Date(hoje - (quantos - 1 - i) * 24 * HORA).toISOString().slice(0, 10));
    const linhas = db.prepare(`
      SELECT u.dia, sum(u.consultas) AS n FROM uso_por_dia u JOIN api_keys k ON k.id = u.chave_id
       WHERE k.conta_id = ? AND u.dia >= ? AND (? IS NULL OR k.id = ?) GROUP BY u.dia
    `).all(conta.id, dias[0], chaveId, chaveId);
    const porDia = new Map(linhas.map((l) => [l.dia, l.n]));
    enviarJson(res, 200, { dias: dias.map((dia) => ({ dia, consultas: porDia.get(dia) ?? 0 })) });
  }

  async function tratarConta(req, res, url) {
    const path = url.pathname;
    if (path !== '/conta' && !path.startsWith('/conta/')) return false;

    if (req.method === 'GET' && path === '/conta') {
      const html = await readFile(CONTA_URL);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Length': html.length,
      });
      res.end(html);
      return true;
    }

    // Balde próprio: usar o painel não gasta as consultas, e quem adivinha senhas não ganha o limite delas.
    const publica = ['/conta/criar', '/conta/entrar', '/conta/esqueci', '/conta/nova-senha'].includes(path);
    const ip = extrairIpCliente(req);
    const limite = checarLimite(publica ? `entrada:${ip}` : `painel:${ip}`, publica ? 10 : 120);
    if (!limite.permitido) throw recusa(429, `Muitas tentativas. Espere ${limite.resetSegundos}s.`);

    if (req.method === 'POST') exigirMesmaOrigem(req);
    const corpo = req.method === 'POST' ? Object(await lerJsonBody(req, 4 * 1024)) : {};
    const rota = `${req.method} ${path}`;
    if (rota === 'POST /conta/criar') return await criarConta(req, res, corpo, ip), true;
    if (rota === 'POST /conta/entrar') return await entrar(req, res, corpo), true;
    if (rota === 'POST /conta/esqueci') return esqueci(res, corpo), true;
    if (rota === 'POST /conta/nova-senha') return await novaSenha(req, res, corpo), true;

    const conta = lerSessao(db, req);
    if (!conta) throw recusa(401, 'Entre na sua conta.');
    if (rota === 'GET /conta/dados') return dados(res, conta), true;
    if (rota === 'GET /conta/uso') return uso(res, conta, url.searchParams), true;
    if (rota === 'POST /conta/chaves') return criarChave(res, conta, corpo), true;
    if (rota === 'POST /conta/sair') {
      db.prepare('DELETE FROM sessoes WHERE hash = ?').run(conta.sessao);
      enviarJson(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) });
      return true;
    }
    const revogar = req.method === 'POST' && /^\/conta\/chaves\/(\d+)\/revogar$/.exec(path);
    if (revogar) {
      const { changes } = db.prepare('UPDATE api_keys SET ativo = 0, revogado_em = ? WHERE id = ? AND conta_id = ? AND ativo = 1')
        .run(new Date().toISOString(), Number(revogar[1]), conta.id);
      if (!changes) throw recusa(404, 'Chave não encontrada ou já revogada.');
      enviarJson(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  return { tratarConta, retirarRecuperacoes };
}
