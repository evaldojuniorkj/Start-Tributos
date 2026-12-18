import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const port = Number(process.env.PORT ?? 4310);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT inválida.');
const permitidos = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/catalogo.mjs', ['catalogo.mjs', 'text/javascript; charset=utf-8']],
]);
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const server = createServer(async (req, res) => {
  const porta = server.address().port;
  const host = req.headers.host;
  if (host !== '127.0.0.1:' + porta && host !== 'localhost:' + porta) {
    res.writeHead(403, headers).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...headers, Allow: 'GET, HEAD' }).end();
    return;
  }
  const item = permitidos.get((req.url ?? '').split('?', 1)[0]);
  if (!item) { res.writeHead(404, headers).end(); return; }
  try {
    const data = await readFile(new URL(item[0], import.meta.url));
    res.writeHead(200, { ...headers, 'Content-Type': item[1], 'Content-Length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(500, headers).end();
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log('Start Tributos: http://127.0.0.1:' + server.address().port);
});
