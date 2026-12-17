/* Agenda del consultorio · Red Digital Honduras
   Micro app sin servidor: los datos se guardan solo en este teléfono (localStorage).
   Los recordatorios se envían desde el WhatsApp del consultorio con un toque (enlace wa.me). */
'use strict';

const VERSION = '0.2.3';
const CLAVE = 'agenda-consultorio-v1';
const CLAVE_PRUEBA = 'agenda-prueba-v1';     // sessionStorage: se borra al cerrar la pestaña
const CLAVE_LICENCIA = 'agenda-licencia-v1'; // aparte de los datos: "Borrar todo" no la quita
const DIAS_GRACIA = 7;
const WA_VENTAS = '50495296930';
const PRECIOS = 'L 990 de activación + L 290 al mes';
/* Llave pública de Red Digital para verificar los códigos de activación.
   La privada vive solo en la herramienta de activaciones de Roberto (nunca en este repositorio).
   Si se cambian las llaves, reemplazar este bloque y volver a emitir los códigos vigentes. */
// Llave de Roberto, creada el 2026-11-18 en su Chrome con la herramienta de activaciones.
const LLAVE_PUBLICA = {"kty":"EC","crv":"P-256","x":"9lgx9qXnUXKh9bMvwGzpCQbGlG5PhfyGimJ4qewDNlM","y":"oGYlf3B-my8G44IUiAQIe3ZxioFKSZDaJWAo9DkwgD8"};
const DIAS_RESPALDO = 7;
const MIN_BLOQUEO = 2;
const CLAVE_INTENTOS = 'agenda-pin-intentos-v1'; // intentos fallidos del PIN: sobreviven a recargar la página
const PIN_ITER = 310000;                         // PBKDF2-SHA256 (OWASP 2023). Hace lento probar PIN uno por uno.
// Límites del respaldo: muy por encima de lo que usa un consultorio, para que un archivo enorme o dañado no congele la app.
const LIM = { bytes: 5 * 1024 * 1024, pacientes: 20000, citas: 100000 };
const ESTADOS = { pendiente: 'Pendiente', confirmada: 'Confirmada', atendida: 'Atendida', ausente: 'No llegó', cancelada: 'Cancelada' };
const PLANTILLA_RECORDATORIO = 'Buenas, {paciente}. Le escribimos de {consultorio} para recordarle su cita {cuando} a las {hora}. Por favor confírmenos respondiendo SÍ, o avísenos si necesita cambiarla.';
const PLANTILLA_CONTROL = 'Buenas, {paciente}. Le escribimos de {consultorio}: ya le corresponde su control con {medico}. ¿Le agendamos una cita? Responda a este mensaje y le damos los horarios disponibles.';

/* ---------- Datos ---------- */
function vacio() {
  return {
    version: 1,
    config: {
      consultorio: '', medico: '', direccion: '', precio: '', duracion: 30,
      plantillaRecordatorio: PLANTILLA_RECORDATORIO, plantillaControl: PLANTILLA_CONTROL,
      pinHash: '', pinSalt: '', pinIter: 0, ultimoRespaldo: ''
    },
    pacientes: [],
    citas: []
  };
}
const esObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
function valido(d) {
  return esObj(d) && esObj(d.config) && Array.isArray(d.pacientes) && Array.isArray(d.citas);
}
/* Limpieza estricta: arma un objeto NUEVO campo por campo (nunca copia el objeto recibido),
   revisa tipos, fechas reales, largos y que cada cita sea de un paciente que existe.
   Lo que no pasa se descarta. Así un respaldo dañado no puede trabar la app. */
const tx = (v, max) => typeof v === 'string' ? v.slice(0, max) : (typeof v === 'number' && isFinite(v) ? String(v).slice(0, max) : '');
const fechaOk = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && iso(deIso(v)) === v;
const horaOk = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const instanteOk = v => typeof v === 'string' && v.length <= 40 && !isNaN(Date.parse(v)) ? v : '';
const idOk = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v);
const tiene = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function limpiar(d, conPin) {
  if (!valido(d)) return null;
  const out = vacio(), cfg = out.config, c = d.config;
  let descartados = 0;
  cfg.consultorio = tx(c.consultorio, 60);
  cfg.medico = tx(c.medico, 60);
  cfg.direccion = tx(c.direccion, 120);
  cfg.precio = tx(c.precio, 12).replace(/[^\d.]/g, '');
  const dur = Number(c.duracion);
  cfg.duracion = isFinite(dur) && dur > 0 ? Math.min(240, Math.max(5, Math.round(dur))) : 30;
  cfg.plantillaRecordatorio = tx(c.plantillaRecordatorio, 600).trim() || PLANTILLA_RECORDATORIO;
  cfg.plantillaControl = tx(c.plantillaControl, 600).trim() || PLANTILLA_CONTROL;
  cfg.ultimoRespaldo = instanteOk(c.ultimoRespaldo);
  if (conPin && typeof c.pinHash === 'string' && /^[0-9a-f]{64}$/.test(c.pinHash) && typeof c.pinSalt === 'string' && /^[0-9a-f]{32}$/.test(c.pinSalt)) {
    const it = Number(c.pinIter) || 0;
    if (it === 0 || (Number.isInteger(it) && it >= 100000 && it <= 5000000)) { cfg.pinHash = c.pinHash; cfg.pinSalt = c.pinSalt; cfg.pinIter = it; }
  }
  const ids = new Set();
  for (const p of d.pacientes.slice(0, LIM.pacientes)) {
    const nombre = esObj(p) ? tx(p.nombre, 80).trim().replace(/\s+/g, ' ') : '';
    if (!esObj(p) || !idOk(p.id) || ids.has(p.id) || !nombre) { descartados++; continue; }
    ids.add(p.id);
    out.pacientes.push({
      id: p.id, creado: instanteOk(p.creado), nombre, telefono: tx(p.telefono, 20),
      proximoControl: fechaOk(p.proximoControl) ? p.proximoControl : '',
      controlInvitado: fechaOk(p.controlInvitado) ? p.controlInvitado : '',
      notas: tx(p.notas, 500)
    });
  }
  const idsCita = new Set();
  for (const x of d.citas.slice(0, LIM.citas)) {
    if (!esObj(x) || !idOk(x.id) || idsCita.has(x.id) || !ids.has(x.pacienteId) || !fechaOk(x.fecha) || !horaOk(x.hora)) { descartados++; continue; }
    idsCita.add(x.id);
    out.citas.push({
      id: x.id, creada: instanteOk(x.creada), pacienteId: x.pacienteId, fecha: x.fecha, hora: x.hora,
      motivo: tx(x.motivo, 60), estado: typeof x.estado === 'string' && tiene(ESTADOS, x.estado) ? x.estado : 'pendiente',
      recordada: x.recordada === true, recordadaEn: instanteOk(x.recordadaEn)
    });
  }
  descartados += Math.max(0, d.pacientes.length - LIM.pacientes) + Math.max(0, d.citas.length - LIM.citas);
  return { datos: out, descartados };
}
function cargar() {
  try {
    const t = localStorage.getItem(CLAVE);
    if (t) { const r = limpiar(JSON.parse(t), true); if (r) return r.datos; }
  } catch (e) { /* almacenamiento bloqueado o dañado */ }
  return vacio();
}
let db = vacio();
function guardar() {
  if (modo === 'prueba') { try { sessionStorage.setItem(CLAVE_PRUEBA, JSON.stringify(db)); } catch (e) { /* sin almacenamiento: la prueba sigue en memoria */ } return true; }
  try { localStorage.setItem(CLAVE, JSON.stringify(db)); return true; }
  catch (e) { aviso('No se pudo guardar. Libere espacio en el teléfono y haga un respaldo.'); return false; }
}
function cargarPrueba() {
  try { const t = sessionStorage.getItem(CLAVE_PRUEBA); if (t) { const r = limpiar(JSON.parse(t), false); if (r) return r.datos; } } catch (e) { /* nada */ }
  return datosEjemplo();
}

