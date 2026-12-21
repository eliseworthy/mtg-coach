// A stand-in for Cloudflare's D1 binding on Node's built-in SQLite, so the
// D1 store can be tested offline with `npm test`. Supports what the store
// uses: prepare().bind().first()/all()/run() and batch() in a transaction.
// (The real thing runs in `npm run test:worker`.)
import fs from 'node:fs';
import path from 'node:path';

let DatabaseSync;
async function sqlite() {
  if (DatabaseSync) return DatabaseSync;
  // node:sqlite prints an "experimental" warning once; keep the test output clean.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...rest));
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } finally {
    process.emitWarning = emit;
  }
  return DatabaseSync;
}

const clean = (args) => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a));

// schema: a .sql file, or a folder of migrations to apply in order.
export async function makeD1(schema) {
  const Db = await sqlite();
  const db = new Db(':memory:');
  const files = !schema ? [] : fs.statSync(schema).isDirectory() ? fs.readdirSync(schema).filter((f) => f.endsWith('.sql')).sort().map((f) => path.join(schema, f)) : [schema];
  for (const f of files) db.exec(fs.readFileSync(f, 'utf8'));
  const statement = (sql, args = []) => ({
    bind: (...a) => statement(sql, clean(a)),
    async first() {
      return db.prepare(sql).get(...args) ?? null;
    },
    async all() {
      return { results: db.prepare(sql).all(...args), success: true, meta: {} };
    },
    async run() {
      const r = db.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    exec() {
      return /^\s*select/i.test(sql) ? db.prepare(sql).all(...args) : db.prepare(sql).run(...args);
    },
  });
  return {
    prepare: (sql) => statement(sql),
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => s.exec());
        db.exec('COMMIT');
        return out.map((r) => ({ success: true, results: Array.isArray(r) ? r : [], meta: { changes: Number(r?.changes || 0) } }));
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    raw: db,
  };
}

// R2 in memory.
export function makeR2() {
  const objects = new Map();
  return {
    async get(key) {
      const v = objects.get(key);
      return v ? { arrayBuffer: async () => v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) } : null;
    },
    async put(key, value) {
      objects.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
    },
    objects,
  };
}
