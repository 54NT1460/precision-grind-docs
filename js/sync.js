// ═══════════════════════════════════════════════════════════
// PRECISION GRIND — Sincronización completa v2 (todos los equipos)
// Sincroniza registro por registro con sync_backend.gs:
//   clientes · documentos · detalle de documentos (líneas) ·
//   materiales · tarifas de labor · markup · contador (solo avanza)
// Detecta cambios comparando cada registro con la última versión
// sincronizada (huella), así no hay que tocar cada función de app.js.
// Cuando está activa, la sincronización vieja (gasUrl) se apaga.
// ═══════════════════════════════════════════════════════════

const PGS_KINDS = {
  client:    { key: 'clients',    list: true },
  doc:       { key: 'recentDocs', list: true },
  material:  { key: 'materials',  list: true },
  labor:     { key: 'laborRates', list: true },
  docDetail: { key: 'docDetails', list: false },
};

function pgsHash(obj) {
  const s = JSON.stringify(obj);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return s.length + ':' + h;
}

// Todos los registros locales como mapa "tipo:id" → {kind,id,data}
function pgsCollect(state) {
  const out = {};
  Object.keys(PGS_KINDS).forEach(kind => {
    const k = PGS_KINDS[kind];
    if (k.list) {
      (state[k.key] || []).forEach(rec => {
        if (rec && rec.id !== undefined && rec.id !== null) out[kind + ':' + rec.id] = { kind, id: String(rec.id), data: rec };
      });
    } else {
      Object.keys(state[k.key] || {}).forEach(id => {
        out[kind + ':' + id] = { kind, id: String(id), data: state[k.key][id] };
      });
    }
  });
  out['setting:markup'] = { kind: 'setting', id: 'markup', data: { value: state.markup } };
  return out;
}

// Cambios locales desde la última sincronización
function pgsDiff(cur, hashes, now) {
  const changes = [];
  Object.keys(cur).forEach(key => {
    const h = pgsHash(cur[key].data);
    if (hashes[key] !== h) changes.push({ kind: cur[key].kind, id: cur[key].id, updatedAt: now, data: cur[key].data, _h: h, _key: key });
  });
  Object.keys(hashes).forEach(key => {
    if (!cur[key]) {
      const i = key.indexOf(':');
      changes.push({ kind: key.slice(0, i), id: key.slice(i + 1), updatedAt: now, deleted: true, _key: key });
    }
  });
  return changes;
}

// Aplica registros del servidor al estado. Devuelve las llaves de STATE tocadas.
function pgsApply(state, records, hashes) {
  const touched = new Set();
  (records || []).forEach(r => {
    const key = r.kind + ':' + r.id;
    if (r.kind === 'setting') {
      if (r.id === 'markup' && r.data && !r.deleted) {
        const v = parseFloat(r.data.value);
        if (!isNaN(v) && v !== state.markup) { state.markup = v; touched.add('markup'); }
        hashes[key] = pgsHash({ value: state.markup });
      }
      return;
    }
    const k = PGS_KINDS[r.kind];
    if (!k) return;
    if (k.list) {
      const arr = state[k.key] || (state[k.key] = []);
      const i = arr.findIndex(x => String(x.id) === String(r.id));
      if (r.deleted) {
        if (i >= 0) { arr.splice(i, 1); touched.add(k.key); }
        delete hashes[key];
      } else {
        if (i >= 0) { if (pgsHash(arr[i]) !== pgsHash(r.data)) { arr[i] = r.data; touched.add(k.key); } }
        else { arr.push(r.data); touched.add(k.key); }
        hashes[key] = pgsHash(r.data);
      }
    } else {
      const obj = state[k.key] || (state[k.key] = {});
      if (r.deleted) {
        if (obj[r.id]) { delete obj[r.id]; touched.add(k.key); }
        delete hashes[key];
      } else {
        if (!obj[r.id] || pgsHash(obj[r.id]) !== pgsHash(r.data)) { obj[r.id] = r.data; touched.add(k.key); }
        hashes[key] = pgsHash(r.data);
      }
    }
  });
  if (touched.has('recentDocs')) state.recentDocs.sort((a, b) => new Date(a.date) - new Date(b.date));
  return touched;
}

if (typeof module !== 'undefined') module.exports = { pgsHash, pgsCollect, pgsDiff, pgsApply };

