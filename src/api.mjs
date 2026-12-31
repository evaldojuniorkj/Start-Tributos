// API HTTP gratuita e blindada do Start Tributos (IBS/CBS + Imposto Seletivo — LC 214/2025).
//
// Faixas de acesso quando START_TRIBUTOS_ADMIN_KEY está definida (ou HOST != 127.0.0.1):
//   - Público (sem chave): /health, /docs, /openapi.json, /painel, POST /v1/consultar e GET /v1/tabelas/classtrib (30 req/min por IP + cache LRU)
//   - Chave gratuita de sistema (`X-API-Key: st_live_...` ou `Bearer st_live_...`): POST /v1/consultar-lote (até 200 itens) + limite maior (180+ req/min)
//   - Conta do cliente (/conta): entra com e-mail e senha, e cria as próprias chaves (src/conta.mjs)
//   - Admin (`Bearer START_TRIBUTOS_ADMIN_KEY`): /v1/produtos, /v1/curadoria, /v1/chaves, /v1/contas, revisão, aprovação e /analisar-rotulo
//
// Uso:
//   HOST=127.0.0.1 PORT=4320 node src/api.mjs
//   HOST=127.0.0.1 PORT=4320 START_TRIBUTOS_ADMIN_KEY=... node src/api.mjs

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { abrirBanco } from './banco.mjs';
import { consultarTributacao, consultarLote, revisarEnquadramento, aprovarLote, analisarRotuloPorImagem } from './motor-ibs-cbs.mjs';
import { aplicarEstiloTexto, OPCOES_PADRAO } from './padronizador.mjs';
import { gerarOpenApi } from './openapi.mjs';
import { criarRotasDaConta, diaDeBrasilia } from './conta.mjs';
import { bloquearConta, listarContas, mudarLimite } from './contas.mjs';

const PAINEL_URL = new URL('./painel.html', import.meta.url);
const DOCS_URL = new URL('./docs.html', import.meta.url);
const MAX_ITENS_LOTE = 200;

function sha256Hex(texto) {
  return createHash('sha256').update(texto, 'utf8').digest('hex');
}

