'use strict';
// Хранилище «один JSON-файл на запись» в смонтированной папке Yandex Cloud Functions
// (COFFEE_STORAGE_DIR, по умолчанию /function/storage/coffee16). Ту же интерфейсную пару
// get/set/del/list реализует память для тестов.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const SAFE = /^[\w.-]{1,128}$/;
const check = (kind, id) => { if (!SAFE.test(kind) || !SAFE.test(String(id))) throw new Error('BAD_KEY'); };

function fileStore(dir) {
  const file = (kind, id) => { check(kind, id); return path.join(dir, kind, `${id}.json`); };
  return {
    async get(kind, id) {
      try { return JSON.parse(await fs.readFile(file(kind, id), 'utf8')); }
      catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async set(kind, id, value) {
      const f = file(kind, id);
      await fs.mkdir(path.dirname(f), { recursive: true });
      const tmp = `${f}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(value));
      await fs.rename(tmp, f);
    },
    async del(kind, id) { await fs.rm(file(kind, id), { force: true }); },
    async list(kind) {
      check(kind, 'x');
      try { return (await fs.readdir(path.join(dir, kind))).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)); }
      catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    }
  };
}

function memStore() {
  const m = new Map();
  const key = (kind, id) => { check(kind, id); return `${kind}/${id}`; };
  return {
    async get(kind, id) { const v = m.get(key(kind, id)); return v === undefined ? null : JSON.parse(v); },
    async set(kind, id, value) { m.set(key(kind, id), JSON.stringify(value)); },
    async del(kind, id) { m.delete(key(kind, id)); },
    async list(kind) { return [...m.keys()].filter((k) => k.startsWith(kind + '/')).map((k) => k.slice(kind.length + 1)); }
  };
}

module.exports = { fileStore, memStore };