/* ---------- Licencia (modo prueba, activa, en gracia o vencida) ----------
   Código = datos en base64url + "." + firma ECDSA P-256 de Red Digital.
   Datos: { c: consultorio, v: "AAAA-MM-DD" pagado hasta, i: id del cliente }.
   Sin servidor: quien adelante el reloj del teléfono puede saltarse el vencimiento; es un riesgo aceptado. */
let modo = 'prueba', licencia = null, bloqueado = false;
const b64u = {
  a: buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  d: s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0))
};
async function verificarCodigo(texto) {
  const m = String(texto || '').match(/([A-Za-z0-9_-]{10,600})\.([A-Za-z0-9_-]{60,120})/);
  if (!m || !LLAVE_PUBLICA || !crypto.subtle) return null;
  try {
    const k = await crypto.subtle.importKey('jwk', LLAVE_PUBLICA, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, b64u.d(m[2]), new TextEncoder().encode(m[1]));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(b64u.d(m[1])));
    if (typeof p.c !== 'string' || !fechaOk(p.v)) return null;
    return { codigo: m[1] + '.' + m[2], consultorio: p.c, vence: p.v, id: String(p.i || '') };
  } catch (e) { return null; }
}
function leerLicencia() { try { return localStorage.getItem(CLAVE_LICENCIA) || ''; } catch (e) { return ''; } }
function calcularModo() {
  if (!licencia) return 'prueba';
  const t = hoy();
  if (t <= licencia.vence) return 'activa';
  return t <= sumarDias(licencia.vence, DIAS_GRACIA) ? 'gracia' : 'vencida';
}
const bloqueada = () => modo === 'vencida';
// Guarda el código si es válido y vence después del actual. Devuelve un texto de error o ''.
async function aplicarCodigo(texto) {
  const n = await verificarCodigo(texto);
  if (!n) return 'Ese código no es válido. Cópielo completo del mensaje de Red Digital.';
  if (licencia && n.vence < licencia.vence) return 'Ese código es más viejo que el que ya tiene (pagado hasta ' + fechaCorta(licencia.vence) + ').';
  try { localStorage.setItem(CLAVE_LICENCIA, n.codigo); } catch (e) { return 'No se pudo guardar el código en este teléfono.'; }
  const veniaDePrueba = modo === 'prueba';
  licencia = n; modo = calcularModo();
  if (veniaDePrueba) {
    try { sessionStorage.removeItem(CLAVE_PRUEBA); } catch (e) { /* nada */ }
    db = cargar(); estado.vista = 'hoy';
    if (db.config.pinHash) bloquear();
  }
  render();
  if (veniaDePrueba && !db.config.consultorio && !db.pacientes.length) bienvenida();
  else aviso('Listo: pagado hasta ' + fechaCorta(licencia.vence));
  return '';
}
const enlaceVentas = texto => 'https://wa.me/' + WA_VENTAS + '?text=' + encodeURIComponent(texto);
function campoCodigo(alListo) {
  const t = h('textarea', { class: 'codigo', rows: '3', autocomplete: 'off', spellcheck: 'false', placeholder: 'Pegue aquí el código que le enviamos' });
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { type: 'button', class: 'btn primario ancho', onclick: async () => {
    btn.disabled = true; err.textContent = '';
    const e = await aplicarCodigo(t.value);
    btn.disabled = false;
    if (e) err.textContent = e; else if (alListo) alListo();
  } }, 'Activar');
  return [campo('Código de activación', t), err, btn];
}
function activar() {
  abrirModal('Active su agenda', [
    h('p', { text: 'Úsela con sus pacientes reales: lo que agende queda guardado en su teléfono.' }),
    h('p', { class: 'precio', text: PRECIOS }),
    h('a', { class: 'btn wa ancho', href: enlaceVentas('Hola Roberto, probé la Agenda del consultorio y quiero activarla.'), target: '_blank', rel: 'noopener' }, 'Quiero activarla'),
    h('p', { class: 'detalle', text: 'Le respondemos por WhatsApp con el enlace de pago. Cuando se acredite, le enviamos su código.' }),
    h('h3', { text: '¿Ya tiene su código?' }),
    ...campoCodigo(cerrarModal)
  ]);
}
function renovar() {
  abrirModal('Renovar la mensualidad', [
    licencia ? h('p', { text: 'Pagado hasta ' + fechaCorta(licencia.vence) + '.' }) : null,
    h('a', { class: 'btn wa ancho', href: enlaceVentas('Hola Roberto, quiero renovar la Agenda de ' + (licencia ? licencia.consultorio : 'mi consultorio') + '.'), target: '_blank', rel: 'noopener' }, 'Pedir enlace de pago'),
    h('h3', { text: '¿Ya tiene el código nuevo?' }),
    ...campoCodigo(cerrarModal)
  ]);
}
function bannerLicencia() {
  if (modo === 'prueba') return h('div', { class: 'banner prueba' },
    h('strong', { text: 'Está probando con pacientes de ejemplo.' }), ' Lo que cambie se borra al cerrar esta pestaña.',
    h('br'), h('button', { type: 'button', class: 'btn chico primario', onclick: activar }, 'Activar mi agenda'));
  if (modo === 'gracia') return h('div', { class: 'banner' },
    'Su mensualidad venció el ' + fechaCorta(licencia.vence) + '. Renueve antes del ' + fechaCorta(sumarDias(licencia.vence, DIAS_GRACIA)) + ' para seguir agendando.',
    h('br'), h('button', { type: 'button', class: 'btn chico', onclick: renovar }, 'Renovar'));
  if (modo === 'vencida') return h('div', { class: 'banner alto' },
    'Su mensualidad venció. Puede ver su agenda y guardar un respaldo, pero no agendar ni enviar recordatorios hasta renovar.',
    h('br'), h('button', { type: 'button', class: 'btn chico primario', onclick: renovar }, 'Renovar'));
  return null;
}
const nuevoId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const paciente = id => db.pacientes.find(p => p.id === id);
const activa = c => c.estado === 'pendiente' || c.estado === 'confirmada';

/* ---------- Fechas ---------- */
const pad = n => String(n).padStart(2, '0');
const iso = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
function deIso(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function sumarDias(s, n) { const d = deIso(s); d.setDate(d.getDate() + n); return iso(d); }
function sumarMeses(s, n) { const d = deIso(s); const dia = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n); const ult = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); d.setDate(Math.min(dia, ult)); return iso(d); }
const hoy = () => iso(new Date());
const fmtLargo = new Intl.DateTimeFormat('es-HN', { weekday: 'long', day: 'numeric', month: 'long' });
const fmtCorto = new Intl.DateTimeFormat('es-HN', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtMes = new Intl.DateTimeFormat('es-HN', { month: 'long', year: 'numeric' });
const fechaLarga = s => fmtLargo.format(deIso(s)).replace(',', '');
const fechaCorta = s => fmtCorto.format(deIso(s));
const capital = s => s.charAt(0).toUpperCase() + s.slice(1);
function horaBonita(hm) {
  const [H, M] = hm.split(':').map(Number);
  return (((H + 11) % 12) + 1) + ':' + pad(M) + (H < 12 ? ' a.m.' : ' p.m.');
}
function cuando(s) {
  const t = hoy();
  if (s === t) return 'hoy ' + fechaLarga(s);
  if (s === sumarDias(t, 1)) return 'mañana ' + fechaLarga(s);
  return 'el ' + fechaLarga(s);
}
const minutos = hm => { const [H, M] = hm.split(':').map(Number); return H * 60 + M; };

/* ---------- Teléfono y WhatsApp ---------- */
function telWa(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (d.length === 8) d = '504' + d;
  return d.length >= 10 && d.length <= 15 ? d : '';
}
function telBonito(t) {
  const d = String(t || '').replace(/\D/g, '');
  if (d.length === 8) return d.slice(0, 4) + '-' + d.slice(4);
  if (d.length === 11 && d.startsWith('504')) return '+504 ' + d.slice(3, 7) + '-' + d.slice(7);
  return t || '';
}
// Llena la plantilla y evita el doble punto cuando una variable termina en punto ("a.m.").
const llenar = (pl, v) => String(pl || '').replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)).replace(/(^|[^.])\.\.(?!\.)/g, '$1.');
const primerNombre = n => String(n || '').trim().split(/\s+/)[0] || '';
function enlaceWa(tel, texto) {
  const d = telWa(tel);
  return d ? 'https://wa.me/' + d + (texto ? '?text=' + encodeURIComponent(texto) : '') : '';
}
function varsBase(p) {
  const c = db.config;
  return { paciente: primerNombre(p && p.nombre), consultorio: c.consultorio || 'el consultorio', medico: c.medico || 'el médico', direccion: c.direccion || '' };
}
function msgRecordatorio(cita) {
  const p = paciente(cita.pacienteId);
  return llenar(db.config.plantillaRecordatorio, Object.assign(varsBase(p), { cuando: cuando(cita.fecha), fecha: fechaLarga(cita.fecha), hora: horaBonita(cita.hora) }));
}
const msgControl = p => llenar(db.config.plantillaControl, varsBase(p));

