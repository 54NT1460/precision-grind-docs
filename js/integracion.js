// ═══════════════════════════════════════════════════════════
// PRECISION GRIND — Integración CRM + Revisiones + Respaldo
// Se carga DESPUÉS de app.js. No cambia la sincronización existente
// (solo Clients / Docs / Counter van a Sheets — ver CLAUDE.md).
//
// 1. Orden de Trabajo pre-llenada desde el CRM:  index.html#ot=<base64url JSON>
//    (va en el fragmento #, que el navegador nunca envía al servidor)
// 2. Editar documentos guardados (órdenes de cambio): mismo número + Rev. N,
//    las versiones anteriores se guardan en docDetails[id].revisions
// 3. Orden de Trabajo → Factura
// 4. Respaldo: exportar / importar TODO lo local (incluye docDetails,
//    materiales y labor) en un archivo .json
// ═══════════════════════════════════════════════════════════

// ── utilidades ───────────────────────────────────────────────
function _pgEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function _pgB64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function _pgPrefix(type) {
  return type === 'cotizacion' ? 'cot' : (type === 'factura' ? 'fac' : 'wo');
}
function _pgSetVal(id, v) {
  const el = document.getElementById(id);
  if (el && v != null && v !== '') el.value = v;
}

// ── 1. ORDEN DE TRABAJO DESDE EL CRM ─────────────────────────
// n8n genera: https://54nt1460.github.io/precision-grind-docs/#ot=<base64url>
// JSON: {caso, cliente, tel, dir, pueblo, servicio, urgencia, detalle, mapa}
function pgImportOTFromHash() {
  const h = location.hash || '';
  if (!h.startsWith('#ot=')) return;
  let data;
  try { data = JSON.parse(_pgB64urlDecode(h.slice(4))); }
  catch (e) { showToast('Enlace de orden inválido', true); return; }
  // Limpia el fragmento para que recargar no vuelva a importar
  history.replaceState(null, '', location.pathname + location.search);

  pgCancelEdit(true);
  clearForm('wo');
  showView('workorder');
  _pgSetVal('wo-client', data.cliente);
  _pgSetVal('wo-phone', data.tel);
  _pgSetVal('wo-address', [data.dir, data.pueblo].filter(Boolean).join(', '));
  const lines = [];
  if (data.caso) lines.push(`Caso CRM: ${data.caso}`);
  if (data.servicio) lines.push(`Servicio: ${data.servicio}`);
  if (data.urgencia) lines.push(`Urgencia: ${data.urgencia}`);
  if (data.detalle) lines.push(data.detalle);
  if (data.mapa) lines.push(`Mapa: ${data.mapa}`);
  _pgSetVal('wo-problem', lines.join('\n'));

  // Marca el tipo de servicio que más se parezca
  const s = (data.servicio || '').toLowerCase();
  const map = [
    ['destape', 'Destape'], ['fuga', 'Reparación'], ['inodoro', 'Reparación'],
    ['calentador', 'Instalación'], ['bomba', 'Reparación'], ['rough', 'Instalación'],
    ['filtr', 'Instalación'], ['mantenimiento', 'Mantenimiento'],
  ];
  document.querySelectorAll('input[name="wo-type"]').forEach(cb => {
    if (cb.value === 'Plomería') cb.checked = true;
    map.forEach(([k, v]) => { if (s.includes(k) && cb.value === v) cb.checked = true; });
  });
  showToast(`Orden pre-llenada del caso ${data.caso || ''} — revisa y Guarda`);
}

// ── 2. EDITAR DOCUMENTO GUARDADO (REVISIONES) ─────────────────
STATE._editing = null; // {id, num, type, rev}

const _pgOrigDocNumString = docNumString;
docNumString = function () {
  if (STATE._editing) {
    const e = STATE._editing;
    return e.rev ? `${e.num} R${e.rev}` : e.num;
  }
  return _pgOrigDocNumString();
};

function _pgBanner() {
  ['cotizacion', 'factura', 'workorder'].forEach(v => {
    const view = document.getElementById('view-' + v);
    if (!view) return;
    let b = view.querySelector('.pg-edit-banner');
    if (!STATE._editing || STATE._editing.type !== v) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('div');
      b.className = 'alert alert-warn pg-edit-banner';
      b.style.cssText = 'margin-bottom:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap';
      const header = view.querySelector('.page-header');
      header.insertAdjacentElement('afterend', b);
    }
    const e = STATE._editing;
    b.innerHTML = `<span>✏️ Editando <strong>${_pgEsc(e.num)}</strong> — se guardará como <strong>Revisión ${e.rev}</strong> con el mismo número.</span>
      <button class="btn btn-ghost btn-sm" onclick="pgCancelEdit()">Cancelar edición</button>`;
  });
}