// ─────────────────────────── navegador ───────────────────────────
if (typeof window !== 'undefined') (function () {
  const LS = 'pg_sync2';
  let cfg = { url: '', token: '', since: 0, hashes: {}, last: null };
  try { cfg = Object.assign(cfg, JSON.parse(localStorage.getItem(LS) || '{}')); } catch (e) {}
  const saveCfg = () => localStorage.setItem(LS, JSON.stringify(cfg));
  const active = () => !!(cfg.url && cfg.token);
  let busy = false, applying = false, timer = null, debounce = null;

  // Con sync v2 activa, la sync vieja queda apagada
  const _origGas = gasRequest;
  gasRequest = async function (action, data) {
    if (active()) return null;
    return _origGas(action, data);
  };
  const _origCheck = checkSync;
  checkSync = async function () { if (active()) return pgSyncNow(true); return _origCheck(); };

  // Cada guardado local programa una sincronización (2 s)
  const _origSaveLocal = saveLocal;
  saveLocal = function (key) {
    _origSaveLocal(key);
    if (active() && !applying) { clearTimeout(debounce); debounce = setTimeout(() => pgSyncNow(true), 2000); }
  };

  function setStatus(ok, text) {
    const dot = document.getElementById('syncDot');
    const label = document.getElementById('syncLabel');
    if (dot) dot.classList.toggle('connected', !!ok);
    if (label) label.textContent = text;
    const st = document.getElementById('pgs-status');
    if (st) st.textContent = text;
  }

  async function pgSyncNow(silent) {
    if (!active() || busy) return;
    busy = true;
    try {
      const cur = pgsCollect(STATE);
      const changes = pgsDiff(cur, cfg.hashes, Date.now());
      const payload = {
        token: cfg.token, since: cfg.since, counters: STATE.counters,
        changes: changes.map(({ _h, _key, ...c }) => c),
      };
      const resp = await fetch(cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(payload) });
      const res = await resp.json();
      if (!res.ok) throw new Error(res.error === 'token' ? 'Token incorrecto' : (res.error || 'error'));

      // Lo que se subió queda marcado como sincronizado
      changes.forEach(c => { if (c.deleted) delete cfg.hashes[c._key]; else cfg.hashes[c._key] = c._h; });

      applying = true;
      const touched = pgsApply(STATE, res.records, cfg.hashes);
      if (res.counters && counterValue(res.counters) > counterValue(STATE.counters)) {
        STATE.counters = res.counters; touched.add('counters');
      }
      touched.forEach(k => saveLocal(k));
      applying = false;
      cfg.since = res.serverTs - 1;
      cfg.last = new Date().toISOString();
      saveCfg();

      if (touched.size) {
        renderAllLists(); updateDocNumber();
        if (touched.has('markup')) {
          const mi = document.getElementById('markupInput'); if (mi) mi.value = STATE.markup;
          const md = document.getElementById('markupDisplay'); if (md) md.textContent = STATE.markup;
        }
      }
      const t = new Date().toLocaleTimeString('es-PR', { hour: '2-digit', minute: '2-digit' });
      setStatus(true, `Sync ${t}`);
      if (!silent) showToast(`Sincronizado ✓ — ${changes.length} enviados · ${(res.records || []).length} recibidos`);
    } catch (e) {
      applying = false;
      setStatus(false, 'Sin conexión');
      if (!silent) showToast('Sync: ' + e.message, true);
    } finally {
      busy = false;
    }
  }
  window.pgSyncNow = pgSyncNow;

  window.pgSyncConnect = async function () {
    const url = document.getElementById('pgs-url').value.trim();
    const token = document.getElementById('pgs-token').value.trim();
    if (!url || !token) { showToast('Falta URL o token', true); return; }
    cfg = { url, token, since: 0, hashes: {}, last: null };
    saveCfg();
    // Apaga la sincronización vieja en este equipo
    STATE.gasUrl = ''; _origSaveLocal('gasUrl');
    document.getElementById('pgs-token').value = '';
    await pgSyncNow(false);
    startTimer();
  };

  window.pgSyncDisconnect = function () {
    if (!confirm('¿Desconectar este equipo de la sincronización? Los datos locales se quedan.')) return;
    cfg = { url: '', token: '', since: 0, hashes: {}, last: null };
    saveCfg();
    if (timer) clearInterval(timer);
    setStatus(false, 'Sin conexión');
    showToast('Desconectado');
  };

  function startTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => pgSyncNow(true), 30000);
  }

  function injectCard() {
    const view = document.getElementById('view-settings');
    if (!view || view.querySelector('#pgs-card')) return;
    const card = document.createElement('div');
    card.className = 'card';
    card.id = 'pgs-card';
    const header = view.querySelector('.page-header');
    card.innerHTML = `
      <div class="card-title">🔄 Sincronización completa (todos los equipos)</div>
      <p style="font-size:13px;color:var(--muted);margin-bottom:10px">
        Cotizaciones, facturas y órdenes <strong>con sus líneas</strong>, clientes, materiales, tarifas de labor,
        markup y contador iguales en el iPad, iPhone y computadora. Cada cambio se sube a los 2 segundos y
        cada 30 segundos se bajan los cambios de los otros equipos.
      </p>
      <div class="alert alert-info" style="margin-bottom:10px">Estado: <span id="pgs-status">${active() ? 'Conectado' : 'No conectado'}</span></div>
      <label>URL de sincronización</label>
      <input id="pgs-url" type="url" value="${cfg.url ? cfg.url.replace(/"/g, '&quot;') : ''}" placeholder="https://script.google.com/macros/s/…/exec" style="margin-bottom:8px">
      <label>Token (se guarda en este equipo)</label>
      <input id="pgs-token" type="password" autocomplete="off" placeholder="${active() ? '•••••••• (guardado)' : 'Pega el token'}" style="margin-bottom:10px">
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-success btn-sm" onclick="pgSyncConnect()">Conectar</button>
        <button class="btn btn-steel btn-sm" onclick="pgSyncNow(false)">↻ Sincronizar ahora</button>
        <button class="btn btn-ghost btn-sm" onclick="pgSyncDisconnect()">Desconectar</button>
      </div>
      <p style="font-size:12px;color:var(--muted);margin-top:10px">
        Al conectar, este equipo sube todo lo suyo y baja lo de los demás (se unen, no se borra nada).
        La conexión vieja de Google Sheets se apaga en este equipo.
      </p>`;
    header.insertAdjacentElement('afterend', card);
  }

  document.addEventListener('DOMContentLoaded', () => {
    injectCard();
    if (active()) { pgSyncNow(true); startTimer(); }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) pgSyncNow(true); });
  });
})();