/* ---------- Utilidades de interfaz ---------- */
function h(tag, props, ...hijos) {
  const e = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of hijos.flat()) {
    if (c == null || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}
let avisoT;
function aviso(texto) {
  const a = document.getElementById('aviso');
  a.textContent = texto; a.classList.add('ver');
  clearTimeout(avisoT); avisoT = setTimeout(() => a.classList.remove('ver'), 2800);
}
const seccion = (titulo, extra, contenido) => h('section', { class: 'seccion' },
  h('div', { class: 'seccion-cab' }, h('h2', { text: titulo }), extra ? h('span', { text: extra }) : null),
  h('div', { class: 'lista' }, contenido));
const vacia = t => h('p', { class: 'vacia', text: t });
const chip = estado => h('span', { class: 'chip ' + estado, text: ESTADOS[estado] });
function campo(etiqueta, control, ayuda) {
  if (!control.id) control.id = 'c-' + nuevoId();
  return h('div', { class: 'campo' }, h('label', { for: control.id, text: etiqueta }), control, ayuda ? h('small', { text: ayuda }) : null);
}
function botonWa(texto, tel, mensaje, alTocar) {
  if (bloqueada()) return h('button', { type: 'button', class: 'btn chico', onclick: renovar }, texto);
  if (modo === 'prueba') return h('a', { class: 'btn wa chico', href: 'https://wa.me/?text=' + encodeURIComponent(mensaje), target: '_blank', rel: 'noopener', onclick: () => { aviso('Es un ejemplo: envíeselo a usted mismo para ver cómo llega.'); if (alTocar) setTimeout(alTocar, 300); } }, texto);
  const href = enlaceWa(tel, mensaje);
  if (!href) return h('span', { class: 'btn chico', 'aria-disabled': 'true', text: 'Falta teléfono' });
  return h('a', { class: 'btn wa chico', href, target: '_blank', rel: 'noopener', onclick: () => { if (alTocar) setTimeout(alTocar, 300); } }, texto);
}

/* ---------- Modal ---------- */
const modal = document.getElementById('modal');
let alCerrarModal = null;
function abrirModal(titulo, cuerpo, acciones) {
  if (bloqueado) return;
  document.getElementById('modal-titulo').textContent = titulo;
  const util = x => x != null && x !== false;
  const c = document.getElementById('modal-cuerpo'); c.textContent = ''; c.append(...[].concat(cuerpo).filter(util));
  const a = document.getElementById('modal-acciones'); a.textContent = ''; a.append(...[].concat(acciones || []).filter(util));
  if (!modal.open) modal.showModal();
  const primero = c.querySelector('input,select,textarea');
  if (primero && !matchMedia('(pointer:coarse)').matches) primero.focus();
}
function cerrarModal() { if (modal.open) modal.close(); }
modal.addEventListener('close', () => { if (alCerrarModal) { const f = alCerrarModal; alCerrarModal = null; f(); } });
document.getElementById('modal-cerrar').addEventListener('click', cerrarModal);
modal.addEventListener('click', e => { if (e.target === modal) cerrarModal(); });
function confirmar(titulo, texto, siTexto, siFn, peligro) {
  abrirModal(titulo, h('p', { text: texto }), [
    h('button', { type: 'button', class: 'btn', onclick: cerrarModal }, 'Cancelar'),
    h('button', { type: 'button', class: 'btn ' + (peligro ? 'peligro' : 'primario'), onclick: () => { cerrarModal(); siFn(); } }, siTexto)
  ]);
}

/* ---------- Navegación ---------- */
const estado = { vista: 'hoy', dia: hoy(), busqueda: '' };
const VISTAS = { hoy: vistaHoy, agenda: vistaAgenda, pacientes: vistaPacientes, mas: vistaMas };
function render() {
  if (bloqueado) return; // con el PIN puesto no se pinta nada detrás de la pantalla de bloqueo
  document.getElementById('nombre-consultorio').textContent = db.config.consultorio || 'Agenda del consultorio';
  document.getElementById('nombre-medico').textContent = db.config.medico || '';
  document.title = db.config.consultorio ? db.config.consultorio + ' · Agenda' : 'Agenda del consultorio';
  document.querySelectorAll('.tabs button').forEach(b => b.toggleAttribute('aria-current', b.dataset.vista === estado.vista));
  document.querySelectorAll('.tabs button[aria-current]').forEach(b => b.setAttribute('aria-current', 'page'));
  const v = document.getElementById('vista');
  const y = window.scrollY;
  v.textContent = '';
  v.append(...[bannerLicencia()].concat(VISTAS[estado.vista]()).filter(x => x != null && x !== false));
  window.scrollTo(0, y);
}
function ir(vista) { estado.vista = vista; render(); window.scrollTo(0, 0); }
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => ir(b.dataset.vista)));

/* ---------- Consultas ---------- */
const citasDel = f => db.citas.filter(c => c.fecha === f).sort((a, b) => a.hora.localeCompare(b.hora));
function proximaCita(pid) {
  const t = hoy();
  return db.citas.filter(c => c.pacienteId === pid && activa(c) && c.fecha >= t).sort((a, b) => (a.fecha + a.hora).localeCompare(b.fecha + b.hora))[0];
}
function controlesPendientes() {
  const lim = sumarDias(hoy(), 7);
  return db.pacientes.filter(p => p.proximoControl && p.proximoControl <= lim && !proximaCita(p.id))
    .sort((a, b) => a.proximoControl.localeCompare(b.proximoControl));
}
function choques(fecha, hora, sinId) {
  const dur = Number(db.config.duracion) || 30, m = minutos(hora);
  return citasDel(fecha).filter(c => c.id !== sinId && activa(c) && Math.abs(minutos(c.hora) - m) < dur);
}
function necesitaRespaldo() {
  if (!db.citas.length && !db.pacientes.length) return false;
  if (!db.config.ultimoRespaldo) return true;
  return (Date.now() - new Date(db.config.ultimoRespaldo).getTime()) / 864e5 >= DIAS_RESPALDO;
}