function _pgLoadIntoForm(doc, detail) {
  const prefix = _pgPrefix(doc.type);
  showView(doc.type === 'workorder' ? 'workorder' : doc.type);
  if (prefix === 'cot' || prefix === 'fac') {
    document.getElementById(prefix + '-items').innerHTML = '';
    itemCounts[prefix] = 0;
    applyFields(detail.fields);
    (detail.items || []).forEach(it => addItem(prefix, Object.assign({}, it, { desc: _pgEsc(it.desc), unit: _pgEsc(it.unit) })));
    if (prefix === 'cot') { toggleDepositCot(); calcCotTotal(); }
    else {
      const paidCb = document.getElementById('fac-paid');
      if (!!paidCb.checked !== !!doc.paid) togglePaid();
      calcFacTotal();
    }
  } else {
    applyFields(detail.fields);
    document.querySelectorAll('input[name="wo-type"]').forEach(cb => {
      cb.checked = (detail.fields['wo-type'] || []).includes(cb.value);
    });
    document.getElementById('wo-complete').checked = !!detail.fields['wo-complete'];
    document.getElementById('wo-followup').checked = !!detail.fields['wo-followup'];
  }
}

function editDoc(id) {
  const doc = STATE.recentDocs.find(d => d.id === id);
  const detail = STATE.docDetails[id];
  if (!doc || !detail) {
    showToast('Este documento no tiene detalle en este dispositivo (usa Respaldo → Importar)', true);
    return;
  }
  STATE._editing = { id, num: doc.num, type: doc.type, rev: (doc.rev || 0) + 1 };
  _pgLoadIntoForm(doc, detail);
  updateDocNumber();
  _pgBanner();
  showToast(`Editando ${doc.num} — Guardar crea la Revisión ${STATE._editing.rev}`);
}

function pgCancelEdit(silent) {
  if (!STATE._editing) return;
  STATE._editing = null;
  updateDocNumber();
  _pgBanner();
  if (!silent) showToast('Edición cancelada');
}

function _pgCaptureDetail(type) {
  const detail = { items: [], fields: {} };
  let client = '', total = 0;
  if (type === 'cotizacion') {
    client = document.getElementById('cot-clientName').value;
    total = getSubtotal('cot');
    detail.items = getItemsData('cot');
    detail.fields = captureFields(COT_FIELD_IDS);
  } else if (type === 'factura') {
    client = document.getElementById('fac-clientName').value;
    const sub = getSubtotal('fac');
    const dep = parseFloat(document.getElementById('fac-deposit').value) || 0;
    total = Math.max(0, sub - dep);
    detail.items = getItemsData('fac');
    detail.fields = captureFields(FAC_FIELD_IDS);
  } else {
    client = document.getElementById('wo-client').value;
    detail.fields = captureFields(WO_FIELD_IDS);
    detail.fields['wo-type'] = Array.from(document.querySelectorAll('input[name="wo-type"]:checked')).map(cb => cb.value);
    detail.fields['wo-complete'] = document.getElementById('wo-complete').checked;
    detail.fields['wo-followup'] = document.getElementById('wo-followup').checked;
  }
  return { detail, client, total };
}

const _pgOrigSaveDoc = saveDoc;
saveDoc = async function (type) {
  const e = STATE._editing;
  if (!e || e.type !== type) {
    if (e) pgCancelEdit(true); // estaba editando otro tipo: guarda como nuevo
    return _pgOrigSaveDoc(type);
  }
  const doc = STATE.recentDocs.find(d => d.id === e.id);
  if (!doc) { pgCancelEdit(true); return _pgOrigSaveDoc(type); }

  const { detail, client, total } = _pgCaptureDetail(type);
  const prev = STATE.docDetails[e.id] || { items: [], fields: {} };
  const revisions = (prev.revisions || []).concat([{
    rev: doc.rev || 0, savedAt: doc.updatedAt || doc.date,
    fields: prev.fields, items: prev.items,
  }]);
  detail.revisions = revisions;

  doc.client = client;
  doc.total = total;
  doc.rev = e.rev;
  doc.updatedAt = new Date().toISOString();
  if (type === 'factura') {
    doc.paid = document.getElementById('fac-paid').checked;
    if (doc.paid && !doc.paidDate) doc.paidDate = doc.updatedAt;
    if (!doc.paid) doc.paidDate = null;
  }
  STATE.docDetails[e.id] = detail;
  saveLocal('recentDocs');
  saveLocal('docDetails');
  if (STATE.gasUrl) {
    updateSheets('Docs', e.id, { client: doc.client, total: doc.total, paid: doc.paid, paidDate: doc.paidDate });
  }
  const label = `${doc.num} Rev. ${doc.rev}`;
  STATE._editing = null;
  updateDocNumber();
  _pgBanner();
  renderAllLists();
  showToast(`${label} guardado ✓ (versión anterior conservada)`);
};

