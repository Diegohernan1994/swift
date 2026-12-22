import { Miniflare, convertV4MiniflareOptions, Response } from 'miniflare';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';

const root = resolve('dist');
const mime = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.js': 'application/javascript',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};
const crmHeaders = Object.fromEntries((await readFile('public/_headers', 'utf8')).split(/\r?\n/)
  .filter(line => line.includes(':')).map(line => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]));

async function serve(request) {
  let path = new URL(request.url).pathname;
  if (path === '/crm') path += '/';
  if (path.endsWith('/')) path += 'index.html';
  const file = resolve(root, '.' + decodeURIComponent(path));
  const type = mime[extname(file)];
  if (!file.startsWith(root + sep) || !type) return new Response(null, { status: 404 });
  try {
    const content = await readFile(file);
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range') || '');
    if (range && type === 'video/mp4') {
      const start = Number(range[1]);
      const end = Math.min(content.length - 1, Number(range[2] || content.length - 1));
      return new Response(content.subarray(start, end + 1), {
        status: 206,
        headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${content.length}` },
      });
    }
    return new Response(content, { headers: { 'Content-Type': type, ...(path.startsWith('/crm/') ? crmHeaders : {}) } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

// An isolated Pages-like runtime. The test worker never receives production credentials.
export async function launchSite({ db = true, init = true, bindings = {}, outboundService } = {}) {
  const files = (await readdir('functions/api', { recursive: true })).filter(n => n.endsWith('.js'));
  const mf = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: '2025-12-01', host: '127.0.0.1', port: 0, cf: false,
    modules: ['tests/worker.mjs', ...files.map(file => 'functions/api/' + file)]
      .map(file => ({ type: 'ESModule', path: resolve(file) })),
    d1Databases: db ? ['DB'] : [],
    bindings: { ALLOW_SETUP: '1', ...bindings },
    serviceBindings: { STATIC: serve },
    outboundService: outboundService || (async () => new Response('Outbound services disabled', { status: 503 })),
  }));
  try {
    const origin = (await mf.ready).origin;
    const d1 = db ? await mf.getD1Database('DB') : null;
    if (d1 && init) {
      const sql = await readFile('crm-d1-schema.sql', 'utf8');
      await d1.batch(sql.split(';').filter(s => s.trim()).map(q => d1.prepare(q)));
    }
    return { origin, d1, stop: () => mf.dispose() };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