/* ---------- Vista: Hoy ---------- */
function vistaHoy() {
  const t = hoy(), m = sumarDias(t, 1);
  const out = [h('h1', { class: 'titulo', text: 'Hoy' }), h('p', { class: 'sub', text: fechaLarga(t) })];
  if (necesitaRespaldo()) out.push(h('div', { class: 'banner' },
    db.config.ultimoRespaldo ? 'Hace más de ' + DIAS_RESPALDO + ' días que no guarda un respaldo.' : 'Todavía no ha guardado un respaldo. Si pierde el teléfono, pierde la agenda.',
    h('br'), h('button', { type: 'button', class: 'btn chico', onclick: exportar }, 'Guardar respaldo ahora')));

  const man = citasDel(m).filter(activa);
  const pend = man.filter(c => !c.recordada).length;
  out.push(seccion('Recordar para mañana', man.length ? (pend ? pend + ' por enviar' : 'Todos enviados') : '',
    man.length ? man.map(tarjetaRecordatorio) : [vacia('No hay citas para mañana.')]));

  const hc = citasDel(t).filter(c => c.estado !== 'cancelada');
  out.push(seccion('Citas de hoy', hc.length ? hc.length + '' : '', hc.length ? hc.map(c => tarjetaCita(c, true)) : [vacia('No hay citas hoy.')]));

  const ctl = controlesPendientes();
  if (ctl.length) out.push(seccion('Controles por agendar', ctl.length + '', ctl.map(tarjetaControl)));
  out.push(resumenMes());
  if (!db.pacientes.length) out.push(h('button', { type: 'button', class: 'btn primario ancho', onclick: () => formCita() }, 'Agendar la primera cita'));
  return out;
}
function tarjetaRecordatorio(c) {
  const p = paciente(c.pacienteId);
  const marcar = () => { c.recordada = true; c.recordadaEn = new Date().toISOString(); guardar(); render(); };
  const acciones = c.recordada
    ? [h('span', { class: 'enviado', text: '✓ Recordatorio enviado' }),
       c.estado !== 'confirmada' ? h('button', { type: 'button', class: 'btn chico', onclick: () => { c.estado = 'confirmada'; guardar(); render(); aviso('Cita confirmada'); } }, 'Ya confirmó') : chip('confirmada'),
       botonWa('Reenviar', p && p.telefono, msgRecordatorio(c))]
    : [botonWa('Enviar recordatorio', p && p.telefono, msgRecordatorio(c), marcar),
       !telWa(p && p.telefono) && p ? h('button', { type: 'button', class: 'btn chico', onclick: () => formPaciente(p) }, 'Agregar teléfono') : null];
  return h('div', { class: 'tarjeta' },
    h('div', { class: 'fila' }, h('span', { class: 'hora', text: horaBonita(c.hora) }),
      h('div', null, h('div', { class: 'nombre', text: p ? p.nombre : 'Paciente borrado' }), c.motivo ? h('div', { class: 'detalle', text: c.motivo }) : null)),
    h('div', { class: 'acciones' }, acciones));
}
function tarjetaCita(c, conAcciones) {
  const p = paciente(c.pacienteId);
  const cambiar = est => { c.estado = est; guardar(); render(); aviso(ESTADOS[est]); };
  const puedeMarcar = conAcciones && activa(c) && c.fecha <= hoy();
  return h('div', { class: 'tarjeta' },
    h('button', { type: 'button', class: 'tarjeta-cuerpo', 'aria-label': 'Editar cita de ' + (p ? p.nombre : 'paciente') + ' a las ' + horaBonita(c.hora), onclick: () => formCita(c) },
      h('div', { class: 'fila entre' },
        h('div', { class: 'fila' }, h('span', { class: 'hora', text: horaBonita(c.hora) }),
          h('div', null, h('div', { class: 'nombre', text: p ? p.nombre : 'Paciente borrado' }), c.motivo ? h('div', { class: 'detalle', text: c.motivo }) : null)),
        chip(c.estado))),
    puedeMarcar ? h('div', { class: 'acciones' },
      h('button', { type: 'button', class: 'btn chico primario', onclick: () => cambiar('atendida') }, 'Llegó'),
      h('button', { type: 'button', class: 'btn chico', onclick: () => cambiar('ausente') }, 'No llegó')) : null);
}
function tarjetaControl(p) {
  const marcar = () => { p.controlInvitado = hoy(); guardar(); render(); };
  const vencido = p.proximoControl < hoy();
  return h('div', { class: 'tarjeta' },
    h('div', { class: 'nombre', text: p.nombre }),
    h('div', { class: 'detalle', text: (vencido ? 'Control vencido desde el ' : 'Control el ') + fechaCorta(p.proximoControl) + (p.controlInvitado ? ' · Invitado el ' + fechaCorta(p.controlInvitado) : '') }),
    h('div', { class: 'acciones' },
      botonWa(p.controlInvitado ? 'Volver a invitar' : 'Invitar por WhatsApp', p.telefono, msgControl(p), marcar),
      h('button', { type: 'button', class: 'btn chico', onclick: () => formCita(null, { pacienteId: p.id }) }, 'Agendar')));
}
function resumenMes() {
  const mes = hoy().slice(0, 7);
  const delMes = db.citas.filter(c => c.fecha.startsWith(mes) && c.estado !== 'cancelada');
  const ausentes = delMes.filter(c => c.estado === 'ausente').length;
  const atendidas = delMes.filter(c => c.estado === 'atendida').length;
  const recordadas = delMes.filter(c => c.recordada).length;
  const cerradas = atendidas + ausentes;
  const precio = Number(String(db.config.precio).replace(/[^\d.]/g, '')) || 0;
  return h('section', { class: 'seccion' },
    h('div', { class: 'seccion-cab' }, h('h2', { text: 'Resumen de ' + fmtMes.format(new Date()) })),
    h('div', { class: 'resumen' },
      h('div', { class: 'dato' }, h('b', { text: delMes.length }), h('span', { text: 'citas agendadas' })),
      h('div', { class: 'dato' }, h('b', { text: recordadas }), h('span', { text: 'recordatorios enviados' })),
      h('div', { class: 'dato' }, h('b', { text: atendidas }), h('span', { text: 'pacientes atendidos' })),
      h('div', { class: 'dato' }, h('b', { text: ausentes + (cerradas ? ' (' + Math.round(ausentes * 100 / cerradas) + '%)' : '') }), h('span', { text: 'no llegaron' }))),
    precio && ausentes ? h('p', { class: 'nota', text: 'Las ausencias de este mes equivalen a L ' + (ausentes * precio).toLocaleString('es-HN') + ' en consultas.' }) : null);
}

/* ---------- Vista: Agenda ---------- */
function vistaAgenda() {
  const d = estado.dia;
  const fecha = h('input', { type: 'date', value: d, 'aria-label': 'Fecha', onchange: e => { if (e.target.value) { estado.dia = e.target.value; render(); } } });
  const lista = citasDel(d);
  return [
    h('h1', { class: 'titulo', text: 'Agenda' }),
    h('p', { class: 'sub', text: fechaLarga(d) + (d === hoy() ? ' · hoy' : '') }),
    h('div', { class: 'navdia' },
      h('button', { type: 'button', class: 'btn chico', 'aria-label': 'Día anterior', onclick: () => { estado.dia = sumarDias(d, -1); render(); } }, '‹'),
      fecha,
      h('button', { type: 'button', class: 'btn chico', 'aria-label': 'Día siguiente', onclick: () => { estado.dia = sumarDias(d, 1); render(); } }, '›'),
      d !== hoy() ? h('button', { type: 'button', class: 'btn chico', onclick: () => { estado.dia = hoy(); render(); } }, 'Hoy') : null),
    h('div', { class: 'lista' }, lista.length ? lista.map(c => tarjetaCita(c, true)) : [vacia('No hay citas este día.')]),
    h('button', { type: 'button', class: 'btn primario flotante', onclick: () => formCita(null, { fecha: d }) }, '+ Nueva cita')
  ];
}