// ── 3. ORDEN DE TRABAJO → FACTURA ────────────────────────────
function convertWoToFactura(id) {
  const doc = STATE.recentDocs.find(d => d.id === id);
  const detail = STATE.docDetails[id];
  if (!doc || doc.type !== 'workorder' || !detail) {
    showToast('Esta orden no tiene detalle en este dispositivo', true);
    return;
  }
  const f = detail.fields || {};
  pgCancelEdit(true);
  showView('factura');
  document.getElementById('fac-items').innerHTML = '';
  itemCounts.fac = 0;
  document.getElementById('fac-clientName').value = f['wo-client'] || '';
  document.getElementById('fac-address').value = f['wo-address'] || '';
  document.getElementById('fac-phone').value = f['wo-phone'] || '';
  const tipos = (f['wo-type'] || []).join(', ');
  document.getElementById('fac-project').value = `Orden ${doc.num}${tipos ? ' — ' + tipos : ''}`;
  document.getElementById('fac-notes').value = [f['wo-workdone'], f['wo-extra']]
    .filter(Boolean).map(s => s.replace(/\s*\n\s*/g, ' ')).join(' · ');

  // Una línea de labor con el trabajo realizado; cambios de orden y materiales
  // como líneas aparte para ponerles precio
  const trabajo = (f['wo-workdone'] || f['wo-problem'] || 'Servicio de plomería').split('\n')[0].slice(0, 120);
  addItem('fac', { desc: _pgEsc(trabajo), type: 'labor', qty: 1 });
  if (f['wo-extra']) {
    f['wo-extra'].split('\n').map(s => s.trim()).filter(Boolean).forEach(x =>
      addItem('fac', { desc: _pgEsc(x.slice(0, 120)), type: 'labor', qty: 1 }));
  }
  if (f['wo-materials']) {
    f['wo-materials'].split('\n').map(s => s.trim()).filter(Boolean).forEach(m =>
      addItem('fac', { desc: _pgEsc(m.slice(0, 120)), type: 'material', qty: 1 }));
  }
  document.getElementById('fac-date').valueAsDate = new Date();
  document.getElementById('fac-deposit').value = '';
  if (f['wo-warranty']) _pgSetVal('guar-desc', f['wo-warranty']);
  resetPaidToggle();
  calcFacTotal();
  showToast(`Orden ${doc.num} cargada en Factura — pon precios y guarda`);
}

