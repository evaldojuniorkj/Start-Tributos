// API HTTP pública e independente do Start Tributos (IBS/CBS + Imposto Seletivo — estilo IMendes).
// Leitura/consulta é pública (CORS + rate limit); rotas de revisão exigem Bearer START_TRIBUTOS_ADMIN_KEY
// sempre que a chave estiver definida ou quando o servidor escutar fora de 127.0.0.1.
//
// Uso:
//   HOST=127.0.0.1 PORT=4320 node src/api.mjs
//   HOST=0.0.0.0 PORT=4320 START_TRIBUTOS_ADMIN_KEY=... node src/api.mjs

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { abrirBanco } from './banco.mjs';
import { consultarTributacao, consultarLote, revisarEnquadramento, aprovarLote, analisarRotuloPorImagem } from './motor-ibs-cbs.mjs';
import { aplicarEstiloTexto, OPCOES_PADRAO } from './padronizador.mjs';

const PAINEL_URL = new URL('./painel.html', import.meta.url);

function tokenConfere(recebido, esperado) {
  if (!recebido || !esperado) return false;
  const a = Buffer.from(recebido, 'utf8');
  const b = Buffer.from(esperado, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// shortcut: rate limit em memória por IP (120 req/min), mover para Caddy/Redis quando escalar para várias instâncias.
function criarRateLimiter(maxPorMinuto = 120) {
  const janelas = new Map();
  return (ip) => {
    const agora = Date.now();
    const reg = janelas.get(ip);
    if (!reg || agora - reg.inicio > 60_000) {
      janelas.set(ip, { inicio: agora, n: 1 });
      return true;
    }
    reg.n++;
    return reg.n <= maxPorMinuto;
  };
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
  const permitirIp = criarRateLimiter(opcoes.maxReqPorMinuto ?? 120);

  const corsHeaders = {
    'Access-Control-Allow-Origin': corsOrigem,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
  const jsonHeaders = {
    ...corsHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  function enviarJson(res, status, corpo) {
    const buf = Buffer.from(JSON.stringify(corpo, null, 2), 'utf8');
    res.writeHead(status, { ...jsonHeaders, 'Content-Length': buf.length });
    res.end(buf);
  }

  function verificarAdmin(req, res) {
    if (!exigirAuthEscrita) return true;
    if (!adminKey) {
      enviarJson(res, 503, { erro: 'START_TRIBUTOS_ADMIN_KEY não configurada para rotas de revisão em modo público.' });
      return false;
    }
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!tokenConfere(token, adminKey)) {
      enviarJson(res, 401, { erro: 'Autorização de revisor fiscal obrigatória.' });
      return false;
    }
    return true;
  }

  return createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        return res.end();
      }

      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local').split(',')[0].trim();
      if (!permitirIp(ip)) {
        return enviarJson(res, 429, { erro: 'Limite de requisições por minuto excedido. Tente novamente em instantes.' });
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;

      if (req.method === 'GET' && (path === '/' || path === '/painel')) {
        const html = await readFile(PAINEL_URL);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': html.length,
        });
        return res.end(html);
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
          tabelasOficiais: metas,
          totalProdutos,
          filas,
          curadoriaPendente,
        });
      }

      if (req.method === 'GET' && path === '/v1/tabelas/classtrib') {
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
        return enviarJson(res, 200, { total: itens.length, itens });
      }

      if (req.method === 'GET' && path === '/v1/produtos') {
        const busca = (url.searchParams.get('busca') || '').trim();
        const status = (url.searchParams.get('status') || '').trim();
        const caixa = url.searchParams.get('caixa') || 'maiuscula';
        const lim = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
        const conds = [];
        const vals = [];
        if (busca) {
          conds.push('(p.gtin LIKE ? OR p.ncm LIKE ? OR p.nome_padronizado LIKE ?)');
          const like = `%${busca.toUpperCase()}%`;
          vals.push(like, like, like);
        }
        if (status) { conds.push('e.status = ?'); vals.push(status); }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const rows = db.prepare(`
          SELECT p.gtin, p.codigo_origem, p.nome_padronizado, p.categoria, p.embalagem, p.medida, p.ncm,
                 p.preco_sugerido_centavos, p.preco_observacoes, p.preco_uf,
                 e.cst_ibs_cbs, e.c_class_trib, e.sujeito_is_origem, e.status, e.motivo
            FROM produtos_catalogo p
            LEFT JOIN enquadramentos_ibs_cbs e ON e.produto_id = p.id
            ${where}
           ORDER BY p.nome_padronizado LIMIT ?
        `).all(...vals, lim);

        const estilo = { ...OPCOES_PADRAO, caixa };
        const itens = rows.map((r) => ({ ...r, nome: aplicarEstiloTexto(r.nome_padronizado, estilo), sujeito_is_origem: Boolean(r.sujeito_is_origem) }));
        return enviarJson(res, 200, { total: itens.length, itens });
      }

      if (req.method === 'GET' && path === '/v1/curadoria') {
        const itens = db.prepare('SELECT * FROM fila_curadoria_gtin ORDER BY consultas DESC, ultima_consulta_em DESC LIMIT 100').all();
        return enviarJson(res, 200, { total: itens.length, itens });
      }

      if (req.method === 'POST' && path === '/v1/consultar') {
        const body = await lerJsonBody(req);
        const resultado = consultarTributacao(db, body);
        const httpStatus = resultado.status === 'incompleto' ? 400 : resultado.status === 'nao_encontrado' ? 404 : 200;
        return enviarJson(res, httpStatus, resultado);
      }

      if (req.method === 'POST' && path === '/v1/consultar-lote') {
        const body = await lerJsonBody(req, 512 * 1024);
        try {
          return enviarJson(res, 200, consultarLote(db, body));
        } catch (err) {
          return enviarJson(res, 400, { erro: err.message });
        }
      }

      if (req.method === 'POST' && path === '/v1/produtos/aprovar-lote') {
        if (!verificarAdmin(req, res)) return;
        const body = await lerJsonBody(req, 256 * 1024);
        try {
          return enviarJson(res, 200, aprovarLote(db, body));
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