/* ---------- Vista: Pacientes ---------- */
function vistaPacientes() {
  const lista = h('div', { class: 'lista' });
  const pintar = () => {
    const q = estado.busqueda.trim().toLowerCase();
    const digitos = q.replace(/\D/g, '');
    const res = db.pacientes.filter(p => !q || p.nombre.toLowerCase().includes(q) || (digitos.length >= 3 && String(p.telefono || '').replace(/\D/g, '').includes(digitos)))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    lista.textContent = '';
    lista.append(...(res.length ? res.map(p => {
      const prox = proximaCita(p.id);
      return h('button', { type: 'button', class: 'tarjeta toca', onclick: () => detallePaciente(p) },
        h('div', { class: 'nombre', text: p.nombre }),
        h('div', { class: 'detalle', text: [telBonito(p.telefono) || 'Sin teléfono', prox ? 'Próxima cita: ' + fechaCorta(prox.fecha) : null, !prox && p.proximoControl ? 'Control: ' + fechaCorta(p.proximoControl) : null].filter(Boolean).join(' · ') }));
    }) : [vacia(db.pacientes.length ? 'No se encontró ningún paciente.' : 'Todavía no hay pacientes.')]));
  };
  pintar();
  return [
    h('h1', { class: 'titulo', text: 'Pacientes' }),
    h('p', { class: 'sub', text: db.pacientes.length + (db.pacientes.length === 1 ? ' paciente' : ' pacientes') }),
    h('div', { class: 'campo' }, h('input', { type: 'search', placeholder: 'Buscar por nombre o teléfono', 'aria-label': 'Buscar paciente', value: estado.busqueda, oninput: e => { estado.busqueda = e.target.value; pintar(); } })),
    lista,
    h('button', { type: 'button', class: 'btn primario flotante', onclick: () => formPaciente() }, '+ Nuevo paciente')
  ];
}
function detallePaciente(p) {
  const citas = db.citas.filter(c => c.pacienteId === p.id).sort((a, b) => (b.fecha + b.hora).localeCompare(a.fecha + a.hora));
  const ausencias = citas.filter(c => c.estado === 'ausente').length;
  abrirModal(p.nombre, [
    h('p', { class: 'detalle', text: [telBonito(p.telefono) || 'Sin teléfono', p.proximoControl ? 'Próximo control: ' + fechaCorta(p.proximoControl) : null].filter(Boolean).join(' · ') }),
    p.notas ? h('p', { text: p.notas }) : null,
    h('div', { class: 'acciones' },
      botonWa('Escribir por WhatsApp', p.telefono, 'Buenas, ' + primerNombre(p.nombre) + '. '),
      h('button', { type: 'button', class: 'btn chico primario', onclick: () => formCita(null, { pacienteId: p.id }) }, 'Nueva cita'),
      h('button', { type: 'button', class: 'btn chico', onclick: () => formPaciente(p) }, 'Editar')),
    h('h3', { text: 'Citas (' + citas.length + (ausencias ? ', ' + ausencias + ' sin llegar' : '') + ')' }),
    h('div', { class: 'lista' }, citas.length ? citas.slice(0, 30).map(c =>
      h('div', { class: 'fila entre tarjeta' }, h('span', { text: fechaCorta(c.fecha) + ' · ' + horaBonita(c.hora) + (c.motivo ? ' · ' + c.motivo : '') }), chip(c.estado))) : [vacia('Sin citas registradas.')])
  ], [h('button', { type: 'button', class: 'btn peligro', onclick: () => borrarPaciente(p) }, 'Borrar paciente')]);
}
function borrarPaciente(p) {
  const n = db.citas.filter(c => c.pacienteId === p.id).length;
  confirmar('¿Borrar a ' + p.nombre + '?', 'Se borran el paciente y sus ' + n + ' citas de este teléfono. No se puede deshacer.', 'Borrar', () => {
    db.pacientes = db.pacientes.filter(x => x.id !== p.id);
    db.citas = db.citas.filter(c => c.pacienteId !== p.id);
    guardar(); render(); aviso('Paciente borrado');
  }, true);
}

/* ---------- Formularios ---------- */
function formPaciente(p, alGuardar) {
  if (bloqueada()) { renovar(); return; }
  const nuevo = !p;
  const nombre = h('input', { type: 'text', value: p ? p.nombre : '', autocomplete: 'off', required: true, maxlength: '80' });
  const tel = h('input', { type: 'tel', value: p ? p.telefono : '', inputmode: 'tel', placeholder: '9999-9999', maxlength: '20' });
  const control = h('input', { type: 'date', value: p && p.proximoControl ? p.proximoControl : '' });
  const notas = h('textarea', { maxlength: '500', placeholder: 'Preferencias, horario que le conviene, quién la refirió' }, p && p.notas ? p.notas : '');
  const err = h('p', { class: 'error', role: 'alert' });
  const rapido = (txt, meses) => h('button', { type: 'button', class: 'btn chico', onclick: () => { control.value = sumarMeses(hoy(), meses); } }, txt);
  const guardarP = () => {
    const n = nombre.value.trim().replace(/\s+/g, ' ');
    if (!n) { err.textContent = 'Escriba el nombre.'; nombre.focus(); return; }
    if (tel.value.trim() && !telWa(tel.value)) { err.textContent = 'Revise el teléfono: 8 dígitos para Honduras, o con código de país.'; tel.focus(); return; }
    const d = tel.value.replace(/\D/g, '');
    const dup = d && db.pacientes.find(x => x !== p && telWa(x.telefono) === telWa(d));
    if (dup && !err.dataset.dup) { err.textContent = 'Ese teléfono ya es de ' + dup.nombre + '. Toque Guardar otra vez si es correcto.'; err.dataset.dup = '1'; return; }
    const obj = p || { id: nuevoId(), creado: new Date().toISOString() };
    obj.nombre = n; obj.telefono = tel.value.trim(); obj.proximoControl = control.value || ''; obj.notas = notas.value.trim();
    if (control.value !== (p && p.proximoControl)) obj.controlInvitado = '';
    if (nuevo) db.pacientes.push(obj);
    guardar(); cerrarModal(); aviso(nuevo ? 'Paciente agregado' : 'Cambios guardados');
    if (alGuardar) alGuardar(obj); else render();
  };
  abrirModal(nuevo ? 'Nuevo paciente' : 'Editar paciente', [
    campo('Nombre completo', nombre),
    campo('Teléfono (WhatsApp)', tel, 'Ocho dígitos si es de Honduras.'),
    campo('Próximo control', control),
    h('div', { class: 'rapidos ajuste' }, rapido('En 1 mes', 1), rapido('En 3 meses', 3), rapido('En 6 meses', 6), rapido('En 1 año', 12)),
    campo('Notas', notas, 'No anote diagnósticos ni tratamientos aquí.'),
    err
  ], [h('button', { type: 'button', class: 'btn', onclick: cerrarModal }, 'Cancelar'), h('button', { type: 'button', class: 'btn primario', onclick: guardarP }, 'Guardar')]);
}