// ── HISTORIAL con Editar / Orden→Factura / Revisiones ────────
renderHistorial = function () {
  const el = document.getElementById('historialList');
  if (!el) return;
  const searchEl = document.getElementById('histSearch');
  const q = (searchEl ? searchEl.value : '').toLowerCase().trim();

  let list = [...STATE.recentDocs].reverse();
  if (q) list = list.filter(d => (d.client || '').toLowerCase().includes(q) || (d.num || '').toLowerCase().includes(q));
  if (_histFilter === 'pending') list = list.filter(d => d.type === 'factura' && !d.paid);
  if (_histFilter === 'paid') list = list.filter(d => d.type === 'factura' && d.paid);

  if (!list.length) {
    el.innerHTML = '<div style="color:var(--muted);font-size:13px;padding:12px 0;">Sin documentos.</div>';
    return;
  }
  el.innerHTML = list.map(d => {
    const dateStr = new Date(d.date).toLocaleDateString('es-PR', { year: '2-digit', month: 'short', day: 'numeric' });
    const hasDetail = !!STATE.docDetails[d.id];
    let badge;
    if (d.type === 'factura') {
      badge = `<span class="badge badge-${d.paid ? 'paid' : 'pending'}" style="cursor:pointer" onclick="toggleDocPaid(${d.id})">${d.paid ? 'PAGADA' : 'Pendiente'}</span>`;
    } else if (d.type === 'cotizacion') {
      badge = `<span class="badge badge-draft">Cotización</span>`;
    } else {
      badge = `<span class="badge badge-draft">Orden</span>`;
    }
    const rev = d.rev ? ` <span style="font-size:11px;color:var(--muted)">Rev. ${d.rev}</span>` : '';
    const actions = [];
    if (hasDetail) actions.push(`<button class="btn btn-ghost btn-sm" onclick="editDoc(${d.id})">✏️ Editar</button>`);
    if (hasDetail) actions.push(`<button class="btn btn-ghost btn-sm" onclick="duplicateDoc(${d.id})">⧉ Duplicar</button>`);
    if (hasDetail && d.type === 'cotizacion') actions.push(`<button class="btn btn-ghost btn-sm" onclick="convertCotToFactura(${d.id})">→ Factura</button>`);
    if (hasDetail && d.type === 'workorder') actions.push(`<button class="btn btn-ghost btn-sm" onclick="convertWoToFactura(${d.id})">→ Factura</button>`);
    return `
      <div class="hist-item">
        <div class="hist-row1">
          <span class="recent-num">${_pgEsc(d.num)}${rev}</span>
          <span class="hist-client">${_pgEsc(d.client || '—')}</span>
          ${badge}
        </div>
        <div class="hist-row2">
          <span class="hist-date">${dateStr}</span>
          <span class="recent-amount">$${(d.total || 0).toFixed(2)}</span>
          <span class="hist-actions">${actions.join('')}</span>
        </div>
      </div>`;
  }).join('');
};

// ── 4. RESPALDO: EXPORTAR / IMPORTAR ─────────────────────────
const _PG_KEYS = ['clients', 'materials', 'laborRates', 'recentDocs', 'docDetails', 'markup', 'counters'];

