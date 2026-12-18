import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { get } from 'node:http';

test('servidor local entrega a tela e não serve código de teste ou arquivos de configuração', async () => {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const primeira = Promise.race([
      once(child.stdout, 'data').then(([b]) => String(b)),
      once(child, 'exit').then(([code]) => { throw Error('Servidor encerrou: ' + code); }),
    ]);
    const info = await primeira;
    const url = info.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(url, info);
    const html = await fetch(url);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-security-policy'), /connect-src 'none'/);
    assert.match(await html.text(), /Start Tributos/);
    for (const arquivo of ['app.mjs', 'catalogo.mjs', 'style.css']) {
      assert.equal((await fetch(url + '/' + arquivo, { method: 'HEAD' })).status, 200);
    }
    for (const caminho of ['/test/servidor.test.mjs', '/.env', '/docs/escopo-mvp.md']) {
      assert.equal((await fetch(url + caminho)).status, 404);
    }
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    const errado = await new Promise((resolve, reject) => {
      get(url, { headers: { Host: 'outro.example' } }, res => { res.resume(); resolve(res.statusCode); })
        .on('error', reject);
    });
    assert.equal(errado, 403);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
});