function formCita(c, preset) {
  if (bloqueada()) { renovar(); return; }
  preset = preset || {};
  const nueva = !c;
  const sel = h('select', { required: true },
    h('option', { value: '' }, 'Elija un paciente'),
    h('option', { value: '__nuevo' }, '+ Paciente nuevo'),
    db.pacientes.slice().sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')).map(p => h('option', { value: p.id }, p.nombre + (p.telefono ? ' · ' + telBonito(p.telefono) : ''))));
  sel.value = c ? c.pacienteId : (preset.pacienteId || (db.pacientes.length ? '' : '__nuevo'));
  const nNombre = h('input', { type: 'text', autocomplete: 'off', maxlength: '80' });
  const nTel = h('input', { type: 'tel', inputmode: 'tel', placeholder: '9999-9999', maxlength: '20' });
  const bloqueNuevo = h('div', null, campo('Nombre del paciente nuevo', nNombre), campo('Teléfono (WhatsApp)', nTel));
  const verNuevo = () => { bloqueNuevo.hidden = sel.value !== '__nuevo'; };
  sel.addEventListener('change', verNuevo); verNuevo();
  const fecha = h('input', { type: 'date', required: true, value: c ? c.fecha : (preset.fecha || hoy()) });
  const hora = h('input', { type: 'time', required: true, step: '300', value: c ? c.hora : '' });
  const motivo = h('input', { type: 'text', maxlength: '60', value: c ? c.motivo || '' : '', placeholder: 'Primera vez, control, procedimiento…' });
  const est = h('select', null, Object.entries(ESTADOS).map(([k, v]) => h('option', { value: k }, v)));
  est.value = c ? c.estado : 'pendiente';
  const err = h('p', { class: 'error', role: 'alert' });
  const guardarC = () => {
    err.textContent = '';
    let pid = sel.value;
    if (!pid) { err.textContent = 'Elija el paciente.'; sel.focus(); return; }
    if (pid === '__nuevo') {
      const n = nNombre.value.trim().replace(/\s+/g, ' ');
      if (!n) { err.textContent = 'Escriba el nombre del paciente nuevo.'; nNombre.focus(); return; }
      if (nTel.value.trim() && !telWa(nTel.value)) { err.textContent = 'Revise el teléfono: 8 dígitos para Honduras.'; nTel.focus(); return; }
    }
    if (!fecha.value) { err.textContent = 'Elija la fecha.'; fecha.focus(); return; }
    if (!/^\d{2}:\d{2}/.test(hora.value)) { err.textContent = 'Elija la hora.'; hora.focus(); return; }
    const hm = hora.value.slice(0, 5);
    const ch = choques(fecha.value, hm, c && c.id).filter(x => est.value === 'pendiente' || est.value === 'confirmada');
    if (ch.length && err.dataset.choque !== fecha.value + hm) {
      const o = paciente(ch[0].pacienteId);
      err.textContent = 'Ya hay una cita a las ' + horaBonita(ch[0].hora) + ' con ' + (o ? o.nombre : 'otro paciente') + '. Toque Guardar otra vez para agendarla igual.';
      err.dataset.choque = fecha.value + hm; return;
    }
    if (pid === '__nuevo') {
      const p = { id: nuevoId(), creado: new Date().toISOString(), nombre: nNombre.value.trim().replace(/\s+/g, ' '), telefono: nTel.value.trim(), proximoControl: '', notas: '' };
      db.pacientes.push(p); pid = p.id;
    }
    const obj = c || { id: nuevoId(), creada: new Date().toISOString(), recordada: false };
    const cambioFecha = c && (c.fecha !== fecha.value || c.hora !== hm);
    obj.pacienteId = pid; obj.fecha = fecha.value; obj.hora = hm; obj.motivo = motivo.value.trim(); obj.estado = est.value;
    if (cambioFecha) { obj.recordada = false; obj.recordadaEn = ''; }
    if (nueva) db.citas.push(obj);
    guardar(); cerrarModal(); aviso(nueva ? 'Cita agendada: ' + fechaCorta(obj.fecha) + ', ' + horaBonita(obj.hora) : 'Cita actualizada');
    estado.dia = obj.fecha; render();
  };
  const acciones = [h('button', { type: 'button', class: 'btn', onclick: cerrarModal }, 'Cancelar'), h('button', { type: 'button', class: 'btn primario', onclick: guardarC }, 'Guardar')];
  if (!nueva) acciones.unshift(h('button', { type: 'button', class: 'btn peligro', onclick: () => confirmar('¿Borrar esta cita?', 'Se borra de la agenda. Si solo se canceló, mejor cambie el estado a "Cancelada" para que cuente en el resumen.', 'Borrar', () => { db.citas = db.citas.filter(x => x.id !== c.id); guardar(); render(); aviso('Cita borrada'); }, true) }, 'Borrar'));
  abrirModal(nueva ? 'Nueva cita' : 'Editar cita', [
    campo('Paciente', sel), bloqueNuevo,
    h('div', { class: 'dos' }, campo('Fecha', fecha), campo('Hora', hora)),
    campo('Motivo (corto)', motivo, 'Sin datos clínicos: basta con "control" o "primera vez".'),
    nueva ? null : campo('Estado', est),
    err
  ], acciones);
}

/* ---------- Vista: Más ---------- */
function vistaMas() {
  const cfg = db.config;
  const consultorio = h('input', { type: 'text', value: cfg.consultorio, maxlength: '60', placeholder: 'Consultorio Dra. Ana López' });
  const medico = h('input', { type: 'text', value: cfg.medico, maxlength: '60', placeholder: 'la Dra. López' });
  const direccion = h('input', { type: 'text', value: cfg.direccion, maxlength: '120', placeholder: 'Edificio, piso y ciudad' });
  const precio = h('input', { type: 'number', inputmode: 'numeric', min: '0', value: cfg.precio, placeholder: '1800' });
  const duracion = h('input', { type: 'number', inputmode: 'numeric', min: '5', max: '240', step: '5', value: cfg.duracion });
  const pr = h('textarea', { maxlength: '600' }, cfg.plantillaRecordatorio);
  const pc = h('textarea', { maxlength: '600' }, cfg.plantillaControl);
  const muestra = { id: 'x', fecha: sumarDias(hoy(), 1), hora: '10:30', pacienteId: '__muestra' };
  const vista1 = h('div', { class: 'vista-previa' }), vista2 = h('div', { class: 'vista-previa' });
  const previa = () => {
    const base = { paciente: 'María', consultorio: consultorio.value || 'el consultorio', medico: medico.value || 'el médico', direccion: direccion.value };
    vista1.textContent = llenar(pr.value, Object.assign({}, base, { cuando: cuando(muestra.fecha), fecha: fechaLarga(muestra.fecha), hora: horaBonita(muestra.hora) }));
    vista2.textContent = llenar(pc.value, base);
  };
  [consultorio, medico, direccion, pr, pc].forEach(x => x.addEventListener('input', previa)); previa();
  const guardarCfg = () => {
    if (!pr.value.trim() || !pc.value.trim()) { aviso('Los mensajes no pueden quedar vacíos.'); return; }
    Object.assign(cfg, { consultorio: consultorio.value.trim(), medico: medico.value.trim(), direccion: direccion.value.trim(), precio: precio.value.trim(), duracion: Math.min(240, Math.max(5, Number(duracion.value) || 30)), plantillaRecordatorio: pr.value.trim(), plantillaControl: pc.value.trim() });
    guardar(); render(); aviso('Datos guardados');
  };
  const archivo = h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: e => { const f = e.target.files[0]; e.target.value = ''; importar(f); } });
  return [
    h('h1', { class: 'titulo', text: 'Más' }),
    h('p', { class: 'sub', text: 'Datos del consultorio, mensajes, PIN y respaldo' }),
    seccion('Consultorio', '', [h('div', { class: 'tarjeta' },
      campo('Nombre del consultorio', consultorio),
      campo('Cómo nombrar al médico en los mensajes', medico, 'Por ejemplo: "la Dra. López".'),
      campo('Dirección', direccion),
      h('div', { class: 'dos' }, campo('Precio de la consulta (L)', precio), campo('Duración de cita (min)', duracion)),
      h('button', { type: 'button', class: 'btn primario ancho', onclick: guardarCfg }, 'Guardar'))]),
    seccion('Mensajes de WhatsApp', '', [h('div', { class: 'tarjeta' },
      h('p', { class: 'detalle', text: 'Puede usar: {paciente} {consultorio} {medico} {direccion} {cuando} {fecha} {hora}' }),
      campo('Recordatorio de cita', pr), vista1,
      h('div', { class: 'espacio' }),
      campo('Invitación a control', pc), vista2,
      h('div', { class: 'acciones' },
        h('button', { type: 'button', class: 'btn chico', onclick: () => { pr.value = PLANTILLA_RECORDATORIO; pc.value = PLANTILLA_CONTROL; previa(); } }, 'Volver al texto original'),
        h('button', { type: 'button', class: 'btn chico primario', onclick: guardarCfg }, 'Guardar mensajes')))]),
    modo === 'prueba' ? seccion('Activar', '', [h('div', { class: 'tarjeta' },
      h('p', { text: 'Está en modo de prueba con pacientes de ejemplo. Al activarla, la agenda queda vacía para sus pacientes reales.' }),
      h('p', { class: 'precio', text: PRECIOS }),
      h('div', { class: 'acciones' },
        h('button', { type: 'button', class: 'btn chico primario', onclick: activar }, 'Activar mi agenda'),
        h('button', { type: 'button', class: 'btn chico', onclick: () => { db = datosEjemplo(); guardar(); estado.vista = 'hoy'; render(); aviso('Ejemplo reiniciado'); } }, 'Reiniciar el ejemplo')))]) : null,
    modo === 'prueba' ? null : seccion('Mensualidad', '', [h('div', { class: 'tarjeta' },
      h('p', { text: 'Agenda de ' + licencia.consultorio + '.' }),
      h('p', { class: modo === 'activa' ? 'detalle' : 'error', text: (modo === 'activa' ? 'Pagado hasta el ' : 'Venció el ') + fechaCorta(licencia.vence) + '.' }),
      h('div', { class: 'acciones' }, h('button', { type: 'button', class: 'btn chico' + (modo === 'activa' ? '' : ' primario'), onclick: renovar }, 'Renovar o pegar código nuevo')))]),
    modo === 'prueba' ? null : seccion('Seguridad', '', [h('div', { class: 'tarjeta' },
      h('p', { text: cfg.pinHash ? 'La app pide PIN al abrirla.' : 'La app no tiene PIN. Cualquiera con su teléfono desbloqueado puede verla.' }),
      h('p', { class: 'detalle', text: 'El PIN evita que otros vean la agenda si deja el teléfono abierto. No cifra los datos: active también el bloqueo de pantalla de su teléfono. Use un PIN distinto al del teléfono y al del banco.' }),
      h('div', { class: 'acciones' },
        h('button', { type: 'button', class: 'btn chico primario', onclick: formPin }, cfg.pinHash ? 'Cambiar PIN' : 'Poner PIN'),
        cfg.pinHash ? h('button', { type: 'button', class: 'btn chico', onclick: () => confirmar('¿Quitar el PIN?', 'La app abrirá sin pedir PIN.', 'Quitar', () => { cfg.pinHash = ''; cfg.pinSalt = ''; cfg.pinIter = 0; guardarIntentos({ fallos: 0, hasta: 0 }); guardar(); render(); aviso('PIN quitado'); }) }, 'Quitar PIN') : null))]),
    modo === 'prueba' ? null : seccion('Respaldo', '', [h('div', { class: 'tarjeta' },
      h('p', { text: cfg.ultimoRespaldo ? 'Último respaldo: ' + fechaCorta(iso(new Date(cfg.ultimoRespaldo))) + '.' : 'Todavía no hay respaldo.' }),
      h('p', { class: 'detalle', text: 'Guarde el archivo en su correo o en Drive. Con él recupera la agenda en otro teléfono. El archivo lleva los nombres y teléfonos de sus pacientes: no lo comparta con nadie. No incluye el PIN.' }),
      h('div', { class: 'acciones' },
        h('button', { type: 'button', class: 'btn chico primario', onclick: exportar }, 'Guardar respaldo'),
        h('button', { type: 'button', class: 'btn chico', onclick: () => archivo.click() }, 'Recuperar respaldo'), archivo))]),
    modo === 'prueba' ? null : seccion('Datos', '', [h('div', { class: 'tarjeta' },
      h('p', { class: 'detalle', text: 'Sus pacientes y citas se guardan solo en este teléfono. Red Digital no los recibe ni los ve.' }),
      h('div', { class: 'acciones' },
        h('button', { type: 'button', class: 'btn chico peligro', onclick: () => confirmar('¿Borrar todo?', 'Se borran pacientes, citas y ajustes de este teléfono. Guarde un respaldo antes si lo necesita. No se puede deshacer.', 'Borrar todo', () => { db = vacio(); guardarIntentos({ fallos: 0, hasta: 0 }); guardar(); estado.vista = 'hoy'; render(); bienvenida(); }, true) }, 'Borrar todo')))]),
    h('p', { class: 'nota', text: 'Agenda del consultorio ' + VERSION + ' · Red Digital Honduras' })
  ];
}