async function pgExportBackup() {
  const data = { app: 'precision-grind-docs', version: 1, exportedAt: new Date().toISOString(), device: navigator.userAgent };
  _PG_KEYS.forEach(k => { data[k] = STATE[k]; });
  data.bank = { bank: CO.bank, cuenta: CO.cuenta, ruta: CO.ruta };
  const json = JSON.stringify(data, null, 1);
  const d = new Date();
  const name = `pg-respaldo-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
  const file = new File([json], name, { type: 'application/json' });
  // En iPad/iPhone abre el menú Compartir (Guardar en Archivos, AirDrop, correo…)
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); showToast('Respaldo listo ✓'); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  showToast(`Respaldo descargado: ${name} ✓`);
}

function _pgMergeById(local, incoming, keyFn) {
  const map = new Map(local.map(x => [keyFn(x), x]));
  let added = 0;
  (incoming || []).forEach(x => { const k = keyFn(x); if (!map.has(k)) { map.set(k, x); added++; } });
  return { list: Array.from(map.values()), added };
}

function pgImportBackup(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try { data = JSON.parse(reader.result); } catch (e) { showToast('Archivo inválido', true); return; }
    if (data.app !== 'precision-grind-docs') { showToast('Este archivo no es un respaldo de Precision Grind', true); return; }
    const docs = _pgMergeById(STATE.recentDocs, data.recentDocs, d => String(d.id));
    const cli = _pgMergeById(STATE.clients, data.clients, c => String(c.id || c.name));
    const mat = _pgMergeById(STATE.materials, data.materials, m => String(m.id || m.name));
    const lab = _pgMergeById(STATE.laborRates, data.laborRates, l => String(l.id || l.desc));
    let det = 0;
    Object.keys(data.docDetails || {}).forEach(id => {
      if (!STATE.docDetails[id]) { STATE.docDetails[id] = data.docDetails[id]; det++; }
    });
    const msg = `Importar: ${docs.added} documentos, ${det} detalles, ${cli.added} clientes, ${mat.added} materiales, ${lab.added} tarifas. Nada existente se borra. ¿Continuar?`;
    if (!confirm(msg)) {
      Object.keys(data.docDetails || {}).forEach(id => { if (STATE.docDetails[id] === data.docDetails[id]) delete STATE.docDetails[id]; });
      return;
    }
    STATE.recentDocs = docs.list.sort((a, b) => new Date(a.date) - new Date(b.date));
    STATE.clients = cli.list; STATE.materials = mat.list; STATE.laborRates = lab.list;
    // El contador solo avanza, nunca retrocede (regla de CLAUDE.md)
    if (data.counters && counterValue(data.counters) > counterValue(STATE.counters)) STATE.counters = data.counters;
    ['recentDocs', 'docDetails', 'clients', 'materials', 'laborRates', 'counters'].forEach(saveLocal);
    // Datos bancarios: solo si este equipo no tiene
    if (data.bank && data.bank.cuenta && !CO.cuenta) {
      localStorage.setItem('pg_bank', JSON.stringify(data.bank));
      _pgLoadBank();
      ['pg-bank', 'pg-cuenta', 'pg-ruta'].forEach((id, i) => {
        const el = document.getElementById(id);
        if (el) el.value = [CO.bank, CO.cuenta, CO.ruta][i];
      });
    }
    updateDocNumber();
    renderAllLists();
    showToast('Respaldo importado ✓');
  };
  reader.readAsText(file);
}

function _pgInjectBackupCard() {
  const view = document.getElementById('view-settings');
  if (!view || view.querySelector('#pg-backup-card')) return;
  const card = document.createElement('div');
  card.className = 'card';
  card.id = 'pg-backup-card';
  card.innerHTML = `
    <div class="card-title">💾 Respaldo de este dispositivo</div>
    <p style="font-size:13px;color:var(--muted);margin-bottom:10px">
      Guarda TODO lo que está solo en este equipo (detalle de cotizaciones, facturas y órdenes, materiales y tarifas de labor)
      en un archivo. Úsalo para pasar los datos del iPad a otro equipo, o como copia de seguridad.
    </p>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn btn-success btn-sm" onclick="pgExportBackup()">⬇ Exportar respaldo</button>
      <label class="btn btn-steel btn-sm" style="cursor:pointer">⬆ Importar respaldo
        <input type="file" accept="application/json,.json" style="display:none" onchange="pgImportBackup(event)">
      </label>
    </div>
    <p style="font-size:12px;color:var(--muted);margin-top:10px">Importar solo AÑADE lo que falta — no borra ni sobrescribe nada.</p>`;
  view.appendChild(card);
}

// ── 5. DATOS BANCARIOS (solo en este equipo, nunca en el repo) ──
function _pgLoadBank() {
  try {
    const b = JSON.parse(localStorage.getItem('pg_bank') || '{}');
    CO.bank = b.bank || ''; CO.cuenta = b.cuenta || ''; CO.ruta = b.ruta || '';
  } catch (e) { /* sin datos */ }
}
_pgLoadBank();

function pgSaveBank() {
  const b = {
    bank: document.getElementById('pg-bank').value.trim(),
    cuenta: document.getElementById('pg-cuenta').value.trim(),
    ruta: document.getElementById('pg-ruta').value.trim(),
  };
  localStorage.setItem('pg_bank', JSON.stringify(b));
  _pgLoadBank();
  showToast('Datos bancarios guardados en este equipo ✓');
}

function _pgInjectBankCard() {
  const view = document.getElementById('view-settings');
  if (!view || view.querySelector('#pg-bank-card')) return;
  const card = document.createElement('div');
  card.className = 'card';
  card.id = 'pg-bank-card';
  card.innerHTML = `
    <div class="card-title">🏦 Datos bancarios (para las facturas)</div>
    <p style="font-size:13px;color:var(--muted);margin-bottom:10px">
      Se guardan solo en este equipo y salen en el PDF de la factura. No se publican en GitHub.
      Van incluidos en el Respaldo para pasarlos a otro equipo.
    </p>
    <div class="form-row cols-3">
      <div><label>Banco</label><input id="pg-bank" type="text" value="${_pgEsc(CO.bank)}" placeholder="Banco Popular de Puerto Rico"></div>
      <div><label># Cuenta</label><input id="pg-cuenta" type="text" value="${_pgEsc(CO.cuenta)}"></div>
      <div><label># Ruta</label><input id="pg-ruta" type="text" value="${_pgEsc(CO.ruta)}"></div>
    </div>
    <button class="btn btn-ghost btn-sm" style="margin-top:10px" onclick="pgSaveBank()">Guardar</button>`;
  view.appendChild(card);
}

// ── ARRANQUE ─────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  _pgInjectBankCard();
  _pgInjectBackupCard();
  renderHistorial();
  pgImportOTFromHash();
});
window.addEventListener('hashchange', pgImportOTFromHash);

// ── Logo de marca en los PDF (img/logo-horizontal.png) ─────────
let PG_LOGO = null;
(function () {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return;
  fetch('img/logo-horizontal.png').then(r => r.ok ? r.blob() : null).then(b => {
    if (!b) return;
    const fr = new FileReader();
    fr.onload = () => { PG_LOGO = fr.result; };
    fr.readAsDataURL(b);
  }).catch(() => {});
})();

pdfHeader = function (doc, title) {
  // Encabezado blanco con logo horizontal + línea cobre
  if (PG_LOGO) {
    doc.addImage(PG_LOGO, 'PNG', 10, 2.5, 60, 18, 'pglogo', 'FAST');
  } else {
    doc.setTextColor(11, 37, 69);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.text('PRECISION GRIND', 14, 13);
  }
  doc.setFillColor(196, 106, 43);
  doc.rect(0, 22, 216, 2, 'F');
  doc.setTextColor(11, 37, 69);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text(title, 202, 11, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(110, 110, 110);
  doc.text(`${CO.address}  ·  ${CO.phone}  ·  ${CO.email}`, 202, 17.5, { align: 'right' });
  doc.setTextColor(0, 0, 0);
};

// ── Destapes: nunca llevan garantía ─────────────────────────────
// Si la factura menciona "destape" (líneas, proyecto, notas o tipo de
// instalación), el certificado de garantía NO se genera. La casilla se
// puede cambiar a mano (p. ej. trabajo mixto), y se vuelve automática al
// limpiar o cargar otra factura.
let _pgGuarManual = false;
function _pgFacTexto() {
  const v = id => (document.getElementById(id) || {}).value || '';
  let items = [];
  try { items = getItemsData('fac').map(i => i.desc || ''); } catch (e) {}
  return [v('guar-tipo'), v('guar-desc'), v('fac-project'), v('fac-notes')].concat(items).join(' ');
}
function pgEsDestape() { return /destap/i.test(_pgFacTexto()); }
function _pgGuarSync() {
  const cb = document.getElementById('fac-guar-on');
  if (!cb) return;
  if (!_pgGuarManual) cb.checked = !pgEsDestape();
  const nota = document.getElementById('fac-guar-nota');
  if (nota) nota.textContent = cb.checked ? '' : (pgEsDestape() ? 'Destape: la factura sale sin certificado de garantía.' : 'La factura sale sin certificado de garantía.');
  document.querySelectorAll('#view-factura .action-bar .btn-primary').forEach(b => {
    const t = [...b.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
    if (t) t.textContent = cb.checked ? ' Generar Factura + Garantía PDF' : ' Generar Factura PDF';
  });
}
function _pgInjectGuarToggle() {
  const tipo = document.getElementById('guar-tipo');
  if (!tipo || document.getElementById('fac-guar-on')) return;
  const card = tipo.closest('.card');
  const row = document.createElement('div');
  row.style.marginBottom = '10px';
  row.innerHTML = `<label class="checkbox-row"><input type="checkbox" id="fac-guar-on" checked> Incluir certificado de garantía</label>
    <div id="fac-guar-nota" style="font-size:12px;color:var(--accent);margin-top:4px"></div>`;
  card.querySelector('.card-title').insertAdjacentElement('afterend', row);
  document.getElementById('fac-guar-on').addEventListener('change', () => { _pgGuarManual = true; _pgGuarSync(); });
  const view = document.getElementById('view-factura');
  ['input', 'change'].forEach(ev => view.addEventListener(ev, e => { if (e.target.id !== 'fac-guar-on') _pgGuarSync(); }));
  new MutationObserver(() => _pgGuarSync()).observe(document.getElementById('fac-items'), { childList: true, subtree: true });
  _pgGuarSync();
}
const _pgClearForm = clearForm;
clearForm = function (prefix) { const r = _pgClearForm.apply(this, arguments); if (prefix === 'fac') { _pgGuarManual = false; _pgGuarSync(); } return r; };
const _pgLoadIntoFormOrig = _pgLoadIntoForm;
_pgLoadIntoForm = function (doc, detail) { _pgGuarManual = false; const r = _pgLoadIntoFormOrig(doc, detail); _pgGuarSync(); return r; };

const _pgGeneratePDF = generatePDF;
generatePDF = async function (type) {
  const cb = document.getElementById('fac-guar-on');
  if (type !== 'factura' || !cb || cb.checked) return _pgGeneratePDF(type);
  showToast('Generando PDF…');
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
  await buildFacturaPDF(doc);
  const filename = `PG_factura_${docNumString()}.pdf`;
  doc.save(filename);
  showToast(`PDF generado (sin garantía): ${filename} ✓`);
};
document.addEventListener('DOMContentLoaded', _pgInjectGuarToggle);
