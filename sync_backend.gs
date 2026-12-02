// ═══════════════════════════════════════════════════════════════
// PRECISION GRIND — Sync v2 (Apps Script, cuenta pgrindplumbing@gmail.com)
// Sincroniza registro por registro: clientes, documentos, DETALLE de
// documentos (líneas), materiales, tarifas de labor y markup.
//  - Gana la versión más reciente de cada registro (updatedAt).
//  - LockService: dos equipos escribiendo a la vez no se pisan.
//  - Nunca borra la hoja ni reescribe listas completas desde un equipo.
//  - El contador de documentos solo avanza.
//  - Requiere TOKEN (Script properties). Sin token no responde datos.
// Instalar: pegar en un proyecto de Apps Script, correr pgSetup() una vez,
// Deploy → Web app → Execute as: Me · Who has access: Anyone.
// ═══════════════════════════════════════════════════════════════

var PG_P = PropertiesService.getScriptProperties();
var PG_COLS = ['key', 'kind', 'id', 'updatedAt', 'serverTs', 'deleted', 'json'];

function pgSetup() {
  if (!PG_P.getProperty('DB_ID')) {
    var ss = SpreadsheetApp.create('Precision Grind DB (sync)');
    var sh = ss.getSheets()[0];
    sh.setName('Registros');
    sh.getRange(1, 1, 1, PG_COLS.length).setValues([PG_COLS]);
    sh.setFrozenRows(1);
    PG_P.setProperty('DB_ID', ss.getId());
  }
  if (!PG_P.getProperty('TOKEN')) PG_P.setProperty('TOKEN', Utilities.getUuid().replace(/-/g, ''));
  Logger.log('DB lista: ' + PG_P.getProperty('DB_ID'));
  Logger.log('TOKEN creado: verlo en Project Settings > Script properties');
}

function doGet(e) {
  return pgOut({ ok: true, app: 'pg-sync', v: 2 });
}

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    if (!body.token || body.token !== PG_P.getProperty('TOKEN')) return pgOut({ ok: false, error: 'token' });
    return pgOut(pgSync(body));
  } catch (err) {
    return pgOut({ ok: false, error: String(err && err.message || err) });
  }
}

function pgOut(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function pgSheet() {
  return SpreadsheetApp.openById(PG_P.getProperty('DB_ID')).getSheetByName('Registros');
}

function pgCounterVal(c) {
  if (!c) return -1;
  return (parseInt(c.year, 10) || 0) * 1000 + (parseInt(c.quarter, 10) || 0) * 100 + (parseInt(c.seq, 10) || 0);
}

function pgCounters(incoming) {
  var raw = PG_P.getProperty('COUNTERS');
  var cur = raw ? JSON.parse(raw) : null;
  if (incoming && pgCounterVal(incoming) > pgCounterVal(cur)) {
    cur = incoming;
    PG_P.setProperty('COUNTERS', JSON.stringify(cur));
  }
  return cur;
}

// body: {token, since, changes:[{kind,id,updatedAt,deleted,data}], counters}
function pgSync(body) {
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    var sh = pgSheet();
    var vals = sh.getDataRange().getValues();
    var idx = {};
    for (var i = 1; i < vals.length; i++) idx[String(vals[i][0])] = i;
    var now = Date.now();
    var changedRows = {};
    var appends = [];
    var accepted = 0;

    (body.changes || []).forEach(function (c) {
      if (!c || !c.kind || c.id === undefined || c.id === null) return;
      var key = c.kind + ':' + c.id;
      var upd = Number(c.updatedAt) || now;
      var json = c.deleted ? '' : JSON.stringify(c.data);
      if (json.length > 49000) return; // límite de celda de Sheets
      var row = [key, c.kind, String(c.id), upd, now, c.deleted ? 1 : 0, json];
      if (idx.hasOwnProperty(key)) {
        var r = idx[key];
        if (r >= vals.length) { // ya en appends de este mismo pedido
          var a = appends[r - vals.length];
          if (Number(a[3]) <= upd) appends[r - vals.length] = row;
        } else if (Number(vals[r][3]) < upd) {
          vals[r] = row; changedRows[r] = true;
        } else { return; }
      } else {
        idx[key] = vals.length + appends.length;
        appends.push(row);
      }
      accepted++;
    });

    Object.keys(changedRows).forEach(function (r) {
      sh.getRange(Number(r) + 1, 1, 1, PG_COLS.length).setValues([vals[r]]);
    });
    if (appends.length) sh.getRange(vals.length + 1, 1, appends.length, PG_COLS.length).setValues(appends);

    var since = Number(body.since) || 0;
    var out = [];
    vals.slice(1).concat(appends).forEach(function (r) {
      if (Number(r[4]) > since) {
        out.push({
          kind: r[1], id: String(r[2]), updatedAt: Number(r[3]),
          deleted: Number(r[5]) === 1, data: r[6] ? JSON.parse(r[6]) : null,
        });
      }
    });
    return { ok: true, serverTs: now, accepted: accepted, records: out, counters: pgCounters(body.counters) };
  } finally {
    lock.releaseLock();
  }
}

// Prueba sin token: simula dos equipos contra la base real y luego borra lo de prueba.
function pgSelfTest() {
  var A = pgSync({ since: 0, changes: [{ kind: 'test', id: 't1', updatedAt: 1000, data: { v: 'A' } }] });
  var B = pgSync({ since: 0, changes: [{ kind: 'test', id: 't1', updatedAt: 900, data: { v: 'B viejo' } }] });
  var C = pgSync({ since: 0, changes: [{ kind: 'test', id: 't1', updatedAt: 2000, data: { v: 'C nuevo' } }] });
  var last = C.records.filter(function (r) { return r.kind === 'test'; })[0];
  Logger.log('A aceptado=' + A.accepted + ' · B (viejo) aceptado=' + B.accepted + ' · C aceptado=' + C.accepted + ' · gana=' + JSON.stringify(last.data));
  var sh = pgSheet(), v = sh.getDataRange().getValues();
  for (var i = v.length - 1; i >= 1; i--) if (v[i][1] === 'test') sh.deleteRow(i + 1);
}