/* ---------- Respaldo ---------- */
function exportar() {
  db.config.ultimoRespaldo = new Date().toISOString();
  const copia = JSON.parse(JSON.stringify(db));
  // El PIN no viaja en el respaldo: el archivo va a correo o Drive, y el PIN puede ser el mismo del teléfono o del banco.
  delete copia.config.pinHash; delete copia.config.pinSalt; delete copia.config.pinIter;
  const blob = new Blob([JSON.stringify({ app: 'agenda-consultorio', version: VERSION, guardado: db.config.ultimoRespaldo, datos: copia }, null, 1)], { type: 'application/json' });
  const nombre = 'respaldo-agenda-' + hoy() + '.json';
  const archivo = new File([blob], nombre, { type: 'application/json' });
  const terminar = () => { guardar(); render(); aviso('Respaldo listo'); };
  if (navigator.canShare && navigator.canShare({ files: [archivo] }) && matchMedia('(pointer:coarse)').matches) {
    navigator.share({ files: [archivo], title: 'Respaldo de la agenda' }).then(terminar).catch(() => {});
    return;
  }
  const a = h('a', { href: URL.createObjectURL(blob), download: nombre });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  terminar();
}
function importar(f) {
  if (!f) return;
  // Se rechaza antes de leerlo: un archivo enorme podría congelar el teléfono.
  if (f.size > LIM.bytes) { aviso('Ese archivo es demasiado grande para ser un respaldo de la agenda. Su agenda no cambió.'); return; }
  const r = new FileReader();
  r.onerror = () => aviso('No se pudo leer el archivo. Su agenda no cambió.');
  r.onload = () => {
    let res = null;
    try {
      const j = JSON.parse(r.result);
      const d = esObj(j) && esObj(j.datos) ? j.datos : j;
      if (valido(d) && d.pacientes.length <= LIM.pacientes && d.citas.length <= LIM.citas) res = limpiar(d, false);
    } catch (e) { res = null; }
    if (!res) { aviso('Ese archivo no es un respaldo de la agenda. Su agenda no cambió.'); return; }
    const n = res.datos;
    const texto = 'Tiene ' + n.pacientes.length + ' pacientes y ' + n.citas.length + ' citas.' +
      (res.descartados ? ' ' + res.descartados + ' registros dañados se dejarán fuera.' : '') +
      ' Reemplaza todo lo que hay ahora en este teléfono.';
    confirmar('¿Recuperar este respaldo?', texto, 'Recuperar', () => {
      // El respaldo no trae PIN: se conserva el PIN que ya tenga este teléfono.
      const c = db.config;
      Object.assign(n.config, { pinHash: c.pinHash, pinSalt: c.pinSalt, pinIter: c.pinIter });
      db = n; guardar(); estado.vista = 'hoy'; render();
      aviso(db.config.pinHash ? 'Respaldo recuperado' : 'Respaldo recuperado. Ponga un PIN en Más.');
    });
  };
  r.readAsText(f);
}

/* ---------- PIN ---------- */
/* El PIN es una pantalla de bloqueo, no cifra los datos.
   Desde 0.2.2 se guarda con PBKDF2 (lento a propósito). Los PIN de 0.2.1 (SHA-256, pinIter = 0)
   se siguen aceptando y se pasan a PBKDF2 la primera vez que se escriben bien. */
