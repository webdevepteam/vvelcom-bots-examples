'use strict';
// Локальная отладка без Яндекса: раздаёт web-app и вызывает тот же handler, что и облачная функция.
//   DEV_AUTH=1 OWNER_ID=1 node dev/dev-server.js   →   http://localhost:8091/?dev=3
// DEV_AUTH отключает проверку подписи initData: никогда не включайте его на сервере.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

process.env.COFFEE_STORAGE_DIR = process.env.COFFEE_STORAGE_DIR || path.join(__dirname, '..', 'data');
const { handler } = require('../cloud-function/index');
const PORT = Number(process.env.PORT || 8091);
const ROOT = path.join(__dirname, '..', 'web-app');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' || req.method === 'OPTIONS') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const out = await handler({ httpMethod: req.method, headers: req.headers, queryStringParameters: Object.fromEntries(url.searchParams), body: Buffer.concat(chunks).toString() });
    res.writeHead(out.statusCode, out.headers);
    return res.end(out.body);
  }
  if (url.pathname === '/config.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"backendUrl":"/"}'); }
  const rel = url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname;
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`coffee16 dev: http://localhost:${PORT}/?dev=3  (данные: ${process.env.COFFEE_STORAGE_DIR})`));