function tokenConfere(recebido, esperado) {
  if (!recebido || !esperado) return false;
  const a = Buffer.from(recebido, 'utf8');
  const b = Buffer.from(esperado, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function ehLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// Só confia em X-Real-Ip / X-Forwarded-For quando a conexão veio do proxy reverso local (Caddy).
function extrairIpCliente(req) {
  const remoto = req.socket?.remoteAddress || '127.0.0.1';
  if (ehLoopback(remoto)) {
    const realIp = String(req.headers['x-real-ip'] || '').trim();
    if (realIp) return realIp;
    const xff = String(req.headers['x-forwarded-for'] || '').trim();
    if (xff) {
      const partes = xff.split(',').map((s) => s.trim()).filter(Boolean);
      if (partes.length) return partes[partes.length - 1];
    }
  }
  return remoto;
}

function extrairCredencial(req) {
  const xKey = String(req.headers['x-api-key'] || '').trim();
  if (xKey) return xKey;
  const auth = String(req.headers.authorization || '').trim();
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}

// Rate limiter em memória com limite máximo de chaves (anti-OOM contra ataque de IPs rotativos).
// shortcut: estado em memória por processo; mover para Redis se escalar para múltiplas instâncias.
function criarRateLimiter(maxChavesMemoria = 10_000, janelaMs = 60_000) {
  const janelas = new Map();
  let ultimaLimpeza = Date.now();

  function limparExpirados(agora) {
    for (const [k, v] of janelas) {
      if (agora - v.inicio >= janelaMs) janelas.delete(k);
    }
    while (janelas.size > maxChavesMemoria) {
      const primeira = janelas.keys().next().value;
      if (primeira === undefined) break;
      janelas.delete(primeira);
    }
    ultimaLimpeza = agora;
  }

  return (chave, limite) => {
    const agora = Date.now();
    if (agora - ultimaLimpeza > 30_000 || janelas.size >= maxChavesMemoria) {
      limparExpirados(agora);
    }
    const reg = janelas.get(chave);
    if (!reg || agora - reg.inicio >= janelaMs) {
      janelas.set(chave, { inicio: agora, n: 1 });
      return { permitido: true, limite, restante: Math.max(0, limite - 1), resetSegundos: janelaMs / 1000 };
    }
    reg.n++;
    const resetSegundos = Math.max(1, Math.ceil((janelaMs - (agora - reg.inicio)) / 1000));
    return {
      permitido: reg.n <= limite,
      limite,
      restante: Math.max(0, limite - reg.n),
      resetSegundos,
    };
  };
}

// Cache LRU simples para consultas repetidas (reduz carga no SQLite sob picos).
function criarCacheConsulta(maxItens = 1000, ttlMs = 60_000) {
  const mapa = new Map();
  return {
    get(chave) {
      const item = mapa.get(chave);
      if (!item) return null;
      if (Date.now() > item.expiraEm) {
        mapa.delete(chave);
        return null;
      }
      mapa.delete(chave);
      mapa.set(chave, item);
      return item.valor;
    },
    set(chave, valor) {
      if (mapa.has(chave)) mapa.delete(chave);
      mapa.set(chave, { valor, expiraEm: Date.now() + ttlMs });
      while (mapa.size > maxItens) {
        const maisAntiga = mapa.keys().next().value;
        if (maisAntiga === undefined) break;
        mapa.delete(maisAntiga);
      }
    },
    limpar() {
      mapa.clear();
    },
  };
}

export function criarChaveApi(db, { nome, limitePorMinuto = 180, contaId = null, venceEm = null }) {
  const nomeLimpo = String(nome || '').trim().slice(0, 80);
  if (!nomeLimpo) throw new Error('Informe um nome para a chave (ex.: Start-Loja).');
  const limite = Math.min(2000, Math.max(30, Number(limitePorMinuto) || 180));
  const segredo = `st_live_${randomBytes(16).toString('hex')}`;
  const prefixo = segredo.slice(0, 14);
  const hash = sha256Hex(segredo);
  const agora = new Date().toISOString();
  const info = db.prepare(`
    INSERT INTO api_keys (nome, prefixo, hash_sha256, limite_por_minuto, ativo, total_consultas, criado_em, conta_id, vence_em)
    VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)
  `).run(nomeLimpo, prefixo, hash, limite, agora, contaId, venceEm);
  return {
    id: Number(info.lastInsertRowid),
    nome: nomeLimpo,
    prefixo,
    limitePorMinuto: limite,
    chave: segredo, // exibida apenas uma vez na criação
    criadoEm: agora,
  };
}

function validarChaveCliente(db, token) {
  if (!token || !token.startsWith('st_live_')) return null;
  // O limite é o da conta, somando as chaves dela: por chave, bastaria criar várias para furá-lo.
  const row = db.prepare(`
    SELECT k.id, coalesce(c.limite_por_minuto, k.limite_por_minuto) AS limite_por_minuto,
           CASE WHEN c.id IS NULL THEN 'key:' || k.id ELSE 'conta:' || c.id END AS balde
      FROM api_keys k LEFT JOIN contas c ON c.id = k.conta_id
     WHERE k.hash_sha256 = ? AND k.ativo = 1 AND c.bloqueada_em IS NULL AND (k.vence_em IS NULL OR k.vence_em > ?)
  `).get(sha256Hex(token), new Date().toISOString());
  return row ?? null;
}

function contarUso(db, chaveId) {
  const agora = new Date();
  db.prepare('UPDATE api_keys SET total_consultas = total_consultas + 1, ultimo_uso_em = ? WHERE id = ?').run(agora.toISOString(), chaveId);
  db.prepare('INSERT INTO uso_por_dia (chave_id, dia, consultas) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET consultas = consultas + 1').run(chaveId, diaDeBrasilia(agora));
}

async function lerJsonBody(req, limiteBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limiteBytes) throw Object.assign(new Error('Corpo excede o limite permitido.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('JSON inválido.'), { statusCode: 400 });
  }
}

export function criarServidorApi(db, opcoes = {}) {
  const adminKey = opcoes.adminKey ?? process.env.START_TRIBUTOS_ADMIN_KEY ?? '';
  const hostBind = opcoes.host ?? process.env.HOST ?? '127.0.0.1';
  const corsOrigem = opcoes.corsOrigem ?? process.env.CORS_ORIGEM ?? '*';
  const exigirAuthEscrita = Boolean(adminKey) || (hostBind !== '127.0.0.1' && hostBind !== 'localhost');
  const limiteAnonimo = opcoes.maxReqAnonimoPorMinuto ?? Number(process.env.RATE_LIMIT_ANONIMO ?? 30);
  const checarLimite = criarRateLimiter();
  const cacheConsulta = criarCacheConsulta(1000, 60_000);

  const corsHeaders = {
    'Access-Control-Allow-Origin': corsOrigem,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
  };
  const jsonHeaders = {
    ...corsHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  function enviarJson(res, status, corpo, extras = {}) {
    const buf = Buffer.from(JSON.stringify(corpo, null, 2), 'utf8');
    res.writeHead(status, { ...jsonHeaders, ...extras, 'Content-Length': buf.length });
    res.end(buf);
  }

  function ehAdmin(req) {
    if (!exigirAuthEscrita) return true;
    if (!adminKey) return false;
    return tokenConfere(extrairCredencial(req), adminKey);
  }

  function verificarAdmin(req, res) {
    if (!exigirAuthEscrita) return true;
    if (!adminKey) {
      enviarJson(res, 503, { erro: 'START_TRIBUTOS_ADMIN_KEY não configurada para rotas administrativas.' });
      return false;
    }
    if (!ehAdmin(req)) {
      enviarJson(res, 401, { erro: 'Autorização de revisor fiscal obrigatória.' });
      return false;
    }
    return true;
  }

  function aplicarRateLimit(req, res, { exigirChave = false } = {}) {
    const credencial = extrairCredencial(req);
    const isAdmin = Boolean(adminKey) && tokenConfere(credencial, adminKey);
    if (isAdmin) {
      return { ok: true, headers: { 'X-RateLimit-Limit': 'unlimited', 'X-RateLimit-Remaining': 'unlimited' }, identidade: 'admin' };
    }

    const chaveCliente = validarChaveCliente(db, credencial);
    if (exigirChave && exigirAuthEscrita && !chaveCliente) {
      enviarJson(res, 401, {
        erro: 'Chave de API gratuita obrigatória para consulta em lote. Envie X-API-Key: st_live_... (veja /docs).',
      });
      return { ok: false };
    }

    const ip = extrairIpCliente(req);
    const bucket = chaveCliente ? chaveCliente.balde : `ip:${ip}`;
    const limite = chaveCliente ? chaveCliente.limite_por_minuto : limiteAnonimo;
    const rl = checarLimite(bucket, limite);
    const headers = {
      'X-RateLimit-Limit': String(rl.limite),
      'X-RateLimit-Remaining': String(rl.restante),
    };
    if (!rl.permitido) {
      enviarJson(
        res,
        429,
        {
          erro: chaveCliente
            ? `Limite gratuito (${rl.limite} req/min) excedido. Aguarde ${rl.resetSegundos}s.`
            : `Limite gratuito sem chave (${rl.limite} req/min por IP) excedido. Aguarde ${rl.resetSegundos}s ou use uma chave gratuita (veja /docs).`,
        },
        { ...headers, 'Retry-After': String(rl.resetSegundos) },
      );
      return { ok: false };
    }
    if (chaveCliente) contarUso(db, chaveCliente.id);
    return { ok: true, headers, identidade: bucket };
  }

  const { tratarConta, retirarRecuperacoes } = criarRotasDaConta({
    db, enviarJson, lerJsonBody, checarLimite, extrairIpCliente, criarChaveApi,
    checarPorHora: criarRateLimiter(10_000, 3_600_000),
  });

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        return res.end();
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;

      if (await tratarConta(req, res, url)) return;

      if (req.method === 'GET' && (path === '/' || path === '/docs')) {
        const html = await readFile(DOCS_URL);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': html.length,
        });
        return res.end(html);
      }

      if (req.method === 'GET' && path === '/painel') {
        const html = await readFile(PAINEL_URL);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': html.length,
        });
        return res.end(html);
      }

      if (req.method === 'GET' && path === '/openapi.json') {
        const proto = String(req.headers['x-forwarded-proto'] || 'https');
        const hostHeader = String(req.headers.host || 'tributos.startxsistemas.com.br');
        return enviarJson(res, 200, gerarOpenApi(`${proto}://${hostHeader}`), { 'Cache-Control': 'public, max-age=300' });
      }

      if (req.method === 'GET' && path === '/health') {
        const metas = db.prepare('SELECT chave, data_referencia, total_registros FROM tabelas_oficiais_meta ORDER BY chave').all();
        const totalProdutos = db.prepare('SELECT count(*) AS n FROM produtos_catalogo').get().n;
        const filas = db.prepare('SELECT status, count(*) AS n FROM enquadramentos_ibs_cbs GROUP BY status').all();
        const curadoriaPendente = db.prepare('SELECT count(*) AS n FROM fila_curadoria_gtin').get().n;
        return enviarJson(res, 200, {
          ok: true,
          servico: 'start-tributos-api',
          publica: true,
          escritaProtegida: exigirAuthEscrita,
          docs: '/docs',
          openapi: '/openapi.json',
          limites: {
            anonimoReqPorMinuto: limiteAnonimo,
            loteMaxItens: MAX_ITENS_LOTE,
            loteExigeChaveGratuita: exigirAuthEscrita,
          },
          tabelasOficiais: metas,
          totalProdutos,
          filas,
          curadoriaPendente,
        });
      }

      if (req.method === 'GET' && path === '/v1/tabelas/classtrib') {
        const rl = aplicarRateLimit(req, res);
        if (!rl.ok) return;
        const cst = url.searchParams.get('cst');
        const q = url.searchParams.get('q');
        const lim = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
        const conds = [];
        const vals = [];
        if (cst) { conds.push('cst = ?'); vals.push(cst); }
        if (q) { conds.push('(codigo LIKE ? OR descricao LIKE ?)'); vals.push(`%${q}%`, `%${q}%`); }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const itens = db.prepare(`
          SELECT codigo, cst, descricao_cst, descricao, tratamento,
                 reducao_ibs_uf, reducao_ibs_mun, reducao_cbs, tipo_aliquota
            FROM classtrib_ibs_cbs ${where} ORDER BY codigo LIMIT ?
        `).all(...vals, lim);
        return enviarJson(res, 200, { total: itens.length, itens }, { ...rl.headers, 'Cache-Control': 'public, max-age=300' });
      }

      if (req.method === 'POST' && path === '/v1/consultar') {
        const rl = aplicarRateLimit(req, res);
        if (!rl.ok) return;
        const body = await lerJsonBody(req, 32 * 1024);
        const chaveCache = JSON.stringify([body.gtin || '', body.ncm || '', body.regime || 'simples_nacional', body.uf || 'RR', body.data || '', body.caixa || 'maiuscula']);
        const emCache = cacheConsulta.get(chaveCache);
        if (emCache) {
          return enviarJson(res, emCache.httpStatus, emCache.resultado, {
            ...rl.headers,
            'X-Cache': 'HIT',
            'Cache-Control': 'public, max-age=60',
          });
        }
        const resultado = consultarTributacao(db, body);
        const httpStatus = resultado.status === 'incompleto' ? 400 : resultado.status === 'nao_encontrado' ? 404 : 200;
        if (httpStatus === 200) cacheConsulta.set(chaveCache, { httpStatus, resultado });
        return enviarJson(res, httpStatus, resultado, {
          ...rl.headers,
          'X-Cache': 'MISS',
          'Cache-Control': httpStatus === 200 ? 'public, max-age=60' : 'no-store',
        });
      }

      if (req.method === 'POST' && path === '/v1/consultar-lote') {
        const rl = aplicarRateLimit(req, res, { exigirChave: true });
        if (!rl.ok) return;
        const body = await lerJsonBody(req, 256 * 1024);
        if (Array.isArray(body.itens) && body.itens.length > MAX_ITENS_LOTE) {
          return enviarJson(res, 400, { erro: `Máximo de ${MAX_ITENS_LOTE} itens por chamada em /v1/consultar-lote.` }, rl.headers);
        }
        try {
          return enviarJson(res, 200, consultarLote(db, body), rl.headers);
        } catch (err) {
          return enviarJson(res, 400, { erro: err.message }, rl.headers);
        }
      }

      // --- Rotas administrativas (exigem Bearer START_TRIBUTOS_ADMIN_KEY em produção) ---

      if (req.method === 'GET' && path === '/v1/produtos') {
        if (!verificarAdmin(req, res)) return;
        const busca = (url.searchParams.get('busca') || '').trim();
        const status = (url.searchParams.get('status') || '').trim();
        const caixa = url.searchParams.get('caixa') || 'maiuscula';
        const lim = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
        const pagina = Math.max(1, Math.trunc(Number(url.searchParams.get('pagina'))) || 1);
        const conds = [];
        const vals = [];
        if (busca) {
          conds.push('(p.gtin LIKE ? OR coalesce(e.ncm, p.ncm) LIKE ? OR p.nome_padronizado LIKE ?)');
          // O nome é guardado sem acento, e o NCM sem ponto.
          const nome = `%${busca.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase()}%`;
          const numero = `%${/^[\d.\s-]+$/.test(busca) ? busca.replace(/\D/g, '') : busca}%`;
          vals.push(numero, numero, nome);
        }
        if (status) { conds.push('e.status = ?'); vals.push(status); }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        // Só a regra mais nova de cada produto: a revisão entra ao lado da triagem, e sem isto o aprovado seguiria na fila.
        const de = `
            FROM produtos_catalogo p
            LEFT JOIN enquadramentos_ibs_cbs e
              ON e.id = (SELECT u.id FROM enquadramentos_ibs_cbs u WHERE u.produto_id = p.id ORDER BY u.inicio_vigencia DESC LIMIT 1)
            LEFT JOIN ncm_oficial n ON n.codigo = coalesce(e.ncm, p.ncm)
            ${where}`;
        const total = db.prepare(`SELECT count(*) AS n ${de}`).get(...vals).n;
        const rows = db.prepare(`
          SELECT p.gtin, p.codigo_origem, p.nome_padronizado, p.categoria, p.embalagem, p.medida,
                 coalesce(e.ncm, p.ncm) AS ncm, n.descricao AS ncm_descricao,
                 p.preco_sugerido_centavos, p.preco_observacoes, p.preco_uf,
                 e.cst_ibs_cbs, e.c_class_trib, e.sujeito_is_origem, e.status, e.motivo
            ${de}
           ORDER BY p.nome_padronizado, p.id LIMIT ? OFFSET ?
        `).all(...vals, lim, (pagina - 1) * lim);

        const estilo = { ...OPCOES_PADRAO, caixa };
        const itens = rows.map((r) => ({ ...r, nome: aplicarEstiloTexto(r.nome_padronizado, estilo), sujeito_is_origem: Boolean(r.sujeito_is_origem) }));
        return enviarJson(res, 200, { total, pagina, paginas: Math.max(1, Math.ceil(total / lim)), itens });
      }

      if (req.method === 'GET' && path === '/v1/curadoria') {
        if (!verificarAdmin(req, res)) return;
        const itens = db.prepare('SELECT * FROM fila_curadoria_gtin ORDER BY consultas DESC, ultima_consulta_em DESC LIMIT 100').all();
        return enviarJson(res, 200, { total: itens.length, itens });
      }

      if (req.method === 'GET' && path === '/v1/chaves') {
        if (!verificarAdmin(req, res)) return;
        const itens = db.prepare(`
          SELECT id, nome, prefixo, limite_por_minuto, ativo, total_consultas, ultimo_uso_em, criado_em, revogado_em
            FROM api_keys ORDER BY id DESC LIMIT 100
        `).all().map((k) => ({ ...k, ativo: Boolean(k.ativo) }));
        return enviarJson(res, 200, { total: itens.length, itens });
      }

      if (req.method === 'POST' && path === '/v1/chaves') {
        if (!verificarAdmin(req, res)) return;
        const { nome, limitePorMinuto } = await lerJsonBody(req, 16 * 1024);
        try {
          return enviarJson(res, 201, criarChaveApi(db, { nome, limitePorMinuto }));
        } catch (err) {
          return enviarJson(res, 400, { erro: err.message });
        }
      }

      if (req.method === 'POST' && path === '/v1/recuperacoes/retirar') {
        if (!verificarAdmin(req, res)) return;
        return enviarJson(res, 200, { itens: retirarRecuperacoes() });
      }

      if (req.method === 'GET' && path === '/v1/contas') {
        if (!verificarAdmin(req, res)) return;
        return enviarJson(res, 200, listarContas(db, {
          busca: url.searchParams.get('busca') ?? '',
          situacao: url.searchParams.get('situacao') ?? '',
          pagina: Math.max(1, Math.trunc(Number(url.searchParams.get('pagina'))) || 1),
        }));
      }

      const matchLimite = req.method === 'POST' && path.match(/^\/v1\/(contas|chaves)\/(\d+)\/limite$/);
      if (matchLimite) {
        if (!verificarAdmin(req, res)) return;
        const { limitePorMinuto } = Object(await lerJsonBody(req, 4 * 1024));
        return enviarJson(res, 200, mudarLimite(db, matchLimite[1], Number(matchLimite[2]), limitePorMinuto));
      }

      const matchBloqueio = req.method === 'POST' && path.match(/^\/v1\/contas\/(\d+)\/(bloquear|desbloquear)$/);
      if (matchBloqueio) {
        if (!verificarAdmin(req, res)) return;
        return enviarJson(res, 200, bloquearConta(db, Number(matchBloqueio[1]), matchBloqueio[2] === 'bloquear'));
      }

      const matchRevogar = req.method === 'POST' && path.match(/^\/v1\/chaves\/(\d+)\/revogar$/);
      if (matchRevogar) {
        if (!verificarAdmin(req, res)) return;
        const id = Number(matchRevogar[1]);
        const r = db.prepare('UPDATE api_keys SET ativo = 0, revogado_em = ? WHERE id = ? AND ativo = 1').run(new Date().toISOString(), id);
        if (r.changes === 0) return enviarJson(res, 404, { erro: 'Chave não encontrada ou já revogada.' });
        return enviarJson(res, 200, { ok: true, id, revogada: true });
      }

      if (req.method === 'POST' && path === '/v1/produtos/aprovar-lote') {
        if (!verificarAdmin(req, res)) return;
        const body = await lerJsonBody(req, 256 * 1024);
        try {
          const resAprov = aprovarLote(db, body);
          cacheConsulta.limpar();
          return enviarJson(res, 200, resAprov);
        } catch (err) {
          return enviarJson(res, 400, { erro: err.message });
        }
      }

      const matchRevisar = req.method === 'POST' && path.match(/^\/v1\/produtos\/([^/]+)\/revisar$/);
      if (matchRevisar) {
        if (!verificarAdmin(req, res)) return;
        const body = await lerJsonBody(req);
        try {
          const atualizado = revisarEnquadramento(db, decodeURIComponent(matchRevisar[1]), body);
          cacheConsulta.limpar();
          return enviarJson(res, 200, atualizado);
        } catch (err) {
          return enviarJson(res, 400, { erro: err.message });
        }
      }

      const matchRotulo = req.method === 'POST' && path.match(/^\/v1\/produtos\/([^/]+)\/analisar-rotulo$/);
      if (matchRotulo) {
        if (!verificarAdmin(req, res)) return;
        const body = await lerJsonBody(req, 22 * 1024 * 1024);
        try {
          const resultado = await analisarRotuloPorImagem(
            db,
            decodeURIComponent(matchRotulo[1]),
            body,
            { apiKey: opcoes.typesafeApiKey ?? process.env.TYPESAFE_API_KEY, chamarApi: opcoes.chamarJev },
          );
          cacheConsulta.limpar();
          return enviarJson(res, 200, resultado);
        } catch (err) {
          return enviarJson(res, err.statusCode || 400, { erro: err.message });
        }
      }

      return enviarJson(res, 404, { erro: 'Rota não encontrada.' });
    } catch (err) {
      return enviarJson(res, err.statusCode || 500, { erro: err.message || 'Erro interno.' });
    }
  });

  // Proteção básica contra Slowloris / conexões presas
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 4320);
  const host = process.env.HOST ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT inválida.');
  const db = abrirBanco();
  const server = criarServidorApi(db, { host });
  server.listen(port, host, () => {
    console.log(`Start Tributos API pública (IBS/CBS + IS): http://${host}:${server.address().port}`);
  });
}