const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
async function hashPin(pin, salt, iter) {
  const enc = new TextEncoder();
  if (!iter) return hex(await crypto.subtle.digest('SHA-256', enc.encode(salt + ':' + pin)));
  const k = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: iter }, k, 256));
}
async function fijarPin(pin) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await hashPin(pin, salt, PIN_ITER);
  Object.assign(db.config, { pinSalt: salt, pinHash: hash, pinIter: PIN_ITER });
}
// Intentos fallidos guardados en el teléfono: recargar la página no los reinicia.
// Cada 5 errores, una espera que se duplica: 30 s, 1 min, 2 min… hasta 15 min.
const ESPERA_MAX = 15 * 60000;
function leerIntentos() {
  try {
    const t = JSON.parse(localStorage.getItem(CLAVE_INTENTOS) || '{}');
    const fallos = Number.isInteger(t.fallos) && t.fallos > 0 ? t.fallos : 0;
    // Tope por si el reloj del teléfono se atrasó: nunca más de 15 min desde ahora.
    const hasta = Number.isFinite(t.hasta) ? Math.min(t.hasta, Date.now() + ESPERA_MAX) : 0;
    return { fallos, hasta };
  } catch (e) { return { fallos: 0, hasta: 0 }; }
}
function guardarIntentos(t) { try { localStorage.setItem(CLAVE_INTENTOS, JSON.stringify(t)); } catch (e) { /* sin almacenamiento */ } }
const tiempoTexto = ms => { const s = Math.ceil(ms / 1000); return s < 90 ? s + ' segundos' : Math.ceil(s / 60) + ' minutos'; };
function formPin() {
  const a = h('input', { type: 'password', inputmode: 'numeric', maxlength: '6', autocomplete: 'new-password' });
  const b = h('input', { type: 'password', inputmode: 'numeric', maxlength: '6', autocomplete: 'new-password' });
  const err = h('p', { class: 'error', role: 'alert' });
  abrirModal('PIN de la app', [campo('PIN nuevo (4 a 6 números)', a), campo('Repita el PIN', b), err,
    h('p', { class: 'detalle', text: 'Use un PIN distinto al de su teléfono y al del banco. El PIN tapa la agenda; no cifra los datos. Si lo olvida, solo se recupera la agenda con un respaldo.' })], [
    h('button', { type: 'button', class: 'btn', onclick: cerrarModal }, 'Cancelar'),
    h('button', { type: 'button', class: 'btn primario', onclick: async ev => {
      if (!/^\d{4,6}$/.test(a.value)) { err.textContent = 'Use de 4 a 6 números.'; return; }
      if (a.value !== b.value) { err.textContent = 'Los dos PIN no coinciden.'; return; }
      const btn = ev.currentTarget; btn.disabled = true;
      try { await fijarPin(a.value); } catch (e) { btn.disabled = false; err.textContent = 'Este navegador no pudo guardar el PIN.'; return; }
      guardarIntentos({ fallos: 0, hasta: 0 });
      guardar(); cerrarModal(); render(); aviso('PIN guardado');
    } }, 'Guardar PIN')]);
}
const bloqueo = document.getElementById('bloqueo');
let ocultoDesde = 0, revisando = false;
// Mientras está bloqueada, el resto de la página queda vacío e inerte (ni el teclado ni el lector de pantalla llegan a él).
function fondoInerte(si) { document.querySelectorAll('header.barra, #vista, nav.tabs').forEach(x => { x.inert = si; }); }
function bloquear() {
  if (!db.config.pinHash) return;
  if (modal.open) modal.close();
  bloqueado = true;
  document.getElementById('vista').textContent = '';
  fondoInerte(true);
  bloqueo.hidden = false;
  document.getElementById('bloqueo-pin').value = '';
  document.getElementById('bloqueo-error').textContent = '';
  setTimeout(() => document.getElementById('bloqueo-pin').focus(), 50);
}
function desbloquear() { bloqueado = false; bloqueo.hidden = true; fondoInerte(false); render(); }
document.getElementById('bloqueo-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (revisando) return;
  const inp = document.getElementById('bloqueo-pin'), er = document.getElementById('bloqueo-error');
  const btn = e.target.querySelector('button[type=submit]');
  const t = leerIntentos();
  if (Date.now() < t.hasta) { er.textContent = 'Espere ' + tiempoTexto(t.hasta - Date.now()) + '.'; inp.value = ''; return; }
  const pin = inp.value; inp.value = '';
  const cfg = db.config;
  revisando = true; btn.disabled = true; er.textContent = 'Revisando…';
  let ok = false;
  try { ok = await hashPin(pin, cfg.pinSalt, cfg.pinIter) === cfg.pinHash; } catch (err) { ok = false; }
  revisando = false; btn.disabled = false; er.textContent = '';
  if (ok) {
    guardarIntentos({ fallos: 0, hasta: 0 });
    if (!cfg.pinIter) { try { await fijarPin(pin); guardar(); } catch (err) { /* queda el PIN viejo */ } }
    desbloquear(); return;
  }
  t.fallos++;
  if (t.fallos % 5 === 0) {
    const ms = Math.min(ESPERA_MAX, 30000 * 2 ** (t.fallos / 5 - 1));
    t.hasta = Date.now() + ms;
    er.textContent = 'Demasiados intentos. Espere ' + tiempoTexto(ms) + '.';
  } else er.textContent = 'PIN incorrecto.';
  guardarIntentos(t);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) ocultoDesde = Date.now();
  else if (ocultoDesde && Date.now() - ocultoDesde > MIN_BLOQUEO * 60000) bloquear();
});

/* ---------- Bienvenida y datos de ejemplo ---------- */
function bienvenida() {
  const consultorio = h('input', { type: 'text', maxlength: '60', placeholder: 'Consultorio Dra. Ana López', value: licencia ? licencia.consultorio : '' });
  const medico = h('input', { type: 'text', maxlength: '60', placeholder: 'la Dra. López' });
  const err = h('p', { class: 'error', role: 'alert' });
  abrirModal('Bienvenida', [
    h('p', { text: 'Agende citas y mande el recordatorio del día anterior por WhatsApp con un toque.' }),
    campo('Nombre del consultorio', consultorio),
    campo('Cómo nombrar al médico en los mensajes', medico, 'Por ejemplo: "la Dra. López".'),
    err,
    h('p', { class: 'detalle', text: 'Sus datos se guardan solo en este teléfono.' })
  ], [
    h('button', { type: 'button', class: 'btn primario', onclick: () => {
      if (!consultorio.value.trim()) { err.textContent = 'Escriba el nombre del consultorio.'; consultorio.focus(); return; }
      db.config.consultorio = consultorio.value.trim(); db.config.medico = medico.value.trim();
      guardar(); cerrarModal(); render();
    } }, 'Empezar')
  ]);
}
// Pacientes inventados para el modo prueba (no se guardan en localStorage).
function datosEjemplo() {
  const t = hoy(), m = sumarDias(t, 1);
  const db = vacio();
  Object.assign(db.config, { consultorio: 'Consultorio Vida Sana', medico: 'la Dra. López', direccion: 'Edificio Médico, piso 3, Tegucigalpa', precio: '1800' });
  const P = (nombre, tel, control) => { const p = { id: nuevoId(), creado: new Date().toISOString(), nombre, telefono: tel, proximoControl: control || '', notas: '' }; db.pacientes.push(p); return p.id; };
  const a = P('Ana Martínez', '99990001'), b = P('Carlos Rivera', '99990002'), c = P('Lucía Flores', '99990003', sumarDias(t, 3)),
    d = P('Jorge Mejía', '99990004', sumarDias(t, -5)), e = P('Sofía Castro', '99990005');
  const C = (pid, fecha, hora, motivo, est, rec) => db.citas.push({ id: nuevoId(), creada: new Date().toISOString(), pacienteId: pid, fecha, hora, motivo, estado: est, recordada: !!rec, recordadaEn: rec ? new Date().toISOString() : '' });
  C(a, t, '09:00', 'Control', 'atendida', true); C(e, t, '10:30', 'Primera vez', 'confirmada', true); C(b, t, '15:00', 'Procedimiento', 'pendiente', true);
  C(b, m, '08:30', 'Control', 'pendiente'); C(a, m, '11:00', 'Revisión de resultados', 'pendiente'); C(e, m, '14:00', 'Control', 'confirmada', true);
  C(d, sumarDias(t, -2), '10:00', 'Control', 'ausente', true); C(c, sumarDias(t, -9), '16:00', 'Primera vez', 'atendida', true);
  db.config.ultimoRespaldo = new Date().toISOString();
  return db;
}

/* ---------- Arranque ---------- */
async function iniciar() {
  const m = location.hash.match(/[#&]activar=([A-Za-z0-9_.-]+)/);
  if (m) history.replaceState(null, '', location.pathname + location.search);
  licencia = await verificarCodigo(leerLicencia());
  modo = calcularModo();
  db = modo === 'prueba' ? cargarPrueba() : cargar();
  if (modo !== 'prueba' && db.config.pinHash) bloquear(); // antes de pintar: la agenda no llega a la página sin el PIN
  render();
  if (m) { const e = await aplicarCodigo(m[1]); if (e) aviso(e); }
  if (modo === 'prueba' || bloqueado) return;
  if (!db.config.consultorio && !db.pacientes.length) bienvenida();
}
iniciar();
// Si el enlace de activación se abre con la app ya cargada, solo cambia el "#".
window.addEventListener('hashchange', async () => {
  const m = location.hash.match(/[#&]activar=([A-Za-z0-9_.-]+)/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  const e = await aplicarCodigo(m[1]); if (e) aviso(e);
});
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
// Si cambia el día con la app abierta, refrescar al volver.
let diaVisto = hoy();
document.addEventListener('visibilitychange', () => { if (!document.hidden && hoy() !== diaVisto) { diaVisto = hoy(); render(); } });
