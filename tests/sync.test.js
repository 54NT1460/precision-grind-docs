// Prueba de la lógica de sync v2 con un servidor simulado (misma regla que sync_backend.gs)
const assert = require('assert');
const { pgsCollect, pgsDiff, pgsApply } = require('../js/sync.js');

// ── servidor simulado ──
const server = { rows: {}, counters: null, clock: 1000 };
function cval(c) { return c ? (+c.year || 0) * 1000 + (+c.quarter || 0) * 100 + (+c.seq || 0) : -1; }
function serverSync(body) {
  const now = ++server.clock;
  (body.changes || []).forEach(c => {
    const key = c.kind + ':' + c.id;
    const cur = server.rows[key];
    if (!cur || cur.updatedAt < c.updatedAt) server.rows[key] = { kind: c.kind, id: String(c.id), updatedAt: c.updatedAt, serverTs: now, deleted: !!c.deleted, data: c.deleted ? null : JSON.parse(JSON.stringify(c.data)) };
  });
  if (body.counters && cval(body.counters) > cval(server.counters)) server.counters = body.counters;
  const records = Object.values(server.rows).filter(r => r.serverTs > body.since).map(r => JSON.parse(JSON.stringify(r)));
  return { ok: true, serverTs: now, records, counters: server.counters };
}

// ── equipo simulado ──
function device(name, state) {
  return { name, state, cfg: { since: 0, hashes: {} } };
}
let wall = 10000;
function sync(d) {
  const changes = pgsDiff(pgsCollect(d.state), d.cfg.hashes, ++wall);
  const res = serverSync({ since: d.cfg.since, counters: d.state.counters, changes: changes.map(({ _h, _key, ...c }) => c) });
  changes.forEach(c => { if (c.deleted) delete d.cfg.hashes[c._key]; else d.cfg.hashes[c._key] = c._h; });
  pgsApply(d.state, res.records, d.cfg.hashes);
  if (cval(res.counters) > cval(d.state.counters)) d.state.counters = res.counters;
  d.cfg.since = res.serverTs - 1;
  return changes.length;
}
const base = () => ({ clients: [], recentDocs: [], materials: [], laborRates: [], docDetails: {}, markup: 25, counters: { year: '26', quarter: 4, seq: 1 } });

// iPad con 3 documentos (hasta 26-403) y catálogo; computadora con otro cliente
const ipad = device('iPad', Object.assign(base(), {
  recentDocs: [1, 2, 3].map(n => ({ id: 100 + n, num: '26-40' + n, type: 'factura', client: 'Cliente ' + n, total: n * 100, date: '2026-11-0' + n })),
  docDetails: { 101: { items: [{ desc: 'Destape', price: 100 }], fields: {} }, 102: { items: [], fields: {} }, 103: { items: [], fields: {} } },
  materials: [{ id: 1, name: 'PVC 2"', finalPrice: 5 }, { id: 2, name: 'Codo 2"', finalPrice: 2 }],
  counters: { year: '26', quarter: 4, seq: 4 },
}));
const pc = device('PC', Object.assign(base(), { clients: [{ id: 9, name: 'Coop Cabo Rojo' }] }));

sync(ipad); sync(pc); sync(ipad);
assert.strictEqual(pc.state.recentDocs.length, 3, 'PC recibe los 3 documentos del iPad');
assert.deepStrictEqual(pc.state.docDetails[101].items[0].desc, 'Destape', 'PC recibe las LÍNEAS de la factura');
assert.strictEqual(pc.state.materials.length, 2, 'PC recibe el inventario');
assert.strictEqual(ipad.state.clients.length, 1, 'iPad recibe el cliente de la PC');
assert.strictEqual(pc.state.counters.seq, 4, 'contador avanza al 26-404 en la PC');

// Edición en la PC (orden de cambio) llega al iPad
pc.state.docDetails[101] = { items: [{ desc: 'Destape', price: 100 }, { desc: 'Cambio: trampa P', price: 40 }], fields: {} };
pc.state.recentDocs.find(d => d.id === 101).total = 140;
sync(pc); sync(ipad);
assert.strictEqual(ipad.state.docDetails[101].items.length, 2, 'iPad recibe la revisión');
assert.strictEqual(ipad.state.recentDocs.find(d => d.id === 101).total, 140);

// Borrar material en el iPad lo borra en la PC
ipad.state.materials = ipad.state.materials.filter(m => m.id !== 2);
sync(ipad); sync(pc);
assert.strictEqual(pc.state.materials.length, 1, 'borrado se propaga');

// Edición simultánea: gana la más reciente
ipad.state.clients[0] = { id: 9, name: 'Coop Cabo Rojo (iPad)' };
pc.state.clients[0] = { id: 9, name: 'Coop Cabo Rojo (PC, después)' };
sync(ipad); sync(pc); sync(ipad);
assert.strictEqual(ipad.state.clients[0].name, 'Coop Cabo Rojo (PC, después)', 'gana la última edición');
assert.strictEqual(pc.state.clients[0].name, 'Coop Cabo Rojo (PC, después)');

// El contador nunca retrocede
ipad.state.counters = { year: '26', quarter: 4, seq: 2 };
sync(ipad);
assert.strictEqual(ipad.state.counters.seq, 4, 'contador no retrocede');

// Sin cambios no se envía nada
assert.strictEqual(sync(pc), 0, 'sin cambios, nada que enviar');
console.log('✓ todas las pruebas de sync pasaron');
