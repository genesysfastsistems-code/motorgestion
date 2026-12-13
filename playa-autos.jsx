import React, { useState, useEffect, useMemo, useRef } from "react";

/* ============================================================
   PLAYA DE AUTOS — Plataforma multi-empresa (prototipo)
   DESARROLLADOR (aparte): crea empresas-cliente, planes, cobros, bloqueo.
   SISTEMA (por empresa): Stock · Clientes · Ventas · Cobranza · IVA · Legal · Ajustes.
   Roles: administrador (todo) y funcionario (permisos elegidos).
   Seguridad: login con Supabase Auth + políticas RLS por empresa (ver supabase-seguridad.sql).
   ============================================================ */

// ---------- Caché local (una por usuario, para no mezclar empresas en un mismo navegador) ----------
const KEY = "playa_autos_v5";
let CACHE_KEY = null;
async function loadDB() { if (!CACHE_KEY) return null; try { const r = await window.storage.get(CACHE_KEY); return r ? JSON.parse(r.value) : null; } catch { return null; } }
async function saveDB(obj) { if (!CACHE_KEY) return; try { await window.storage.set(CACHE_KEY, JSON.stringify(obj)); } catch {} }

// ---------- Supabase ----------
// La clave publicable puede ir en el código: la seguridad la dan el login (Supabase Auth) y las políticas RLS.
const SB_URL = "https://xyrmjbfaakvfnriijiwx.supabase.co";
const SB_KEY = "sb_publishable_jz-Je03pSDgc4dVtH81ZnQ_e8gMdFxL";
const LOGIN_DOMINIO = "motorgestion.app"; // "juan" => juan@motorgestion.app
const SESS_KEY = "mg_session";
const normUser = (u) => String(u || "").trim().toLowerCase().replace(/\s+/g, "");
const aEmail = (u) => { const x = normUser(u); return x.includes("@") ? x : `${x.replace(/[^a-z0-9._-]/g, "-")}@${LOGIN_DOMINIO}`; };

let SB_SESSION = null; // { access_token, refresh_token, expira, user:{id} }
function guardarSesion(perfil) { try { localStorage.setItem(SESS_KEY, JSON.stringify({ refresh_token: SB_SESSION?.refresh_token, user_id: SB_SESSION?.user?.id, perfil })); } catch {} }
function sesionGuardada() { try { return JSON.parse(localStorage.getItem(SESS_KEY) || "null"); } catch { return null; } }
const hdr = (extra) => ({ apikey: SB_KEY, Authorization: "Bearer " + (SB_SESSION?.access_token || SB_KEY), "Content-Type": "application/json", ...(extra || {}) });
function traducirAuth(j) {
  const m = (j && (j.error_description || j.msg || j.message || j.error)) || "";
  if (/invalid login|invalid_grant|credentials/i.test(m)) return "Usuario o contraseña incorrectos";
  if (/not confirmed/i.test(m)) return "La cuenta no está confirmada. En Supabase desactivá Authentication → 'Confirm email'.";
  if (/already registered|already exists/i.test(m)) return "Ese usuario ya existe, elegí otro";
  if (/signups not allowed|signup.*disabled/i.test(m)) return "En Supabase está desactivado el registro de usuarios (Allow new users to sign up).";
  if (/password/i.test(m) && /6|short|weak/i.test(m)) return "La contraseña debe tener al menos 6 caracteres";
  if (/rate limit/i.test(m)) return "Demasiados intentos. Esperá unos minutos.";
  return m || "Error de autenticación";
}
async function authToken(grant, body) {
  const r = await fetch(`${SB_URL}/auth/v1/token?grant_type=${grant}`, { method: "POST", headers: { apikey: SB_KEY, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(traducirAuth(j)); e.auth = true; throw e; }
  SB_SESSION = { access_token: j.access_token, refresh_token: j.refresh_token, expira: Date.now() + (j.expires_in || 3600) * 1000, user: j.user };
  return SB_SESSION;
}
const authLogin = (usuario, password) => authToken("password", { email: aEmail(usuario), password });
async function authRefresh() {
  const rt = SB_SESSION?.refresh_token || sesionGuardada()?.refresh_token;
  if (!rt) { const e = new Error("Sesión vencida"); e.auth = true; throw e; }
  const prev = SB_SESSION?.user;
  await authToken("refresh_token", { refresh_token: rt });
  if (!SB_SESSION.user && prev) SB_SESSION.user = prev;
  const s = sesionGuardada(); guardarSesion(s?.perfil || null);
}
function authLogout() {
  const tok = SB_SESSION?.access_token;
  if (tok) fetch(`${SB_URL}/auth/v1/logout`, { method: "POST", headers: hdr() }).catch(() => {});
  SB_SESSION = null; CACHE_KEY = null;
  try { localStorage.removeItem(SESS_KEY); } catch {}
}
// fetch a Supabase que renueva el token solo
async function sbFetch(path, opt = {}) {
  if (SB_SESSION && SB_SESSION.expira - Date.now() < 120000) { try { await authRefresh(); } catch (e) { if (e.auth) throw e; } }
  let r = await fetch(SB_URL + path, { ...opt, headers: hdr(opt.headers) });
  if (r.status === 401 && SB_SESSION) { await authRefresh(); r = await fetch(SB_URL + path, { ...opt, headers: hdr(opt.headers) }); }
  return r;
}
async function sbError(r) {
  const t = await r.text().catch(() => "");
  let m = t; try { const j = JSON.parse(t); m = j.message || j.msg || j.hint || t; } catch {}
  const e = new Error(r.status === 403 || /row-level security|permission|42501|Sin permiso/i.test(m) ? "Sin permiso para esta operación" : `Error ${r.status}: ${String(m).slice(0, 160)}`);
  e.status = r.status; return e;
}
async function authPerfil() {
  const r = await sbFetch(`/rest/v1/perfiles?user_id=eq.${SB_SESSION.user.id}&select=*`);
  if (!r.ok) throw await sbError(r);
  const j = await r.json();
  return j[0] || null;
}
async function rpc(fn, args) {
  const r = await sbFetch(`/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args || {}) });
  if (!r.ok) throw await sbError(r);
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
// Crea una cuenta en Supabase Auth SIN cerrar la sesión de quien la crea
async function crearCuenta(usuario, password) {
  if (!password || password.length < 6) throw new Error("La contraseña debe tener al menos 6 caracteres");
  const r = await fetch(`${SB_URL}/auth/v1/signup`, { method: "POST", headers: { apikey: SB_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ email: aEmail(usuario), password }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(traducirAuth(j));
  const user = j.user || j;
  if (!user || !user.id || (Array.isArray(user.identities) && user.identities.length === 0)) throw new Error("Ese usuario ya existe, elegí otro");
  return user.id;
}
async function nuevoAcceso({ usuario, password, tenant_id, rol, nombre, permisos }) {
  const user_id = await crearCuenta(usuario, password);
  const r = await sbFetch(`/rest/v1/perfiles`, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ user_id, tenant_id, rol, nombre, usuario: normUser(usuario), email: aEmail(usuario), permisos: permisos || {}, temp: true, bloqueado: false }) });
  if (!r.ok) throw await sbError(r);
  return user_id;
}
async function actualizarPerfil(userId, patch) {
  const r = await sbFetch(`/rest/v1/perfiles?user_id=eq.${userId}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(patch) });
  if (!r.ok) throw await sbError(r);
}
const cambiarClaveDe = (userId, clave) => rpc("mg_cambiar_clave", { p_user: userId, p_clave: clave });
const eliminarAcceso = (userId) => rpc("mg_eliminar_usuario", { p_user: userId });

// ---------- Sincronización por registro ----------
const SYNC_COLS = ["vehiculos", "clientes", "ventas", "usuarios", "caja", "reservas", "notas", "actividad", "cxp", "papelera", "escribania", "suscriptores", "pagosSusc"];
const tenantDe = (col, r) => col === "suscriptores" ? r.id : col === "pagosSusc" ? (r.suscriptorId || null) : (r.tenantId || null);
function hashStr(str) { let h1 = 0xdeadbeef, h2 = 0x41c6ce57; for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); } h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909); return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36); }
function snapshotDb(db) {
  const m = {};
  SYNC_COLS.forEach((col) => (db[col] || []).forEach((r) => { if (r && r.id) m[col + ":" + r.id] = { coleccion: col, tenant_id: tenantDe(col, r), data: r }; }));
  Object.entries(db.cfgs || {}).forEach(([tid, cfg]) => { m["cfgs:" + tid] = { coleccion: "cfgs", tenant_id: tid, data: cfg }; });
  return m;
}
// snap = { pk: { h: hash, t: tenant, u: updated_at de la versión de la nube en la que nos basamos } }
function snapDe(db, prev) { const s = {}; for (const [pk, c] of Object.entries(snapshotDb(db))) { s[pk] = { h: hashStr(JSON.stringify(c.data)), t: c.tenant_id }; const p = prev && prev[pk]; if (p && p.u) s[pk].u = p.u; } return s; }
const marcarU = (snap, rows) => { rows.forEach((r) => { if (snap[r.pk]) snap[r.pk].u = r.updated_at; }); return snap; };
const etiquetaReg = (col, d) => { d = d || {}; const n = d.nombre || d.cliente || [d.marca, d.modelo].filter(Boolean).join(" ") || d.concepto || d.titulo || d.texto || ""; const t = { vehiculos: "Vehículo", clientes: "Cliente", ventas: "Venta", caja: "Movimiento de caja", reservas: "Reserva", notas: "Nota", cxp: "Cuenta por pagar", cfgs: "Ajustes", usuarios: "Usuario", suscriptores: "Empresa", pagosSusc: "Pago de membresía" }[col] || col; return (t + " " + String(n).slice(0, 40)).trim(); };
// Versiones locales que perdieron contra un cambio simultáneo de otro usuario (se guardan para poder recuperarlas)
function guardarConflictos(lista) { try { const prev = JSON.parse(localStorage.getItem("mg_conflictos") || "[]"); const nuevos = lista.map((c) => ({ fecha: new Date().toLocaleString("es-PY"), pk: c.srv.pk, coleccion: c.srv.coleccion, etiqueta: etiquetaReg(c.srv.coleccion, c.local || c.srv.data), local: c.local, nube: c.srv.deleted ? null : c.srv.data })); localStorage.setItem("mg_conflictos", JSON.stringify([...nuevos, ...prev].slice(0, 30))); window.dispatchEvent(new Event("mg-conflictos")); } catch {} }
const textoConflictos = (lista) => lista.length === 1 ? `«${etiquetaReg(lista[0].srv.coleccion, lista[0].local || lista[0].srv.data)}» fue modificado por otro usuario al mismo tiempo: se conservó su versión.` : `${lista.length} registros fueron modificados por otros usuarios al mismo tiempo: se conservaron sus versiones.`;
function leerConflictos() { try { return JSON.parse(localStorage.getItem("mg_conflictos") || "[]"); } catch { return []; } }
async function pushDiff(prevSnap, db) {
  const cur = snapshotDb(db); const rows = []; const nuevo = {}; const now = new Date().toISOString();
  for (const pk in cur) { const c = cur[pk]; const h = hashStr(JSON.stringify(c.data)); nuevo[pk] = { h, t: c.tenant_id }; if (prevSnap[pk] && prevSnap[pk].u) nuevo[pk].u = prevSnap[pk].u; if (!prevSnap[pk] || prevSnap[pk].h !== h) rows.push({ pk, coleccion: c.coleccion, tenant_id: c.tenant_id, data: c.data, deleted: false, updated_at: now }); }
  for (const pk in prevSnap) { if (!(pk in cur)) { const col = pk.slice(0, pk.indexOf(":")); rows.push({ pk, coleccion: col, tenant_id: prevSnap[pk].t || null, data: null, deleted: true, updated_at: now }); } }
  // Conflictos: si otro usuario cambió el registro en la nube después de nuestra última lectura, gana su versión
  const conflictos = []; const enConflicto = new Set();
  const revisar = rows.filter((r) => prevSnap[r.pk] && prevSnap[r.pk].u);
  for (let i = 0; i < revisar.length; i += 60) {
    const lista = revisar.slice(i, i + 60).map((r) => '"' + r.pk.replace(/"/g, "") + '"').join(",");
    const res = await sbFetch(`/rest/v1/registros?pk=in.(${encodeURIComponent(lista)})&select=pk,coleccion,tenant_id,data,deleted,updated_at`);
    if (!res.ok) throw await sbError(res);
    for (const srv of await res.json()) {
      const base = prevSnap[srv.pk];
      if (base && base.u && srv.updated_at > base.u) {
        enConflicto.add(srv.pk); conflictos.push({ srv, local: cur[srv.pk] ? cur[srv.pk].data : null });
        if (srv.deleted) delete nuevo[srv.pk]; else nuevo[srv.pk] = { h: hashStr(JSON.stringify(srv.data)), t: srv.tenant_id, u: srv.updated_at };
      }
    }
  }
  const aSubir = rows.filter((r) => !enConflicto.has(r.pk));
  // por colección y en lotes: si el servidor rechaza una colección (sin permiso), no frena al resto
  const grupos = {}; aSubir.forEach((r) => { (grupos[r.coleccion] = grupos[r.coleccion] || []).push(r); });
  const rechazados = [];
  for (const [col, lote] of Object.entries(grupos)) {
    for (let i = 0; i < lote.length; i += 300) {
      const parte = lote.slice(i, i + 300);
      const r = await sbFetch(`/rest/v1/registros?on_conflict=pk&select=pk,updated_at`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(parte) });
      if (!r.ok) { const e = await sbError(r); if (e.status === 403 || e.status === 401 || e.message.startsWith("Sin permiso")) { rechazados.push(col); break; } throw e; }
      const vuelta = await r.json().catch(() => null); const us = {};
      if (Array.isArray(vuelta)) vuelta.forEach((x) => { us[x.pk] = x.updated_at; });
      parte.forEach((x) => { if (nuevo[x.pk]) { if (us[x.pk]) nuevo[x.pk].u = us[x.pk]; else delete nuevo[x.pk].u; } });
    }
  }
  return { snap: nuevo, count: aSubir.length, rechazados, conflictos };
}
// Trae en páginas de 1000 (límite de Supabase). Con cursor, repasa 60 s hacia atrás para no perder registros que se confirmaron tarde.
async function pullDesde(cursor) {
  const out = []; const PAGE = 1000; let off = 0;
  const desde = cursor ? new Date(new Date(cursor).getTime() - 60000).toISOString() : null;
  const filtro = desde ? `updated_at=gt.${encodeURIComponent(desde)}&` : "";
  for (;;) {
    const r = await sbFetch(`/rest/v1/registros?${filtro}select=pk,coleccion,tenant_id,data,deleted,updated_at&order=updated_at.asc,pk.asc&limit=${PAGE}&offset=${off}`);
    if (!r.ok) throw await sbError(r);
    const j = await r.json(); out.push(...j);
    if (j.length < PAGE) break; off += PAGE;
  }
  return out;
}
// descarta filas que ya tenemos iguales (por el repaso de 60 s)
function filasNuevas(rows, snap) { return rows.filter((row) => { const s = snap[row.pk]; if (row.deleted) return !!s; return !s || s.h !== hashStr(JSON.stringify(row.data)); }); }
function aplicarPull(db, rows) {
  const next = { ...db };
  rows.forEach((row) => {
    if (row.coleccion === "cfgs") { const tid = row.pk.slice(5); const cfgs = { ...(next.cfgs || {}) }; if (row.deleted) delete cfgs[tid]; else cfgs[tid] = row.data; next.cfgs = cfgs; return; }
    const col = row.coleccion; if (!SYNC_COLS.includes(col)) return;
    const id = row.pk.slice(col.length + 1);
    const arr = (next[col] || []).slice(); const idx = arr.findIndex((x) => x.id === id);
    if (row.deleted) { if (idx >= 0) arr.splice(idx, 1); } else { if (idx >= 0) arr[idx] = row.data; else arr.unshift(row.data); }
    next[col] = arr;
  });
  return next;
}
const maxCursor = (rows, prev) => rows.reduce((m, r) => (!m || r.updated_at > m ? r.updated_at : m), prev || null);

const uid = () => Math.random().toString(36).slice(2, 9);
// suma meses sin saltar al mes siguiente (31/01 + 1 mes = 28/02 o 29/02)
const aFecha = (f) => (typeof f === "string" && /^\d{4}-\d{2}-\d{2}$/.test(f)) ? new Date(+f.slice(0, 4), +f.slice(5, 7) - 1, +f.slice(8, 10)) : new Date(f || Date.now());
function sumarMeses(fecha, n) { const d = aFecha(fecha); const dia = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n); const ult = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); d.setDate(Math.min(dia, ult)); return d; }
const fechaISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const tempPass = () => { const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; const v = crypto.getRandomValues(new Uint32Array(8)); return [...v].map((x) => a[x % a.length]).join(""); };
const today = () => fechaISO(new Date()); // fecha local (Paraguay), no UTC
const ahora = () => new Date().toLocaleString("es-PY");
const nf = new Intl.NumberFormat("es-PY");
const money = (v, m) => m === "USD" ? "US$ " + new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(v || 0) : "Gs " + nf.format(Math.round(v || 0));
const toGs = (amt, mon, cfg) => (mon === "USD" ? (amt || 0) * (cfg.cotizacion || 1) : amt || 0);
const diasEntre = (desde, hasta) => Math.max(0, Math.floor((new Date(hasta) - new Date(desde)) / 864e5));
function calcMora(c, tasaMensual) { const dias = diasEntre(c.venc, today()); return { dias, monto: Math.round((c.monto || 0) * ((tasaMensual || 0) / 100 / 30) * dias) }; }

const PROCEDENCIA = ["Iquique (vía Chile)", "Importación directa", "Local"];
const COMBUSTIBLE = ["Nafta", "Diésel", "Flex", "Híbrido", "Eléctrico"];
const CONDICION = ["Excelente", "Muy bueno", "Bueno", "Regular", "Para reparar"];
const GASTOS_FIJOS = [["despacho", "Despacho aduanero"], ["flete", "Flete"], ["taller", "Reparación taller"], ["pintura", "Pintura"], ["escribania", "Escribanía"], ["otros", "Otros"]];
const PERMS = [["inicio", "Inicio"], ["stock", "Stock"], ["taller", "Taller"], ["clientes", "Clientes"], ["reservas", "Reservas"], ["ventas", "Ventas"], ["cobranza", "Cobranza"], ["caja", "Caja"], ["cxp", "Por pagar"], ["fact", "Facturación"], ["reportes", "Reportes"], ["notas", "Notas"], ["legal", "Legal"], ["escribania", "Escribanía"]];
const PLANES = ["Mensual", "Anual", "Único pago"];
const allPerms = () => Object.fromEntries(PERMS.map(([k]) => [k, true]));

const CFG0 = { moneda: "Gs", cotizacion: 7300, cotizacionFecha: null, iva: 10, tasaMora: 3, comision: 0, empresa: { nombre: "", tel: "", dir: "", ciudad: "Ciudad del Este", logo: null } };

async function fetchCotizacion() {
  const fuentes = [
    async () => { const r = await fetch("https://open.er-api.com/v6/latest/USD"); const j = await r.json(); return j && j.rates && j.rates.PYG; },
    async () => { const r = await fetch("https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json"); const j = await r.json(); return j && j.usd && j.usd.pyg; },
    async () => { const r = await fetch("https://api.exchangerate.host/latest?base=USD&symbols=PYG"); const j = await r.json(); return j && j.rates && j.rates.PYG; },
    async () => { const r = await fetch("https://latest.currency-api.pages.dev/v1/currencies/usd.json"); const j = await r.json(); return j && j.usd && j.usd.pyg; },
  ];
  for (const f of fuentes) { try { const v = await f(); if (v && v > 1000) return Math.round(v); } catch {} }
  throw new Error("sin dato");
}

function costoTotal(v) {
  const g = v.gastos || {};
  const base = (+v.precioCompra || 0) + GASTOS_FIJOS.reduce((a, [k]) => a + (+g[k] || 0), 0);
  const extra = (v.gastosExtra || []).reduce((a, x) => a + (+x.monto || 0), 0);
  return base + extra;
}
const margen = (v) => (+v.precioVenta || 0) - costoTotal(v);
const margenPct = (v) => { const c = costoTotal(v); return c ? (margen(v) / c) * 100 : 0; };

// Plan de pagos (sistema francés). "refuerzos": pagos extra [{ fecha, monto }] que descuentan del capital
// su valor presente a la misma tasa; el resto se reparte en cuotas iguales.
function generarPlan(monto, entrega, nCuotas, tasaAnual, fechaBase, refuerzos, cuotaFija) {
  const capital = Math.max(0, monto - entrega);
  const i = (tasaAnual / 100) / 12;
  const d = fechaBase || today();
  const refs = (refuerzos || []).filter((r) => r && r.fecha && +r.monto > 0).map((r) => ({ fecha: r.fecha, monto: Math.round(+r.monto) }));
  const meses = (f) => Math.max(0, diasEntre(d, f) / 30.4375);
  const pvRefs = refs.reduce((a, r) => a + (i === 0 ? r.monto : r.monto / Math.pow(1 + i, meses(r.fecha))), 0);
  const capCuotas = Math.max(0, capital - pvRefs);
  const n = Math.max(1, +nCuotas || 1);
  const cuota = +cuotaFija > 0 ? +cuotaFija : i === 0 ? capCuotas / n : (capCuotas * i) / (1 - Math.pow(1 + i, -n));
  const items = [];
  for (let k = 1; k <= n; k++) items.push({ venc: fechaISO(sumarMeses(d, k)), monto: Math.round(cuota), pagado: false, fechaPago: null, moraPagada: 0, diasAtrasoPago: 0 });
  refs.forEach((r) => items.push({ venc: r.fecha, monto: r.monto, refuerzo: true, pagado: false, fechaPago: null, moraPagada: 0, diasAtrasoPago: 0 }));
  items.sort((a, b) => a.venc.localeCompare(b.venc) || (a.refuerzo ? 1 : 0) - (b.refuerzo ? 1 : 0));
  const plan = items.map((c, k) => ({ n: k + 1, ...c }));
  const totalRefuerzos = refs.reduce((a, r) => a + r.monto, 0);
  return { capital, cuota: Math.round(cuota), plan, totalRefuerzos, excede: pvRefs > capital + 1, noCubre: +cuotaFija > 0 && Math.round(cuota) * n + totalRefuerzos < capital };
}
// "Cuota 3/12" o "Refuerzo 1/2" (los refuerzos se numeran aparte)
function etiquetaCuota(c, plan) {
  const lista = (plan || []).filter((x) => !!x.refuerzo === !!c.refuerzo);
  const k = lista.findIndex((x) => x.n === c.n) + 1;
  return `${c.refuerzo ? "Refuerzo" : "Cuota"} ${k}/${lista.length}`;
}
function deudaVenta(venta, tasaMora, cot) {
  const c1 = cot || 7300;
  const pend = venta.plan.filter((c) => !c.pagado);
  const capital = pend.reduce((a, c) => a + c.monto, 0);
  const abonado = pend.reduce((a, c) => { const ab = c.abonadoGs || 0; return a + (venta.moneda === "USD" ? ab / c1 : ab); }, 0);
  const venc = pend.filter((c) => c.venc < today());
  const mora = venc.reduce((a, c) => a + calcMora(c, tasaMora).monto, 0);
  const total = Math.max(0, capital + mora - abonado);
  return { capital: Math.max(0, capital - abonado), mora, total, vencidas: venc.length, moneda: venta.moneda };
}

// ---------- theme ----------
// Paleta "pista de noche": grafito + plata cepillada + rojo de la marca
const C = { bg: "#15181d", panel: "#1d2128", panel2: "#262b33", border: "#343a44", txt: "#f1f3f6", dim: "#a3abb7", acc: "#e3262e", ok: "#2fbf7a", warn: "#f0a43a", bad: "#ff5d5d", dev: "#8b7cf6", plata: "#c9ced6", accDeep: "#a8161d", hi: "#ffffff" };
const FONT = "'Barlow', system-ui, -apple-system, 'Segoe UI', sans-serif";
const FONT_C = "'Barlow Semi Condensed', 'Barlow', system-ui, sans-serif";
const METAL = "linear-gradient(145deg, #50575f 0%, #2c3138 48%, #3a4048 100%)";
const BGGRAD = `radial-gradient(1000px 520px at 105% -12%, rgba(227,38,46,.10), transparent 62%), repeating-linear-gradient(135deg, rgba(255,255,255,.014) 0 2px, transparent 2px 6px), ${C.bg}`;
const box = { background: C.panel, border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: "0 1px 0 rgba(255,255,255,.03) inset, 0 6px 18px rgba(0,0,0,.18)" };
function Btn({ children, onClick, kind = "def", small, style }) {
  const grad = { acc: "linear-gradient(180deg, #f0434a 0%, #e3262e 45%, #c11b23 100%)", ok: "linear-gradient(180deg, #3fd08b 0%, #2fbf7a 50%, #239a62 100%)", dev: "linear-gradient(180deg, #9d90fa 0%, #8b7cf6 50%, #6e5de0 100%)" };
  const bg = grad[kind] || (kind === "ghost" ? "transparent" : C.panel2);
  const colored = !!grad[kind];
  return <button onClick={onClick} style={{ background: bg, color: kind === "ghost" ? C.plata : "#fff", border: `1px solid ${colored ? "rgba(0,0,0,.25)" : C.border}`, borderRadius: 8, padding: small ? "6px 11px" : "9px 16px", cursor: "pointer", fontSize: small ? 12.5 : 13.5, fontWeight: 600, fontFamily: FONT, letterSpacing: 0.1, boxShadow: colored ? "0 1px 0 rgba(255,255,255,.22) inset, 0 3px 10px rgba(0,0,0,.3)" : "none", ...style }}>{children}</button>;
}
const Field = ({ label, children }) => <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: C.dim }}>{label}{children}</label>;
const inp = { background: "#121418", border: `1px solid ${C.border}`, borderRadius: 7, color: C.txt, padding: "9px 11px", fontSize: 13.5, fontFamily: FONT, width: "100%", boxSizing: "border-box" };
const SubT = ({ children }) => <div style={{ fontSize: 13, fontWeight: 600, color: C.plata, margin: "12px 0 6px", display: "flex", alignItems: "center", gap: 8 }}><span style={{ width: 3, height: 13, background: C.acc, borderRadius: 2 }} />{children}</div>;
const Kpi = ({ t, v, c, onClick }) => <div onClick={onClick} className={onClick ? "kpi-click" : ""} style={{ ...box, padding: 14, borderTop: `3px solid ${c || C.plata}`, cursor: onClick ? "pointer" : "default", position: "relative" }}><div style={{ fontSize: 12.5, color: C.dim, fontWeight: 500 }}>{t}</div><div style={{ fontSize: 24, fontWeight: 700, fontFamily: FONT_C, color: c || C.txt, marginTop: 2, letterSpacing: 0.2, fontVariantNumeric: "tabular-nums" }}>{v}</div>{onClick && <div style={{ position: "absolute", top: 12, right: 12, color: C.dim, fontSize: 14 }}>›</div>}</div>;
const Rows = ({ rows }) => <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>{rows.map(([k, val], i) => <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}><span style={{ color: C.dim }}>{k}</span><span>{val}</span></div>)}</div>;
const Empty = ({ t }) => <div style={{ ...box, padding: 34, textAlign: "center", color: C.dim }}><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke={C.border} strokeWidth="1.6" style={{ marginBottom: 8 }}><path d="M3 8l9-5 9 5v8l-9 5-9-5V8z" /><path d="M3 8l9 5 9-5M12 13v9" strokeLinecap="round" strokeLinejoin="round" /></svg><div style={{ fontSize: 14 }}>{t}</div></div>;
function Titulo({ icon, children, sub }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 11, marginBottom: 16 }}>
      <div style={{ width: 42, height: 42, borderRadius: 11, background: METAL, border: "1px solid #5b626b", color: C.acc, display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 1px 0 rgba(255,255,255,.18) inset, 0 4px 12px rgba(0,0,0,.35)" }}><Ico name={icon} size={21} /></div>
      <div><div style={{ fontSize: 24, fontWeight: 700, fontFamily: FONT_C, lineHeight: 1.05, letterSpacing: 0.2 }}>{children}</div>{sub && <div style={{ fontSize: 13, color: C.dim, marginTop: 2 }}>{sub}</div>}</div>
    </div>
  );
}
const th = { padding: "10px 12px", fontWeight: 600, fontSize: 12.5, color: C.plata };
const td = { padding: "10px 12px" };
const Modal = ({ children, onClose, w = 720 }) => <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50, padding: 20 }}><div style={{ ...box, background: C.panel, width: w, maxWidth: "100%", maxHeight: "90vh", overflow: "auto", padding: 22, borderTop: `3px solid ${C.acc}` }}>{children}</div></div>;
// Achica una imagen (logo) antes de guardarla, para que la sincronización y los PDF sean livianos
const achicarImagen = (file, max = 400) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onerror = () => rej(new Error("No se pudo leer la imagen"));
  r.onload = () => { const img = new Image(); img.onerror = () => rej(new Error("Formato de imagen no válido")); img.onload = () => {
    const k = Math.min(1, max / Math.max(img.width, img.height)); const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); const w = c.toDataURL("image/webp", 0.85); res(w.startsWith("data:image/webp") ? w : c.toDataURL("image/png"));
  }; img.src = r.result; };
  r.readAsDataURL(file);
});
const readFile = (file) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(file); });
function CarIcon({ size = 20, color = "#fff", wheel = "#123a86", glass = "#1e63d6" }) {
  const h = Math.round(size * 30 / 48);
  return (
    <svg viewBox="0 0 48 30" width={size} height={h} style={{ display: "block" }}>
      <path d="M4.5 19.6c0-1.9 1-3 2.9-3.3l2.8-.4 3.1-4.2c.9-1.2 1.9-1.9 3.1-1.9h9c1.3 0 2.5.6 3.3 1.6l3.4 4.4 3.5.7c1.9.4 3.1 1.7 3.1 3.5v1.3c0 .8-.6 1.4-1.4 1.4h-2.1a5 5 0 0 0-9.8 0H17.8a5 5 0 0 0-9.8 0H5.9c-.8 0-1.4-.6-1.4-1.4v-1.4z" fill={color} />
      <path d="M16.3 11.9c.5-.7 1.2-1.1 2.1-1.1h7.9c.9 0 1.7.4 2.3 1.1l2.6 3.2H13.8l2.5-3.2z" fill={glass} />
      <circle cx="13" cy="21.6" r="4.5" fill={color} /><circle cx="13" cy="21.6" r="2" fill={wheel} />
      <circle cx="33" cy="21.6" r="4.5" fill={color} /><circle cx="33" cy="21.6" r="2" fill={wheel} />
    </svg>
  );
}
function Ico({ name, size = 16 }) {
  const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" };
  const paths = {
    inicio: <><path d="M4 13h6V4H4zM14 20h6v-9h-6zM14 8h6V4h-6zM4 20h6v-3H4z" /></>,
    stock: <><path d="M3.5 15.5v-3.2l2.2-.6 2.4-3.6c.4-.6 1-.9 1.7-.9h5.3c.7 0 1.3.3 1.7.8l2.7 3.4 1.6.4c.5.1.9.6.9 1.1v2.6h-2" /><path d="M9.5 15.5h5" /><circle cx="7" cy="16" r="2" /><circle cx="17" cy="16" r="2" /><path d="M8.6 11.5h10" /></>,
    taller: <><path d="M14.7 6.3a4 4 0 0 0-5.3 5.3L3.8 17.2a1.6 1.6 0 0 0 2.3 2.3l5.6-5.6a4 4 0 0 0 5.3-5.3l-2.4 2.4-2.1-.4-.4-2.1z" /></>,
    clientes: <><circle cx="9" cy="8.5" r="3.2" /><path d="M3.5 19.5c.4-3.2 2.7-5 5.5-5s5.1 1.8 5.5 5" /><path d="M15.5 5.6a3 3 0 0 1 0 5.8M17.5 14.8c1.7.6 2.8 2.2 3 4.7" /></>,
    reservas: <><rect x="4" y="5" width="16" height="15" rx="2" /><path d="M8 3v4M16 3v4M4 10h16" /><path d="M9.5 14.5l1.8 1.8 3.4-3.4" /></>,
    ventas: <><path d="M3 12.5l8.5-8.5H20v8.5L11.5 21z" /><circle cx="15.8" cy="8.2" r="1.4" /></>,
    cobranza: <><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M3 10h18" /><path d="M7 15h3" /></>,
    caja: <><path d="M5 10h14l1 10H4z" /><path d="M8 10V6h8v4" /><path d="M10 6V4h4v2" /><path d="M8 14h2M12 14h2M8 17h8" /></>,
    cxp: <><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z" /><path d="M9 8h6M9 11.5h6" /><path d="M12 14.5v3M10.5 16l1.5 1.5 1.5-1.5" /></>,
    fact: <><path d="M7 3h7l4 4v14H7z" /><path d="M14 3v4h4" /><path d="M10 12h5M10 15.5h5" /></>,
    reportes: <><path d="M4 20h16" /><path d="M6.5 16.5v-4M11 16.5V8M15.5 16.5v-6M20 16.5V5" /></>,
    notas: <><path d="M5 4h14v11l-5 5H5z" /><path d="M14 20v-5h5" /><path d="M8.5 8.5h7M8.5 12h4" /></>,
    legal: <><path d="M12 4v16M7 20h10" /><path d="M5 8h14" /><path d="M5 8l-2.5 6a2.8 2.8 0 0 0 5 0zM19 8l-2.5 6a2.8 2.8 0 0 0 5 0z" /></>,
    escribania: <><path d="M9 4h6v4.5l2.5 3.5h-11L9 8.5z" /><path d="M5 15h14v3H5z" /><path d="M7 21h10" /></>,
    log: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
    papelera: <><path d="M4.5 7h15" /><path d="M9.5 7V4.5h5V7" /><path d="M6.5 7l1 13h9l1-13" /><path d="M10 11v5.5M14 11v5.5" /></>,
    cfg: <><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></>,
    menu: <path d="M4 7h16M4 12h16M4 17h16" />,
    salir: <><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" /><path d="M10 16l-4-4 4-4M6 12h10" /></>,
    nube: <path d="M7 18h10.5a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.5 9.2 4.5 4.5 0 0 0 7 18z" />,
    campana: <><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></>,
    dolar: <><path d="M15.5 8.5c-.5-1.3-1.9-2-3.5-2-2 0-3.5 1-3.5 2.6 0 3.6 7 2 7 5.8 0 1.6-1.5 2.6-3.5 2.6-1.7 0-3.1-.8-3.6-2.1" /><path d="M12 4.5v2M12 17.5v2" /></>,
    cerrar: <path d="M6 6l12 12M18 6L6 18" />,
  };
  return <svg viewBox="0 0 24 24" width={size} height={size} {...p} style={{ display: "block", flexShrink: 0 }}>{paths[name] || null}</svg>;
}
function Marca({ size = 22, tagline = false, center = false }) {
  const mark = Math.round(size * 1.05);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, alignItems: center ? "center" : "flex-start" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
        <img src="./icon-192.png" alt="" style={{ width: Math.round(mark * 1.45), height: Math.round(mark * 1.45), display: "block", filter: "drop-shadow(0 2px 6px rgba(0,0,0,.45))" }} />
        <div style={{ fontWeight: 700, fontStyle: "italic", fontFamily: FONT_C, fontSize: Math.round(size * 1.12), letterSpacing: 0.2, lineHeight: 1 }}><span style={{ color: C.plata }}>Motor</span><span style={{ color: C.acc }}>Gestión</span></div>
      </div>
      {tagline && <div style={{ fontSize: Math.max(11, Math.round(size * 0.42)), color: C.dim, letterSpacing: 0.3 }}>Tu playa de autos, bajo control</div>}
    </div>
  );
}

// ============================================================ APP (router auth)
const DB0 = { suscriptores: [], vehiculos: [], clientes: [], ventas: [], usuarios: [], caja: [], reservas: [], pagosSusc: [], notas: [], actividad: [], cxp: [], papelera: [], escribania: [], cfgs: {} };
let AUDIT = { usuario: "", tid: null };
function auditar(setDb, accion, detalle) {
  const { usuario, tid } = AUDIT;
  setDb((s) => ({ ...s, actividad: [{ id: uid(), tenantId: tid, usuario: usuario || "—", accion, detalle: detalle || "", ts: new Date().toISOString() }, ...(s.actividad || [])].slice(0, 3000) }));
}

export default function App() {
  const [db, setDb] = useState(DB0);
  const [ready, setReady] = useState(false);       // datos del usuario cargados
  const [arranque, setArranque] = useState(true);  // intentando recuperar sesión guardada
  const [auth, setAuth] = useState(null);
  const [mustChange, setMustChange] = useState(false);
  const [msgLogin, setMsgLogin] = useState("");
  const [nube, setNube] = useState({ estado: "idle", fecha: null, aviso: "" });
  const dbRef = useRef(DB0); dbRef.current = db;
  const dirtyRef = useRef(false);
  const editRef = useRef(0); // cuenta los cambios locales (para no perder los que se hacen mientras se sube)
  const applyingRef = useRef(false);
  const snapRef = useRef({});
  const cursorRef = useRef(null);
  const pushTimer = useRef(); const pollTimer = useRef(); const busyRef = useRef(false);
  const persistir = (d) => saveDB({ v: 5, db: d || dbRef.current, snap: snapRef.current, cursor: cursorRef.current });
  const okNube = (aviso) => setNube({ estado: aviso ? "error" : "ok", fecha: new Date().toLocaleString("es-PY"), aviso: aviso || "" });

  // Prepara la sesión: caché local del usuario + cambios pendientes + datos nuevos de la nube
  const neg = (msg) => { const e = new Error(msg); e.auth = true; return e; };
  const iniciar = async (perfil, userId, offline) => {
    if (!perfil) throw neg("Tu cuenta no tiene un perfil asignado. Contactá al proveedor.");
    if (perfil.bloqueado) throw neg("Usuario bloqueado. Contactá al administrador.");
    CACHE_KEY = KEY + ":" + userId;
    const cache = await loadDB();
    let base = cache && cache.db ? { ...DB0, ...cache.db } : { ...DB0 };
    snapRef.current = (cache && cache.snap) || {}; cursorRef.current = (cache && cache.cursor) || null;
    let aviso = "";
    if (!offline) {
      try {
        if (cache && cache.snap) {
          const res = await pushDiff(snapRef.current, base); snapRef.current = res.snap;
          if (res.rechazados.length) aviso = "Sin permiso para guardar: " + res.rechazados.join(", ");
          if (res.conflictos.length) { guardarConflictos(res.conflictos); base = aplicarPull(base, res.conflictos.map((c) => c.srv)); aviso = textoConflictos(res.conflictos); }
        }
        const rows = await pullDesde(cursorRef.current);
        const nuevas = cursorRef.current ? filasNuevas(rows, snapRef.current) : rows;
        if (!cursorRef.current) base = aplicarPull({ ...DB0 }, rows); else if (nuevas.length) base = aplicarPull(base, nuevas);
        cursorRef.current = maxCursor(rows, cursorRef.current);
        snapRef.current = marcarU(snapDe(base, snapRef.current), rows);
        okNube(aviso);
      } catch (e) { if (e.auth) throw e; setNube({ estado: "error", fecha: null, aviso: e.message }); }
    } else setNube({ estado: "error", fecha: null, aviso: "Sin conexión: trabajando con los datos de este dispositivo" });
    try { if (perfil.rol !== "dev") localStorage.removeItem("playa_autos_v4"); } catch {} // caché vieja con datos de todas las empresas
    let a;
    if (perfil.rol === "dev") a = { modo: "dev", nombre: perfil.nombre || perfil.email || "Desarrollador", userId };
    else {
      const susc = base.suscriptores.find((s) => s.id === perfil.tenant_id);
      if (!susc && !offline) throw neg("La empresa de tu cuenta no existe o fue eliminada. Contactá al proveedor.");
      if (susc && susc.bloqueado) throw neg("Cuenta bloqueada. Contactá al proveedor del sistema.");
      if (susc && susc.vence && susc.plan !== "Único pago" && susc.vence < today()) throw neg("Membresía vencida. Contactá al proveedor.");
      const admin = perfil.rol === "admin";
      a = { modo: "sistema", tenantId: perfil.tenant_id, user: perfil.usuario || perfil.email, nombre: perfil.nombre || (susc && susc.nombre) || perfil.usuario, rol: admin ? "admin" : "funcionario", permisos: admin ? allPerms() : (perfil.permisos || {}), userId };
    }
    guardarSesion(perfil);
    applyingRef.current = true; setDb(base); persistir(base);
    setMustChange(!!perfil.temp);
    setAuth(a); setReady(true);
  };

  const login = async (usuario, clave) => {
    await authLogin(usuario, clave);
    const perfil = await authPerfil();
    try { await iniciar(perfil, SB_SESSION.user.id, false); }
    catch (e) { authLogout(); throw e; }
  };

  // Al abrir: recuperar la sesión guardada (o seguir sin internet con la última sesión)
  useEffect(() => {
    (async () => {
      const s = sesionGuardada();
      if (s && s.refresh_token && s.user_id) {
        try { await authRefresh(); const perfil = await authPerfil(); await iniciar(perfil, s.user_id, false); }
        catch (e) {
          if (!e.auth && e.status === undefined && s.perfil) { SB_SESSION = { refresh_token: s.refresh_token, expira: 0, user: { id: s.user_id } }; try { await iniciar(s.perfil, s.user_id, true); } catch { authLogout(); } }
          else { authLogout(); setMsgLogin(e.message); }
        }
      }
      setArranque(false);
    })();
  }, []);

  const empujar = async () => {
    if (busyRef.current || !SB_SESSION) return; busyRef.current = true;
    setNube((n) => ({ ...n, estado: "subiendo" }));
    const ver = editRef.current;
    try {
      const res = await pushDiff(snapRef.current, dbRef.current);
      snapRef.current = res.snap; dirtyRef.current = editRef.current !== ver;
      if (res.conflictos.length) {
        guardarConflictos(res.conflictos);
        applyingRef.current = true; setDb(aplicarPull(dbRef.current, res.conflictos.map((c) => c.srv)));
        alert(textoConflictos(res.conflictos) + "\n\nTu versión quedó guardada en Ajustes → Nube → Conflictos.");
      }
      persistir();
      okNube(res.rechazados.length ? "Sin permiso para guardar: " + res.rechazados.join(", ") : "");
    } catch (e) { setNube((n) => ({ ...n, estado: "error", aviso: e.message })); }
    busyRef.current = false;
  };

  useEffect(() => {
    if (!ready) return;
    persistir(db);
    if (applyingRef.current) { applyingRef.current = false; return; }
    dirtyRef.current = true; editRef.current++;
    clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(empujar, 3000);
    return () => clearTimeout(pushTimer.current);
  }, [db, ready]);

  useEffect(() => {
    if (!ready) return;
    pollTimer.current = setInterval(async () => {
      if (busyRef.current || !SB_SESSION) return;
      if (dirtyRef.current) { empujar(); return; } // reintenta lo pendiente (p. ej. al volver internet)
      busyRef.current = true;
      try {
        const rows = await pullDesde(cursorRef.current);
        const nuevas = filasNuevas(rows, snapRef.current);
        if (nuevas.length && dirtyRef.current) { busyRef.current = false; return; } // hay cambios locales: primero se suben, después se vuelve a leer
        cursorRef.current = maxCursor(rows, cursorRef.current);
        if (nuevas.length) {
          const next = aplicarPull(dbRef.current, nuevas);
          snapRef.current = marcarU(snapDe(next, snapRef.current), rows);
          applyingRef.current = true; setDb(next);
        } else marcarU(snapRef.current, rows);
        persistir();
        setNube((n) => n.estado === "ok" ? n : { estado: "ok", fecha: new Date().toLocaleString("es-PY"), aviso: "" });
      } catch (e) { if (e.auth) { busyRef.current = false; salir(true); return; } setNube((n) => ({ ...n, estado: "error", aviso: e.message })); }
      busyRef.current = false;
    }, 15000);
    return () => clearInterval(pollTimer.current);
  }, [ready]);

  const restaurarNube = async () => {
    if (dirtyRef.current && !confirm("Hay cambios de este dispositivo que todavía no se subieron y se perderán. ¿Continuar?")) return;
    try {
      const rows = await pullDesde(null);
      if (!rows || !rows.length) { alert("No hay datos en la nube todavía."); return; }
      if (!confirm("¿Reemplazar los datos de este dispositivo por los de la nube?")) return;
      const next = aplicarPull({ ...DB0 }, rows);
      cursorRef.current = maxCursor(rows);
      snapRef.current = marcarU(snapDe(next), rows);
      dirtyRef.current = false; applyingRef.current = true; setDb(next);
      okNube();
      alert("Datos actualizados desde la nube.");
    } catch (e) { alert("No se pudo traer: " + e.message); }
  };
  const subirNubeManual = async () => { await empujar(); };
  const cloud = { nube, restaurarNube, subirNubeManual };

  const salir = async (vencida) => {
    clearTimeout(pushTimer.current); clearInterval(pollTimer.current);
    if (!vencida && dirtyRef.current) await empujar();
    authLogout();
    snapRef.current = {}; cursorRef.current = null; dirtyRef.current = false;
    applyingRef.current = true; setReady(false); setAuth(null); setMustChange(false); setDb(DB0);
    if (vencida) setMsgLogin("Tu sesión venció o fue bloqueada. Ingresá de nuevo.");
  };

  if (arranque) return <div style={{ background: C.bg, color: C.dim, minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>Cargando…</div>;
  if (!auth || !ready) return <Login onLogin={login} msg={msgLogin} />;
  if (mustChange) return <CambiarPass auth={auth} onDone={() => setMustChange(false)} onLogout={() => salir()} />;
  if (auth.modo === "dev") return <DevApp db={db} setDb={setDb} auth={auth} onLogout={() => salir()} cloud={cloud} />;
  return <Sistema db={db} setDb={setDb} auth={auth} onLogout={() => salir()} cloud={cloud} />;
}

function Login({ onLogin, msg }) {
  const [u, setU] = useState(""); const [p, setP] = useState(""); const [err, setErr] = useState(msg || ""); const [cargando, setCargando] = useState(false);
  const entrar = async () => {
    if (cargando) return;
    setErr("");
    if (!u.trim() || !p) return setErr("Ingresá usuario (o email) y contraseña");
    setCargando(true);
    try { await onLogin(u, p); }
    catch (e) { setErr(/failed to fetch|network|load failed/i.test(e.message) ? "Sin conexión a internet" : (e.message || "No se pudo iniciar sesión")); setCargando(false); }
  };
  const key = (e) => e.key === "Enter" && entrar();
  return (
    <div style={{ background: BGGRAD, minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: FONT, padding: 16, boxSizing: "border-box" }}>
      <div style={{ ...box, padding: 30, width: 370, maxWidth: "100%", boxSizing: "border-box", borderTop: `3px solid ${C.acc}`, background: "linear-gradient(180deg, #20242b 0%, #191c22 100%)", boxShadow: "0 24px 70px rgba(0,0,0,.55)" }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", marginBottom: 6 }}>
          <img src="./logo.webp" alt="MotorGestión" style={{ width: 190, height: 190, maxWidth: "70%", objectFit: "contain", filter: "drop-shadow(0 8px 24px rgba(0,0,0,.55))" }} />
          <div style={{ fontSize: 12, color: C.dim, letterSpacing: 0.3, marginTop: 4 }}>Tu playa de autos, bajo control</div>
        </div>
        <div style={{ textAlign: "center", color: C.dim, fontSize: 12, marginBottom: 18 }}>Acceso al sistema</div>
        <div style={{ display: "grid", gap: 12 }}>
          <Field label="Usuario o email"><input style={inp} autoComplete="username" autoCapitalize="none" value={u} onChange={(e) => setU(e.target.value)} onKeyDown={key} /></Field>
          <Field label="Contraseña"><input type="password" autoComplete="current-password" style={inp} value={p} onChange={(e) => setP(e.target.value)} onKeyDown={key} /></Field>
          {err && <div style={{ color: C.bad, fontSize: 12 }}>{err}</div>}
          <Btn kind="acc" onClick={entrar} style={{ marginTop: 6 }}>{cargando ? "Ingresando…" : "Ingresar"}</Btn>
        </div>
        <div style={{ color: C.dim, fontSize: 11, marginTop: 14, textAlign: "center" }}>Empresas, funcionarios y desarrollador ingresan por acá.</div>
      </div>
    </div>
  );
}
function CambiarPass({ auth, onDone, onLogout }) {
  const [p1, setP1] = useState(""); const [p2, setP2] = useState(""); const [err, setErr] = useState(""); const [cargando, setCargando] = useState(false);
  const guardar = async () => {
    setErr("");
    if (p1.length < 6) return setErr("Mínimo 6 caracteres");
    if (p1 !== p2) return setErr("Las contraseñas no coinciden");
    setCargando(true);
    try { await cambiarClaveDe(auth.userId, p1); const s = sesionGuardada(); if (s && s.perfil) guardarSesion({ ...s.perfil, temp: false }); onDone(); }
    catch (e) { setErr("No se pudo cambiar: " + e.message); }
    setCargando(false);
  };
  return (
    <div style={{ background: BGGRAD, minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: FONT, padding: 16, boxSizing: "border-box" }}>
      <div style={{ ...box, padding: 30, width: 370, maxWidth: "100%", boxSizing: "border-box", borderTop: `3px solid ${C.acc}` }}>
        <div style={{ marginBottom: 12 }}><Marca size={18} /></div>
        <div style={{ fontWeight: 800, fontSize: 18, marginBottom: 4 }}>Cambiá tu contraseña</div>
        <div style={{ color: C.dim, fontSize: 12, marginBottom: 18 }}>Tu contraseña es temporal. Definí una nueva para empezar a usar el sistema.</div>
        <div style={{ display: "grid", gap: 12 }}>
          <Field label="Nueva contraseña"><input type="password" autoComplete="new-password" style={inp} value={p1} onChange={(e) => setP1(e.target.value)} /></Field>
          <Field label="Repetir contraseña"><input type="password" autoComplete="new-password" style={inp} value={p2} onChange={(e) => setP2(e.target.value)} /></Field>
          {err && <div style={{ color: C.bad, fontSize: 12 }}>{err}</div>}
          <Btn kind="acc" onClick={guardar} style={{ marginTop: 6 }}>{cargando ? "Guardando…" : "Guardar y continuar"}</Btn>
          <Btn kind="ghost" onClick={onLogout}>Salir</Btn>
        </div>
      </div>
    </div>
  );
}

// ============================================================ DESARROLLADOR (app aparte)
function DevApp({ db, setDb, auth, onLogout, cloud }) {
  const [f, setF] = useState({ nombre: "", whatsapp: "", direccion: "", user: "", plan: "Mensual", monto: "", moneda: "Gs", inicio: today(), logo: null });
  const logoNuevoRef = useRef(); const logoEmpRef = useRef(); const [logoPara, setLogoPara] = useState(null);
  const elegirLogoNuevo = (e) => { const file = e.target.files[0]; e.target.value = ""; if (file) achicarImagen(file).then((d) => setF((x) => ({ ...x, logo: d }))).catch((err) => alert(err.message)); };
  const cambiarLogoEmpresa = (e) => {
    const file = e.target.files[0]; e.target.value = ""; const id = logoPara; if (!file || !id) return;
    achicarImagen(file).then((d) => setDb((s) => { const c = s.cfgs[id] || CFG0; return { ...s, cfgs: { ...s.cfgs, [id]: { ...c, empresa: { ...(c.empresa || CFG0.empresa), logo: d } } } }; })).catch((err) => alert(err.message));
  };
  const [creada, setCreada] = useState(null);
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const calcVence = (plan, inicio) => plan === "Mensual" ? fechaISO(sumarMeses(inicio, 1)) : plan === "Anual" ? fechaISO(sumarMeses(inicio, 12)) : null;
  const [creando, setCreando] = useState(false);
  const crear = async () => {
    if (creando) return;
    if (!f.nombre) return alert("Ingresá el nombre de la empresa/cliente");
    const user = normUser(f.user || f.nombre.split(" ")[0]);
    if (!user) return alert("Definí un usuario");
    if (db.suscriptores.some((s) => s.user === user)) return alert("Ese usuario ya existe, elegí otro");
    const tp = tempPass(); const id = uid();
    setCreando(true);
    let authId;
    try { authId = await nuevoAcceso({ usuario: user, password: tp, tenant_id: id, rol: "admin", nombre: f.nombre }); }
    catch (e) { setCreando(false); return alert("No se pudo crear el acceso: " + e.message); }
    setCreando(false);
    setDb((s) => ({
      ...s,
      suscriptores: [{ id, nombre: f.nombre, whatsapp: f.whatsapp, direccion: f.direccion, user, authId, plan: f.plan, monto: +f.monto || 0, moneda: f.moneda, inicio: f.inicio, vence: calcVence(f.plan, f.inicio), bloqueado: false, creado: today() }, ...s.suscriptores],
      cfgs: { ...s.cfgs, [id]: { ...CFG0, empresa: { nombre: f.nombre, tel: f.whatsapp, dir: f.direccion, ciudad: "", logo: f.logo || null } } },
    }));
    setCreada({ user, pass: tp });
    setF({ nombre: "", whatsapp: "", direccion: "", user: "", plan: "Mensual", monto: "", moneda: "Gs", inicio: today() });
  };
  const upd = (id, patch) => setDb((s) => ({ ...s, suscriptores: s.suscriptores.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
  // Clave: si la empresa todavía no tiene acceso en la nube (cuentas viejas), se crea; si ya tiene, se cambia.
  const cambiarClave = async (susc) => {
    const np = prompt((susc.authId ? "Nueva contraseña temporal para " : "Crear acceso en la nube para ") + susc.nombre + " (mínimo 6 caracteres):", tempPass());
    if (!np) return; if (np.length < 6) return alert("Mínimo 6 caracteres");
    try {
      if (susc.authId) await cambiarClaveDe(susc.authId, np);
      else { const authId = await nuevoAcceso({ usuario: susc.user, password: np, tenant_id: susc.id, rol: "admin", nombre: susc.nombre }); upd(susc.id, { authId }); }
      setCreada({ user: susc.user, pass: np });
    } catch (e) { alert("No se pudo: " + e.message); }
  };
  const eliminar = async (susc) => {
    if (!confirm(`¿Eliminar a "${susc.nombre}" y TODOS sus datos (autos, clientes, ventas, caja, usuarios)? No se puede deshacer.`)) return;
    try { await rpc("mg_eliminar_empresa", { p_tenant: susc.id }); } catch (e) { if (!confirm("No se pudieron borrar los accesos de la nube (" + e.message + "). ¿Borrar igual los datos?")) return; }
    const fuera = (arr) => (arr || []).filter((x) => x.tenantId !== susc.id);
    setDb((s) => { const cfgs = { ...s.cfgs }; delete cfgs[susc.id]; return { ...s, suscriptores: s.suscriptores.filter((x) => x.id !== susc.id), pagosSusc: (s.pagosSusc || []).filter((p) => p.suscriptorId !== susc.id), vehiculos: fuera(s.vehiculos), clientes: fuera(s.clientes), ventas: fuera(s.ventas), usuarios: fuera(s.usuarios), caja: fuera(s.caja), reservas: fuera(s.reservas), notas: fuera(s.notas), actividad: fuera(s.actividad), cxp: fuera(s.cxp), papelera: fuera(s.papelera), cfgs }; });
  };
  const activa = (s) => !s.bloqueado && (s.plan === "Único pago" || !s.vence || s.vence >= today());
  const ingresos = db.suscriptores.filter(activa).reduce((a, s) => a + toGs(s.monto, s.moneda, { cotizacion: 7300 }), 0);
  const [cobro, setCobro] = useState(null); const [histo, setHisto] = useState(null); const [uso, setUso] = useState(null);
  const pagos = db.pagosSusc || [];
  const pagosDe = (id) => pagos.filter((p) => p.suscriptorId === id).sort((a, b) => b.fecha.localeCompare(a.fecha));
  const cobradoMes = pagos.filter((p) => (p.fecha || "").slice(0, 7) === today().slice(0, 7)).reduce((a, p) => a + toGs(p.monto, p.moneda, { cotizacion: 7300 }), 0);
  const extenderVence = (s) => { if (s.plan === "Único pago") return s.vence; const base = (s.vence && s.vence >= today()) ? s.vence : today(); return fechaISO(sumarMeses(base, s.plan === "Mensual" ? 1 : 12)); };
  const registrarCobro = (susc, datos) => {
    setDb((s) => ({ ...s, pagosSusc: [{ id: uid(), suscriptorId: susc.id, fecha: datos.fecha, monto: +datos.monto || 0, moneda: datos.moneda, concepto: datos.concepto || `Suscripción ${susc.plan}` }, ...(s.pagosSusc || [])], suscriptores: s.suscriptores.map((x) => x.id === susc.id ? { ...x, vence: datos.renovar ? extenderVence(x) : x.vence } : x) }));
    reciboSuscPDF(susc, datos);
    setCobro(null);
  };
  const delPago = (id) => { if (confirm("¿Eliminar este cobro del historial?")) setDb((s) => ({ ...s, pagosSusc: (s.pagosSusc || []).filter((p) => p.id !== id) })); };
  const estadoVence = (s) => { if (s.plan === "Único pago" || !s.vence) return null; const dd = diasEntre(today(), s.vence); if (s.vence < today()) return { txt: "Vencida", c: C.bad }; if (dd <= 7) return { txt: `Vence en ${dd}d`, c: C.warn }; return null; };
  return (
    <div style={{ background: BGGRAD, color: C.txt, minHeight: "100vh", fontFamily: FONT }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 20px", borderBottom: `1px solid ${C.border}` }}>
        <Marca size={17} /><span style={{ color: C.dim, fontWeight: 600, fontSize: 13, borderLeft: `1px solid ${C.border}`, paddingLeft: 12 }}>Panel del desarrollador</span>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: C.dim }}>
          <Btn small kind="ghost" onClick={() => exportarDatos({ empresa: { nombre: "MotorGestion" } }, db, "motorgestion-backup-total")}>Exportar todo</Btn>
          <label style={{ cursor: "pointer" }}><Btn small kind="ghost" onClick={(e) => e.currentTarget.parentElement.querySelector("input").click()}>Importar</Btn><input type="file" accept="application/json" style={{ display: "none" }} onChange={(e) => importarDatos(e.target.files[0], setDb)} /></label>
          {cloud && <span title={cloud.nube.aviso || cloud.nube.fecha || ""} onClick={cloud.subirNubeManual} style={{ cursor: "pointer", color: cloud.nube.estado === "error" ? C.bad : cloud.nube.estado === "ok" ? C.ok : C.dim }}>☁ {cloud.nube.estado === "error" ? "Sin conexión" : cloud.nube.estado === "subiendo" ? "Guardando…" : "Nube"}</span>}
          <span>{auth?.nombre || "Desarrollador"}</span><Btn small kind="ghost" onClick={onLogout}>Salir</Btn>
        </div>
      </div>
      <div style={{ padding: 20, maxWidth: 1100, margin: "0 auto" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 12, marginBottom: 16 }}>
          <Kpi t="Empresas-cliente" v={db.suscriptores.length} /><Kpi t="Suscripciones activas" v={db.suscriptores.filter(activa).length} c={C.ok} /><Kpi t="Ingreso estimado (Gs eq.)" v={money(ingresos, "Gs")} c={C.dev} /><Kpi t="Cobrado este mes (Gs eq.)" v={money(cobradoMes, "Gs")} c={C.ok} />
        </div>
        <b>Registrar nueva empresa-cliente</b>
        <div style={{ ...box, padding: 16, marginTop: 10 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10 }}>
            <Field label="Nombre de empresa / cliente"><input style={inp} value={f.nombre} onChange={(e) => set("nombre", e.target.value)} /></Field>
            <Field label="WhatsApp"><input style={inp} value={f.whatsapp} onChange={(e) => set("whatsapp", e.target.value)} /></Field>
            <Field label="Dirección"><input style={inp} value={f.direccion} onChange={(e) => set("direccion", e.target.value)} /></Field>
            <Field label="Usuario (login)"><input style={inp} value={f.user} onChange={(e) => set("user", e.target.value)} placeholder="se genera solo" /></Field>
            <Field label="Plan"><select style={inp} value={f.plan} onChange={(e) => set("plan", e.target.value)}>{PLANES.map((p) => <option key={p}>{p}</option>)}</select></Field>
            <Field label="Monto de suscripción"><input type="number" style={inp} value={f.monto} onChange={(e) => set("monto", e.target.value)} /></Field>
            <Field label="Moneda"><select style={inp} value={f.moneda} onChange={(e) => set("moneda", e.target.value)}><option>Gs</option><option>USD</option></select></Field>
            <Field label="Inicio"><input type="date" style={inp} value={f.inicio} onChange={(e) => set("inicio", e.target.value)} /></Field>
            <Field label="Logo de la empresa">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Btn small onClick={() => logoNuevoRef.current.click()}>{f.logo ? "Cambiar logo" : "Cargar logo"}</Btn>
                {f.logo && <><img src={f.logo} alt="" style={{ height: 36, borderRadius: 4, background: "#fff", padding: 2 }} /><Btn small kind="ghost" onClick={() => set("logo", null)}>Quitar</Btn></>}
                <input ref={logoNuevoRef} type="file" accept="image/*" onChange={elegirLogoNuevo} style={{ display: "none" }} />
              </div>
            </Field>
          </div>
          <div style={{ marginTop: 12 }}><Btn kind="dev" onClick={crear}>{creando ? "Creando acceso…" : "Crear empresa + usuario temporal"}</Btn></div>
          <input ref={logoEmpRef} type="file" accept="image/*" onChange={cambiarLogoEmpresa} style={{ display: "none" }} />
        </div>
        {creada && (
          <div style={{ ...box, padding: 14, marginTop: 12, borderColor: C.ok, background: "rgba(46,204,113,.08)" }}>
            <div style={{ color: C.ok, fontWeight: 700, marginBottom: 6 }}>✓ Acceso listo — entregá estas credenciales</div>
            <div style={{ display: "flex", gap: 24 }}><span>Usuario: <b>{creada.user}</b></span><span>Contraseña temporal: <b style={{ color: C.acc }}>{creada.pass}</b></span></div>
            <div style={{ fontSize: 12, color: C.dim, marginTop: 6 }}>Al ingresar al sistema por primera vez, se le pedirá cambiar la contraseña. Su sistema inicia vacío.</div>
          </div>
        )}
        <div style={{ marginTop: 18 }}>
          <b>Empresas-cliente y suscripciones ({db.suscriptores.length})</b>
          {db.suscriptores.length === 0 && <div style={{ marginTop: 8 }}><Empty t="Todavía no registraste ninguna empresa." /></div>}
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
            {db.suscriptores.map((s) => (
              <div key={s.id} style={{ ...box, padding: 12, display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", opacity: s.bloqueado ? 0.6 : 1 }}>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <div style={{ fontWeight: 700 }}>{s.nombre} {s.bloqueado && <span style={{ color: C.bad, fontSize: 12 }}>· BLOQUEADO</span>} {estadoVence(s) && <span style={{ color: estadoVence(s).c, fontSize: 11, fontWeight: 700, marginLeft: 4 }}>· {estadoVence(s).txt}</span>}{!s.authId && <span style={{ color: C.warn, fontSize: 11, fontWeight: 700, marginLeft: 4 }}>· SIN ACCESO NUBE (tocá "Crear acceso")</span>}</div>
                  <div style={{ fontSize: 12, color: C.dim }}>@{s.user} · {s.whatsapp || "—"} · Plan {s.plan}{s.vence ? " · vence " + s.vence : ""} · cobrado {money(pagosDe(s.id).reduce((a, p) => a + toGs(p.monto, p.moneda, { cotizacion: 7300 }), 0), "Gs")}</div>
                  <div style={{ fontSize: 11, color: C.dim, marginTop: 2 }}>🚗 {db.vehiculos.filter((v) => v.tenantId === s.id).length}{s.limiteAutos ? "/" + s.limiteAutos : ""} autos · 🧾 {db.ventas.filter((v) => v.tenantId === s.id).length} ventas · 👥 {db.clientes.filter((c) => c.tenantId === s.id).length} clientes · 🔑 {db.usuarios.filter((u) => u.tenantId === s.id).length} usuarios</div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 12, color: C.dim }}>Cobro:</span>
                  <input type="number" style={{ ...inp, width: 120 }} value={s.monto} onChange={(e) => upd(s.id, { monto: +e.target.value })} />
                  <select style={{ ...inp, width: 70 }} value={s.moneda} onChange={(e) => upd(s.id, { moneda: e.target.value })}><option>Gs</option><option>USD</option></select>
                </div>
                <span style={{ color: activa(s) ? C.ok : C.bad, fontSize: 12, fontWeight: 700 }}>{s.bloqueado ? "Bloqueada" : activa(s) ? "Activa" : "Vencida"}</span>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <Btn small kind="dev" onClick={() => setCobro(s)}>Cobrar / Renovar</Btn>
                  <Btn small kind="ghost" onClick={() => setHisto(s)}>Historial ({pagosDe(s.id).length})</Btn>
                  <Btn small kind="ghost" onClick={() => setUso(s)}>Uso / Plan</Btn>
                  <Btn small kind="ghost" onClick={() => { setLogoPara(s.id); logoEmpRef.current.click(); }}>{db.cfgs[s.id]?.empresa?.logo ? <img src={db.cfgs[s.id].empresa.logo} alt="" style={{ height: 16, verticalAlign: "middle", marginRight: 4 }} /> : null}Logo</Btn>
                  <Btn small kind={s.authId ? "ghost" : "acc"} onClick={() => cambiarClave(s)}>{s.authId ? "Clave" : "Crear acceso"}</Btn>
                  <Btn small kind={s.bloqueado ? "ok" : "ghost"} onClick={() => upd(s.id, { bloqueado: !s.bloqueado })} style={!s.bloqueado ? { color: C.warn, borderColor: C.warn } : {}}>{s.bloqueado ? "Desbloquear" : "Bloquear"}</Btn>
                  <Btn small kind="ghost" onClick={() => eliminar(s)} style={{ color: C.bad, borderColor: C.bad }}>Eliminar</Btn>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {cobro && <CobroSuscModal susc={cobro} onClose={() => setCobro(null)} onConfirm={(d) => registrarCobro(cobro, d)} />}
      {histo && <HistorialSuscModal susc={histo} pagos={pagosDe(histo.id)} onClose={() => setHisto(null)} onDel={delPago} />}
      {uso && <UsoModal susc={uso} db={db} onClose={() => setUso(null)} onSetLimite={(lim) => { upd(uso.id, { limiteAutos: lim }); setUso({ ...uso, limiteAutos: lim }); }} />}
    </div>
  );
}
function CobroSuscModal({ susc, onClose, onConfirm }) {
  const [d, setD] = useState({ monto: susc.monto || "", moneda: susc.moneda || "Gs", fecha: today(), concepto: `Suscripción ${susc.plan}`, renovar: susc.plan !== "Único pago" });
  const set = (k, v) => setD((s) => ({ ...s, [k]: v }));
  return (
    <Modal onClose={onClose} w={440}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><b>Cobrar suscripción — {susc.nombre}</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <div style={{ display: "grid", gap: 10 }}>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
          <Field label="Monto"><input type="number" style={inp} value={d.monto} onChange={(e) => set("monto", e.target.value)} /></Field>
          <Field label="Moneda"><select style={inp} value={d.moneda} onChange={(e) => set("moneda", e.target.value)}><option>Gs</option><option>USD</option></select></Field>
        </div>
        <Field label="Fecha"><input type="date" style={inp} value={d.fecha} onChange={(e) => set("fecha", e.target.value)} /></Field>
        <Field label="Concepto"><input style={inp} value={d.concepto} onChange={(e) => set("concepto", e.target.value)} /></Field>
        {susc.plan !== "Único pago" && <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: C.txt }}><input type="checkbox" checked={d.renovar} onChange={(e) => set("renovar", e.target.checked)} />Renovar vencimiento ({susc.plan})</label>}
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}><Btn kind="ghost" onClick={onClose}>Cancelar</Btn><Btn kind="dev" onClick={() => onConfirm(d)}>Registrar cobro + recibo</Btn></div>
    </Modal>
  );
}
function HistorialSuscModal({ susc, pagos, onClose, onDel }) {
  const total = pagos.reduce((a, p) => a + toGs(p.monto, p.moneda, { cotizacion: 7300 }), 0);
  return (
    <Modal onClose={onClose} w={560}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}><b>Historial de cobros — {susc.nombre}</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 10 }}>Total cobrado: <b style={{ color: C.ok }}>{money(total, "Gs")}</b> (Gs eq.)</div>
      {pagos.length === 0 ? <Empty t="Sin cobros registrados." /> : (
        <div style={{ ...box, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead><tr style={{ background: C.panel2, color: C.dim, textAlign: "left" }}><th style={th}>Fecha</th><th style={th}>Concepto</th><th style={{ ...th, textAlign: "right" }}>Monto</th><th style={th}></th></tr></thead>
            <tbody>{pagos.map((p) => (
              <tr key={p.id} style={{ borderTop: `1px solid ${C.border}` }}><td style={td}>{p.fecha}</td><td style={td}>{p.concepto}</td><td style={{ ...td, textAlign: "right", fontWeight: 700 }}>{money(p.monto, p.moneda)}</td><td style={td}><Btn small kind="ghost" onClick={() => onDel(p.id)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn></td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
function Sistema({ db, setDb, auth, onLogout, cloud }) {
  const tid = auth.tenantId;
  const cfg = db.cfgs[tid] || CFG0;
  const setCfg = (c) => setDb((s) => ({ ...s, cfgs: { ...s.cfgs, [tid]: c } }));
  const sdb = {
    vehiculos: db.vehiculos.filter((v) => v.tenantId === tid),
    clientes: db.clientes.filter((c) => c.tenantId === tid),
    ventas: db.ventas.filter((v) => v.tenantId === tid),
    usuarios: db.usuarios.filter((u) => u.tenantId === tid),
    caja: (db.caja || []).filter((m) => m.tenantId === tid),
    reservas: (db.reservas || []).filter((r) => r.tenantId === tid),
    notas: (db.notas || []).filter((n) => n.tenantId === tid),
    actividad: (db.actividad || []).filter((a) => a.tenantId === tid),
    cxp: (db.cxp || []).filter((x) => x.tenantId === tid),
    papelera: (db.papelera || []).filter((p) => p.tenantId === tid),
    escribania: (db.escribania || []).filter((x) => x.tenantId === tid),
  };
  AUDIT = { usuario: auth.nombre || auth.user, tid };
  useEffect(() => { auditar(setDb, "Inició sesión", `${auth.nombre || auth.user} (${auth.rol})`); }, []);
  const puede = (k) => auth.rol === "admin" || auth.permisos?.[k];
  const [tab, setTab] = useState(puede("inicio") ? "inicio" : (PERMS.find(([k]) => puede(k)) || ["cfg"])[0]);
  const [selVeh, setSelVeh] = useState(null);
  const [selCli, setSelCli] = useState(null);
  const [vehParaVenta, setVehParaVenta] = useState(null);

  const setVeh = (id, patch) => setDb((s) => ({ ...s, vehiculos: s.vehiculos.map((v) => (v.id === id ? { ...v, ...patch } : v)) }));
  const suscActual = db.suscriptores.find((s) => s.id === tid);
  const addVeh = (v) => { const lim = suscActual && suscActual.limiteAutos; const enStock = db.vehiculos.filter((x) => x.tenantId === tid && x.estado !== "Vendido").length; if (lim && enStock >= lim) return alert(`Alcanzaste el límite de ${lim} autos de tu plan. Contactá al proveedor del sistema para ampliarlo.`); setDb((s) => ({ ...s, vehiculos: [{ ...v, id: uid(), tenantId: tid }, ...s.vehiculos] })); auditar(setDb, "Cargó vehículo", `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`.trim()); };
  const delVeh = (id) => { const v = db.vehiculos.find((x) => x.id === id); if (!v) return; setDb((s) => ({ ...s, vehiculos: s.vehiculos.filter((x) => x.id !== id), papelera: [{ id: uid(), tenantId: tid, tipo: "vehiculo", data: v, fecha: today(), nombre: `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`.trim() }, ...(s.papelera || [])] })); auditar(setDb, "Eliminó vehículo", `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`.trim()); };
  const alertas = useMemo(() => sdb.ventas.reduce((n, v) => n + (v.plan || []).filter((c) => !c.pagado && c.venc < today()).length, 0), [db.ventas, tid]);

  const TABS = [...PERMS.filter(([k]) => puede(k)), ...(auth.rol === "admin" ? [["log", "Actividad"], ["papelera", "Papelera"], ["cfg", "Ajustes"]] : [])];

  const [menuAbierto, setMenuAbierto] = useState(false);
  const irA = (k) => { setTab(k); setMenuAbierto(false); try { window.scrollTo(0, 0); } catch {} };
  const disponibles = new Set(TABS.map(([k]) => k));
  const etiqueta = Object.fromEntries(TABS);
  const GRUPOS = [["Operación", ["inicio", "stock", "taller", "reservas", "ventas"]], ["Clientes y cobros", ["clientes", "cobranza", "caja", "cxp"]], ["Documentos", ["fact", "legal", "escribania", "notas"]], ["Gestión", ["reportes", "log", "papelera", "cfg"]]]
    .map(([t, ks]) => [t, ks.filter((k) => disponibles.has(k))]).filter(([, ks]) => ks.length);
  const nube = cloud ? ({ ok: [C.ok, "Sincronizado"], subiendo: [C.warn, "Guardando…"], error: [C.bad, "Sin conexión"], idle: [C.dim, "Nube"] }[cloud.nube.estado] || [C.dim, "Nube"]) : null;
  const iniciales = String(auth.nombre || auth.user || "?").split(/\s+/).map((x) => x[0]).slice(0, 2).join("").toUpperCase();

  return (
    <div className={"mg-app" + (cfg.tema === "claro" ? " tema-claro" : "")} style={{ background: BGGRAD, color: C.txt, minHeight: "100vh", fontFamily: FONT, zoom: cfg.uiZoom || 1, filter: cfg.tema === "claro" ? "invert(1) hue-rotate(180deg)" : "none" }}>
      <style>{`*{scrollbar-width:thin;scrollbar-color:${C.border} transparent} input,select,textarea{outline:none;font-family:inherit;transition:border-color .15s,box-shadow .15s} input:focus,select:focus,textarea:focus{border-color:${C.acc};box-shadow:0 0 0 3px ${C.acc}2e} button{font-family:inherit;transition:filter .15s,transform .1s,box-shadow .15s,background .15s} button:hover{filter:brightness(1.1)} button:active{transform:translateY(1px)} button:focus-visible,a:focus-visible{outline:2px solid ${C.acc};outline-offset:2px} a{cursor:pointer} table{font-variant-numeric:tabular-nums} thead tr{background:${C.panel2}!important} tbody tr{transition:background .12s} tbody tr:hover{background:rgba(201,206,214,.05)} .kpi-click{transition:transform .12s,box-shadow .12s,border-color .12s} .kpi-click:hover{transform:translateY(-2px);box-shadow:0 10px 24px rgba(0,0,0,.4)} .card-hover{transition:transform .12s,box-shadow .12s,border-color .12s} .card-hover:hover{transform:translateY(-2px);box-shadow:0 10px 24px rgba(0,0,0,.36);border-color:${C.acc}66} @keyframes fadeIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}} .fade{animation:fadeIn .2s ease} @media (prefers-reduced-motion:reduce){.fade{animation:none}} @media print{.noprint{display:none!important}.mg-shell{display:block!important}} .tema-claro img,.tema-claro canvas{filter:invert(1) hue-rotate(180deg)}
      .mg-shell{display:grid;grid-template-columns:248px minmax(0,1fr);min-height:100vh}
      .mg-side{position:sticky;top:0;height:100vh;overflow:hidden;display:flex;flex-direction:column;background:linear-gradient(180deg,#1b1f25 0%,#121418 100%);border-right:1px solid ${C.border};z-index:40}
      .mg-item{display:flex;align-items:center;gap:11px;width:100%;padding:8px 12px 8px 14px;border:none;border-radius:8px;background:transparent;color:${C.dim};font-size:14px;font-weight:500;cursor:pointer;text-align:left;position:relative}
      .mg-item:hover{background:rgba(201,206,214,.06);color:${C.txt};filter:none}
      .mg-item.activo{background:linear-gradient(90deg,rgba(227,38,46,.18),rgba(227,38,46,.04));color:#fff;font-weight:600}
      .mg-item.activo::before{content:"";position:absolute;left:0;top:7px;bottom:7px;width:3px;border-radius:3px;background:${C.acc};box-shadow:0 0 10px ${C.acc}}
      .mg-item.activo svg{color:${C.acc}}
      .mg-top{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:12px;padding:10px 22px;border-bottom:1px solid ${C.border};background:rgba(21,24,29,.86);backdrop-filter:blur(10px);flex-wrap:wrap}
      .mg-burger{display:none} .mg-solo-movil{display:none}
      .mg-overlay{display:none}
      @media (max-width:900px){.mg-shell{grid-template-columns:1fr}.mg-side{position:fixed;left:0;top:0;bottom:0;width:272px;transform:translateX(-102%);transition:transform .22s ease;box-shadow:12px 0 40px rgba(0,0,0,.5)}.mg-side.abierto{transform:none}.mg-burger{display:inline-flex}.mg-solo-movil{display:block}.mg-overlay.abierto{display:block;position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:35}.mg-top{padding:10px 14px}.mg-cont{padding:14px!important}}
      @media (max-width:700px){.mg-cont [style*="grid-template-columns"]{grid-template-columns:1fr!important}.mg-cont [style*="grid-template-columns: repeat"]{grid-template-columns:repeat(auto-fit,minmax(150px,1fr))!important}.mg-cont table{display:block;overflow-x:auto}}`}</style>
      <div className="mg-shell">
        <aside className={"mg-side noprint" + (menuAbierto ? " abierto" : "")}>
          <MarcaEmpresa emp={cfg.empresa} admin={auth.rol === "admin"} onConfigurar={() => irA("cfg")} />
          <nav style={{ padding: "4px 10px 10px", flex: 1, overflowY: "auto", minHeight: 0 }}>
            {GRUPOS.map(([t, ks]) => (
              <div key={t} style={{ marginTop: 10 }}>
                <div style={{ fontSize: 12, color: "#7d8591", fontWeight: 600, padding: "0 12px 6px" }}>{t}</div>
                {ks.map((k) => (
                  <button key={k} className={"mg-item" + (tab === k ? " activo" : "")} onClick={() => irA(k)} aria-current={tab === k ? "page" : undefined}>
                    <Ico name={k} size={18} /><span style={{ flex: 1 }}>{etiqueta[k]}</span>
                    {k === "cobranza" && alertas > 0 && <span style={{ background: C.acc, color: "#fff", borderRadius: 10, fontSize: 11, fontWeight: 700, padding: "1px 7px" }}>{alertas}</span>}
                  </button>
                ))}
              </div>
            ))}
          </nav>
          <div style={{ padding: 12, borderTop: `1px solid ${C.border}`, display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 34, height: 34, borderRadius: "50%", background: METAL, border: "1px solid #5b626b", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: 13, color: C.plata, flexShrink: 0 }}>{iniciales}</div>
            <div style={{ minWidth: 0, flex: 1 }}><div style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{auth.nombre || auth.user}</div><div style={{ fontSize: 11.5, color: C.dim }}>{auth.rol === "admin" ? "Administrador" : "Funcionario"}</div></div>
            <button onClick={onLogout} title="Salir" aria-label="Salir" style={{ background: "transparent", border: `1px solid ${C.border}`, color: C.dim, borderRadius: 8, padding: 7, cursor: "pointer" }}><Ico name="salir" size={16} /></button>
          </div>
        </aside>
        <div className={"mg-overlay noprint" + (menuAbierto ? " abierto" : "")} onClick={() => setMenuAbierto(false)} />
        <div style={{ minWidth: 0 }}>
          <header className="mg-top noprint">
            <button className="mg-burger" onClick={() => setMenuAbierto(true)} aria-label="Abrir menú" style={{ background: "transparent", border: `1px solid ${C.border}`, color: C.txt, borderRadius: 8, padding: 7, cursor: "pointer", alignItems: "center" }}><Ico name="menu" size={18} /></button>
            {cfg.empresa.logo && <img className="mg-solo-movil" src={cfg.empresa.logo} alt="" style={{ height: 30, maxWidth: 70, objectFit: "contain", borderRadius: 4, background: cfg.empresa.logoFondo ? "#fff" : "transparent", padding: cfg.empresa.logoFondo ? 2 : 0 }} />}
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: C.dim, fontSize: 14 }}><Ico name={tab} size={17} /><span style={{ color: C.txt, fontWeight: 600 }}>{etiqueta[tab] || ""}</span></div>
            <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10, fontSize: 12.5, color: C.dim, flexWrap: "wrap" }}>
              <BuscadorGlobal db={sdb} onCliente={(id) => { setSelCli(id); irA(puede("clientes") ? "clientes" : "cobranza"); }} onVehiculo={() => irA("stock")} onVenta={(vt) => { if (vt.plan) { setSelCli(vt.clienteId); irA(puede("cobranza") ? "cobranza" : "clientes"); } else irA("ventas"); }} />
              <span title="Cotización configurada en Ajustes" style={{ display: "inline-flex", alignItems: "center", gap: 4, border: `1px solid ${C.border}`, borderRadius: 20, padding: "4px 10px", color: C.plata }}><Ico name="dolar" size={14} />Gs {nf.format(cfg.cotizacion)}</span>
              {nube && <span title={(cloud.nube.aviso || "") + (cloud.nube.fecha ? " · Última sincronización: " + cloud.nube.fecha : "")} onClick={cloud.subirNubeManual} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 600, color: nube[0], border: `1px solid ${nube[0]}55`, background: nube[0] + "14", borderRadius: 20, padding: "4px 10px", cursor: "pointer" }}><Ico name="nube" size={14} />{nube[1]}</span>}
              {alertas > 0 && puede("cobranza") && <button onClick={() => irA("cobranza")} title="Cuotas vencidas" style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "rgba(255,93,93,.12)", color: C.bad, border: `1px solid ${C.bad}66`, borderRadius: 20, padding: "4px 11px", cursor: "pointer", fontWeight: 700, fontSize: 12.5 }}><Ico name="campana" size={14} />{alertas} vencida{alertas === 1 ? "" : "s"}</button>}
            </div>
          </header>
          <main className="mg-cont" style={{ padding: "22px 26px", maxWidth: 1240, margin: "0 auto" }}>
        {auth.rol === "admin" && (!cfg.ultimoBackup || diasEntre(cfg.ultimoBackup, today()) >= 7) && (
          <div className="noprint" style={{ ...box, borderColor: C.warn, background: "rgba(245,166,35,.08)", padding: "10px 14px", marginBottom: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <span style={{ fontSize: 13, color: C.warn }}>💾 {cfg.ultimoBackup ? `Tu última copia de seguridad fue el ${cfg.ultimoBackup}.` : "Todavía no descargaste una copia de seguridad."} Además de la nube, conviene tener una copia propia.</span>
            <Btn small kind="acc" style={{ marginLeft: "auto" }} onClick={() => { exportarDatos(cfg, { ...sdb, cfgs: { [tid]: cfg } }); setCfg({ ...cfg, ultimoBackup: today() }); }}>Descargar copia ahora</Btn>
          </div>
        )}
        <Seguro key={tab}><div className="fade">
        {TABS.length === 0 && <Empty t="Tu usuario todavía no tiene módulos asignados. Pedile al administrador que te dé permisos." />}
        {tab === "inicio" && puede("inicio") && <Inicio db={sdb} cfg={cfg} ir={setTab} puede={puede} />}
        {tab === "stock" && puede("stock") && <Stock db={sdb} cfg={cfg} addVeh={addVeh} setVeh={setVeh} delVeh={delVeh} vender={(id) => { setVehParaVenta(id); setTab(puede("ventas") ? "ventas" : "stock"); }} openLegal={(id) => { setSelVeh(id); setTab(puede("legal") ? "legal" : "stock"); }} />}
        {tab === "taller" && puede("taller") && <Taller db={sdb} cfg={cfg} setVeh={setVeh} />}
        {tab === "clientes" && puede("clientes") && <Clientes db={sdb} cfg={cfg} setDb={setDb} tid={tid} selCli={selCli} setSelCli={setSelCli} />}
        {tab === "reservas" && puede("reservas") && <Reservas db={sdb} cfg={cfg} setDb={setDb} tid={tid} irVenta={(vid) => { setVehParaVenta(vid); setTab(puede("ventas") ? "ventas" : "reservas"); }} />}
        {tab === "ventas" && puede("ventas") && <Ventas db={sdb} cfg={cfg} setDb={setDb} tid={tid} vendedor={auth.nombre || auth.user} vehParaVenta={vehParaVenta} setVehParaVenta={setVehParaVenta} setVeh={setVeh} />}
        {tab === "cobranza" && puede("cobranza") && <Cobranza db={sdb} cfg={cfg} setDb={setDb} selCli={selCli} setSelCli={setSelCli} />}
        {tab === "caja" && puede("caja") && <Caja db={sdb} cfg={cfg} setDb={setDb} tid={tid} />}
        {tab === "cxp" && puede("cxp") && <CuentasPorPagar db={sdb} cfg={cfg} setDb={setDb} tid={tid} />}
        {tab === "fact" && puede("fact") && <Facturacion db={sdb} cfg={cfg} selVeh={selVeh} setSelVeh={setSelVeh} />}
        {tab === "reportes" && puede("reportes") && <Reportes db={sdb} cfg={cfg} setDb={setDb} tid={tid} />}
        {tab === "notas" && puede("notas") && <Notas db={sdb} setDb={setDb} tid={tid} />}
        {tab === "escribania" && puede("escribania") && <Escribania db={sdb} setDb={setDb} tid={tid} cfg={cfg} />}
        {tab === "legal" && puede("legal") && <Legal db={sdb} cfg={cfg} selVeh={selVeh} setSelVeh={setSelVeh} setVeh={setVeh} />}
        {tab === "cfg" && auth.rol === "admin" && <Config cfg={cfg} setCfg={setCfg} db={sdb} setDb={setDb} tid={tid} cloud={cloud} auth={auth} />}
        {tab === "log" && auth.rol === "admin" && <Actividad db={sdb} setDb={setDb} />}
        {tab === "papelera" && auth.rol === "admin" && <Papelera db={sdb} setDb={setDb} setVeh={setVeh} />}
        </div></Seguro>
          </main>
        </div>
      </div>
    </div>
  );
}

// ============================================================ STOCK
function Stock({ db, cfg, addVeh, setVeh, delVeh, vender, openLegal }) {
  const [edit, setEdit] = useState(null);
  const [q, setQ] = useState(""); const [fEstado, setFEstado] = useState("");
  const todos = db.vehiculos;
  const vehs = todos.filter((v) => (`${v.marca} ${v.modelo} ${v.anio} ${v.chapa || ""} ${v.color || ""}`).toLowerCase().includes(q.toLowerCase())).filter((v) => !fEstado || (v.estado || "Disponible") === fEstado);
  const kpi = useMemo(() => { const disp = todos.filter((v) => v.estado !== "Vendido"); return { total: todos.length, disp: disp.length, capital: disp.reduce((a, v) => a + costoTotal(v), 0), margenPot: disp.reduce((a, v) => a + margen(v), 0) }; }, [todos]);
  return (
    <div>
      <Titulo icon="stock" sub="Inventario de vehículos">Stock</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 12, marginBottom: 16 }}><Kpi t="En stock" v={kpi.disp + " / " + kpi.total} /><Kpi t="Capital inmovilizado" v={money(kpi.capital, "Gs")} /><Kpi t="Margen potencial" v={money(kpi.margenPot, "Gs")} c={C.ok} /><Kpi t="Cotización USD" v={"Gs " + nf.format(cfg.cotizacion)} /></div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 10, flexWrap: "wrap" }}>
        <b>Ficha técnica y control de stock</b>
        <div style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
          <input style={{ ...inp, width: 200 }} placeholder="Buscar marca, modelo, chapa…" value={q} onChange={(e) => setQ(e.target.value)} />
          <select style={{ ...inp, width: 140 }} value={fEstado} onChange={(e) => setFEstado(e.target.value)}><option value="">Todos los estados</option>{["Disponible", "Reservado", "En taller", "Vendido"].map((s) => <option key={s}>{s}</option>)}</select>
          <Btn onClick={() => catalogoWeb(todos, cfg)}>Catálogo web</Btn>
          <Btn kind="acc" onClick={() => setEdit("new")}>+ Nuevo vehículo</Btn>
        </div>
      </div>
      {vehs.length === 0 && <Empty t={todos.length ? "Ningún vehículo coincide con el filtro." : "Sin vehículos cargados. Agregá el primero."} />}
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>{vehs.map((v) => <VehCard key={v.id} v={v} cfg={cfg} onEdit={() => setEdit(v)} onDel={() => delVeh(v.id)} vender={() => vender(v.id)} openLegal={() => openLegal(v.id)} setVeh={setVeh} />)}</div>
      {edit && <VehModal veh={edit === "new" ? null : edit} cfg={cfg} onClose={() => setEdit(null)} onSave={(v) => { if (edit === "new") addVeh(v); else setVeh(edit.id, v); setEdit(null); }} />}
    </div>
  );
}
const estadoColor = (e) => ({ Disponible: C.ok, Reservado: C.warn, Vendido: C.dim, "En taller": C.acc }[e] || C.dim);
function VehCard({ v, cfg, onEdit, onDel, vender, openLegal, setVeh }) {
  const [open, setOpen] = useState(false);
  const m = margen(v); const foto = (v.fotosExt || v.fotos || [])[0];
  return (
    <div className="card-hover" style={box}>
      <div style={{ display: "flex", gap: 14, padding: 12, alignItems: "center" }}>
        <div style={{ width: 74, height: 56, borderRadius: 8, background: C.bg, border: `1px solid ${C.border}`, backgroundImage: foto ? `url(${foto})` : "none", backgroundSize: "cover", backgroundPosition: "center", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", color: C.dim, fontSize: 11 }}>{!foto && "sin foto"}</div>
        <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontWeight: 700, fontSize: 15 }}>{v.marca} {v.modelo} <span style={{ color: C.dim, fontWeight: 400, fontSize: 13 }}>· {v.anio} · {v.color}</span></div><div style={{ fontSize: 12, color: C.dim }}>Chapa {v.chapa || "—"} · {v.km ? nf.format(v.km) + " km" : "—"} · {v.condicion || "—"} · {v.procedencia}</div></div>
        <div style={{ textAlign: "right" }}><div style={{ fontWeight: 800, fontSize: 15, color: C.hi }}>{money(v.precioVenta, "Gs")}</div><div style={{ fontSize: 12, color: m >= 0 ? C.ok : C.bad }}>margen {money(m, "Gs")} ({margenPct(v).toFixed(0)}%)</div></div>
        <select value={v.estado || "Disponible"} onChange={(e) => setVeh(v.id, { estado: e.target.value })} style={{ ...inp, width: 120, color: estadoColor(v.estado), fontWeight: 600 }}>{["Disponible", "Reservado", "En taller", "Vendido"].map((s) => <option key={s}>{s}</option>)}</select>
        <Btn small kind="ghost" onClick={() => setOpen(!open)}>{open ? "▲" : "▼"}</Btn>
      </div>
      {open && (
        <div style={{ padding: "0 12px 12px", borderTop: `1px solid ${C.border}` }}>
          <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 16, paddingTop: 12 }}>
            <div>
              <SubT>Datos</SubT><Rows rows={[["VIN / Chasis", v.vin || "—"], ["Combustible", v.combustible], ["Condición", v.condicion || "—"], ["Procedencia", v.procedencia], ["Ingreso", v.fechaIngreso || "—"]]} />
              <SubT>Fotos exterior ({(v.fotosExt || []).length})</SubT><Galeria v={v} campo="fotosExt" setVeh={setVeh} />
              <SubT>Fotos interior ({(v.fotosInt || []).length})</SubT><Galeria v={v} campo="fotosInt" setVeh={setVeh} />
            </div>
            <div>
              <SubT>Costeo y margen</SubT>
              <Rows rows={[["Precio compra", money(v.precioCompra, "Gs")], ...GASTOS_FIJOS.map(([k, l]) => ["+ " + l, money(v.gastos?.[k], "Gs")]), ...(v.gastosExtra || []).map((g) => ["+ " + (g.concepto || "gasto"), money(g.monto, "Gs")])]} />
              <div style={{ borderTop: `1px solid ${C.border}`, marginTop: 6, paddingTop: 6 }}>
                <Rows rows={[["COSTO TOTAL", money(costoTotal(v), "Gs")], ["Precio venta", money(v.precioVenta, "Gs")]]} />
                <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, color: m >= 0 ? C.ok : C.bad, marginTop: 4 }}><span>MARGEN REAL</span><span>{money(m, "Gs")} · {margenPct(v).toFixed(1)}%</span></div>
              </div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
            <Btn small onClick={onEdit}>Editar ficha</Btn>
            <Btn small kind="acc" onClick={vender}>Vender a crédito</Btn>
            <Btn small onClick={() => facturaPDF(v, cfg)}>Factura gastos PDF</Btn>
            <Btn small kind="ghost" onClick={() => waFactura(v, cfg)} style={{ color: "#25D366", borderColor: "#25D366" }}>WhatsApp</Btn>
            <Btn small kind="ok" onClick={() => fichaPDF(v, cfg)}>Ficha / Cartel</Btn>
            <Btn small onClick={openLegal}>Legal / Carta oferta</Btn>
            <Btn small kind="ghost" onClick={() => { if (confirm("¿Eliminar vehículo?")) onDel(); }} style={{ marginLeft: "auto", color: C.bad, borderColor: C.bad }}>Eliminar</Btn>
          </div>
        </div>
      )}
    </div>
  );
}
function FotoUnica({ label, valor, onSet }) {
  const fileRef = useRef();
  const sub = (e) => { const file = e.target.files[0]; if (file) readFile(file).then((d) => { onSet(d); e.target.value = ""; }); };
  return (
    <div>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>{label}</div>
      {valor ? (
        <div style={{ position: "relative", width: "fit-content" }}>
          <img src={valor} style={{ maxWidth: 160, maxHeight: 110, borderRadius: 8, display: "block" }} />
          <button onClick={() => onSet(null)} style={{ position: "absolute", top: -6, right: -6, background: C.bad, color: "#fff", border: "none", borderRadius: "50%", width: 20, height: 20, cursor: "pointer", fontSize: 12 }}>×</button>
        </div>
      ) : <button onClick={() => fileRef.current.click()} style={{ width: 160, height: 100, ...box, color: C.dim, cursor: "pointer", fontSize: 13, display: "flex", alignItems: "center", justifyContent: "center" }}>+ Subir imagen</button>}
      <input ref={fileRef} type="file" accept="image/*" onChange={sub} style={{ display: "none" }} />
    </div>
  );
}
function FotosLocal({ label, arr, onAdd, onDel }) {
  const fileRef = useRef();
  const add = (e) => { Promise.all([...e.target.files].map(readFile)).then((imgs) => { onAdd(imgs); e.target.value = ""; }); };
  return (
    <div>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>{label} ({arr.length})</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {arr.map((f, i) => <div key={i} style={{ position: "relative" }}><img src={f} style={{ width: 64, height: 48, objectFit: "cover", borderRadius: 6 }} /><button onClick={() => onDel(i)} style={{ position: "absolute", top: -6, right: -6, background: C.bad, color: "#fff", border: "none", borderRadius: "50%", width: 18, height: 18, cursor: "pointer", fontSize: 11 }}>×</button></div>)}
        <button onClick={() => fileRef.current.click()} style={{ width: 64, height: 48, ...box, color: C.dim, cursor: "pointer", fontSize: 22 }}>+</button>
      </div>
      <input ref={fileRef} type="file" accept="image/*" multiple onChange={add} style={{ display: "none" }} />
    </div>
  );
}
function Galeria({ v, campo, setVeh }) {
  const fileRef = useRef();
  const arr = v[campo] || [];
  const add = (e) => { Promise.all([...e.target.files].map(readFile)).then((imgs) => setVeh(v.id, { [campo]: [...arr, ...imgs] })); };
  const del = (i) => setVeh(v.id, { [campo]: arr.filter((_, k) => k !== i) });
  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {arr.map((f, i) => <div key={i} style={{ position: "relative" }}><img src={f} style={{ width: 60, height: 45, objectFit: "cover", borderRadius: 6 }} /><button onClick={() => del(i)} style={{ position: "absolute", top: -6, right: -6, background: C.bad, color: "#fff", border: "none", borderRadius: "50%", width: 18, height: 18, cursor: "pointer", fontSize: 11 }}>×</button></div>)}
        <button onClick={() => fileRef.current.click()} style={{ width: 60, height: 45, ...box, color: C.dim, cursor: "pointer", fontSize: 20 }}>+</button>
      </div>
      <input ref={fileRef} type="file" accept="image/*" multiple onChange={add} style={{ display: "none" }} />
    </div>
  );
}

function VehModal({ veh, cfg, onClose, onSave }) {
  const [f, setF] = useState(veh || { marca: "", modelo: "", anio: "", color: "", vin: "", chapa: "", km: "", combustible: "Nafta", condicion: "Bueno", procedencia: PROCEDENCIA[0], fechaIngreso: today(), estado: "Disponible", precioCompra: "", precioVenta: "", gastos: {}, gastosExtra: [], fotosExt: [], fotosInt: [] });
  const set = (k, val) => setF((s) => ({ ...s, [k]: val }));
  const setG = (k, val) => setF((s) => ({ ...s, gastos: { ...s.gastos, [k]: val } }));
  const num = (v) => (v === "" ? "" : +v);
  const extra = f.gastosExtra || [];
  const setExtra = (i, k, val) => setF((s) => ({ ...s, gastosExtra: s.gastosExtra.map((g, j) => j === i ? { ...g, [k]: val } : g) }));
  const addExtra = () => setF((s) => ({ ...s, gastosExtra: [...(s.gastosExtra || []), { concepto: "", monto: "" }] }));
  const delExtra = (i) => setF((s) => ({ ...s, gastosExtra: s.gastosExtra.filter((_, j) => j !== i) }));
  return (
    <Modal onClose={onClose}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 14 }}><b>{veh ? "Editar" : "Nuevo"} vehículo</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <SubT>Datos del vehículo</SubT>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10 }}>
        <Field label="Marca"><input style={inp} value={f.marca} onChange={(e) => set("marca", e.target.value)} /></Field>
        <Field label="Modelo"><input style={inp} value={f.modelo} onChange={(e) => set("modelo", e.target.value)} /></Field>
        <Field label="Año"><input style={inp} value={f.anio} onChange={(e) => set("anio", e.target.value)} /></Field>
        <Field label="Color"><input style={inp} value={f.color} onChange={(e) => set("color", e.target.value)} /></Field>
        <Field label="Chapa"><input style={inp} value={f.chapa} onChange={(e) => set("chapa", e.target.value)} /></Field>
        <Field label="Kilometraje"><input type="number" style={inp} value={f.km} onChange={(e) => set("km", num(e.target.value))} /></Field>
        <Field label="VIN / Chasis"><input style={inp} value={f.vin} onChange={(e) => set("vin", e.target.value)} /></Field>
        <Field label="Combustible"><select style={inp} value={f.combustible} onChange={(e) => set("combustible", e.target.value)}>{COMBUSTIBLE.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field label="Condición"><select style={inp} value={f.condicion} onChange={(e) => set("condicion", e.target.value)}>{CONDICION.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field label="Procedencia"><select style={inp} value={f.procedencia} onChange={(e) => set("procedencia", e.target.value)}>{PROCEDENCIA.map((c) => <option key={c}>{c}</option>)}</select></Field>
      </div>
      <SubT>Vencimientos (opcional — avisan en Inicio)</SubT>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10 }}>
        <Field label="Seguro vence"><input type="date" style={inp} value={f.vencSeg || ""} onChange={(e) => set("vencSeg", e.target.value)} /></Field>
        <Field label="RTV vence"><input type="date" style={inp} value={f.vencRtv || ""} onChange={(e) => set("vencRtv", e.target.value)} /></Field>
      </div>
      <SubT>Costeo (todo en Gs)</SubT>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10 }}>
        <Field label="Precio de compra"><input type="number" style={inp} value={f.precioCompra} onChange={(e) => set("precioCompra", num(e.target.value))} /></Field>
        {GASTOS_FIJOS.map(([k, l]) => <Field key={k} label={l}><input type="number" style={inp} value={f.gastos?.[k] ?? ""} onChange={(e) => setG(k, num(e.target.value))} /></Field>)}
        <Field label="Precio de VENTA"><input type="number" style={{ ...inp, borderColor: C.acc }} value={f.precioVenta} onChange={(e) => set("precioVenta", num(e.target.value))} /></Field>
      </div>
      <SubT>Otros gastos (motivo + monto)</SubT>
      {extra.map((g, i) => (
        <div key={i} style={{ display: "flex", gap: 8, marginBottom: 6 }}>
          <input style={{ ...inp, flex: 1 }} placeholder="Motivo del gasto (ej. grúa, trámite, repuesto)" value={g.concepto} onChange={(e) => setExtra(i, "concepto", e.target.value)} />
          <input type="number" style={{ ...inp, width: 150 }} placeholder="Monto Gs" value={g.monto} onChange={(e) => setExtra(i, "monto", e.target.value)} />
          <Btn small kind="ghost" onClick={() => delExtra(i)}>✕</Btn>
        </div>
      ))}
      <Btn small onClick={addExtra}>+ Agregar gasto</Btn>
      <div style={{ ...box, background: C.panel2, padding: 10, marginTop: 12, display: "flex", justifyContent: "space-between" }}><span>Costo total: <b>{money(costoTotal(f), "Gs")}</b></span><span style={{ color: margen(f) >= 0 ? C.ok : C.bad }}>Margen: <b>{money(margen(f), "Gs")} ({margenPct(f).toFixed(1)}%)</b></span></div>
      <SubT>Fotos del vehículo</SubT>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <FotosLocal label="Exterior" arr={f.fotosExt || []} onAdd={(imgs) => setF((s) => ({ ...s, fotosExt: [...(s.fotosExt || []), ...imgs] }))} onDel={(i) => setF((s) => ({ ...s, fotosExt: s.fotosExt.filter((_, k) => k !== i) }))} />
        <FotosLocal label="Interior" arr={f.fotosInt || []} onAdd={(imgs) => setF((s) => ({ ...s, fotosInt: [...(s.fotosInt || []), ...imgs] }))} onDel={(i) => setF((s) => ({ ...s, fotosInt: s.fotosInt.filter((_, k) => k !== i) }))} />
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "space-between", marginTop: 12 }}>
        <div style={{ display: "flex", gap: 8 }}><Btn kind="ghost" onClick={() => facturaPDF(f, cfg)}>Factura gastos PDF</Btn><Btn kind="ghost" onClick={() => waFactura(f, cfg)} style={{ color: "#25D366", borderColor: "#25D366" }}>WhatsApp</Btn></div>
        <div style={{ display: "flex", gap: 8 }}><Btn kind="ghost" onClick={onClose}>Cancelar</Btn><Btn kind="acc" onClick={() => onSave(f)}>Guardar</Btn></div>
      </div>
    </Modal>
  );
}

// ============================================================ CLIENTES
function Clientes({ db, cfg, setDb, tid, selCli, setSelCli }) {
  const [edit, setEdit] = useState(null); const [q, setQ] = useState("");
  const addCli = (c) => setDb((s) => ({ ...s, clientes: [{ ...c, id: uid(), tenantId: tid, fechaAlta: today() }, ...s.clientes] }));
  const updCli = (id, patch) => setDb((s) => ({ ...s, clientes: s.clientes.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
  const delCli = (id) => { const c = db.clientes.find((x) => x.id === id); if (!c) return; setDb((s) => ({ ...s, clientes: s.clientes.filter((x) => x.id !== id), papelera: [{ id: uid(), tenantId: tid, tipo: "cliente", data: c, fecha: today(), nombre: c.nombre }, ...(s.papelera || [])] })); };
  const lista = db.clientes.filter((c) => (c.nombre + " " + (c.ci || "")).toLowerCase().includes(q.toLowerCase()));
  const deudaCli = (id) => db.ventas.filter((v) => v.clienteId === id).reduce((a, v) => a + toGs(deudaVenta(v, cfg.tasaMora, cfg.cotizacion).total, v.moneda, cfg), 0);
  const conDeuda = db.clientes.filter((c) => deudaCli(c.id) > 0).length;
  const deudaTotal = db.clientes.reduce((a, c) => a + deudaCli(c.id), 0);
  if (selCli) { const cli = db.clientes.find((c) => c.id === selCli); if (cli) return <ClienteDetalle cli={cli} db={db} cfg={cfg} setDb={setDb} volver={() => setSelCli(null)} />; }
  return (
    <div>
      <Titulo icon="clientes" sub="Registro y ficha de clientes">Clientes</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginBottom: 16 }}><Kpi t="Clientes" v={db.clientes.length} /><Kpi t="Con deuda" v={conDeuda} c={conDeuda ? C.warn : C.ok} /><Kpi t="Deuda total (Gs eq.)" v={money(deudaTotal, "Gs")} c={deudaTotal ? C.bad : C.ok} /></div>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 10 }}><b style={{ marginRight: "auto" }}>Registro de clientes</b><input style={{ ...inp, width: 220 }} placeholder="Buscar por nombre o C.I." value={q} onChange={(e) => setQ(e.target.value)} /><Btn kind="acc" onClick={() => setEdit("new")}>+ Nuevo cliente</Btn></div>
      {lista.length === 0 && <Empty t="Sin clientes. Registrá el primero." />}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {lista.map((c) => { const d = deudaCli(c.id); return (
          <div key={c.id} className="card-hover" style={{ ...box, padding: 12, display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ width: 36, height: 36, borderRadius: "50%", background: c.foto ? `center/cover url(${c.foto})` : `linear-gradient(135deg, ${C.acc}, #123a86)`, color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, flexShrink: 0 }}>{!c.foto && (c.nombre || "?")[0]}</div>
            <div style={{ flex: 1 }}><div style={{ fontWeight: 700 }}>{c.nombre}</div><div style={{ fontSize: 12, color: C.dim }}>C.I./RUC {c.ci || "—"} · {c.tel || "—"} · {c.ciudad || ""}</div></div>
            <div style={{ textAlign: "right", fontSize: 13 }}>{d > 0 ? <span style={{ color: C.bad }}>Debe {money(d, "Gs")}</span> : <span style={{ color: C.ok }}>Sin deuda</span>}</div>
            <Btn small onClick={() => setSelCli(c.id)}>Ver / Cobrar</Btn><Btn small kind="ghost" onClick={() => setEdit(c)}>Editar</Btn><Btn small kind="ghost" onClick={() => { if (confirm("¿Eliminar cliente?")) delCli(c.id); }}>✕</Btn>
          </div>
        ); })}
      </div>
      {edit && <ClienteModal cli={edit === "new" ? null : edit} onClose={() => setEdit(null)} onSave={(c) => { if (edit === "new") addCli(c); else updCli(edit.id, c); setEdit(null); }} />}
    </div>
  );
}
function ClienteModal({ cli, onClose, onSave }) {
  const [f, setF] = useState(cli || { nombre: "", ci: "", tel: "", email: "", direccion: "", ciudad: "Ciudad del Este", ocupacion: "", notas: "" });
  const [firmaOpen, setFirmaOpen] = useState(false);
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  return (
    <Modal onClose={onClose} w={560}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 14 }}><b>{cli ? "Editar" : "Nuevo"} cliente</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <Field label="Nombre y apellido"><input style={inp} value={f.nombre} onChange={(e) => set("nombre", e.target.value)} /></Field>
        <Field label="C.I. / RUC"><input style={inp} value={f.ci} onChange={(e) => set("ci", e.target.value)} /></Field>
        <Field label="Teléfono (WhatsApp)"><input style={inp} value={f.tel} onChange={(e) => set("tel", e.target.value)} placeholder="0991 436196" /></Field>
        <Field label="Email"><input style={inp} value={f.email} onChange={(e) => set("email", e.target.value)} /></Field>
        <Field label="Dirección"><input style={inp} value={f.direccion} onChange={(e) => set("direccion", e.target.value)} /></Field>
        <Field label="Ciudad"><input style={inp} value={f.ciudad} onChange={(e) => set("ciudad", e.target.value)} /></Field>
        <Field label="Ocupación"><input style={inp} value={f.ocupacion} onChange={(e) => set("ocupacion", e.target.value)} /></Field>
      </div>
      <Field label="Notas"><textarea style={{ ...inp, minHeight: 50, marginTop: 10 }} value={f.notas} onChange={(e) => set("notas", e.target.value)} /></Field>
      <SubT>Foto del cliente y del documento</SubT>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <FotoUnica label="Foto del cliente" valor={f.foto} onSet={(d) => set("foto", d)} />
        <FotoUnica label="Foto del documento / licencia" valor={f.docFoto} onSet={(d) => set("docFoto", d)} />
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 12 }}>
        <span style={{ fontSize: 12, color: C.dim }}>Firma del cliente (para contratos/actas):</span>
        <Btn small onClick={() => setFirmaOpen(true)}>{f.firma ? "Editar firma" : "Firmar"}</Btn>
        {f.firma && <><img src={f.firma} style={{ height: 34, background: "#fff", borderRadius: 4, padding: 2 }} /><Btn small kind="ghost" onClick={() => set("firma", null)}>Quitar</Btn></>}
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}><Btn kind="ghost" onClick={onClose}>Cancelar</Btn><Btn kind="acc" onClick={() => f.nombre ? onSave(f) : alert("Ingresá el nombre")}>Guardar</Btn></div>
      {firmaOpen && <FirmaPad valor={f.firma} titulo="Firma del cliente" onSave={(d) => { set("firma", d || null); setFirmaOpen(false); }} onClose={() => setFirmaOpen(false)} />}
    </Modal>
  );
}

function PagoModal({ venta, cli, veh, cuota: c, cfg, onClose, onConfirm }) {
  const m = venta.moneda; const cot = cfg.cotizacion || 1;
  const vencida = c.venc < today(); const mora = vencida ? calcMora(c, cfg.tasaMora) : { dias: 0, monto: 0 };
  const [descMora, setDescMora] = useState("");
  const effMora = Math.max(0, mora.monto - (+descMora || 0));
  const total = (c.monto || 0) + effMora;
  const totalGs = m === "USD" ? total * cot : total;
  const abonadoGs = c.abonadoGs || 0;
  const saldoGs = Math.max(0, totalGs - abonadoGs); const saldoUSD = saldoGs / cot;
  const [pagoGs, setPagoGs] = useState(""); const [pagoUSD, setPagoUSD] = useState("");
  const gs = +pagoGs || 0, usd = +pagoUSD || 0;
  const pagadoGs = gs + usd * cot;
  const faltaGs = Math.max(0, saldoGs - pagadoGs); const faltaUSD = faltaGs / cot; const vueltoGs = Math.max(0, pagadoGs - saldoGs);
  const completo = pagadoGs + 1 >= saldoGs;
  const parcial = pagadoGs > 0 && !completo;
  const completarGs = () => setPagoGs(String(Math.round(Math.max(0, saldoGs - usd * cot))));
  const completarUSD = () => setPagoUSD((Math.max(0, saldoGs - gs) / cot).toFixed(2));
  const cuadro = { ...box, background: C.panel2, padding: 12 };
  return (
    <Modal onClose={onClose} w={440}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><b>Registrar pago — {etiquetaCuota(c, venta.plan)}</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <div style={{ ...box, background: C.panel2, padding: 14 }}>
        <Rows rows={[["Cuota", money(c.monto, m)], ["Vencimiento", c.venc]]} />
        {vencida && <div style={{ borderTop: `1px solid ${C.border}`, marginTop: 8, paddingTop: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", color: C.bad, fontSize: 13 }}><span>Atraso</span><span>{mora.dias} días</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", color: C.bad, fontSize: 13, fontWeight: 700 }}><span>Interés por mora ({cfg.tasaMora}%/mes)</span><span>{money(mora.monto, m)}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 6 }}><span style={{ fontSize: 12, color: C.dim }}>Descuento de intereses <a onClick={() => setDescMora(String(Math.round(mora.monto)))} style={{ color: C.acc, cursor: "pointer" }}>bonificar todo</a></span><input type="number" style={{ ...inp, width: 130 }} value={descMora} onChange={(e) => setDescMora(e.target.value)} placeholder="0" /></div>
          {effMora !== mora.monto && <div style={{ display: "flex", justifyContent: "space-between", color: C.ok, fontSize: 13, fontWeight: 700 }}><span>Interés a cobrar (con descuento)</span><span>{money(effMora, m)}</span></div>}
        </div>}
        {abonadoGs > 0 && <div style={{ display: "flex", justifyContent: "space-between", color: C.ok, fontSize: 13, marginTop: 8, paddingTop: 8, borderTop: `1px solid ${C.border}` }}><span>Ya abonado</span><span>Gs {nf.format(Math.round(abonadoGs))}</span></div>}
        <div style={{ borderTop: `2px solid ${C.acc}`, marginTop: 10, paddingTop: 10, display: "flex", justifyContent: "space-between", fontSize: 18, fontWeight: 800 }}><span>SALDO A PAGAR</span><span style={{ color: C.hi }}>{m === "USD" ? "US$ " + saldoUSD.toFixed(2) : money(saldoGs, "Gs")}</span></div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: C.dim, marginTop: 2 }}><span>Gs {nf.format(Math.round(saldoGs))}</span><span>US$ {saldoUSD.toFixed(2)}</span></div>
      </div>
      <SubT>Monto pagado (parcial o total, puede ser mixto)</SubT>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <div style={cuadro}><div style={{ fontSize: 12, color: C.dim, marginBottom: 6, display: "flex", justifyContent: "space-between" }}>Guaraníes (Gs) <a onClick={completarGs} style={{ color: C.acc, cursor: "pointer" }}>completar</a></div><input type="number" style={{ ...inp, fontSize: 16 }} value={pagoGs} onChange={(e) => setPagoGs(e.target.value)} placeholder="0" /></div>
        <div style={cuadro}><div style={{ fontSize: 12, color: C.dim, marginBottom: 6, display: "flex", justifyContent: "space-between" }}>Dólares (US$) <a onClick={completarUSD} style={{ color: C.acc, cursor: "pointer" }}>completar</a></div><input type="number" style={{ ...inp, fontSize: 16 }} value={pagoUSD} onChange={(e) => setPagoUSD(e.target.value)} placeholder="0" /></div>
      </div>
      <div style={{ ...box, padding: 12, marginTop: 12, background: completo ? "rgba(34,211,154,.08)" : parcial ? "rgba(43,123,255,.08)" : "rgba(245,166,35,.08)", borderColor: completo ? C.ok : parcial ? C.acc : C.warn }}>
        {completo ? <div style={{ display: "flex", justifyContent: "space-between", color: C.ok, fontWeight: 700 }}><span>✓ Cuota cancelada</span>{vueltoGs > 1 && <span style={{ color: C.warn }}>Vuelto: Gs {nf.format(Math.round(vueltoGs))}</span>}</div>
          : parcial ? <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><div style={{ fontSize: 13, color: C.hi, fontWeight: 700 }}>Abono parcial · queda saldo:</div><div style={{ textAlign: "right" }}><div style={{ fontWeight: 700 }}>Gs {nf.format(Math.round(faltaGs))}</div><div style={{ fontSize: 12, color: C.dim }}>o US$ {faltaUSD.toFixed(2)}</div></div></div>
          : <div style={{ fontSize: 13, color: C.dim }}>Ingresá el monto (podés abonar una parte).</div>}
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}><Btn kind="ghost" onClick={onClose}>Cancelar</Btn><Btn kind="ok" onClick={() => pagadoGs > 0 ? onConfirm({ pagoGs: gs, pagoUSD: usd, moraMonto: effMora, diasAtraso: mora.dias }) : alert("Ingresá un monto mayor a 0.")}>{parcial ? "Registrar abono" : "Confirmar pago"}</Btn></div>
    </Modal>
  );
}
function ClienteDetalle({ cli, db, cfg, setDb, volver }) {
  const [pago, setPago] = useState(null);
  const [refin, setRefin] = useState(null);
  const ventas = db.ventas.filter((v) => v.clienteId === cli.id && v.plan);
  const veh = (id) => db.vehiculos.find((x) => x.id === id) || {};
  const registrarPago = (ventaId, n, extra) => {
    const venta = db.ventas.find((x) => x.id === ventaId); const vh = veh(venta.vehiculoId);
    const c = venta.plan.find((x) => x.n === n); const m = venta.moneda; const cot = cfg.cotizacion || 1;
    const total = (c.monto || 0) + (extra.moraMonto || 0);
    const totalGs = m === "USD" ? total * cot : total;
    const abonPrev = c.abonadoGs || 0;
    const saldoGs = Math.max(0, totalGs - abonPrev);
    const pagadoGs = (extra.pagoGs || 0) + (extra.pagoUSD || 0) * cot;
    const completo = pagadoGs + 1 >= saldoGs;
    const abonNuevo = abonPrev + pagadoGs;
    const nuevaCuota = completo
      ? { ...c, pagado: true, fechaPago: today(), moraPagada: extra.moraMonto, diasAtrasoPago: extra.diasAtraso, pagoGs: extra.pagoGs, pagoUSD: extra.pagoUSD, abonadoGs: abonNuevo }
      : { ...c, abonadoGs: abonNuevo, ultimoAbono: { pagoGs: extra.pagoGs, pagoUSD: extra.pagoUSD, fecha: today() } };
    setDb((s) => ({
      ...s,
      ventas: s.ventas.map((v) => v.id !== ventaId ? v : { ...v, plan: v.plan.map((x) => x.n !== n ? x : nuevaCuota) }),
      caja: [{ id: uid(), tenantId: venta.tenantId, fecha: today(), tipo: "ingreso", concepto: `${completo ? "Cobro" : "Abono"} cuota ${n} — ${cli.nombre} (${vh.marca || ""} ${vh.modelo || ""})`, monto: Math.round(pagadoGs), moneda: "Gs", ref: `pago:${ventaId}:${n}:${uid()}`, auto: true }, ...(s.caja || [])],
    }));
    setPago(null);
    auditar(setDb, completo ? "Registró cobro de cuota" : "Registró abono parcial", `${cli.nombre} · cuota ${n} · ${money(pagadoGs, "Gs")}`);
    if (completo) reciboPDF(cli, venta, vh, nuevaCuota, m, cfg);
    else abonoPDF(cli, venta, vh, c, { pagoGs: extra.pagoGs, pagoUSD: extra.pagoUSD, pagadoGs, saldoGs: Math.max(0, saldoGs - pagadoGs) }, m, cfg);
  };
  const anularPago = (ventaId, n) => setDb((s) => ({ ...s, ventas: s.ventas.map((v) => v.id !== ventaId ? v : { ...v, plan: v.plan.map((c) => c.n === n ? { ...c, pagado: false, fechaPago: null, moraPagada: 0, diasAtrasoPago: 0, pagoGs: 0, pagoUSD: 0, abonadoGs: 0, ultimoAbono: null } : c) }), caja: (s.caja || []).filter((m) => !(m.ref || "").startsWith(`pago:${ventaId}:${n}:`)) }));
  const refinanciar = (ventaId, datos) => {
    const venta = db.ventas.find((x) => x.id === ventaId); const vh = veh(venta.vehiculoId);
    const pagadas = venta.plan.filter((c) => c.pagado);
    const pend = venta.plan.filter((c) => !c.pagado);
    const capital = pend.reduce((a, c) => a + c.monto, 0);
    const mora = pend.filter((c) => c.venc < today()).reduce((a, c) => a + calcMora(c, cfg.tasaMora).monto, 0);
    const saldo = capital + mora; const entrega = +datos.entrega || 0;
    const r = generarPlan(saldo, entrega, +datos.nCuotas, 0, datos.fecha, null, +datos.cuotaManual);
    const startN = pagadas.reduce((mx, c) => Math.max(mx, c.n), 0);
    const nuevas = r.plan.map((c, i) => ({ ...c, n: startN + i + 1 }));
    const totalGs = toGs(entrega, venta.moneda, cfg);
    setDb((s) => ({
      ...s,
      ventas: s.ventas.map((v) => v.id !== ventaId ? v : { ...v, plan: [...pagadas, ...nuevas], cuota: r.cuota, capital: r.capital, tasa: 0, cuotaManual: +datos.cuotaManual > 0, refinanciaciones: [...(v.refinanciaciones || []), { fecha: datos.fecha, saldo, entrega, nCuotas: +datos.nCuotas, cuota: r.cuota }] }),
      caja: entrega > 0 ? [{ id: uid(), tenantId: venta.tenantId, fecha: datos.fecha, tipo: "ingreso", concepto: `Abono refinanciación — ${cli.nombre} (${vh.marca || ""} ${vh.modelo || ""})`, monto: Math.round(totalGs), moneda: "Gs", ref: `refin:${ventaId}:${uid()}`, auto: true }, ...(s.caja || [])] : (s.caja || []),
    }));
    refinPDF(cli, vh, { saldo, entrega, base: r.capital, nCuotas: +datos.nCuotas, cuota: r.cuota, fecha: datos.fecha, moneda: venta.moneda }, cfg);
    setRefin(null);
  };
  const deudaGs = ventas.reduce((a, v) => a + toGs(deudaVenta(v, cfg.tasaMora, cfg.cotizacion).total, v.moneda, cfg), 0);
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14 }}>
        <Btn small kind="ghost" onClick={volver}>← Volver</Btn>
        <div><div style={{ fontWeight: 800, fontSize: 18 }}>{cli.nombre}</div><div style={{ fontSize: 12, color: C.dim }}>C.I./RUC {cli.ci || "—"} · {cli.tel || "—"} · {cli.direccion || ""} {cli.ciudad || ""}</div></div>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 12 }}>
          {ventas.length > 0 && <Btn small onClick={() => estadoCuentaPDF(cli, ventas, db.vehiculos, cfg)}>Estado de cuenta PDF</Btn>}
          <div style={{ textAlign: "right" }}><div style={{ fontSize: 11, color: C.dim }}>DEUDA TOTAL (Gs eq.)</div><div style={{ fontWeight: 800, fontSize: 18, color: deudaGs ? C.bad : C.ok }}>{money(deudaGs, "Gs")}</div></div>
        </div>
      </div>
      {ventas.length === 0 && <Empty t="Este cliente no tiene compras a crédito registradas." />}
      {ventas.map((v) => { const vh = veh(v.vehiculoId); const m = v.moneda; const d = deudaVenta(v, cfg.tasaMora, cfg.cotizacion); return (
        <div key={v.id} style={{ ...box, marginBottom: 14 }}>
          <div style={{ padding: 12, borderBottom: `1px solid ${C.border}`, display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            <div style={{ fontWeight: 700 }}>🚗 {vh.marca} {vh.modelo} {vh.anio} <span style={{ color: C.dim, fontWeight: 400 }}>· {vh.color} · chasis {vh.vin || "—"}</span></div>
            <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10 }}>
              <Btn small kind="ghost" onClick={() => pagarePDF(cli, v, vh, cfg)}>Pagaré</Btn>
              {v.plan.some((c) => !c.pagado) && <Btn small kind="ghost" onClick={() => setRefin(v)} style={{ color: C.warn, borderColor: C.warn }}>Refinanciar</Btn>}
              <span style={{ fontSize: 12, color: C.dim }}>Venta {v.fecha} · {v.plan.filter((c) => !c.refuerzo).length} cuotas{v.plan.some((c) => c.refuerzo) ? ` + ${v.plan.filter((c) => c.refuerzo).length} refuerzo(s)` : ""} · {+v.tasa > 0 ? `${v.tasa}% anual` : "cuota fija"}{(v.refinanciaciones || []).length ? " · refinanciada" : ""}</span>
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 10, padding: 12 }}>
            <Kpi t="Precio" v={money(v.precio, m)} /><Kpi t="Cuota mensual" v={money(v.cuota, m)} /><Kpi t="Saldo capital" v={money(d.capital, m)} /><Kpi t="Interés mora" v={money(d.mora, m)} c={d.mora ? C.bad : C.ok} />
          </div>
          {d.vencidas > 0 && <div style={{ margin: "0 12px 12px", padding: 10, ...box, borderColor: C.bad, background: "rgba(231,76,60,.10)", color: C.bad, fontSize: 13, fontWeight: 600 }}>🔔 {d.vencidas} cuota(s) atrasada(s) · Total exigible con interés: {money(d.total, m)}</div>}
          <div style={{ overflow: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead><tr style={{ background: C.panel2, color: C.dim, textAlign: "left" }}><th style={th}>Cuota</th><th style={th}>Vence</th><th style={th}>Monto</th><th style={th}>Atraso</th><th style={th}>Interés generado</th><th style={th}>Total a pagar</th><th style={th}>Estado</th><th style={th}>Acción</th></tr></thead>
              <tbody>{v.plan.map((c) => {
                const vencida = !c.pagado && c.venc < today(); const mora = vencida ? calcMora(c, cfg.tasaMora) : { dias: c.diasAtrasoPago || 0, monto: 0 };
                const interes = c.pagado ? (c.moraPagada || 0) : mora.monto; const total = (c.monto || 0) + interes;
                const cot = cfg.cotizacion || 1; const abonMon = (c.abonadoGs || 0) ? (m === "USD" ? (c.abonadoGs / cot) : c.abonadoGs) : 0; const saldoMon = Math.max(0, total - abonMon); const parcialRow = !c.pagado && (c.abonadoGs || 0) > 0;
                return (
                  <tr key={c.n} style={{ borderTop: `1px solid ${C.border}`, background: vencida ? "rgba(255,92,98,.06)" : "transparent" }}>
                    <td style={td}>{c.refuerzo ? <span style={{ color: C.warn, fontWeight: 600 }}>{etiquetaCuota(c, v.plan)}</span> : etiquetaCuota(c, v.plan).replace("Cuota ", "")}</td><td style={td}>{c.venc}</td><td style={td}>{money(c.monto, m)}</td>
                    <td style={{ ...td, color: interes ? C.bad : C.dim }}>{c.pagado ? (c.diasAtrasoPago ? c.diasAtrasoPago + "d" : "—") : vencida ? mora.dias + "d" : "—"}</td>
                    <td style={{ ...td, color: interes ? C.bad : C.dim, fontWeight: interes ? 700 : 400 }}>{money(interes, m)}</td>
                    <td style={{ ...td, fontWeight: 700 }}>{parcialRow ? money(saldoMon, m) : money(total, m)}{parcialRow && <div style={{ fontSize: 11, color: C.dim, fontWeight: 400 }}>abonó {money(abonMon, m)}</div>}</td>
                    <td style={{ ...td, color: c.pagado ? C.ok : parcialRow ? C.acc : vencida ? C.bad : C.dim }}>{c.pagado ? "✓ Pagada" : parcialRow ? "Parcial" : vencida ? "Vencida" : "Pendiente"}</td>
                    <td style={td}>{c.pagado ? <div style={{ display: "flex", gap: 6 }}><Btn small kind="ghost" onClick={() => reciboPDF(cli, v, vh, c, m, cfg)}>Recibo</Btn><Btn small kind="ghost" onClick={() => waRecibo(cli, v, vh, c, m, cfg)} style={{ color: "#25D366", borderColor: "#25D366" }}>WhatsApp</Btn><Btn small kind="ghost" onClick={() => anularPago(v.id, c.n)}>Anular</Btn></div> : <div style={{ display: "flex", gap: 6 }}><Btn small kind="ok" onClick={() => setPago({ ventaId: v.id, cuota: c })}>{parcialRow ? "Abonar más" : "Agregar pago"}</Btn>{parcialRow && <Btn small kind="ghost" onClick={() => anularPago(v.id, c.n)}>Anular</Btn>}</div>}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        </div>
      ); })}
      {pago && (() => { const v = db.ventas.find((x) => x.id === pago.ventaId); return <PagoModal venta={v} cli={cli} veh={veh(v.vehiculoId)} cuota={pago.cuota} cfg={cfg} onClose={() => setPago(null)} onConfirm={(ex) => registrarPago(v.id, pago.cuota.n, ex)} />; })()}
      {refin && <RefinanciarModal venta={refin} cfg={cfg} onClose={() => setRefin(null)} onConfirm={(d) => refinanciar(refin.id, d)} />}
    </div>
  );
}

// ============================================================ VENTAS
function Ventas({ db, cfg, setDb, tid, vendedor, vehParaVenta, setVehParaVenta, setVeh }) {
  const disponibles = db.vehiculos.filter((v) => v.estado !== "Vendido");
  const [tipo, setTipo] = useState("credito");
  const [f, setF] = useState({ clienteId: "", vehiculoId: vehParaVenta || "", moneda: cfg.moneda, entrega: "", nCuotas: 12, tasa: 0, cuotaManual: "", fecha: today() });
  const [refuerzos, setRefuerzos] = useState([]); // [{ fecha, monto }]
  const setRef = (k, campo, valor) => setRefuerzos((rs) => rs.map((r, x) => x === k ? { ...r, [campo]: valor } : r));
  const [precio, setPrecio] = useState("");
  const [permutaOn, setPermutaOn] = useState(false);
  const [pf, setPf] = useState({ marca: "", modelo: "", anio: "", chapa: "", color: "", valor: "" });
  const [garanteOn, setGaranteOn] = useState(false);
  const [gf, setGf] = useState({ nombre: "", ci: "", tel: "", direccion: "" });
  const setG = (k, v) => setGf((s) => ({ ...s, [k]: v }));
  const setP = (k, v) => setPf((s) => ({ ...s, [k]: v }));
  useEffect(() => { if (vehParaVenta) { setF((s) => ({ ...s, vehiculoId: vehParaVenta })); setVehParaVenta(null); } }, []);
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const veh = db.vehiculos.find((v) => v.id === f.vehiculoId);
  const precioBase = veh ? (f.moneda === "USD" ? (veh.precioVenta || 0) / cfg.cotizacion : veh.precioVenta || 0) : 0;
  const precioFinal = precio === "" ? precioBase : +precio;
  const prev = veh && tipo === "credito" ? generarPlan(precioFinal, +f.entrega || 0, +f.nCuotas, 0, f.fecha, refuerzos, +f.cuotaManual) : null;
  const mkPermuta = () => {
    if (!permutaOn || !(+pf.valor)) return { veh: null, valorGs: 0 };
    const nv = { id: uid(), tenantId: tid, marca: pf.marca, modelo: pf.modelo, anio: pf.anio, chapa: pf.chapa, color: pf.color, vin: "", km: "", combustible: "Nafta", condicion: "Bueno", procedencia: "Recibido en permuta", fechaIngreso: today(), estado: "Disponible", precioCompra: +pf.valor, precioVenta: +pf.valor, gastos: {}, gastosExtra: [], fotosExt: [], fotosInt: [], nota: "Recibido en permuta" };
    return { veh: nv, valorGs: +pf.valor };
  };
  const limpiar = () => { setF({ clienteId: "", vehiculoId: "", moneda: cfg.moneda, entrega: "", nCuotas: 12, tasa: 0, cuotaManual: "", fecha: today() }); setRefuerzos([]); setPrecio(""); setPermutaOn(false); setPf({ marca: "", modelo: "", anio: "", chapa: "", color: "", valor: "" }); setGaranteOn(false); setGf({ nombre: "", ci: "", tel: "", direccion: "" }); };
  const confirmarCredito = () => {
    if (!f.clienteId) return alert("Elegí un cliente"); if (!veh) return alert("Elegí un vehículo");
    const malos = refuerzos.filter((x) => x.fecha || x.monto).filter((x) => !x.fecha || !(+x.monto > 0) || x.fecha <= f.fecha);
    if (malos.length) return alert("Revisá los refuerzos: cada uno necesita monto y una fecha posterior a la fecha base.");
    const { veh: pv, valorGs } = mkPermuta();
    const permutaMon = f.moneda === "USD" ? valorGs / cfg.cotizacion : valorGs;
    const r = generarPlan(precioFinal, (+f.entrega || 0) + permutaMon, +f.nCuotas, 0, f.fecha, refuerzos, +f.cuotaManual);
    if (r.noCubre) return alert("Las cuotas más los refuerzos no cubren el saldo a financiar. Subí el monto de la cuota o la cantidad de cuotas.");
    if (r.excede) return alert("Los refuerzos superan el saldo a financiar. Bajá los montos o la cantidad de refuerzos.");
    const id = uid();
    setDb((s) => ({
      ...s,
      ventas: [{ id, tenantId: tid, tipo: "credito", vendedor, clienteId: f.clienteId, vehiculoId: f.vehiculoId, fecha: f.fecha, moneda: f.moneda, precio: precioFinal, entrega: +f.entrega || 0, nCuotas: +f.nCuotas, tasa: 0, cuotaManual: +f.cuotaManual > 0, permuta: pv ? { vehiculoId: pv.id, valorGs, desc: `${pf.marca} ${pf.modelo} ${pf.anio}` } : null, garante: garanteOn && gf.nombre ? { ...gf } : null, ...r }, ...s.ventas],
      vehiculos: (pv ? [pv, ...s.vehiculos] : s.vehiculos).map((v) => v.id === f.vehiculoId ? { ...v, estado: "Vendido", clienteId: f.clienteId } : v),
    }));
    limpiar();
    auditar(setDb, "Registró venta a crédito", `${(db.clientes.find((c) => c.id === f.clienteId) || {}).nombre || ""} — ${veh.marca} ${veh.modelo} · ${money(precioFinal, f.moneda)}`);
    alert("Venta a crédito registrada." + (pv ? " Auto recibido en permuta agregado al stock." : "") + " Seguí el cobro en Cobranza.");
  };
  const confirmarContado = () => {
    if (!f.clienteId) return alert("Elegí un cliente"); if (!veh) return alert("Elegí un vehículo");
    const id = uid(); const cli = db.clientes.find((c) => c.id === f.clienteId) || {};
    const { veh: pv, valorGs } = mkPermuta();
    const permutaMon = f.moneda === "USD" ? valorGs / cfg.cotizacion : valorGs;
    const cashMon = Math.max(0, precioFinal - permutaMon);
    const cashGs = Math.round(toGs(cashMon, f.moneda, cfg));
    setDb((s) => ({
      ...s,
      ventas: [{ id, tenantId: tid, tipo: "contado", vendedor, clienteId: f.clienteId, vehiculoId: f.vehiculoId, fecha: f.fecha, moneda: f.moneda, precio: precioFinal, permuta: pv ? { vehiculoId: pv.id, valorGs, desc: `${pf.marca} ${pf.modelo} ${pf.anio}` } : null }, ...s.ventas],
      vehiculos: (pv ? [pv, ...s.vehiculos] : s.vehiculos).map((v) => v.id === f.vehiculoId ? { ...v, estado: "Vendido", clienteId: f.clienteId } : v),
      caja: cashGs > 0 ? [{ id: uid(), tenantId: tid, fecha: f.fecha, tipo: "ingreso", concepto: `Venta contado — ${cli.nombre} (${veh.marca} ${veh.modelo})${pv ? " [con permuta]" : ""}`, monto: cashGs, moneda: "Gs", ref: `venta:${id}`, auto: true }, ...(s.caja || [])] : (s.caja || []),
    }));
    reciboContadoPDF(cli, { precio: precioFinal, moneda: f.moneda, fecha: f.fecha, id }, veh, cfg);
    limpiar();
    auditar(setDb, "Registró venta al contado", `${cli.nombre || ""} — ${veh.marca} ${veh.modelo} · ${money(precioFinal, f.moneda)}`);
    alert("Venta al contado registrada." + (pv ? " Auto recibido en permuta agregado al stock." : ""));
  };
  const permutaUI = (
    <div style={{ marginTop: 12 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: C.txt }}><input type="checkbox" checked={permutaOn} onChange={(e) => setPermutaOn(e.target.checked)} />Recibe un auto en parte de pago (permuta)</label>
      {permutaOn && (
        <div style={{ ...box, background: C.panel2, padding: 12, marginTop: 8 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10 }}>
            <Field label="Marca"><input style={inp} value={pf.marca} onChange={(e) => setP("marca", e.target.value)} /></Field>
            <Field label="Modelo"><input style={inp} value={pf.modelo} onChange={(e) => setP("modelo", e.target.value)} /></Field>
            <Field label="Año"><input style={inp} value={pf.anio} onChange={(e) => setP("anio", e.target.value)} /></Field>
            <Field label="Chapa"><input style={inp} value={pf.chapa} onChange={(e) => setP("chapa", e.target.value)} /></Field>
            <Field label="Color"><input style={inp} value={pf.color} onChange={(e) => setP("color", e.target.value)} /></Field>
            <Field label="Valor de toma (Gs)"><input type="number" style={{ ...inp, borderColor: C.acc }} value={pf.valor} onChange={(e) => setP("valor", e.target.value)} /></Field>
          </div>
          <div style={{ fontSize: 12, color: C.dim, marginTop: 6 }}>El auto entra al stock como Disponible (costo = valor de toma) y su valor se descuenta del pago.</div>
        </div>
      )}
    </div>
  );
  const delVenta = (v) => { if (confirm("¿Eliminar esta venta? El vehículo volverá a Disponible (podés restaurarla desde Papelera).")) { const cli = db.clientes.find((c) => c.id === v.clienteId) || {}; const vh = db.vehiculos.find((x) => x.id === v.vehiculoId) || {}; setDb((s) => ({ ...s, ventas: s.ventas.filter((x) => x.id !== v.id), caja: (s.caja || []).filter((m) => m.ref !== `venta:${v.id}` && !(m.ref || "").startsWith(`pago:${v.id}:`)), papelera: [{ id: uid(), tenantId: tid, tipo: "venta", data: v, fecha: today(), nombre: `${cli.nombre || ""} — ${vh.marca || ""} ${vh.modelo || ""}` }, ...(s.papelera || [])] })); setVeh(v.vehiculoId, { estado: "Disponible" }); } };
  return (
    <div>
      <Titulo icon="ventas" sub="Ventas a crédito y al contado">Ventas</Titulo>
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <Btn kind={tipo === "credito" ? "acc" : "ghost"} onClick={() => setTipo("credito")}>Venta a crédito</Btn>
        <Btn kind={tipo === "contado" ? "acc" : "ghost"} onClick={() => setTipo("contado")}>Venta al contado</Btn>
      </div>
      {db.clientes.length === 0 && <div style={{ ...box, padding: 10, margin: "10px 0", color: C.warn, fontSize: 13 }}>⚠ Primero registrá un cliente.</div>}
      <div style={{ ...box, padding: 16, marginTop: 4 }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <Field label="Cliente"><select style={inp} value={f.clienteId} onChange={(e) => set("clienteId", e.target.value)}><option value="">— Elegir cliente —</option>{db.clientes.map((c) => <option key={c.id} value={c.id}>{c.nombre} · {c.ci}</option>)}</select></Field>
          <Field label="Vehículo (disponible)"><select style={inp} value={f.vehiculoId} onChange={(e) => set("vehiculoId", e.target.value)}><option value="">— Elegir vehículo —</option>{disponibles.map((v) => <option key={v.id} value={v.id}>{v.marca} {v.modelo} {v.anio} · {money(v.precioVenta, "Gs")}</option>)}</select></Field>
        </div>
        {tipo === "credito" ? (
          <>
            <SubT>Condiciones de financiación</SubT>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12 }}>
              <Field label="Moneda"><select style={inp} value={f.moneda} onChange={(e) => { set("moneda", e.target.value); setPrecio(""); }}><option>Gs</option><option>USD</option></select></Field>
              <Field label={`Precio venta (${f.moneda})`}><input type="number" style={inp} value={precio} placeholder={veh ? Math.round(precioBase).toString() : ""} onChange={(e) => setPrecio(e.target.value)} /></Field>
              <Field label={`Entrega inicial (${f.moneda})`}><input type="number" style={inp} value={f.entrega} onChange={(e) => set("entrega", e.target.value)} /></Field>
              <Field label="N° de cuotas"><input type="number" style={inp} value={f.nCuotas} onChange={(e) => set("nCuotas", e.target.value)} /></Field>
              <Field label={`Monto de cuota (${f.moneda === "USD" ? "US$" : "Gs"})`}><input type="number" min="0" style={inp} value={f.cuotaManual} placeholder={prev && !(+f.cuotaManual > 0) ? `Sin interés: ${Math.round(prev.cuota)}` : "Escribí el monto de cada cuota"} onChange={(e) => set("cuotaManual", e.target.value)} /></Field>
              <Field label="Fecha 1ª cuota (base)"><input type="date" style={inp} value={f.fecha} onChange={(e) => set("fecha", e.target.value)} /></Field>
            </div>
            <div style={{ ...box, background: C.panel2, padding: 12, marginTop: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <b style={{ fontSize: 13.5 }}>Refuerzos</b>
                <span style={{ fontSize: 12, color: C.dim, flex: 1 }}>Pagos extra en fechas puntuales (aguinaldo, cosecha…). {+f.cuotaManual > 0 ? "Se suman a las cuotas." : "Bajan el valor de la cuota."}</span>
                <Btn small onClick={() => setRefuerzos((rs) => [...rs, { fecha: rs.length ? fechaISO(sumarMeses(rs[rs.length - 1].fecha || f.fecha, 6)) : fechaISO(sumarMeses(f.fecha, 6)), monto: "" }])}>+ Agregar refuerzo</Btn>
              </div>
              {refuerzos.map((r, k) => (
                <div key={k} style={{ display: "grid", gridTemplateColumns: "60px 1fr 1fr auto", gap: 10, alignItems: "end", marginTop: 10 }}>
                  <div style={{ fontSize: 13, color: C.dim, paddingBottom: 10 }}>N° {k + 1}</div>
                  <Field label="Fecha"><input type="date" style={inp} value={r.fecha} onChange={(e) => setRef(k, "fecha", e.target.value)} /></Field>
                  <Field label={`Monto (${f.moneda})`}><input type="number" style={inp} value={r.monto} onChange={(e) => setRef(k, "monto", e.target.value)} /></Field>
                  <Btn small kind="ghost" onClick={() => setRefuerzos((rs) => rs.filter((_, x) => x !== k))} style={{ color: C.bad, borderColor: C.bad, marginBottom: 4 }}>✕</Btn>
                </div>
              ))}
            </div>
            {prev && <div style={{ ...box, background: C.panel2, padding: 12, marginTop: 12, display: "flex", gap: 24, flexWrap: "wrap" }}><span style={{ color: C.dim }}>Capital: <b style={{ color: C.txt }}>{money(prev.capital, f.moneda)}</b></span><span style={{ color: C.dim }}>Cuota: <b style={{ color: C.ok }}>{money(prev.cuota, f.moneda)}</b></span>{prev.totalRefuerzos > 0 && <span style={{ color: C.dim }}>Refuerzos: <b style={{ color: C.txt }}>{money(prev.totalRefuerzos, f.moneda)}</b></span>}<span style={{ color: C.dim }}>Total: <b style={{ color: C.txt }}>{money(prev.plan.reduce((a, c) => a + c.monto, 0) + (+f.entrega || 0), f.moneda)}</b></span>{prev.plan.reduce((a, c) => a + c.monto, 0) - prev.capital > 0 && <span style={{ color: C.dim }}>Recargo: <b style={{ color: C.warn }}>{money(prev.plan.reduce((a, c) => a + c.monto, 0) - prev.capital, f.moneda)}</b></span>}{prev.excede && <span style={{ color: C.bad, fontWeight: 600 }}>Los refuerzos superan el saldo a financiar</span>}{prev.noCubre && <span style={{ color: C.bad, fontWeight: 600 }}>Las cuotas + refuerzos no cubren el saldo</span>}</div>}
            {prev && prev.plan.length > 0 && (() => {
              const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
              const total = prev.plan.reduce((a, c) => a + c.monto, 0);
              let resta = total;
              const th = { textAlign: "left", padding: "8px 10px", color: C.dim, fontWeight: 600, fontSize: 12, borderBottom: `1px solid ${C.border}`, position: "sticky", top: 0, background: C.panel2 };
              const tdS = { padding: "7px 10px", borderBottom: `1px solid ${C.border}`, fontSize: 13 };
              return (
                <div style={{ ...box, background: C.panel2, padding: 0, marginTop: 12, overflow: "hidden" }}>
                  <div style={{ padding: "10px 12px", display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}><b>Simulación del plan de pagos</b><span style={{ color: C.dim, fontSize: 12 }}>{prev.plan.filter((c) => !c.refuerzo).length} cuotas{prev.totalRefuerzos > 0 ? ` + ${prev.plan.filter((c) => c.refuerzo).length} refuerzo(s)` : ""} · del {prev.plan[0].venc.split("-").reverse().join("/")} al {prev.plan[prev.plan.length - 1].venc.split("-").reverse().join("/")}</span></div>
                  <div style={{ maxHeight: 320, overflowY: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead><tr><th style={th}>N°</th><th style={th}>Concepto</th><th style={th}>Mes</th><th style={th}>Vencimiento</th><th style={{ ...th, textAlign: "right" }}>Monto</th><th style={{ ...th, textAlign: "right" }}>Saldo</th></tr></thead>
                      <tbody>{prev.plan.map((c) => { resta -= c.monto; const [y, mo, dd] = c.venc.split("-"); return (
                        <tr key={c.n} style={c.refuerzo ? { background: "rgba(245,158,11,.08)" } : null}>
                          <td style={{ ...tdS, color: C.dim }}>{c.n}</td>
                          <td style={{ ...tdS, color: c.refuerzo ? C.warn : C.txt, fontWeight: c.refuerzo ? 600 : 400 }}>{etiquetaCuota(c, prev.plan)}</td>
                          <td style={{ ...tdS, textTransform: "capitalize" }}>{MESES[+mo - 1]} {y}</td>
                          <td style={tdS}>{dd}/{mo}/{y}</td>
                          <td style={{ ...tdS, textAlign: "right", fontWeight: 600 }}>{money(c.monto, f.moneda)}</td>
                          <td style={{ ...tdS, textAlign: "right", color: C.dim }}>{money(Math.max(0, resta), f.moneda)}</td>
                        </tr>); })}</tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
            <div style={{ marginTop: 12 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: C.txt }}><input type="checkbox" checked={garanteOn} onChange={(e) => setGaranteOn(e.target.checked)} />Agregar garante / codeudor</label>
              {garanteOn && (
                <div style={{ ...box, background: C.panel2, padding: 12, marginTop: 8 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: 10 }}>
                    <Field label="Nombre del garante"><input style={inp} value={gf.nombre} onChange={(e) => setG("nombre", e.target.value)} /></Field>
                    <Field label="C.I. / RUC"><input style={inp} value={gf.ci} onChange={(e) => setG("ci", e.target.value)} /></Field>
                    <Field label="Teléfono"><input style={inp} value={gf.tel} onChange={(e) => setG("tel", e.target.value)} /></Field>
                    <Field label="Dirección"><input style={inp} value={gf.direccion} onChange={(e) => setG("direccion", e.target.value)} /></Field>
                  </div>
                  <div style={{ fontSize: 12, color: C.dim, marginTop: 6 }}>El garante figura en el contrato como codeudor solidario, con su propia línea de firma.</div>
                </div>
              )}
            </div>
            {permutaUI}
            <div style={{ marginTop: 14 }}><Btn kind="acc" onClick={confirmarCredito}>Registrar venta a crédito</Btn></div>
          </>
        ) : (
          <>
            <SubT>Venta al contado</SubT>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12 }}>
              <Field label="Moneda"><select style={inp} value={f.moneda} onChange={(e) => { set("moneda", e.target.value); setPrecio(""); }}><option>Gs</option><option>USD</option></select></Field>
              <Field label={`Precio (${f.moneda})`}><input type="number" style={inp} value={precio} placeholder={veh ? Math.round(precioBase).toString() : ""} onChange={(e) => setPrecio(e.target.value)} /></Field>
              <Field label="Fecha"><input type="date" style={inp} value={f.fecha} onChange={(e) => set("fecha", e.target.value)} /></Field>
            </div>
            {permutaUI}
            <div style={{ marginTop: 14 }}><Btn kind="ok" onClick={confirmarContado}>Registrar venta al contado + recibo</Btn></div>
          </>
        )}
      </div>
      <div style={{ marginTop: 20 }}>
        <b>Ventas registradas ({db.ventas.length})</b>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 10 }}>
          {db.ventas.map((v) => { const cli = db.clientes.find((c) => c.id === v.clienteId) || {}; const vh = db.vehiculos.find((x) => x.id === v.vehiculoId) || {}; const contado = v.tipo === "contado" || !v.plan; const d = contado ? null : deudaVenta(v, cfg.tasaMora, cfg.cotizacion); return (
            <div key={v.id} className="card-hover" style={{ ...box, padding: 12, display: "flex", gap: 12, alignItems: "center" }}>
              <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: contado ? "rgba(34,211,154,.15)" : "rgba(43,123,255,.15)", color: contado ? C.ok : C.acc }}>{contado ? "CONTADO" : "CRÉDITO"}</span>
              <div style={{ flex: 1 }}><div style={{ fontWeight: 700 }}>{cli.nombre} <span style={{ color: C.dim, fontWeight: 400 }}>— {vh.marca} {vh.modelo} {vh.anio}</span>{v.permuta && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "2px 6px", borderRadius: 20, background: "rgba(124,108,255,.18)", color: C.dev }}>PERMUTA</span>}{v.garante && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "2px 6px", borderRadius: 20, background: "rgba(245,166,35,.18)", color: C.warn }}>GARANTE</span>}</div><div style={{ fontSize: 12, color: C.dim }}>{v.fecha}{contado ? " · " + money(v.precio, v.moneda) : " · " + v.plan.filter((c) => !c.refuerzo).length + " cuotas · cuota " + money(v.cuota, v.moneda) + (v.plan.some((c) => c.refuerzo) ? " · " + v.plan.filter((c) => c.refuerzo).length + " refuerzo(s)" : "")}{v.vendedor ? " · " + v.vendedor : ""}{v.permuta ? " · recibe " + v.permuta.desc : ""}</div></div>
              <div style={{ textAlign: "right", fontSize: 13 }}>{contado ? <span style={{ color: C.ok }}>Pagado</span> : d.total > 0 ? <span style={{ color: d.vencidas ? C.bad : C.warn }}>Saldo {money(d.total, v.moneda)}</span> : <span style={{ color: C.ok }}>Cancelada</span>}</div>
              {!contado && <Btn small kind="ghost" onClick={() => contratoPDF(cli, v, vh, cfg)}>Contrato PDF</Btn>}
              <Btn small kind="ghost" onClick={() => actaEntregaPDF(cli, v, vh, cfg)}>Acta entrega</Btn>
              <Btn small kind="ghost" onClick={() => delVenta(v)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn>
            </div>
          ); })}
        </div>
      </div>
    </div>
  );
}

// ============================================================ COBRANZA
function Cobranza({ db, cfg, setDb, selCli, setSelCli }) {
  const [q, setQ] = useState("");
  const ventasCred = (id) => db.ventas.filter((v) => v.clienteId === id && v.plan);
  const deudaCli = (id) => ventasCred(id).reduce((acc, v) => { const d = deudaVenta(v, cfg.tasaMora, cfg.cotizacion); return { total: acc.total + toGs(d.total, v.moneda, cfg), venc: acc.venc + d.vencidas }; }, { total: 0, venc: 0 });
  if (selCli) { const cli = db.clientes.find((c) => c.id === selCli); if (cli) return <ClienteDetalle cli={cli} db={db} cfg={cfg} setDb={setDb} volver={() => setSelCli(null)} />; }
  const lista = db.clientes.filter((c) => ventasCred(c.id).length > 0).filter((c) => (c.nombre + " " + (c.ci || "")).toLowerCase().includes(q.toLowerCase()));
  const recordar = (cli, e) => { e.stopPropagation(); waRecordatorio(cli, ventasCred(cli.id), db.vehiculos, cfg); };
  return (
    <div>
      <Titulo icon="cobranza" sub="Cobro de cuotas de ventas a crédito">Cobranza</Titulo>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12 }}><b style={{ marginRight: "auto" }}>Seleccioná un cliente</b><input style={{ ...inp, width: 220 }} placeholder="Buscar cliente" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {lista.length === 0 && <Empty t="No hay clientes con ventas a crédito." />}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {lista.map((c) => { const d = deudaCli(c.id); return (
          <div key={c.id} className="card-hover" style={{ ...box, padding: 12, display: "flex", alignItems: "center", gap: 12, cursor: "pointer" }} onClick={() => setSelCli(c.id)}>
            <div style={{ width: 40, height: 40, borderRadius: "50%", background: METAL, color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700 }}>{c.nombre[0]}</div>
            <div style={{ flex: 1 }}><div style={{ fontWeight: 700 }}>{c.nombre}</div><div style={{ fontSize: 12, color: C.dim }}>{c.tel || "—"} · {ventasCred(c.id).length} crédito(s)</div></div>
            {d.venc > 0 && <span style={{ background: "rgba(255,92,98,.15)", color: C.bad, border: `1px solid ${C.bad}`, borderRadius: 20, padding: "2px 10px", fontSize: 12, fontWeight: 700 }}>🔔 {d.venc} vencida(s)</span>}
            <div style={{ textAlign: "right" }}><div style={{ fontSize: 11, color: C.dim }}>Deuda (Gs eq.)</div><div style={{ fontWeight: 700, color: d.total ? C.bad : C.ok }}>{money(d.total, "Gs")}</div></div>
            {d.total > 0 && <Btn small kind="ghost" onClick={(e) => recordar(c, e)} style={{ color: "#25D366", borderColor: "#25D366" }}>Recordar</Btn>}
            <Btn small kind="acc">Entrar →</Btn>
          </div>
        ); })}
      </div>
    </div>
  );
}

// ============================================================ FACTURACIÓN / IVA
function Facturacion({ db, cfg, selVeh, setSelVeh }) {
  const veh = db.vehiculos.find((v) => v.id === selVeh);
  const baseEspecial = veh ? Math.max(0, margen(veh)) : 0;
  const ivaDebito = baseEspecial * (cfg.iva / (100 + cfg.iva));
  return (
    <div>
      <Titulo icon="fact" sub="IVA — régimen de bienes usados">Facturación</Titulo>
      <div style={{ margin: "10px 0" }}><select value={selVeh || ""} onChange={(e) => setSelVeh(e.target.value)} style={{ ...inp, maxWidth: 380 }}><option value="">— Elegí un vehículo —</option>{db.vehiculos.map((v) => <option key={v.id} value={v.id}>{v.marca} {v.modelo} {v.anio}</option>)}</select></div>
      {!veh ? <Empty t="Seleccioná un vehículo para calcular el IVA." /> : (
        <div style={{ ...box, padding: 16, maxWidth: 520 }}>
          <Rows rows={[["Precio de venta", money(veh.precioVenta, "Gs")], ["Costo del vehículo", money(costoTotal(veh), "Gs")], ["Base imponible especial (margen)", money(baseEspecial, "Gs")]]} />
          <div style={{ borderTop: `1px solid ${C.border}`, marginTop: 8, paddingTop: 8 }}><Rows rows={[[`IVA débito (${cfg.iva}% s/ base especial, incluido)`, money(ivaDebito, "Gs")]]} /></div>
          <div style={{ marginTop: 12, fontSize: 12, color: C.warn, lineHeight: 1.5 }}>⚠ En autos usados el IVA suele tributar sobre la diferencia (margen). Validá con tu contador/SET.</div>
        </div>
      )}
    </div>
  );
}

// ============================================================ LEGAL
function Legal({ db, cfg, selVeh, setSelVeh, setVeh }) {
  const veh = db.vehiculos.find((v) => v.id === selVeh); const l = veh?.legal || {};
  const set = (patch) => setVeh(veh.id, { legal: { ...l, ...patch } });
  return (
    <div>
      <Titulo icon="legal" sub="Documentos, seguimiento y carta de oferta">Legal / Docs</Titulo>
      <div style={{ margin: "10px 0" }}><select value={selVeh || ""} onChange={(e) => setSelVeh(e.target.value)} style={{ ...inp, maxWidth: 380 }}><option value="">— Elegí un vehículo —</option>{db.vehiculos.map((v) => <option key={v.id} value={v.id}>{v.marca} {v.modelo} {v.anio}</option>)}</select></div>
      {!veh ? <Empty t="Seleccioná un vehículo." /> : (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <div style={{ ...box, padding: 16 }}>
            <SubT>Seguimiento de documentos</SubT>
            <div style={{ display: "grid", gap: 10 }}>
              <Field label="Estado del contrato"><select style={inp} value={l.contrato || "Pendiente"} onChange={(e) => set({ contrato: e.target.value })}>{["Pendiente", "Redactado", "Firmado", "Entregado"].map((s) => <option key={s}>{s}</option>)}</select></Field>
              <Field label="Título de propiedad"><select style={inp} value={l.titulo || "En trámite"} onChange={(e) => set({ titulo: e.target.value })}>{["En trámite", "En mano", "Transferido"].map((s) => <option key={s}>{s}</option>)}</select></Field>
              <Field label="Prenda"><select style={inp} value={l.prenda || "Sin prenda"} onChange={(e) => set({ prenda: e.target.value })}>{["Sin prenda", "Con prenda vigente", "Prenda levantada"].map((s) => <option key={s}>{s}</option>)}</select></Field>
              <Field label="Escribano/a a cargo"><input style={inp} value={l.escribano || ""} onChange={(e) => set({ escribano: e.target.value })} /></Field>
              <Field label="Estado transferencia"><select style={inp} value={l.transferencia || "Pendiente"} onChange={(e) => set({ transferencia: e.target.value })}>{["Pendiente", "Documentos firmados", "Documentos retirados", "Finalizada"].map((s) => <option key={s}>{s}</option>)}</select></Field>
            </div>
          </div>
          <CartaOferta veh={veh} cfg={cfg} l={l} set={set} db={db} />
        </div>
      )}
    </div>
  );
}
function CartaOferta({ veh, cfg, l, set, db }) {
  const o = l.oferta || { destinatario: "", solicitante: "", ci: "", tipo: "AUTOMOVIL", certificado: "", estadoImport: "RECIEN IMPORTADO", monto: veh.precioVenta || "", moneda: "Gs", gastosTransf: true, validez: 10 };
  const setO = (patch) => set({ oferta: { ...o, ...patch } });
  return (
    <div style={{ ...box, padding: 16 }}>
      <SubT>Carta de oferta (PDF)</SubT>
      <div style={{ fontSize: 11, color: C.dim, marginBottom: 8 }}>Marca, modelo, año, chasis y color se toman de la ficha. Membrete/logo en Ajustes.</div>
      <div style={{ display: "grid", gap: 10 }}>
        <Field label="Señor/es (destinatario)"><input style={inp} value={o.destinatario} onChange={(e) => setO({ destinatario: e.target.value })} placeholder="COOPERATIVA COOMECIPAR" /></Field>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
          <Field label="A pedido de (solicitante)"><input style={inp} list="cli-dl" value={o.solicitante} onChange={(e) => setO({ solicitante: e.target.value })} placeholder="CARLOS ALBERTO MARTINEZ" /><datalist id="cli-dl">{(db?.clientes || []).map((c) => <option key={c.id} value={c.nombre} />)}</datalist></Field>
          <Field label="C.I. / RUC"><input style={inp} value={o.ci} onChange={(e) => setO({ ci: e.target.value })} placeholder="1.350.466" /></Field>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <Field label="Tipo"><input style={inp} value={o.tipo} onChange={(e) => setO({ tipo: e.target.value })} /></Field>
          <Field label="Estado (importación)"><input style={inp} value={o.estadoImport} onChange={(e) => setO({ estadoImport: e.target.value })} /></Field>
        </div>
        <Field label="Certificado de nacionalización"><input style={inp} value={o.certificado} onChange={(e) => setO({ certificado: e.target.value })} placeholder="AUT—26031IC04003255N-0001" /></Field>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
          <Field label="Precio contado"><input type="number" style={inp} value={o.monto} onChange={(e) => setO({ monto: +e.target.value })} /></Field>
          <Field label="Moneda"><select style={inp} value={o.moneda} onChange={(e) => setO({ moneda: e.target.value })}><option>Gs</option><option>USD</option></select></Field>
        </div>
        <Field label="Validez (días)"><input type="number" style={inp} value={o.validez} onChange={(e) => setO({ validez: +e.target.value })} /></Field>
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: C.txt }}><input type="checkbox" checked={o.gastosTransf} onChange={(e) => setO({ gastosTransf: e.target.checked })} />Gastos de transferencia incluidos</label>
      </div>
      <Btn kind="acc" onClick={() => cartaPDF(veh, o, cfg)} style={{ marginTop: 12, width: "100%" }}>Generar carta de oferta PDF</Btn>
    </div>
  );
}

// ============================================================ AJUSTES (config + usuarios)
function Config({ cfg, setCfg, db, setDb, tid, cloud, auth }) {
  const emp = cfg.empresa || {};
  const setEmp = (patch) => setCfg({ ...cfg, empresa: { ...emp, ...patch } });
  const logoRef = useRef();
  const [cargando, setCargando] = useState(false);
  const [firmaOpen, setFirmaOpen] = useState(false);
  const subirLogo = (e) => { const file = e.target.files[0]; e.target.value = ""; if (file) achicarImagen(file).then((d) => setEmp({ logo: d })).catch((err) => alert(err.message)); };
  const actualizarCot = async () => {
    setCargando(true);
    try { const pyg = await fetchCotizacion(); setCfg({ ...cfg, cotizacion: pyg, cotizacionFecha: ahora() }); }
    catch { alert("No se pudo obtener la cotización por internet. Verificá tu conexión o cargala manualmente."); }
    setCargando(false);
  };
  return (
    <div>
      <Titulo icon="cfg" sub="Empresa, cotización, usuarios y respaldo">Ajustes</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
      <div style={{ ...box, padding: 16 }}>
        <b style={{ fontSize: 15 }}>Tu empresa</b>
        <div style={{ fontSize: 12, color: C.dim, marginTop: 2 }}>El nombre y el logo reemplazan a MotorGestión en el menú y salen en los PDF.</div>
        <div style={{ display: "flex", gap: 14, alignItems: "center", marginTop: 14, flexWrap: "wrap" }}>
          <div onClick={() => logoRef.current.click()} title="Cargar logo" style={{ width: 132, height: 132, borderRadius: 14, border: `1px dashed ${emp.logo ? C.border : C.acc}`, background: emp.logo && emp.logoFondo ? "#fff" : "rgba(255,255,255,.03)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", overflow: "hidden", flexShrink: 0 }}>
            {emp.logo ? <img src={emp.logo} alt="Logo" style={{ maxWidth: "88%", maxHeight: "88%", objectFit: "contain" }} /> : <div style={{ color: C.dim, fontSize: 12, textAlign: "center", padding: 10 }}><div style={{ fontSize: 26, color: C.acc, lineHeight: 1 }}>+</div>Cargar logo</div>}
          </div>
          <div style={{ display: "grid", gap: 8 }}>
            <Btn small kind="acc" onClick={() => logoRef.current.click()}>{emp.logo ? "Cambiar logo" : "Cargar logo"}</Btn>
            {emp.logo && <Btn small kind="ghost" onClick={() => setEmp({ logo: null })}>Quitar logo</Btn>}
            {emp.logo && <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.dim, cursor: "pointer" }}><input type="checkbox" checked={!!emp.logoFondo} onChange={(e) => setEmp({ logoFondo: e.target.checked })} />Fondo blanco detrás del logo</label>}
            <div style={{ fontSize: 11, color: C.dim, maxWidth: 190 }}>PNG o JPG. Mejor si tiene fondo transparente.</div>
          </div>
        </div>
        <div style={{ display: "grid", gap: 10, marginTop: 14 }}>
          <Field label="Nombre de la empresa"><input style={inp} placeholder="Ej.: Automotores del Este" value={emp.nombre || ""} onChange={(e) => setEmp({ nombre: e.target.value })} /></Field>
          <Field label="WhatsApp / Teléfono"><input style={inp} value={emp.tel || ""} onChange={(e) => setEmp({ tel: e.target.value })} /></Field>
          <Field label="Dirección"><input style={inp} value={emp.dir || ""} onChange={(e) => setEmp({ dir: e.target.value })} /></Field>
          <Field label="Ciudad"><input style={inp} value={emp.ciudad || ""} onChange={(e) => setEmp({ ciudad: e.target.value })} /></Field>
          <input ref={logoRef} type="file" accept="image/*" onChange={subirLogo} style={{ display: "none" }} />
          <div>
            <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>Firma / sello de la empresa (aparece en contratos y actas)</div>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <Btn small onClick={() => setFirmaOpen(true)}>{emp.firma ? "Editar firma" : "Firmar"}</Btn>
              {emp.firma && <><img src={emp.firma} style={{ height: 40, background: "#fff", borderRadius: 4, padding: 3 }} /><Btn small kind="ghost" onClick={() => setEmp({ firma: null })}>Quitar</Btn></>}
            </div>
          </div>
        </div>
        {firmaOpen && <FirmaPad valor={emp.firma} titulo="Firma / sello de la empresa" onSave={(d) => { setEmp({ firma: d || null }); setFirmaOpen(false); }} onClose={() => setFirmaOpen(false)} />}
      </div>
      <div style={{ ...box, padding: 16 }}>
        <b>Parámetros y cotización</b>
        <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
          <Field label="Moneda por defecto"><select style={inp} value={cfg.moneda} onChange={(e) => setCfg({ ...cfg, moneda: e.target.value })}><option>Gs</option><option>USD</option></select></Field>
          <Field label="IVA %"><input type="number" style={inp} value={cfg.iva} onChange={(e) => setCfg({ ...cfg, iva: +e.target.value })} /></Field>
          <Field label="Interés por mora (% mensual)"><input type="number" style={inp} value={cfg.tasaMora ?? 0} onChange={(e) => setCfg({ ...cfg, tasaMora: +e.target.value })} /></Field>
          <Field label="Comisión por venta (%) — por defecto"><input type="number" style={inp} value={cfg.comision ?? 0} onChange={(e) => setCfg({ ...cfg, comision: +e.target.value })} /></Field>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <Field label="Tema"><select style={inp} value={cfg.tema || "oscuro"} onChange={(e) => setCfg({ ...cfg, tema: e.target.value })}><option value="oscuro">Oscuro</option><option value="claro">Claro</option></select></Field>
            <Field label="Tamaño de letra"><select style={inp} value={cfg.uiZoom || 1} onChange={(e) => setCfg({ ...cfg, uiZoom: +e.target.value })}><option value={1}>Normal</option><option value={1.1}>Grande</option><option value={1.25}>Más grande</option></select></Field>
          </div>
          <div style={{ ...box, background: C.panel2, padding: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div><div style={{ fontSize: 12, color: C.dim }}>Cotización actual USD → Gs</div><div style={{ fontSize: 20, fontWeight: 800 }}>Gs {nf.format(cfg.cotizacion)}</div>{cfg.cotizacionFecha && <div style={{ fontSize: 11, color: C.dim }}>Actualizada: {cfg.cotizacionFecha}</div>}</div>
              <Btn small kind="acc" onClick={actualizarCot}>{cargando ? "Actualizando…" : "Actualizar por internet"}</Btn>
            </div>
            <Field label="O ajustar manualmente"><input type="number" style={{ ...inp, marginTop: 6 }} value={cfg.cotizacion} onChange={(e) => setCfg({ ...cfg, cotizacion: +e.target.value })} /></Field>
          </div>
        </div>
      </div>
      <div style={{ ...box, padding: 16, gridColumn: "1 / -1" }}><UsuariosSistema db={db} setDb={setDb} tid={tid} auth={auth} /></div>
      {cloud && (() => { const est = cloud.nube.estado; const col = est === "ok" ? C.ok : est === "error" ? C.bad : est === "subiendo" ? C.warn : C.dim; const txt = est === "ok" ? "Sincronizado" : est === "subiendo" ? "Subiendo…" : est === "error" ? "Error al sincronizar" : "En espera"; return (
        <div style={{ ...box, padding: 16, gridColumn: "1 / -1", borderTop: `2px solid ${col}` }}>
          <b>☁ Respaldo en la nube (Supabase)</b>
          <div style={{ fontSize: 12, color: C.dim, margin: "6px 0 12px" }}>Sincronización por registro: cada cambio se sube solo y se traen los de otros dispositivos cada ~15 seg. Estado: <b style={{ color: col }}>{txt}</b>{cloud.nube.fecha ? ` · última: ${cloud.nube.fecha}` : ""}.{cloud.nube.aviso ? <span style={{ color: C.bad }}> {cloud.nube.aviso}</span> : null}</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Btn kind="acc" onClick={cloud.subirNubeManual}>☁ Subir mis cambios ahora</Btn>
            <Btn kind="ghost" onClick={cloud.restaurarNube}>↓ Traer datos de la nube</Btn>
          </div>
          <div style={{ fontSize: 11, color: C.dim, marginTop: 8 }}>Si dos personas editan el MISMO registro a la vez, se conserva el que llegó primero a la nube y se avisa al otro. La versión que no se guardó queda abajo, en Conflictos.</div>
          <Conflictos />
        </div>
      ); })()}
      <div style={{ ...box, padding: 16, gridColumn: "1 / -1" }}>
        <b>Copia de seguridad y exportación</b>
        <div style={{ fontSize: 12, color: C.dim, margin: "6px 0 12px" }}>Los datos se guardan en la nube y en este dispositivo. Igual conviene descargar una copia periódicamente.</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Btn onClick={() => { exportarDatos(cfg, { ...db, cfgs: { [tid]: cfg } }); setCfg({ ...cfg, ultimoBackup: today() }); }}>Descargar copia (JSON)</Btn>
          <Btn kind="ghost" onClick={() => exportCSV("clientes", db.clientes.map((c) => ({ nombre: c.nombre, ci: c.ci, tel: c.tel, email: c.email, ciudad: c.ciudad })))}>Exportar clientes (CSV)</Btn>
          <Btn kind="ghost" onClick={() => exportCSV("stock", db.vehiculos.map((v) => ({ marca: v.marca, modelo: v.modelo, anio: v.anio, chapa: v.chapa, estado: v.estado, costo: Math.round(costoTotal(v)), precio: v.precioVenta })))}>Exportar stock (CSV)</Btn>
          <Btn kind="ghost" onClick={() => exportCSV("ventas", db.ventas.map((v) => { const cli = db.clientes.find((c) => c.id === v.clienteId) || {}; return { fecha: v.fecha, tipo: v.tipo || "credito", cliente: cli.nombre, precio: v.precio, moneda: v.moneda, vendedor: v.vendedor || "" }; }))}>Exportar ventas (CSV)</Btn>
          <Btn kind="ghost" onClick={() => catalogoWeb(db.vehiculos, cfg, true)}>Descargar catálogo web (HTML)</Btn>
        </div>
      </div>
      </div>
    </div>
  );
}
function UsuariosSistema({ db, setDb, tid, auth }) {
  const [f, setF] = useState({ nombre: "", user: "", pass: "", rol: "funcionario", comision: "", permisos: {} });
  const [creando, setCreando] = useState(false);
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const togglePerm = (k) => setF((s) => ({ ...s, permisos: { ...s.permisos, [k]: !s.permisos[k] } }));
  const permisosDe = (rol, p) => rol === "admin" ? allPerms() : (p || {});
  const crear = async () => {
    if (creando) return;
    const user = normUser(f.user);
    if (!f.nombre || !user || !f.pass) return alert("Completá nombre, usuario y contraseña");
    if (f.pass.length < 6) return alert("La contraseña debe tener al menos 6 caracteres");
    if (db.usuarios.some((u) => u.user === user)) return alert("Ese usuario ya existe");
    setCreando(true);
    try {
      const authId = await nuevoAcceso({ usuario: user, password: f.pass, tenant_id: tid, rol: f.rol, nombre: f.nombre, permisos: permisosDe(f.rol, f.permisos) });
      setDb((s) => ({ ...s, usuarios: [{ id: uid(), tenantId: tid, nombre: f.nombre, user, authId, rol: f.rol, comision: f.comision === "" ? null : +f.comision, permisos: permisosDe(f.rol, f.permisos), bloqueado: false, creado: today() }, ...s.usuarios] }));
      setF({ nombre: "", user: "", pass: "", rol: "funcionario", comision: "", permisos: {} });
      alert(`Usuario creado. Ingresa con "${user}" y esa contraseña (se le pedirá cambiarla).`);
    } catch (e) { alert("No se pudo crear: " + e.message); }
    setCreando(false);
  };
  const upd = (id, patch) => setDb((s) => ({ ...s, usuarios: s.usuarios.map((u) => (u.id === id ? { ...u, ...patch } : u)) }));
  const cambiarClave = async (u) => {
    const np = prompt((u.authId ? "Nueva contraseña temporal para " : "Crear acceso en la nube para ") + u.nombre + " (mínimo 6 caracteres):", tempPass());
    if (!np) return; if (np.length < 6) return alert("Mínimo 6 caracteres");
    try {
      if (u.authId) await cambiarClaveDe(u.authId, np);
      else { const authId = await nuevoAcceso({ usuario: u.user, password: np, tenant_id: tid, rol: u.rol === "admin" ? "admin" : "funcionario", nombre: u.nombre, permisos: permisosDe(u.rol, u.permisos) }); upd(u.id, { authId }); }
      alert(`Listo. Usuario: ${u.user} · Contraseña temporal: ${np}`);
    } catch (e) { alert("No se pudo: " + e.message); }
  };
  const bloquear = async (u) => {
    try { if (u.authId) await actualizarPerfil(u.authId, { bloqueado: !u.bloqueado }); upd(u.id, { bloqueado: !u.bloqueado }); }
    catch (e) { alert("No se pudo: " + e.message); }
  };
  const [editando, setEditando] = useState(null); // { id, rol, permisos }
  const guardarPermisos = async () => {
    const u = db.usuarios.find((x) => x.id === editando.id); if (!u) return setEditando(null);
    const permisos = permisosDe(editando.rol, editando.permisos);
    try {
      if (u.authId) await actualizarPerfil(u.authId, { rol: editando.rol, permisos });
      upd(u.id, { rol: editando.rol, permisos }); setEditando(null);
    } catch (e) { alert("No se pudo guardar: " + e.message); }
  };
  const editComision = (u) => { const c = prompt(`Comisión % para ${u.nombre} (vacío = usar el valor por defecto):`, u.comision ?? ""); if (c === null) return; upd(u.id, { comision: c === "" ? null : +c }); };
  const del = async (u) => {
    if (u.authId && u.authId === auth?.userId) return alert("No podés eliminar tu propio usuario");
    if (!confirm("¿Eliminar usuario? Ya no podrá ingresar.")) return;
    try { if (u.authId) await eliminarAcceso(u.authId); setDb((s) => ({ ...s, usuarios: s.usuarios.filter((x) => x.id !== u.id) })); }
    catch (e) { alert("No se pudo eliminar: " + e.message); }
  };
  return (
    <div>
      <b>Usuarios del sistema (funcionarios / administradores)</b>
      <div style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr 1fr auto auto", gap: 10, marginTop: 12, alignItems: "end" }}>
        <Field label="Nombre del funcionario"><input style={inp} value={f.nombre} onChange={(e) => set("nombre", e.target.value)} /></Field>
        <Field label="Usuario (para ingresar)"><input style={inp} value={f.user} onChange={(e) => set("user", e.target.value)} /></Field>
        <Field label="Contraseña (mín. 6)"><input style={inp} value={f.pass} onChange={(e) => set("pass", e.target.value)} /></Field>
        <Field label="Comisión %"><input type="number" style={{ ...inp, width: 90 }} value={f.comision} onChange={(e) => set("comision", e.target.value)} placeholder="def" /></Field>
        <Field label="Rol"><select style={inp} value={f.rol} onChange={(e) => set("rol", e.target.value)}><option value="funcionario">Funcionario</option><option value="admin">Administrador</option></select></Field>
      </div>
      {f.rol === "funcionario" ? (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>Permisos del funcionario:</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>{PERMS.map(([k, l]) => <label key={k} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: C.txt, ...box, padding: "6px 10px" }}><input type="checkbox" checked={!!f.permisos[k]} onChange={() => togglePerm(k)} />{l}</label>)}</div>
        </div>
      ) : <div style={{ marginTop: 10, fontSize: 12, color: C.ok }}>✓ Administrador: todas las funciones activadas (incluye Ajustes).</div>}
      <div style={{ marginTop: 12 }}><Btn kind="acc" onClick={crear}>{creando ? "Creando…" : "Crear usuario"}</Btn></div>
      <div style={{ ...box, overflow: "hidden", marginTop: 14 }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead><tr style={{ background: C.panel2, color: C.dim, textAlign: "left" }}><th style={th}>Nombre</th><th style={th}>Usuario</th><th style={th}>Rol</th><th style={th}>Comisión</th><th style={th}>Permisos</th><th style={th}>Estado</th><th style={th}>Acciones</th></tr></thead>
          <tbody>{db.usuarios.length === 0 ? <tr><td style={td} colSpan={7}><span style={{ color: C.dim }}>Sin usuarios adicionales. El dueño de la empresa siempre es administrador.</span></td></tr> : db.usuarios.map((u) => (
            <tr key={u.id} style={{ borderTop: `1px solid ${C.border}`, opacity: u.bloqueado ? 0.5 : 1 }}>
              <td style={td}>{u.nombre}</td><td style={td}>{u.user}{!u.authId && <div style={{ color: C.warn, fontSize: 11 }}>sin acceso nube</div>}</td><td style={td}>{u.rol === "admin" ? "Administrador" : "Funcionario"}</td>
              <td style={td}>{u.comision != null ? u.comision + "%" : <span style={{ color: C.dim }}>por defecto</span>}</td>
              <td style={{ ...td, fontSize: 12, color: C.dim }}>{u.rol === "admin" ? "Todo" : PERMS.filter(([k]) => u.permisos?.[k]).map(([, l]) => l).join(", ") || "—"}</td>
              <td style={{ ...td, color: u.bloqueado ? C.bad : C.ok }}>{u.bloqueado ? "Bloqueado" : "Activo"}</td>
              <td style={td}><div style={{ display: "flex", gap: 6 }}><Btn small kind="ghost" onClick={() => setEditando({ id: u.id, rol: u.rol === "admin" ? "admin" : "funcionario", permisos: { ...(u.permisos || {}) } })}>Permisos</Btn><Btn small kind="ghost" onClick={() => editComision(u)}>Comisión</Btn><Btn small kind={u.authId ? "ghost" : "acc"} onClick={() => cambiarClave(u)}>{u.authId ? "Clave" : "Crear acceso"}</Btn><Btn small kind="ghost" onClick={() => bloquear(u)}>{u.bloqueado ? "Activar" : "Bloquear"}</Btn><Btn small kind="ghost" onClick={() => del(u)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn></div></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      {editando && (() => { const u = db.usuarios.find((x) => x.id === editando.id); return (
        <div style={{ ...box, padding: 14, marginTop: 12, borderColor: C.acc }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
            <b>Permisos de {u ? u.nombre : ""}</b>
            <select style={{ ...inp, width: "auto" }} value={editando.rol} onChange={(e) => setEditando({ ...editando, rol: e.target.value })}><option value="funcionario">Funcionario</option><option value="admin">Administrador</option></select>
          </div>
          {editando.rol === "funcionario"
            ? <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>{PERMS.map(([k, l]) => <label key={k} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: C.txt, ...box, padding: "6px 10px" }}><input type="checkbox" checked={!!editando.permisos[k]} onChange={() => setEditando({ ...editando, permisos: { ...editando.permisos, [k]: !editando.permisos[k] } })} />{l}</label>)}</div>
            : <div style={{ fontSize: 12, color: C.ok }}>✓ Administrador: todas las funciones activadas (incluye Ajustes).</div>}
          {u && !u.authId && <div style={{ fontSize: 12, color: C.warn, marginTop: 8 }}>Este usuario todavía no tiene acceso en la nube: los permisos se aplicarán cuando le crees el acceso.</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}><Btn kind="acc" onClick={guardarPermisos}>Guardar permisos</Btn><Btn kind="ghost" onClick={() => setEditando(null)}>Cancelar</Btn></div>
          <div style={{ fontSize: 11, color: C.dim, marginTop: 8 }}>El cambio se aplica en el servidor al instante; el funcionario verá sus módulos nuevos la próxima vez que ingrese.</div>
        </div>
      ); })()}
    </div>
  );
}

function Conflictos() {
  const [lista, setLista] = useState(leerConflictos);
  const [abierto, setAbierto] = useState(false);
  useEffect(() => { const f = () => setLista(leerConflictos()); window.addEventListener("mg-conflictos", f); return () => window.removeEventListener("mg-conflictos", f); }, []);
  if (!lista.length) return null;
  const descargar = () => { const b = new Blob([JSON.stringify(lista, null, 2)], { type: "application/json" }); const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = "conflictos-motorgestion.json"; a.click(); };
  const limpiar = () => { if (!confirm("¿Borrar la lista de conflictos de este dispositivo?")) return; try { localStorage.removeItem("mg_conflictos"); } catch {} setLista([]); };
  return (
    <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <b style={{ color: C.warn, fontSize: 13 }}>⚠ Conflictos ({lista.length})</b>
        <Btn small kind="ghost" onClick={() => setAbierto(!abierto)}>{abierto ? "Ocultar" : "Ver"}</Btn>
        <Btn small kind="ghost" onClick={descargar}>Descargar</Btn>
        <Btn small kind="ghost" onClick={limpiar}>Limpiar</Btn>
      </div>
      {abierto && <div style={{ display: "grid", gap: 6, marginTop: 8 }}>{lista.map((c, i) => (
        <div key={i} style={{ ...box, padding: "8px 10px", fontSize: 12 }}>
          <b>{c.etiqueta}</b> <span style={{ color: C.dim }}>· {c.fecha}</span>
          <div style={{ color: C.dim, marginTop: 4 }}>Se conservó la versión de la nube. Tu versión (no guardada): <code style={{ fontSize: 11, wordBreak: "break-all" }}>{JSON.stringify(c.local).slice(0, 300)}</code></div>
        </div>
      ))}</div>}
    </div>
  );
}

// Cabecera del menú: logo y nombre de la empresa (si los cargó); si no, la marca MotorGestión
function MarcaEmpresa({ emp, admin, onConfigurar }) {
  emp = emp || {};
  const tieneMarca = !!emp.logo;
  return (
    <div style={{ padding: "18px 14px 14px", borderBottom: `1px solid ${C.border}`, textAlign: "center" }}>
      {tieneMarca ? (
        <>
          <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: 96, padding: emp.logoFondo ? 10 : 0, borderRadius: 12, background: emp.logoFondo ? "#fff" : "transparent" }}>
            <img src={emp.logo} alt={emp.nombre || "Logo"} style={{ maxWidth: "100%", maxHeight: 120, objectFit: "contain", filter: emp.logoFondo ? "none" : "drop-shadow(0 6px 16px rgba(0,0,0,.5))" }} />
          </div>
          {emp.nombre && <div style={{ fontFamily: FONT_C, fontWeight: 700, fontSize: 19, lineHeight: 1.15, marginTop: 10, color: C.txt, wordBreak: "break-word" }}>{emp.nombre}</div>}
          {emp.ciudad && <div style={{ fontSize: 12, color: C.dim, marginTop: 2 }}>{emp.ciudad}</div>}
          <div style={{ fontSize: 10.5, color: "#6f7782", marginTop: 8 }}>Sistema MotorGestión</div>
        </>
      ) : (
        <>
          <img src="./icon-192.png" alt="" style={{ width: 84, height: 84, display: "block", margin: "0 auto", filter: "drop-shadow(0 6px 16px rgba(0,0,0,.5))" }} />
          <div style={{ display: "flex", justifyContent: "center", marginTop: 8 }}><span style={{ fontWeight: 700, fontStyle: "italic", fontFamily: FONT_C, fontSize: 22, letterSpacing: 0.2 }}><span style={{ color: C.plata }}>Motor</span><span style={{ color: C.acc }}>Gestión</span></span></div>
          {emp.nombre && <div style={{ fontSize: 13.5, fontWeight: 600, marginTop: 6 }}>{emp.nombre}</div>}
          {admin && <button onClick={onConfigurar} style={{ marginTop: 10, background: "transparent", border: `1px dashed ${C.border}`, color: C.dim, borderRadius: 8, padding: "7px 10px", fontSize: 12, cursor: "pointer", width: "100%" }}>+ Poner el logo de tu empresa</button>}
        </>
      )}
    </div>
  );
}

// Si un módulo falla, muestra un aviso en lugar de dejar la pantalla en blanco
class Seguro extends React.Component {
  constructor(p) { super(p); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error("MotorGestión:", error, info && info.componentStack); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ ...box, padding: 20, borderColor: C.bad, maxWidth: 560, margin: "30px auto", textAlign: "center" }}>
        <div style={{ fontSize: 30 }}>⚠</div>
        <b>Este módulo tuvo un error</b>
        <div style={{ color: C.dim, fontSize: 12, margin: "8px 0 14px" }}>Tus datos no se perdieron. Probá de nuevo o elegí otro módulo. Si se repite, mandá una captura de este mensaje al soporte.</div>
        <code style={{ fontSize: 11, color: C.bad, display: "block", marginBottom: 14, wordBreak: "break-all" }}>{String(this.state.error && this.state.error.message || this.state.error)}</code>
        <Btn kind="acc" onClick={() => this.setState({ error: null })}>Reintentar</Btn>
      </div>
    );
  }
}

// ============================================================ PDFs / WhatsApp
function printHTML(html) { const w = window.open("", "_blank"); if (!w) return alert("Permití las ventanas emergentes para generar el PDF."); w.document.write(html); w.document.close(); w.focus(); setTimeout(() => w.print(), 400); }
const wmHTML = (cfg) => { const l = cfg?.empresa?.logo; return l ? `<div style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:-1;opacity:.07"><img src="${l}" style="max-width:65%"/></div>` : ""; };
const hdrLogo = (cfg) => { const l = cfg?.empresa?.logo; return l ? `<img src="${l}" style="height:64px"/>` : `<div class="logo">${(cfg?.empresa?.nombre || "AUTO").split(" ")[0]}<small>AUTOMOTORES</small></div>`; };
const waOpen = (tel, texto) => { const t = (tel || "").replace(/[^0-9]/g, ""); const base = t ? `https://wa.me/595${t.replace(/^0/, "")}?text=${encodeURIComponent(texto)}` : `https://wa.me/?text=${encodeURIComponent(texto)}`; window.open(base, "_blank"); };

function facturaPDF(v, cfg) {
  const emp = cfg.empresa || {}; const fecha = new Date().toLocaleDateString("es-PY");
  const items = [["Precio de compra", +v.precioCompra || 0], ...GASTOS_FIJOS.map(([k, l]) => [l, +v.gastos?.[k] || 0]), ...(v.gastosExtra || []).map((g) => [g.concepto || "Otro gasto", +g.monto || 0])].filter(([, m]) => m > 0);
  const filas = items.map(([c, m]) => `<tr><td>${c}</td><td style="text-align:right">Gs ${nf.format(m)}</td></tr>`).join("");
  printHTML(`<html><head><meta charset="utf-8"><title>Factura de gastos</title>
  <style>@page{margin:1.5cm}body{font-family:Arial,sans-serif;color:#000;max-width:700px;margin:0 auto;padding:20px 30px}
  .head{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #000;padding-bottom:12px;margin-bottom:16px}
  .logo{font-weight:800;font-size:22px;color:#1a4d8f;border:3px solid #1a4d8f;border-radius:8px;padding:4px 10px}.logo small{display:block;font-size:8px;letter-spacing:2px;text-align:center;color:#333}
  h1{font-size:16px;margin:0}table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}td,th{border:1px solid #ccc;padding:6px 8px}th{background:#f0f0f0}
  .tot td{font-weight:bold;font-size:15px}.foot{border-top:1px solid #000;margin-top:40px;padding-top:8px;font-size:11px;color:#444}</style></head>
  <body>${wmHTML(cfg)}
  <div class="head"><div>${hdrLogo(cfg)}</div><div style="text-align:right"><h1>FACTURA / COMPROBANTE DE GASTOS</h1><div>${emp.nombre || ""}</div><div>${fecha}</div></div></div>
  <p><b>Vehículo:</b> ${v.marca || ""} ${v.modelo || ""} ${v.anio || ""} · Chapa ${v.chapa || "—"} · Chasis ${v.vin || "—"}</p>
  <table><thead><tr><th>Concepto</th><th style="text-align:right">Monto</th></tr></thead><tbody>${filas}
  <tr class="tot"><td>COSTO TOTAL</td><td style="text-align:right">Gs ${nf.format(Math.round(costoTotal(v)))}</td></tr>
  <tr><td>Precio de venta</td><td style="text-align:right">Gs ${nf.format(+v.precioVenta || 0)}</td></tr>
  <tr><td>Margen</td><td style="text-align:right">Gs ${nf.format(Math.round(margen(v)))}</td></tr></tbody></table>
  <div class="foot">${emp.nombre || ""} · ${emp.tel || ""} · ${emp.dir || ""}</div></body></html>`);
}
function waFactura(v, cfg) {
  const items = [["Precio compra", +v.precioCompra || 0], ...GASTOS_FIJOS.map(([k, l]) => [l, +v.gastos?.[k] || 0]), ...(v.gastosExtra || []).map((g) => [g.concepto || "Otro", +g.monto || 0])].filter(([, m]) => m > 0);
  const lineas = items.map(([c, m]) => `• ${c}: Gs ${nf.format(m)}`).join("\n");
  waOpen(cfg.empresa?.tel, `${cfg.empresa?.nombre || ""}\nGastos ${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}:\n${lineas}\nCOSTO TOTAL: Gs ${nf.format(Math.round(costoTotal(v)))}\nPrecio venta: Gs ${nf.format(+v.precioVenta || 0)}`);
}
function cartaPDF(veh, o, cfg) {
  const meses = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE"];
  const d = new Date(); const emp = cfg.empresa || {};
  const fecha = `${emp.ciudad || "Ciudad del Este"}, ${d.getDate()} de ${meses[d.getMonth()]} del ${d.getFullYear()}`;
  const precio = o.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(o.monto) : nf.format(o.monto) + " GS";
  const row = (k, v) => `<li><b>${k}:</b> ${v || "—"}. -</li>`;
  printHTML(`<html><head><meta charset="utf-8"><title>Carta de Oferta</title>
  <style>@page{margin:2cm}body{font-family:'Times New Roman',Georgia,serif;color:#000;font-size:15px;line-height:1.55;max-width:760px;margin:0 auto;padding:20px 40px}
  .head{display:flex;align-items:center;gap:16px;border-bottom:2px solid #000;padding-bottom:14px;margin-bottom:30px}
  .logo{font-weight:800;font-size:26px;color:#1a4d8f;letter-spacing:1px;border:3px solid #1a4d8f;border-radius:8px;padding:4px 12px}.logo small{display:block;font-size:9px;letter-spacing:3px;color:#333;text-align:center}
  .fecha{text-align:right;margin-bottom:24px}.dest{font-weight:bold;text-transform:uppercase}.pres{text-decoration:underline;margin:10px 0}
  ul.datos{list-style:none;padding-left:20px;margin:22px 0}ul.datos li{margin:9px 0}.precio{font-weight:bold;margin-top:24px}
  ul.cond{margin:6px 0 0 10px;padding-left:20px}ul.cond li{margin:4px 0}
  .firma{margin-top:70px;text-align:right}.firma .line{display:inline-block;border-top:1px solid #000;width:230px;margin-bottom:6px}.firma b{display:block;text-align:center;width:230px;margin-left:auto}
  .foot{border-top:1px solid #000;margin-top:60px;padding-top:8px;font-size:12px;font-weight:bold}.wa{color:#25D366}</style></head>
  <body>${wmHTML(cfg)}<div class="head">${hdrLogo(cfg)}</div>
  <div class="fecha">${fecha}</div><p>Señor/es:</p><p class="dest">${o.destinatario || "________________________"}</p><p class="pres">Presente:</p>
  <p>Es un agrado dirigirnos a Ud. y por su intermedio a donde corresponda, a fin de someter a su estudio y consideración el siguiente presupuesto, a pedido de la <b>Sr. ${o.solicitante || "________________"}</b>,<br><b>C.I: ${o.ci || "____________"}</b></p>
  <ul class="datos">${row("MARCA", veh.marca)}${row("MODELO", veh.modelo)}${row("AÑO", veh.anio)}${row("TIPO", o.tipo)}${row("CERTIFICADO DE NACIONALIZACION", o.certificado)}${row("CHASSIS", veh.vin)}${row("ESTADO", o.estadoImport)}${row("COLOR", veh.color)}</ul>
  <p class="precio">PRECIO CONTADO: ${precio} . -</p>
  <ul class="cond">${o.gastosTransf ? "<li>Gastos de Transferencia INCLUIDAS. -</li>" : ""}<li>Oferta valida por ${o.validez || 10} días. -</li></ul>
  <div class="firma"><div class="line"></div><b>${emp.nombre || "AUTOMOTORES"}.</b></div>
  <div class="foot">${emp.tel || ""} <span class="wa">✆</span><br>${emp.dir || ""}</div></body></html>`);
}
function contratoPDF(cli, venta, veh, cfg) {
  const meses = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
  const d = new Date(); const emp = cfg.empresa || {};
  const fecha = `${d.getDate()} de ${meses[d.getMonth()]} de ${d.getFullYear()}`; const M = venta.moneda;
  const mon = (x) => M === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(Math.round(x)) : "Gs " + nf.format(Math.round(x));
  const totalFin = venta.entrega + venta.plan.reduce((a, c) => a + (c.monto || 0), 0);
  const refsV = venta.plan.filter((c) => c.refuerzo); const cuotasV = venta.plan.filter((c) => !c.refuerzo);
  const filas = venta.plan.map((c) => `<tr><td>${etiquetaCuota(c, venta.plan)}</td><td>${c.venc}</td><td style="text-align:right">${mon(c.monto)}</td></tr>`).join("");
  printHTML(`<html><head><meta charset="utf-8"><title>Contrato de Compraventa</title>
  <style>@page{margin:2cm}body{font-family:'Times New Roman',Georgia,serif;color:#000;font-size:14px;line-height:1.6;max-width:760px;margin:0 auto;padding:20px 40px}
  .head{text-align:center;margin-bottom:10px}h1{text-align:center;font-size:18px;margin:6px 0}.sub{text-align:center;color:#555;margin-bottom:24px}
  h2{font-size:14px;border-bottom:1px solid #999;margin-top:22px;padding-bottom:3px}table{width:100%;border-collapse:collapse;margin:10px 0;font-size:13px}th,td{border:1px solid #ccc;padding:5px 8px}th{background:#f0f0f0}
  .firmas{display:flex;justify-content:space-between;flex-wrap:wrap;gap:20px;margin-top:60px}.fbox{width:30%;min-width:180px;text-align:center}.fimg{height:46px;display:flex;align-items:flex-end;justify-content:center}.fimg img{max-height:46px;max-width:100%}.flabel{border-top:1px solid #000;padding-top:6px}
  .foot{border-top:1px solid #000;margin-top:50px;padding-top:8px;font-size:11px;text-align:center;color:#444}</style></head>
  <body>${wmHTML(cfg)}<div class="head">${hdrLogo(cfg)}</div>
  <h1>CONTRATO DE COMPRAVENTA DE VEHÍCULO CON FINANCIACIÓN</h1><div class="sub">${emp.ciudad || "Ciudad del Este"}, ${fecha}</div>
  <p>Entre <b>${emp.nombre || "LA VENDEDORA"}</b> (“LA VENDEDORA”), con domicilio en ${emp.dir || "—"}, y el/la Sr./Sra. <b>${cli.nombre}</b>, C.I./RUC N° <b>${cli.ci || "—"}</b>, domiciliado/a en ${cli.direccion || "—"} ${cli.ciudad || ""} (“EL COMPRADOR”)${venta.garante ? `, y el/la Sr./Sra. <b>${venta.garante.nombre}</b>, C.I./RUC N° <b>${venta.garante.ci || "—"}</b> (“EL GARANTE”)` : ""}, se conviene:</p>
  <h2>PRIMERA — Objeto</h2><table><tr><th>Marca</th><td>${veh.marca || "—"}</td><th>Modelo</th><td>${veh.modelo || "—"}</td></tr><tr><th>Año</th><td>${veh.anio || "—"}</td><th>Color</th><td>${veh.color || "—"}</td></tr><tr><th>Chapa</th><td>${veh.chapa || "—"}</td><th>Chasis/VIN</th><td>${veh.vin || "—"}</td></tr></table>
  <h2>SEGUNDA — Precio y forma de pago</h2><p>Precio total: <b>${mon(venta.precio)}</b>. Forma de pago:</p><ul><li>Entrega inicial: <b>${mon(venta.entrega)}</b></li>${venta.permuta ? `<li>Recibe en permuta: <b>${venta.permuta.desc}</b> valuado en <b>Gs ${nf.format(Math.round(venta.permuta.valorGs))}</b>.</li>` : ""}<li>Saldo financiado: <b>${mon(venta.capital)}</b> en <b>${cuotasV.length} cuotas</b> mensuales de <b>${mon(venta.cuota)}</b>${refsV.length ? ` y <b>${refsV.length} refuerzo${refsV.length > 1 ? "s" : ""}</b> (${refsV.map((c) => `${mon(c.monto)} el ${c.venc}`).join("; ")})` : ""}${+venta.tasa > 0 ? `, interés anual ${venta.tasa}%` : ""}.</li><li>Total financiado: <b>${mon(totalFin)}</b>.</li></ul>
  <h2>TERCERA — Plan de cuotas</h2><table><thead><tr><th>N°</th><th>Vencimiento</th><th style="text-align:right">Importe</th></tr></thead><tbody>${filas}</tbody></table>
  <h2>CUARTA — Mora</h2><p>El atraso genera interés moratorio del <b>${cfg.tasaMora}% mensual</b> por día de atraso, sin perjuicio de acciones legales.</p>
  <h2>QUINTA — Reserva de dominio</h2><p>LA VENDEDORA conserva la titularidad y/o prenda hasta la cancelación total del saldo.</p>
  ${venta.garante ? `<h2>SEXTA — Garantía / Codeudor solidario</h2><p>EL GARANTE, Sr./Sra. <b>${venta.garante.nombre}</b> (C.I./RUC ${venta.garante.ci || "—"}${venta.garante.tel ? ", tel. " + venta.garante.tel : ""}${venta.garante.direccion ? ", domicilio " + venta.garante.direccion : ""}), se constituye en <b>codeudor solidario y principal pagador</b> de todas las obligaciones asumidas por EL COMPRADOR en el presente contrato, renunciando a los beneficios de excusión y división.</p>` : ""}
  <p>En prueba de conformidad, se firman dos ejemplares.</p>
  <div class="firmas"><div class="fbox"><div class="fimg">${emp.firma ? `<img src="${emp.firma}"/>` : ""}</div><div class="flabel">LA VENDEDORA<br>${emp.nombre || ""}</div></div><div class="fbox"><div class="fimg">${cli.firma ? `<img src="${cli.firma}"/>` : ""}</div><div class="flabel">EL COMPRADOR<br>${cli.nombre}</div></div>${venta.garante ? `<div class="fbox"><div class="fimg"></div><div class="flabel">EL GARANTE<br>${venta.garante.nombre}</div></div>` : ""}</div>
  <div class="foot">${emp.nombre || ""} · ${emp.tel || ""} · ${emp.dir || ""}</div></body></html>`);
}
function reciboPDF(cli, venta, veh, c, m, cfg) {
  const emp = (cfg || {}).empresa || {};
  const fecha = c.fechaPago || new Date().toLocaleDateString("es-PY");
  const mon = (x) => m === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(x) : "Gs " + nf.format(x);
  const total = (c.monto || 0) + (c.moraPagada || 0);
  const des = [];
  if (c.pagoGs) des.push(`<tr><td>Recibido en guaraníes</td><td>Gs ${nf.format(Math.round(c.pagoGs))}</td></tr>`);
  if (c.pagoUSD) des.push(`<tr><td>Recibido en dólares</td><td>US$ ${new Intl.NumberFormat("en-US").format(c.pagoUSD)}</td></tr>`);
  printHTML(`<html><head><meta charset="utf-8"><title>Recibo</title>
  <style>body{font-family:Arial,sans-serif;color:#111;max-width:600px;margin:40px auto;padding:0 30px}
  .box{border:2px solid #e63946;border-radius:10px;padding:24px;position:relative}h1{color:#e63946;font-size:18px;margin:0 0 4px}
  table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:6px 4px;border-bottom:1px solid #eee}.firma{margin-top:50px;border-top:1px solid #333;width:50%;text-align:center;padding-top:6px}</style></head>
  <body>${wmHTML(cfg)}<div class="box"><h1>RECIBO DE DINERO</h1><small>${emp.nombre || ""} · N° ${venta.id.toUpperCase()}-${c.n}</small>
  <table><tr><td>Fecha</td><td><b>${fecha}</b></td></tr><tr><td>Recibí de</td><td><b>${cli.nombre || "—"}</b> (C.I. ${cli.ci || "—"})</td></tr>
  <tr><td>Concepto</td><td>${etiquetaCuota(c, venta.plan)} — ${veh.marca} ${veh.modelo} ${veh.anio}</td></tr><tr><td>Vencimiento</td><td>${c.venc}</td></tr>
  <tr><td>Cuota</td><td>${mon(c.monto)}</td></tr>${c.moraPagada ? `<tr><td>Interés por mora (${c.diasAtrasoPago}d)</td><td>${mon(c.moraPagada)}</td></tr>` : ""}${des.join("")}
  <tr><td><b>TOTAL</b></td><td><b style="color:#e63946;font-size:16px">${mon(total)}</b></td></tr></table><div class="firma">Firma y sello</div></div></body></html>`);
}
function waRecibo(cli, venta, veh, c, m, cfg) {
  const mon = (x) => m === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(x) : "Gs " + nf.format(Math.round(x));
  const total = (c.monto || 0) + (c.moraPagada || 0);
  const extra = [c.pagoGs ? `Gs ${nf.format(Math.round(c.pagoGs))}` : "", c.pagoUSD ? `US$ ${new Intl.NumberFormat("en-US").format(c.pagoUSD)}` : ""].filter(Boolean).join(" + ");
  waOpen(cli.tel, `${cfg.empresa?.nombre || ""}\nRecibo — ${cli.nombre}\n${etiquetaCuota(c, venta.plan)} · ${veh.marca} ${veh.modelo} ${veh.anio}\n${c.moraPagada ? "Incluye mora: " + mon(c.moraPagada) + "\n" : ""}TOTAL PAGADO: ${mon(total)}${extra ? "\nDetalle: " + extra : ""}\n¡Gracias por su pago!`);
}

// ============================================================ INICIO (dashboard)
function Inicio({ db, cfg, ir, puede }) {
  const mesActual = today().slice(0, 7);
  const disp = db.vehiculos.filter((v) => v.estado !== "Vendido");
  const vendidosMes = db.ventas.filter((v) => (v.fecha || "").slice(0, 7) === mesActual);
  const creditos = db.ventas.filter((v) => v.plan);
  const deuda = creditos.reduce((a, v) => a + toGs(deudaVenta(v, cfg.tasaMora, cfg.cotizacion).total, v.moneda, cfg), 0);
  const vencidas = creditos.reduce((n, v) => n + deudaVenta(v, cfg.tasaMora, cfg.cotizacion).vencidas, 0);
  const cobrosMes = (db.caja || []).filter((m) => m.tipo === "ingreso" && (m.fecha || "").slice(0, 7) === mesActual).reduce((a, m) => a + (m.monto || 0), 0);
  const proximas = [];
  creditos.forEach((v) => { const cli = db.clientes.find((c) => c.id === v.clienteId) || {}; v.plan.forEach((c) => { if (!c.pagado) { const dd = diasEntre(today(), c.venc); const venc = c.venc < today(); if (venc || dd <= 7) proximas.push({ cli: cli.nombre, venc: c.venc, monto: c.monto, moneda: v.moneda, atrasada: venc, n: c.n, etq: etiquetaCuota(c, v.plan).toLowerCase() }); } }); });
  proximas.sort((a, b) => a.venc.localeCompare(b.venc));
  const meses6 = ult6();
  const serieVentas = meses6.map((m) => ({ label: m.label, value: db.ventas.filter((v) => (v.fecha || "").slice(0, 7) === m.key).length }));
  const serieCobros = meses6.map((m) => ({ label: m.label, value: (db.caja || []).filter((x) => x.tipo === "ingreso" && (x.fecha || "").slice(0, 7) === m.key).reduce((a, x) => a + (x.monto || 0), 0) }));
  const docsVenc = [];
  disp.forEach((v) => { [["Seguro", v.vencSeg], ["RTV", v.vencRtv]].forEach(([tipo, f]) => { if (f) { const venc = f < today(); const dd = diasEntre(today(), f); if (venc || dd <= 30) docsVenc.push({ veh: `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`.trim(), tipo, fecha: f, vencido: venc }); } }); });
  docsVenc.sort((a, b) => a.fecha.localeCompare(b.fecha));
  const tareasPend = (db.notas || []).filter((n) => n.tipo === "Tarea" && !n.hecha).sort((a, b) => (a.vence || "9999").localeCompare(b.vence || "9999"));
  const parados = disp.filter((v) => v.fechaIngreso && diasEntre(v.fechaIngreso, today()) >= 60).map((v) => ({ nombre: `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`.trim(), dias: diasEntre(v.fechaIngreso, today()) })).sort((a, b) => b.dias - a.dias);
  return (
    <div>
      <h2 style={{ margin: "0 0 14px", fontSize: 20 }}>Resumen general</h2>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 12 }}>
        <Kpi t="Autos en stock" v={disp.length} onClick={puede("stock") ? () => ir("stock") : undefined} /><Kpi t="Vendidos este mes" v={vendidosMes.length} c={C.ok} onClick={puede("ventas") ? () => ir("ventas") : undefined} /><Kpi t="Clientes" v={db.clientes.length} onClick={puede("clientes") ? () => ir("clientes") : undefined} /><Kpi t="Cobros del mes (Gs)" v={money(cobrosMes, "Gs")} c={C.ok} onClick={puede("caja") ? () => ir("caja") : undefined} />
        <Kpi t="Por cobrar (Gs eq.)" v={money(deuda, "Gs")} c={deuda ? C.warn : C.ok} onClick={puede("cobranza") ? () => ir("cobranza") : undefined} /><Kpi t="Cuotas vencidas" v={vencidas} c={vencidas ? C.bad : C.ok} onClick={puede("cobranza") ? () => ir("cobranza") : undefined} /><Kpi t="Capital en stock" v={money(disp.reduce((a, v) => a + costoTotal(v), 0), "Gs")} onClick={puede("stock") ? () => ir("stock") : undefined} /><Kpi t="Margen potencial" v={money(disp.reduce((a, v) => a + margen(v), 0), "Gs")} c={C.ok} onClick={puede("reportes") ? () => ir("reportes") : undefined} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginTop: 16 }}>
        <div style={{ ...box, padding: 16 }}><b>Ventas (últimos 6 meses)</b><Barras data={serieVentas} color={C.acc} /></div>
        <div style={{ ...box, padding: 16 }}><b>Cobros (últimos 6 meses)</b><Barras data={serieCobros} color={C.ok} fmt={montoCorto} /></div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginTop: 16 }}>
        <div style={{ ...box, padding: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><b>Próximas a vencer / atrasadas</b>{puede("cobranza") && <Btn small kind="ghost" onClick={() => ir("cobranza")}>Ir a Cobranza →</Btn>}</div>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
            {proximas.length === 0 ? <span style={{ color: C.dim, fontSize: 13 }}>Sin cuotas próximas ni atrasadas. 👌</span> : proximas.slice(0, 8).map((p, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "6px 0", borderBottom: `1px solid ${C.border}` }}>
                <span>{p.cli} <span style={{ color: C.dim }}>· {p.etq || "cuota " + p.n}</span></span>
                <span style={{ color: p.atrasada ? C.bad : C.warn }}>{money(p.monto, p.moneda)} · {p.venc}{p.atrasada ? " ⚠" : ""}</span>
              </div>
            ))}
          </div>
        </div>
        <div style={{ ...box, padding: 16 }}>
          <b>Accesos rápidos</b>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
            {puede("stock") && <Btn onClick={() => ir("stock")}>+ Cargar vehículo</Btn>}
            {puede("ventas") && <Btn kind="acc" onClick={() => ir("ventas")}>Nueva venta</Btn>}
            {puede("clientes") && <Btn onClick={() => ir("clientes")}>Nuevo cliente</Btn>}
            {puede("caja") && <Btn onClick={() => ir("caja")}>Abrir Caja</Btn>}
            {puede("reportes") && <Btn kind="ghost" onClick={() => ir("reportes")}>Ver reportes</Btn>}
          </div>
        </div>
      </div>
      {docsVenc.length > 0 && (
        <div style={{ ...box, padding: 16, marginTop: 16, borderColor: C.warn }}>
          <b>Vencimientos de documentos del vehículo</b>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            {docsVenc.slice(0, 10).map((x, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "5px 0", borderBottom: `1px solid ${C.border}` }}>
                <span>{x.veh} <span style={{ color: C.dim }}>· {x.tipo}</span></span>
                <span style={{ color: x.vencido ? C.bad : C.warn }}>{x.fecha}{x.vencido ? " · vencido" : " · próximo"}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {tareasPend.length > 0 && (
        <div style={{ ...box, padding: 16, marginTop: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><b>Tareas pendientes ({tareasPend.length})</b>{puede("notas") && <Btn small kind="ghost" onClick={() => ir("notas")}>Ver todas →</Btn>}</div>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            {tareasPend.slice(0, 6).map((n) => { const venc = n.vence && n.vence < today(); return (
              <div key={n.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "5px 0", borderBottom: `1px solid ${C.border}` }}>
                <span>☐ {n.texto}</span>
                <span style={{ color: venc ? C.bad : C.dim }}>{n.vence ? n.vence + (venc ? " ⚠" : "") : ""}</span>
              </div>
            ); })}
          </div>
        </div>
      )}
      {parados.length > 0 && (
        <div style={{ ...box, padding: 16, marginTop: 16, borderColor: C.warn }}>
          <b>Autos parados (60+ días en stock)</b>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            {parados.slice(0, 8).map((x, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "5px 0", borderBottom: `1px solid ${C.border}` }}>
                <span>🐌 {x.nombre}</span><span style={{ color: x.dias >= 120 ? C.bad : C.warn }}>{x.dias} días</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <div style={{ marginTop: 16 }}><CotizadorCard cfg={cfg} /></div>
    </div>
  );
}
// ============================================================ CAJA
function Caja({ db, cfg, setDb, tid }) {
  const [f, setF] = useState({ tipo: "ingreso", concepto: "", monto: "", fecha: today() });
  const [desde, setDesde] = useState(today().slice(0, 8) + "01"); const [hasta, setHasta] = useState(today());
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const movs = (db.caja || []).filter((m) => m.fecha >= desde && m.fecha <= hasta).sort((a, b) => b.fecha.localeCompare(a.fecha));
  const ingresos = movs.filter((m) => m.tipo === "ingreso").reduce((a, m) => a + (m.monto || 0), 0);
  const egresos = movs.filter((m) => m.tipo === "egreso").reduce((a, m) => a + (m.monto || 0), 0);
  const agregar = () => { if (!f.concepto || !f.monto) return alert("Completá concepto y monto"); setDb((s) => ({ ...s, caja: [{ id: uid(), tenantId: tid, fecha: f.fecha, tipo: f.tipo, concepto: f.concepto, monto: Math.round(+f.monto), moneda: "Gs" }, ...(s.caja || [])] })); auditar(setDb, f.tipo === "ingreso" ? "Ingreso de caja" : "Egreso de caja", `${f.concepto} · ${money(+f.monto, "Gs")}`); setF({ tipo: "ingreso", concepto: "", monto: "", fecha: today() }); };
  const del = (id) => { if (confirm("¿Eliminar este movimiento?")) setDb((s) => ({ ...s, caja: (s.caja || []).filter((m) => m.id !== id) })); };
  return (
    <div>
      <Titulo icon="caja" sub="Ingresos, egresos y cierre de caja">Caja</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginBottom: 14 }}><Kpi t="Ingresos (rango)" v={money(ingresos, "Gs")} c={C.ok} /><Kpi t="Egresos (rango)" v={money(egresos, "Gs")} c={C.bad} /><Kpi t="Saldo" v={money(ingresos - egresos, "Gs")} c={ingresos - egresos >= 0 ? C.ok : C.bad} /></div>
      <div style={{ ...box, padding: 16 }}>
        <b>Registrar movimiento</b>
        <div style={{ display: "grid", gridTemplateColumns: "auto 2fr 1fr 1fr auto", gap: 10, marginTop: 10, alignItems: "end" }}>
          <Field label="Tipo"><select style={inp} value={f.tipo} onChange={(e) => set("tipo", e.target.value)}><option value="ingreso">Ingreso</option><option value="egreso">Egreso</option></select></Field>
          <Field label="Concepto"><input style={inp} value={f.concepto} onChange={(e) => set("concepto", e.target.value)} placeholder="Ej. gasto combustible, seña, sueldo…" /></Field>
          <Field label="Monto (Gs)"><input type="number" style={inp} value={f.monto} onChange={(e) => set("monto", e.target.value)} /></Field>
          <Field label="Fecha"><input type="date" style={inp} value={f.fecha} onChange={(e) => set("fecha", e.target.value)} /></Field>
          <Btn kind="acc" onClick={agregar}>Agregar</Btn>
        </div>
      </div>
      <div style={{ display: "flex", gap: 10, alignItems: "end", margin: "16px 0 10px", flexWrap: "wrap" }}>
        <Field label="Desde"><input type="date" style={inp} value={desde} onChange={(e) => setDesde(e.target.value)} /></Field>
        <Field label="Hasta"><input type="date" style={inp} value={hasta} onChange={(e) => setHasta(e.target.value)} /></Field>
        <Btn onClick={() => cierreCajaPDF(movs, desde, hasta, cfg)}>Cierre de caja PDF</Btn>
      </div>
      <div style={{ ...box, overflow: "hidden" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead><tr style={{ background: C.panel2, color: C.dim, textAlign: "left" }}><th style={th}>Fecha</th><th style={th}>Concepto</th><th style={th}>Tipo</th><th style={{ ...th, textAlign: "right" }}>Monto</th><th style={th}></th></tr></thead>
          <tbody>{movs.length === 0 ? <tr><td style={td} colSpan={5}><span style={{ color: C.dim }}>Sin movimientos en el rango.</span></td></tr> : movs.map((m) => (
            <tr key={m.id} style={{ borderTop: `1px solid ${C.border}` }}>
              <td style={td}>{m.fecha}</td><td style={td}>{m.concepto}{m.auto && <span style={{ color: C.dim, fontSize: 11 }}> · auto</span>}</td>
              <td style={{ ...td, color: m.tipo === "ingreso" ? C.ok : C.bad }}>{m.tipo === "ingreso" ? "Ingreso" : "Egreso"}</td>
              <td style={{ ...td, textAlign: "right", fontWeight: 700, color: m.tipo === "ingreso" ? C.ok : C.bad }}>{m.tipo === "ingreso" ? "+" : "−"} {money(m.monto, "Gs")}</td>
              <td style={td}><Btn small kind="ghost" onClick={() => del(m.id)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

// ============================================================ REPORTES
function Reportes({ db, cfg, setDb, tid }) {
  const [mes, setMes] = useState(today().slice(0, 7));
  const ventasMes = db.ventas.filter((v) => (v.fecha || "").slice(0, 7) === mes);
  const contado = ventasMes.filter((v) => v.tipo === "contado" || !v.plan);
  const credito = ventasMes.filter((v) => v.plan);
  const facturado = ventasMes.reduce((a, v) => a + toGs(v.precio, v.moneda, cfg), 0);
  const margenMes = ventasMes.reduce((a, v) => { const vh = db.vehiculos.find((x) => x.id === v.vehiculoId); return a + (vh ? margen(vh) : 0); }, 0);
  const cobrosMes = (db.caja || []).filter((m) => m.tipo === "ingreso" && (m.fecha || "").slice(0, 7) === mes).reduce((a, m) => a + (m.monto || 0), 0);
  const egresosMes = (db.caja || []).filter((m) => m.tipo === "egreso" && (m.fecha || "").slice(0, 7) === mes).reduce((a, m) => a + (m.monto || 0), 0);
  const cogs = ventasMes.reduce((a, v) => { const vh = db.vehiculos.find((x) => x.id === v.vehiculoId); return a + (vh ? costoTotal(vh) : 0); }, 0);
  const resultado = margenMes - egresosMes;
  const flujo = cobrosMes - egresosMes;
  const serieFact = ult6().map((m) => ({ label: m.label, value: db.ventas.filter((v) => (v.fecha || "").slice(0, 7) === m.key).reduce((a, v) => a + toGs(v.precio, v.moneda, cfg), 0) }));
  const cotR = cfg.cotizacion || 1;
  const remCuota = (v, c) => Math.max(0, (c.monto || 0) - (v.moneda === "USD" ? (c.abonadoGs || 0) / cotR : (c.abonadoGs || 0)));
  const serieProy = prox6().map((m) => ({ label: m.label, value: db.ventas.filter((v) => v.plan).reduce((a, v) => a + v.plan.filter((c) => !c.pagado && (c.venc || "").slice(0, 7) === m.key).reduce((s, c) => s + toGs(remCuota(v, c), v.moneda, cfg), 0), 0) }));
  const atrasado = db.ventas.filter((v) => v.plan).reduce((a, v) => a + v.plan.filter((c) => !c.pagado && c.venc < today()).reduce((s, c) => s + toGs(remCuota(v, c), v.moneda, cfg), 0), 0);
  const totalProy = serieProy.reduce((a, s) => a + s.value, 0);
  const mesAnt = ((y, mm) => { const d = new Date(+y, +mm - 2, 1); return d.toISOString().slice(0, 7); })(mes.slice(0, 4), mes.slice(5, 7));
  const ventasAnt = db.ventas.filter((v) => (v.fecha || "").slice(0, 7) === mesAnt);
  const factAnt = ventasAnt.reduce((a, v) => a + toGs(v.precio, v.moneda, cfg), 0);
  const margenAnt = ventasAnt.reduce((a, v) => { const vh = db.vehiculos.find((x) => x.id === v.vehiculoId); return a + (vh ? margen(vh) : 0); }, 0);
  const cobrosAnt = (db.caja || []).filter((x) => x.tipo === "ingreso" && (x.fecha || "").slice(0, 7) === mesAnt).reduce((a, x) => a + (x.monto || 0), 0);
  const delta = (act, ant) => { if (!ant) return act ? { txt: "nuevo", c: C.ok } : { txt: "—", c: C.dim }; const p = ((act - ant) / ant) * 100; return { txt: (p >= 0 ? "▲ " : "▼ ") + Math.abs(p).toFixed(0) + "%", c: p >= 0 ? C.ok : C.bad }; };
  const topCli = {};
  ventasMes.forEach((v) => { const c = db.clientes.find((x) => x.id === v.clienteId); const k = c ? c.nombre : "—"; topCli[k] = (topCli[k] || 0) + toGs(v.precio, v.moneda, cfg); });
  const rankCli = Object.entries(topCli).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const rentAuto = ventasMes.map((v) => { const vh = db.vehiculos.find((x) => x.id === v.vehiculoId) || {}; return { nombre: `${vh.marca || ""} ${vh.modelo || ""} ${vh.anio || ""}`.trim(), m: margen(vh), pct: margenPct(vh) }; }).sort((a, b) => b.m - a.m).slice(0, 6);
  const serieCobros6 = ult6().map((mm) => ({ label: mm.label, value: (db.caja || []).filter((x) => x.tipo === "ingreso" && (x.fecha || "").slice(0, 7) === mm.key).reduce((a, x) => a + (x.monto || 0), 0) }));
  const pctDe = (vendedor) => { const u = db.usuarios.find((x) => x.nombre === vendedor || x.user === vendedor); return (u && u.comision != null) ? +u.comision : (+cfg.comision || 0); };
  const ranking = {};
  ventasMes.forEach((v) => { const k = v.vendedor || "—"; ranking[k] = ranking[k] || { n: 0, monto: 0 }; ranking[k].n++; ranking[k].monto += toGs(v.precio, v.moneda, cfg); });
  const rank = Object.entries(ranking).sort((a, b) => b[1].monto - a[1].monto);
  const serieVend = rank.slice(0, 6).map(([v, d]) => ({ label: (v || "—").slice(0, 7), value: d.monto }));
  const comisiones = rank.map(([v, d]) => { const pct = pctDe(v); return { v, n: d.n, monto: d.monto, pct, comision: Math.round(d.monto * pct / 100) }; });
  const totalComision = comisiones.reduce((a, c) => a + c.comision, 0);
  const pagarComision = (c) => { if (c.comision <= 0) return alert("Sin comisión para pagar."); if (!confirm(`Registrar en Caja el pago de comisión a ${c.v}: ${money(c.comision, "Gs")}?`)) return; setDb((s) => ({ ...s, caja: [{ id: uid(), tenantId: tid, fecha: today(), tipo: "egreso", concepto: `Comisión ${c.v} — ${mes}`, monto: c.comision, moneda: "Gs", auto: true }, ...(s.caja || [])] })); alert("Registrado como egreso en Caja."); };
  return (
    <div>
      <Titulo icon="reportes" sub="Ventas, márgenes, comisiones y proyección">Reportes</Titulo>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14 }}><span style={{ marginRight: "auto", fontSize: 13, color: C.dim }}>Período seleccionado:</span><input type="month" style={{ ...inp, width: 170 }} value={mes} onChange={(e) => setMes(e.target.value)} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 12, marginBottom: 16 }}>
        <Kpi t="Ventas del mes" v={ventasMes.length} /><Kpi t="Contado / Crédito" v={`${contado.length} / ${credito.length}`} /><Kpi t="Facturado (Gs eq.)" v={money(facturado, "Gs")} c={C.hi} /><Kpi t="Margen (Gs)" v={money(margenMes, "Gs")} c={C.ok} />
      </div>
      <div style={{ ...box, padding: 16, marginBottom: 16 }}>
        <b>Comparativo con el mes anterior ({mesAnt})</b>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginTop: 10 }}>
          {[["Facturado", facturado, factAnt], ["Margen", margenMes, margenAnt], ["Cobros", cobrosMes, cobrosAnt]].map(([t, a, b], i) => { const d = delta(a, b); return (
            <div key={i} style={{ ...box, background: C.panel2, padding: 12 }}>
              <div style={{ fontSize: 12.5, color: C.dim }}>{t}</div>
              <div style={{ fontSize: 17, fontWeight: 700 }}>{money(a, "Gs")}</div>
              <div style={{ fontSize: 12, color: d.c }}>{d.txt} <span style={{ color: C.dim }}>vs {money(b, "Gs")}</span></div>
            </div>
          ); })}
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 16 }}>
        <div style={{ ...box, padding: 16 }}>
          <b>Top clientes del mes</b>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, marginTop: 8 }}>
            <tbody>{rankCli.length === 0 ? <tr><td style={td}><span style={{ color: C.dim }}>Sin ventas.</span></td></tr> : rankCli.map(([n, v], i) => (
              <tr key={n} style={{ borderTop: i ? `1px solid ${C.border}` : "none" }}><td style={td}>{i + 1}. {n}</td><td style={{ ...td, textAlign: "right", fontWeight: 700 }}>{money(v, "Gs")}</td></tr>
            ))}</tbody>
          </table>
        </div>
        <div style={{ ...box, padding: 16 }}>
          <b>Rentabilidad por auto (vendidos en el mes)</b>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, marginTop: 8 }}>
            <tbody>{rentAuto.length === 0 ? <tr><td style={td}><span style={{ color: C.dim }}>Sin ventas.</span></td></tr> : rentAuto.map((r, i) => (
              <tr key={i} style={{ borderTop: i ? `1px solid ${C.border}` : "none" }}><td style={td}>{r.nombre || "—"}</td><td style={{ ...td, textAlign: "right", fontWeight: 700, color: r.m >= 0 ? C.ok : C.bad }}>{money(r.m, "Gs")} <span style={{ color: C.dim, fontWeight: 400 }}>({r.pct.toFixed(0)}%)</span></td></tr>
            ))}</tbody>
          </table>
        </div>
      </div>
      <div style={{ ...box, padding: 16, marginBottom: 16 }}><b>Facturado por mes (últimos 6 meses)</b><Barras data={serieFact} color={C.acc} fmt={montoCorto} alto={160} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 16 }}>
        <div style={{ ...box, padding: 16 }}><b>Cobros por mes (últimos 6 meses)</b><Barras data={serieCobros6} color={C.ok} fmt={montoCorto} alto={150} /></div>
        <div style={{ ...box, padding: 16 }}><b>Ventas por vendedor ({mes})</b>{serieVend.length ? <Barras data={serieVend} color={C.dev} fmt={montoCorto} alto={150} /> : <div style={{ color: C.dim, fontSize: 13, marginTop: 8 }}>Sin ventas en el mes.</div>}</div>
      </div>
      <div style={{ ...box, padding: 16, marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><b>Estado de resultados — {mes}</b><Btn small kind="ghost" onClick={() => estadoResultadosPDF({ mes, facturado, cogs, margenBruto: margenMes, egresosMes, resultado, cobrosMes, flujo }, cfg)}>Descargar PDF</Btn></div>
        <div style={{ marginTop: 10, maxWidth: 480 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, padding: "6px 0" }}><span style={{ color: C.dim }}>(+) Ventas del mes (facturado)</span><span>{money(facturado, "Gs")}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, padding: "6px 0" }}><span style={{ color: C.dim }}>(−) Costo de vehículos vendidos</span><span style={{ color: C.bad }}>{money(cogs, "Gs")}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 15, fontWeight: 700, padding: "8px 0", borderTop: `1px solid ${C.border}` }}><span>(=) Margen bruto</span><span style={{ color: C.hi }}>{money(margenMes, "Gs")}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, padding: "6px 0" }}><span style={{ color: C.dim }}>(−) Gastos y egresos del mes (Caja)</span><span style={{ color: C.bad }}>{money(egresosMes, "Gs")}</span></div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 18, fontWeight: 800, padding: "10px 0", borderTop: `2px solid ${resultado >= 0 ? C.ok : C.bad}` }}><span>(=) RESULTADO DEL MES</span><span style={{ color: resultado >= 0 ? C.ok : C.bad }}>{money(resultado, "Gs")}</span></div>
        </div>
        <div style={{ ...box, background: C.panel2, padding: 12, marginTop: 12, display: "flex", gap: 24, flexWrap: "wrap" }}>
          <span style={{ color: C.dim }}>Flujo de caja: <b style={{ color: C.ok }}>{money(cobrosMes, "Gs")}</b> ingresos − <b style={{ color: C.bad }}>{money(egresosMes, "Gs")}</b> egresos = <b style={{ color: flujo >= 0 ? C.ok : C.bad }}>{money(flujo, "Gs")}</b></span>
        </div>
        <div style={{ fontSize: 12, color: C.dim, marginTop: 8 }}>Nota: el "Resultado" usa el margen de los autos vendidos en el mes menos los egresos cargados en Caja. Evitá cargar en Caja gastos que ya incluiste en el costeo del vehículo (se contarían dos veces).</div>
      </div>
      <div style={{ ...box, padding: 16, marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}><b>Proyección de cobros (próximos 6 meses)</b><span style={{ fontSize: 12, color: C.dim }}>{atrasado > 0 && <span style={{ color: C.bad }}>Atrasado por cobrar: {money(atrasado, "Gs")} · </span>}A vencer 6 meses: <b style={{ color: C.hi }}>{money(totalProy, "Gs")}</b></span></div>
        <div style={{ fontSize: 12, color: C.dim, marginTop: 2 }}>Suma de las cuotas pendientes (menos abonos) según su mes de vencimiento — sin contar interés por mora.</div>
        <Barras data={serieProy} color={C.acc} fmt={montoCorto} alto={160} />
      </div>
      <div style={{ ...box, padding: 16, marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><b>Ranking de vendedores</b><span style={{ fontSize: 12, color: C.dim }}>Cobros del mes: {money(cobrosMes, "Gs")}</span></div>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, marginTop: 10 }}>
          <thead><tr style={{ color: C.dim, textAlign: "left" }}><th style={th}>#</th><th style={th}>Vendedor</th><th style={th}>Ventas</th><th style={{ ...th, textAlign: "right" }}>Monto (Gs eq.)</th></tr></thead>
          <tbody>{rank.length === 0 ? <tr><td style={td} colSpan={4}><span style={{ color: C.dim }}>Sin ventas en el mes.</span></td></tr> : rank.map(([v, d], i) => (
            <tr key={v} style={{ borderTop: `1px solid ${C.border}` }}><td style={td}>{i + 1}</td><td style={td}>{v}</td><td style={td}>{d.n}</td><td style={{ ...td, textAlign: "right", fontWeight: 700 }}>{money(d.monto, "Gs")}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <div style={{ ...box, padding: 16, marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><b>Comisiones del mes</b><span style={{ fontSize: 12, color: C.dim }}>Total: <b style={{ color: C.warn }}>{money(totalComision, "Gs")}</b></span></div>
        <div style={{ fontSize: 12, color: C.dim, margin: "4px 0 8px" }}>Se calcula sobre el monto vendido. Configurá el % por defecto en Ajustes, o uno propio por vendedor.</div>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead><tr style={{ color: C.dim, textAlign: "left" }}><th style={th}>Vendedor</th><th style={th}>Vendido (Gs eq.)</th><th style={th}>%</th><th style={{ ...th, textAlign: "right" }}>Comisión</th><th style={th}></th></tr></thead>
          <tbody>{comisiones.length === 0 ? <tr><td style={td} colSpan={5}><span style={{ color: C.dim }}>Sin ventas en el mes.</span></td></tr> : comisiones.map((c) => (
            <tr key={c.v} style={{ borderTop: `1px solid ${C.border}` }}><td style={td}>{c.v}</td><td style={td}>{money(c.monto, "Gs")}</td><td style={td}>{c.pct}%</td><td style={{ ...td, textAlign: "right", fontWeight: 700, color: C.warn }}>{money(c.comision, "Gs")}</td><td style={td}><Btn small kind="ghost" onClick={() => pagarComision(c)}>Pagar (Caja)</Btn></td></tr>
          ))}</tbody>
        </table>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn kind="ghost" onClick={() => exportCSV(`ventas-${mes}`, ventasMes.map((v) => { const cli = db.clientes.find((c) => c.id === v.clienteId) || {}; return { fecha: v.fecha, tipo: v.tipo || "credito", cliente: cli.nombre, precio: v.precio, moneda: v.moneda, vendedor: v.vendedor || "" }; }))}>Exportar ventas del mes (CSV)</Btn>
        <Btn kind="ghost" onClick={() => exportCSV(`comisiones-${mes}`, comisiones.map((c) => ({ vendedor: c.v, ventas: c.n, vendido_gs: Math.round(c.monto), porcentaje: c.pct, comision_gs: c.comision })))}>Exportar comisiones (CSV)</Btn>
      </div>
    </div>
  );
}

// ============================================================ BACKUP / CSV / PDFs extra
function descargar(nombre, contenido, tipo) {
  try { const blob = new Blob([contenido], { type: tipo }); const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = nombre; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500); }
  catch { alert("No se pudo descargar en este entorno."); }
}
function exportarDatos(cfg, db, nombreBase) {
  const base = nombreBase || ("copia-" + ((cfg?.empresa?.nombre || "playa").replace(/\s/g, "-").toLowerCase()));
  descargar(`${base}-${today()}.json`, JSON.stringify(db, null, 2), "application/json");
}
function importarDatos(file, setDb) {
  if (!file) return;
  const r = new FileReader();
  r.onload = () => { try { const data = JSON.parse(r.result); if (!data || typeof data !== "object") throw new Error(); if (!confirm("Esto reemplazará TODOS los datos actuales por los del archivo. ¿Continuar?")) return; setDb((s) => ({ ...s, ...data })); alert("Copia restaurada correctamente."); } catch { alert("Archivo inválido."); } };
  r.readAsText(file);
}
function exportCSV(nombre, filas) {
  if (!filas || filas.length === 0) return alert("No hay datos para exportar.");
  const cols = Object.keys(filas[0]);
  const esc = (x) => `"${String(x ?? "").replace(/"/g, '""')}"`;
  const csv = [cols.join(","), ...filas.map((f) => cols.map((c) => esc(f[c])).join(","))].join("\n");
  descargar(`${nombre}-${today()}.csv`, "\uFEFF" + csv, "text/csv;charset=utf-8");
}
function estadoCuentaPDF(cli, ventas, vehiculos, cfg) {
  const emp = cfg.empresa || {};
  const bloques = ventas.map((v) => {
    const vh = vehiculos.find((x) => x.id === v.vehiculoId) || {};
    const filas = (v.plan || []).map((c) => { const int = c.pagado ? (c.moraPagada || 0) : (c.venc < today() ? calcMora(c, cfg.tasaMora).monto : 0); const mon = (x) => v.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(Math.round(x)) : "Gs " + nf.format(Math.round(x)); return `<tr><td>${etiquetaCuota(c, v.plan)}</td><td>${c.venc}</td><td style="text-align:right">${mon(c.monto)}</td><td style="text-align:right">${int ? mon(int) : "—"}</td><td style="text-align:right">${mon((c.monto || 0) + int)}</td><td style="color:${c.pagado ? "#16a34a" : c.venc < today() ? "#dc2626" : "#666"}">${c.pagado ? "Pagada" : c.venc < today() ? "Vencida" : "Pendiente"}</td></tr>`; }).join("");
    const d = deudaVenta(v, cfg.tasaMora, cfg.cotizacion);
    return `<h3 style="margin:18px 0 4px">${vh.marca || ""} ${vh.modelo || ""} ${vh.anio || ""} — ${v.fecha}</h3>
    <table><thead><tr><th>Cuota</th><th>Vence</th><th style="text-align:right">Monto</th><th style="text-align:right">Interés</th><th style="text-align:right">Total</th><th>Estado</th></tr></thead><tbody>${filas}</tbody></table>
    <div style="text-align:right;font-weight:bold;margin-top:4px">Saldo: ${v.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(Math.round(d.total)) : "Gs " + nf.format(Math.round(d.total))}</div>`;
  }).join("");
  printHTML(`<html><head><meta charset="utf-8"><title>Estado de cuenta</title>
  <style>@page{margin:1.5cm}body{font-family:Arial,sans-serif;color:#000;max-width:760px;margin:0 auto;padding:20px 30px}
  .head{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #000;padding-bottom:12px}
  .logo{font-weight:800;font-size:20px;color:#1a4d8f;border:3px solid #1a4d8f;border-radius:8px;padding:4px 10px}.logo small{display:block;font-size:8px;letter-spacing:2px;text-align:center}
  h1{font-size:16px;margin:0}table{width:100%;border-collapse:collapse;margin:6px 0;font-size:12px}td,th{border:1px solid #ccc;padding:4px 6px}th{background:#f0f0f0}</style></head>
  <body>${wmHTML(cfg)}<div class="head"><div>${hdrLogo(cfg)}</div><div style="text-align:right"><h1>ESTADO DE CUENTA</h1><div>${emp.nombre || ""}</div><div>${new Date().toLocaleDateString("es-PY")}</div></div></div>
  <p><b>Cliente:</b> ${cli.nombre} · C.I./RUC ${cli.ci || "—"} · ${cli.tel || "—"}</p>${bloques}
  <div style="border-top:1px solid #000;margin-top:30px;padding-top:8px;font-size:11px;color:#444">${emp.nombre || ""} · ${emp.tel || ""} · ${emp.dir || ""}</div></body></html>`);
}
function reciboContadoPDF(cli, venta, veh, cfg) {
  const emp = cfg.empresa || {};
  const mon = (x) => venta.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(x) : "Gs " + nf.format(x);
  printHTML(`<html><head><meta charset="utf-8"><title>Recibo contado</title>
  <style>body{font-family:Arial,sans-serif;color:#111;max-width:600px;margin:40px auto;padding:0 30px}
  .box{border:2px solid #22a06b;border-radius:10px;padding:24px;position:relative}h1{color:#22a06b;font-size:18px;margin:0 0 4px}
  table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:6px 4px;border-bottom:1px solid #eee}.firma{margin-top:50px;border-top:1px solid #333;width:50%;text-align:center;padding-top:6px}</style></head>
  <body>${wmHTML(cfg)}<div class="box"><h1>RECIBO — VENTA AL CONTADO</h1><small>${emp.nombre || ""} · N° ${venta.id.toUpperCase()}</small>
  <table><tr><td>Fecha</td><td><b>${venta.fecha}</b></td></tr><tr><td>Recibí de</td><td><b>${cli.nombre || "—"}</b> (C.I. ${cli.ci || "—"})</td></tr>
  <tr><td>Concepto</td><td>Compra al contado — ${veh.marca} ${veh.modelo} ${veh.anio} · Chasis ${veh.vin || "—"}</td></tr>
  <tr><td><b>TOTAL</b></td><td><b style="color:#22a06b;font-size:16px">${mon(venta.precio)}</b></td></tr></table><div class="firma">Firma y sello</div></div></body></html>`);
}
function cierreCajaPDF(movs, desde, hasta, cfg) {
  const emp = cfg.empresa || {};
  const ing = movs.filter((m) => m.tipo === "ingreso").reduce((a, m) => a + (m.monto || 0), 0);
  const egr = movs.filter((m) => m.tipo === "egreso").reduce((a, m) => a + (m.monto || 0), 0);
  const filas = movs.map((m) => `<tr><td>${m.fecha}</td><td>${m.concepto}</td><td style="text-align:right;color:${m.tipo === "ingreso" ? "#16a34a" : "#dc2626"}">${m.tipo === "ingreso" ? "+" : "−"} Gs ${nf.format(m.monto)}</td></tr>`).join("");
  printHTML(`<html><head><meta charset="utf-8"><title>Cierre de caja</title>
  <style>@page{margin:1.5cm}body{font-family:Arial,sans-serif;color:#000;max-width:700px;margin:0 auto;padding:20px 30px}
  .head{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #000;padding-bottom:12px}
  .logo{font-weight:800;font-size:20px;color:#1a4d8f;border:3px solid #1a4d8f;border-radius:8px;padding:4px 10px}.logo small{display:block;font-size:8px;letter-spacing:2px;text-align:center}
  h1{font-size:16px;margin:0}table{width:100%;border-collapse:collapse;margin:12px 0;font-size:12px}td,th{border:1px solid #ccc;padding:5px 8px}th{background:#f0f0f0}
  .tot{display:flex;justify-content:flex-end;gap:24px;font-weight:bold;margin-top:10px}</style></head>
  <body>${wmHTML(cfg)}<div class="head"><div>${hdrLogo(cfg)}</div><div style="text-align:right"><h1>CIERRE DE CAJA</h1><div>${emp.nombre || ""}</div><div>${desde} a ${hasta}</div></div></div>
  <table><thead><tr><th>Fecha</th><th>Concepto</th><th style="text-align:right">Monto</th></tr></thead><tbody>${filas || '<tr><td colspan="3">Sin movimientos</td></tr>'}</tbody></table>
  <div class="tot"><span style="color:#16a34a">Ingresos: Gs ${nf.format(ing)}</span><span style="color:#dc2626">Egresos: Gs ${nf.format(egr)}</span><span>SALDO: Gs ${nf.format(ing - egr)}</span></div>
  <div style="border-top:1px solid #000;margin-top:40px;padding-top:8px;font-size:11px;color:#444">${emp.nombre || ""} · ${emp.tel || ""}</div></body></html>`);
}
function waRecordatorio(cli, ventas, vehiculos, cfg) {
  const pend = [];
  ventas.forEach((v) => (v.plan || []).forEach((c) => { if (!c.pagado && (c.venc < today() || diasEntre(today(), c.venc) <= 7)) { const int = c.venc < today() ? calcMora(c, cfg.tasaMora).monto : 0; const mon = (x) => v.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(Math.round(x)) : "Gs " + nf.format(Math.round(x)); pend.push(`• Cuota ${c.n} vence ${c.venc}: ${mon((c.monto || 0) + int)}${int ? " (incluye mora)" : ""}`); } }));
  if (pend.length === 0) return alert("Este cliente no tiene cuotas próximas ni atrasadas.");
  waOpen(cli.tel, `${cfg.empresa?.nombre || ""}\nHola ${cli.nombre}, te recordamos tus cuotas:\n${pend.join("\n")}\n¡Gracias!`);
}

// ============================================================ RESERVAS / SEÑAS
function Reservas({ db, cfg, setDb, tid, irVenta }) {
  const disponibles = db.vehiculos.filter((v) => v.estado === "Disponible");
  const [f, setF] = useState({ vehiculoId: "", clienteId: "", monto: "", moneda: cfg.moneda, vence: "", nota: "" });
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const nomV = (id) => { const v = db.vehiculos.find((x) => x.id === id) || {}; return `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`.trim(); };
  const nomC = (id) => (db.clientes.find((c) => c.id === id) || {}).nombre || "—";
  const crear = () => {
    if (!f.vehiculoId || !f.clienteId || !f.monto) return alert("Completá vehículo, cliente y monto de la seña");
    const id = uid(); const veh = db.vehiculos.find((v) => v.id === f.vehiculoId); const cli = db.clientes.find((c) => c.id === f.clienteId) || {};
    const totalGs = toGs(+f.monto, f.moneda, cfg);
    setDb((s) => ({
      ...s,
      reservas: [{ id, tenantId: tid, vehiculoId: f.vehiculoId, clienteId: f.clienteId, monto: +f.monto, moneda: f.moneda, fecha: today(), vence: f.vence, nota: f.nota, estado: "activa" }, ...(s.reservas || [])],
      vehiculos: s.vehiculos.map((v) => v.id === f.vehiculoId ? { ...v, estado: "Reservado", clienteId: f.clienteId } : v),
      caja: [{ id: uid(), tenantId: tid, fecha: today(), tipo: "ingreso", concepto: `Seña — ${cli.nombre} (${veh.marca} ${veh.modelo})`, monto: Math.round(totalGs), moneda: "Gs", ref: `sena:${id}`, auto: true }, ...(s.caja || [])],
    }));
    senaPDF(cli, veh, { monto: +f.monto, moneda: f.moneda, fecha: today(), vence: f.vence, id }, cfg);
    auditar(setDb, "Creó reserva", `${cli.nombre} — ${veh.marca} ${veh.modelo} · seña ${money(+f.monto, f.moneda)}`);
    setF({ vehiculoId: "", clienteId: "", monto: "", moneda: cfg.moneda, vence: "", nota: "" });
  };
  const cancelar = (r) => {
    if (!confirm("¿Cancelar la reserva? El vehículo vuelve a Disponible.")) return;
    const dev = confirm("¿Devolver la seña al cliente?\nAceptar = se quita el ingreso de la caja.\nCancelar = la seña queda como ingreso de la playa.");
    setDb((s) => ({ ...s, reservas: s.reservas.map((x) => x.id === r.id ? { ...x, estado: "cancelada" } : x), vehiculos: s.vehiculos.map((v) => v.id === r.vehiculoId ? { ...v, estado: "Disponible" } : v), caja: dev ? (s.caja || []).filter((m) => m.ref !== `sena:${r.id}`) : (s.caja || []) }));
  };
  const concretar = (r) => { setDb((s) => ({ ...s, reservas: s.reservas.map((x) => x.id === r.id ? { ...x, estado: "concretada" } : x) })); irVenta(r.vehiculoId); };
  const activas = (db.reservas || []).filter((r) => r.estado === "activa");
  const color = (e) => ({ activa: C.warn, concretada: C.ok, cancelada: C.dim }[e] || C.dim);
  return (
    <div>
      <Titulo icon="reservas" sub="Autos reservados con seña">Reservas</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginBottom: 14 }}>
        <Kpi t="Reservas activas" v={activas.length} c={activas.length ? C.warn : C.ok} />
        <Kpi t="Señas cobradas (activas, Gs eq.)" v={money(activas.reduce((a, r) => a + toGs(r.monto, r.moneda, cfg), 0), "Gs")} c={C.ok} />
        <Kpi t="Autos disponibles" v={disponibles.length} />
      </div>
      <b>Nueva reserva con seña</b>
      <div style={{ ...box, padding: 16, marginTop: 10 }}>
        {db.clientes.length === 0 && <div style={{ color: C.warn, fontSize: 13, marginBottom: 8 }}>⚠ Primero registrá un cliente.</div>}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10 }}>
          <Field label="Vehículo (disponible)"><select style={inp} value={f.vehiculoId} onChange={(e) => set("vehiculoId", e.target.value)}><option value="">— Elegir —</option>{disponibles.map((v) => <option key={v.id} value={v.id}>{v.marca} {v.modelo} {v.anio} · {money(v.precioVenta, "Gs")}</option>)}</select></Field>
          <Field label="Cliente"><select style={inp} value={f.clienteId} onChange={(e) => set("clienteId", e.target.value)}><option value="">— Elegir —</option>{db.clientes.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}</select></Field>
          <Field label="Vence (opcional)"><input type="date" style={inp} value={f.vence} onChange={(e) => set("vence", e.target.value)} /></Field>
          <Field label="Monto de seña"><input type="number" style={inp} value={f.monto} onChange={(e) => set("monto", e.target.value)} /></Field>
          <Field label="Moneda"><select style={inp} value={f.moneda} onChange={(e) => set("moneda", e.target.value)}><option>Gs</option><option>USD</option></select></Field>
          <Field label="Nota (opcional)"><input style={inp} value={f.nota} onChange={(e) => set("nota", e.target.value)} /></Field>
        </div>
        <div style={{ marginTop: 12 }}><Btn kind="acc" onClick={crear}>Reservar + comprobante de seña</Btn></div>
      </div>
      <div style={{ marginTop: 18 }}>
        <b>Reservas ({(db.reservas || []).length})</b>
        <div style={{ ...box, overflow: "hidden", marginTop: 8 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead><tr style={{ background: C.panel2, color: C.dim, textAlign: "left" }}><th style={th}>Vehículo</th><th style={th}>Cliente</th><th style={th}>Seña</th><th style={th}>Fecha</th><th style={th}>Vence</th><th style={th}>Estado</th><th style={th}>Acciones</th></tr></thead>
            <tbody>{(db.reservas || []).length === 0 ? <tr><td style={td} colSpan={7}><span style={{ color: C.dim }}>Sin reservas.</span></td></tr> : (db.reservas || []).map((r) => (
              <tr key={r.id} style={{ borderTop: `1px solid ${C.border}`, opacity: r.estado === "cancelada" ? 0.55 : 1 }}>
                <td style={td}>{nomV(r.vehiculoId)}</td><td style={td}>{nomC(r.clienteId)}</td><td style={{ ...td, fontWeight: 700 }}>{money(r.monto, r.moneda)}</td><td style={td}>{r.fecha}</td><td style={td}>{r.vence || "—"}</td>
                <td style={{ ...td, color: color(r.estado), fontWeight: 700, textTransform: "capitalize" }}>{r.estado}</td>
                <td style={td}>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <Btn small kind="ghost" onClick={() => { const veh = db.vehiculos.find((v) => v.id === r.vehiculoId) || {}; const cli = db.clientes.find((c) => c.id === r.clienteId) || {}; senaPDF(cli, veh, r, cfg); }}>Comprobante</Btn>
                    {r.estado === "activa" && <><Btn small kind="ok" onClick={() => concretar(r)}>Concretar venta</Btn><Btn small kind="ghost" onClick={() => cancelar(r)} style={{ color: C.bad, borderColor: C.bad }}>Cancelar</Btn></>}
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <div style={{ fontSize: 12, color: C.dim, marginTop: 8 }}>Al "Concretar venta" te lleva a Ventas con el vehículo elegido. La seña ya quedó registrada en Caja: cargala como <b>entrega inicial</b> en la venta a crédito, o descontala del precio si es al contado.</div>
      </div>
    </div>
  );
}
function senaPDF(cli, veh, r, cfg) {
  const emp = cfg.empresa || {};
  const mon = (x) => r.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(x) : "Gs " + nf.format(x);
  printHTML(`<html><head><meta charset="utf-8"><title>Comprobante de seña</title>
  <style>body{font-family:Arial,sans-serif;color:#111;max-width:600px;margin:40px auto;padding:0 30px}
  .box{border:2px solid #2b7bff;border-radius:10px;padding:24px;position:relative}h1{color:#2b7bff;font-size:18px;margin:0 0 4px}
  table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:6px 4px;border-bottom:1px solid #eee}.firma{margin-top:50px;border-top:1px solid #333;width:50%;text-align:center;padding-top:6px}
  .nota{font-size:12px;color:#555;margin-top:8px}</style></head>
  <body>${wmHTML(cfg)}<div class="box"><h1>COMPROBANTE DE SEÑA / RESERVA</h1><small>${emp.nombre || ""} · N° ${(r.id || "").toUpperCase()}</small>
  <table><tr><td>Fecha</td><td><b>${r.fecha}</b></td></tr><tr><td>Recibí de</td><td><b>${cli.nombre || "—"}</b> (C.I. ${cli.ci || "—"})</td></tr>
  <tr><td>En concepto de seña por</td><td>${veh.marca || ""} ${veh.modelo || ""} ${veh.anio || ""} · Chasis ${veh.vin || "—"}</td></tr>
  ${r.vence ? `<tr><td>Reserva válida hasta</td><td>${r.vence}</td></tr>` : ""}
  <tr><td><b>MONTO DE SEÑA</b></td><td><b style="color:#2b7bff;font-size:16px">${mon(r.monto)}</b></td></tr></table>
  <div class="nota">La presente seña se imputa como parte de pago al concretarse la operación. En caso de desistimiento del comprador, la retención de la seña se rige por lo acordado entre las partes.</div>
  <div class="firma">Firma y sello</div></div></body></html>`);
}

// ============================================================ RECIBO DE SUSCRIPCIÓN (MotorGestión)
function reciboSuscPDF(susc, datos) {
  const mon = (x) => datos.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(x) : "Gs " + nf.format(x);
  printHTML(`<html><head><meta charset="utf-8"><title>Recibo de suscripción</title>
  <style>body{font-family:Arial,sans-serif;color:#111;max-width:600px;margin:40px auto;padding:0 30px}
  .box{border:2px solid #2b7bff;border-radius:10px;padding:24px;position:relative}
  .brand{font-weight:800;font-size:22px;letter-spacing:-.5px;margin-bottom:2px}.brand span{color:#2b7bff}
  h1{color:#2b7bff;font-size:16px;margin:10px 0 4px}table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:6px 4px;border-bottom:1px solid #eee}
  .firma{margin-top:50px;border-top:1px solid #333;width:50%;text-align:center;padding-top:6px}.tag{font-size:11px;color:#666}</style></head>
  <body><div class="box"><div class="brand">Motor<span>Gestión</span></div><div class="tag">Tu playa de autos, bajo control</div>
  <h1>RECIBO DE SUSCRIPCIÓN</h1>
  <table>
  <tr><td>Fecha</td><td><b>${datos.fecha}</b></td></tr>
  <tr><td>Cliente</td><td><b>${susc.nombre}</b> (@${susc.user})</td></tr>
  <tr><td>Plan</td><td>${susc.plan}</td></tr>
  <tr><td>Concepto</td><td>${datos.concepto || "Suscripción"}</td></tr>
  ${datos.renovar && susc.plan !== "Único pago" ? `<tr><td>Renovación hasta</td><td>${susc.vence || "—"}</td></tr>` : ""}
  <tr><td><b>TOTAL</b></td><td><b style="color:#2b7bff;font-size:16px">${mon(datos.monto)}</b></td></tr>
  </table><div class="firma">MotorGestión</div></div></body></html>`);
}

// ============================================================ FICHA / CARTEL DEL AUTO (con QR)
function fichaPDF(veh, cfg) {
  const emp = cfg.empresa || {};
  const fotos = [...(veh.fotosExt || []), ...(veh.fotosInt || [])];
  const hero = fotos[0];
  const thumbs = fotos.slice(1, 5);
  const tel = (emp.tel || "").replace(/[^0-9]/g, "");
  const waTxt = encodeURIComponent(`Hola, me interesa el ${veh.marca || ""} ${veh.modelo || ""} ${veh.anio || ""} publicado por ${emp.nombre || ""}. ¿Sigue disponible?`);
  const waLink = tel ? `https://wa.me/595${tel.replace(/^0/, "")}?text=${waTxt}` : `https://wa.me/?text=${waTxt}`;
  const qr = `https://api.qrserver.com/v1/create-qr-code/?size=150x150&margin=0&data=${encodeURIComponent(waLink)}`;
  const spec = (k, v) => v ? `<div class="spec"><span>${k}</span><b>${v}</b></div>` : "";
  printHTML(`<html><head><meta charset="utf-8"><title>Ficha ${veh.marca || ""} ${veh.modelo || ""}</title>
  <style>@page{margin:1cm}*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#0f1a2e;max-width:800px;margin:0 auto;padding:0}
  .top{display:flex;justify-content:space-between;align-items:center;background:#0a1424;color:#fff;padding:16px 22px;border-radius:12px 12px 0 0}
  .brand{font-weight:800;font-size:20px}.brand small{display:block;font-size:11px;color:#8ea3c6;font-weight:400}
  .logo{max-height:52px}
  .hero{width:100%;height:340px;object-fit:cover;background:#e9eef7;display:block}
  .noimg{width:100%;height:340px;background:#e9eef7;display:flex;align-items:center;justify-content:center;color:#8ea3c6;font-size:16px}
  .body{border:1px solid #d9e1ef;border-top:none;border-radius:0 0 12px 12px;padding:20px 22px}
  h1{margin:0;font-size:26px}.sub{color:#5b6b86;margin:2px 0 12px;font-size:14px}
  .price{font-size:30px;font-weight:800;color:#2b7bff;margin:6px 0 16px}
  .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:12px 0}
  .spec{background:#f3f6fc;border-radius:8px;padding:8px 12px;font-size:13px;display:flex;flex-direction:column}.spec span{color:#7688a5;font-size:11px;text-transform:uppercase;letter-spacing:.5px}
  .thumbs{display:flex;gap:8px;margin-top:10px}.thumbs img{width:120px;height:82px;object-fit:cover;border-radius:8px}
  .foot{display:flex;justify-content:space-between;align-items:center;margin-top:18px;padding-top:14px;border-top:2px solid #0a1424}
  .contact b{font-size:15px}.contact div{font-size:13px;color:#5b6b86}
  .qr{text-align:center}.qr img{width:120px;height:120px}.qr div{font-size:11px;color:#5b6b86;margin-top:4px;max-width:130px}</style></head>
  <body>
  <div class="top"><div class="brand">${emp.nombre || "MI PLAYA DE AUTOS"}<small>${emp.ciudad || ""}</small></div>${emp.logo ? `<img class="logo" src="${emp.logo}"/>` : ""}</div>
  ${hero ? `<img class="hero" src="${hero}"/>` : `<div class="noimg">Sin foto cargada</div>`}
  <div class="body">
    <h1>${veh.marca || ""} ${veh.modelo || ""}</h1>
    <div class="sub">${veh.anio || ""} · ${veh.color || ""} · ${veh.condicion || ""}</div>
    <div class="price">${money(veh.precioVenta, "Gs")}</div>
    <div class="grid">
      ${spec("Año", veh.anio)}${spec("Kilometraje", veh.km ? nf.format(veh.km) + " km" : "")}${spec("Combustible", veh.combustible)}
      ${spec("Color", veh.color)}${spec("Condición", veh.condicion)}${spec("Chapa", veh.chapa)}
    </div>
    ${thumbs.length ? `<div class="thumbs">${thumbs.map((t) => `<img src="${t}"/>`).join("")}</div>` : ""}
    <div class="foot">
      <div class="contact"><b>Consultá disponibilidad</b><div>📞 ${emp.tel || "—"}</div><div>📍 ${emp.dir || ""}</div></div>
      <div class="qr"><img src="${qr}"/><div>Escaneá para consultar por WhatsApp</div></div>
    </div>
  </div>
  </body></html>`);
}

// ============================================================ REFINANCIACIÓN
function RefinanciarModal({ venta, cfg, onClose, onConfirm }) {
  const m = venta.moneda;
  const pend = venta.plan.filter((c) => !c.pagado);
  const capital = pend.reduce((a, c) => a + c.monto, 0);
  const mora = pend.filter((c) => c.venc < today()).reduce((a, c) => a + calcMora(c, cfg.tasaMora).monto, 0);
  const vencidas = pend.filter((c) => c.venc < today()).length;
  const saldo = capital + mora;
  const [d, setD] = useState({ entrega: "", nCuotas: 6, cuotaManual: "", fecha: today() });
  const set = (k, v) => setD((s) => ({ ...s, [k]: v }));
  const entrega = +d.entrega || 0;
  const prev = generarPlan(saldo, entrega, +d.nCuotas || 1, 0, d.fecha, null, +d.cuotaManual);
  return (
    <Modal onClose={onClose} w={460}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><b>Refinanciar cuotas pendientes</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <div style={{ ...box, background: C.panel2, padding: 14 }}>
        <Rows rows={[["Cuotas pendientes", `${pend.length} (${vencidas} vencida${vencidas === 1 ? "" : "s"})`], ["Capital pendiente", money(capital, m)], ["Interés por mora acumulado", money(mora, m)]]} />
        <div style={{ borderTop: `2px solid ${C.acc}`, marginTop: 10, paddingTop: 10, display: "flex", justifyContent: "space-between", fontSize: 17, fontWeight: 800 }}><span>SALDO A REFINANCIAR</span><span style={{ color: C.hi }}>{money(saldo, m)}</span></div>
      </div>
      <SubT>Nuevo plan</SubT>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: 10 }}>
        <Field label={`Abono ahora (${m}, opcional)`}><input type="number" style={inp} value={d.entrega} onChange={(e) => set("entrega", e.target.value)} /></Field>
        <Field label="N° de nuevas cuotas"><input type="number" style={inp} value={d.nCuotas} onChange={(e) => set("nCuotas", e.target.value)} /></Field>
        <Field label={`Monto de cuota (${m === "USD" ? "US$" : "Gs"})`}><input type="number" min="0" style={inp} value={d.cuotaManual} placeholder={`Sin recargo: ${Math.round(generarPlan(saldo, entrega, +d.nCuotas || 1, 0, d.fecha).cuota)}`} onChange={(e) => set("cuotaManual", e.target.value)} /></Field>
        <Field label="Fecha 1ª cuota"><input type="date" style={inp} value={d.fecha} onChange={(e) => set("fecha", e.target.value)} /></Field>
      </div>
      <div style={{ ...box, background: C.panel2, padding: 12, marginTop: 12, display: "flex", gap: 20, flexWrap: "wrap" }}>
        <span style={{ color: C.dim }}>A financiar: <b style={{ color: C.txt }}>{money(prev.capital, m)}</b></span>
        <span style={{ color: C.dim }}>Nueva cuota: <b style={{ color: C.ok }}>{money(prev.cuota, m)}</b></span>
        <span style={{ color: C.dim }}>Total nuevo: <b style={{ color: C.txt }}>{money(prev.cuota * (+d.nCuotas || 0) + entrega, m)}</b></span>
        {prev.cuota * (+d.nCuotas || 0) - prev.capital > 0 && <span style={{ color: C.dim }}>Recargo: <b style={{ color: C.warn }}>{money(prev.cuota * (+d.nCuotas || 0) - prev.capital, m)}</b></span>}
        {prev.noCubre && <span style={{ color: C.bad, fontWeight: 600 }}>Las cuotas no cubren el saldo</span>}
      </div>
      <div style={{ fontSize: 12, color: C.dim, marginTop: 8 }}>Las cuotas pendientes se reemplazan por el nuevo plan. Las ya pagadas se conservan. Si cargás un abono, entra a Caja.</div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}><Btn kind="ghost" onClick={onClose}>Cancelar</Btn><Btn kind="acc" onClick={() => (+d.nCuotas || 0) < 1 ? alert("Ingresá al menos 1 cuota") : prev.noCubre ? alert("Las cuotas no cubren el saldo a refinanciar. Subí el monto de la cuota o la cantidad de cuotas.") : onConfirm(d)}>Confirmar refinanciación</Btn></div>
    </Modal>
  );
}
function refinPDF(cli, veh, r, cfg) {
  const emp = cfg.empresa || {};
  const mon = (x) => r.moneda === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(Math.round(x)) : "Gs " + nf.format(Math.round(x));
  printHTML(`<html><head><meta charset="utf-8"><title>Refinanciación</title>
  <style>@page{margin:2cm}body{font-family:'Times New Roman',Georgia,serif;color:#000;font-size:14px;line-height:1.6;max-width:720px;margin:0 auto;padding:20px 40px}
  .head{text-align:center;margin-bottom:8px}h1{text-align:center;font-size:17px;margin:6px 0}.sub{text-align:center;color:#555;margin-bottom:20px}
  table{width:100%;border-collapse:collapse;margin:10px 0;font-size:13px}td,th{border:1px solid #ccc;padding:6px 8px}th{background:#f0f0f0;text-align:left}
  .firmas{display:flex;justify-content:space-between;margin-top:70px}.firmas div{border-top:1px solid #000;width:42%;text-align:center;padding-top:6px}
  .foot{border-top:1px solid #000;margin-top:40px;padding-top:8px;font-size:11px;text-align:center;color:#444}</style></head>
  <body>${wmHTML(cfg)}<div class="head">${hdrLogo(cfg)}</div>
  <h1>ACUERDO DE REFINANCIACIÓN DE DEUDA</h1><div class="sub">${emp.ciudad || "Ciudad del Este"}, ${r.fecha}</div>
  <p>Entre <b>${emp.nombre || "LA VENDEDORA"}</b> y el/la Sr./Sra. <b>${cli.nombre}</b> (C.I./RUC ${cli.ci || "—"}), respecto del vehículo <b>${veh.marca || ""} ${veh.modelo || ""} ${veh.anio || ""}</b> (chasis ${veh.vin || "—"}), se acuerda reprogramar el saldo adeudado en las siguientes condiciones:</p>
  <table>
  <tr><th>Saldo refinanciado (incluye mora)</th><td>${mon(r.saldo)}</td></tr>
  <tr><th>Abono en este acto</th><td>${mon(r.entrega)}</td></tr>
  <tr><th>Nuevo capital a financiar</th><td>${mon(r.base)}</td></tr>
  <tr><th>Cantidad de cuotas</th><td>${r.nCuotas}</td></tr>
  <tr><th>Nueva cuota mensual</th><td><b>${mon(r.cuota)}</b></td></tr>
  <tr><th>Total a pagar (nuevo plan)</th><td>${mon(r.cuota * r.nCuotas + r.entrega)}</td></tr>
  </table>
  <p>Este acuerdo deja sin efecto las cuotas pendientes anteriores, que quedan reemplazadas por el presente plan. El atraso en las nuevas cuotas generará interés moratorio del ${cfg.tasaMora}% mensual.</p>
  <div class="firmas"><div>LA VENDEDORA<br>${emp.nombre || ""}</div><div>EL DEUDOR<br>${cli.nombre}</div></div>
  <div class="foot">${emp.nombre || ""} · ${emp.tel || ""} · ${emp.dir || ""}</div></body></html>`);
}

// ============================================================ ESTADO DE RESULTADOS PDF
function estadoResultadosPDF(r, cfg) {
  const emp = cfg.empresa || {};
  const g = (x) => "Gs " + nf.format(Math.round(x));
  printHTML(`<html><head><meta charset="utf-8"><title>Estado de resultados</title>
  <style>@page{margin:1.5cm}body{font-family:Arial,sans-serif;color:#000;max-width:680px;margin:0 auto;padding:20px 30px}
  .head{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #000;padding-bottom:12px;margin-bottom:16px}
  .logo{font-weight:800;font-size:20px;color:#1a4d8f;border:3px solid #1a4d8f;border-radius:8px;padding:4px 10px}.logo small{display:block;font-size:8px;letter-spacing:2px;text-align:center}
  h1{font-size:16px;margin:0}table{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}td{padding:8px 6px;border-bottom:1px solid #eee}td:last-child{text-align:right}
  .sub td{color:#555}.tot td{font-weight:bold;font-size:15px;border-top:1px solid #999}.fin td{font-weight:bold;font-size:18px;border-top:2px solid #000}
  .caja{background:#f3f6fc;border-radius:8px;padding:12px;margin-top:14px;font-size:13px}</style></head>
  <body>${wmHTML(cfg)}<div class="head"><div>${hdrLogo(cfg)}</div><div style="text-align:right"><h1>ESTADO DE RESULTADOS</h1><div>${emp.nombre || ""}</div><div>Período: ${r.mes}</div></div></div>
  <table>
  <tr class="sub"><td>(+) Ventas del mes (facturado)</td><td>${g(r.facturado)}</td></tr>
  <tr class="sub"><td>(−) Costo de vehículos vendidos</td><td>${g(r.cogs)}</td></tr>
  <tr class="tot"><td>(=) Margen bruto</td><td>${g(r.margenBruto)}</td></tr>
  <tr class="sub"><td>(−) Gastos y egresos del mes</td><td>${g(r.egresosMes)}</td></tr>
  <tr class="fin"><td>(=) RESULTADO DEL MES</td><td style="color:${r.resultado >= 0 ? "#16a34a" : "#dc2626"}">${g(r.resultado)}</td></tr>
  </table>
  <div class="caja"><b>Flujo de caja:</b> Ingresos ${g(r.cobrosMes)} − Egresos ${g(r.egresosMes)} = <b>${g(r.flujo)}</b></div>
  <p style="font-size:11px;color:#666;margin-top:16px">Reporte generado el ${new Date().toLocaleDateString("es-PY")}. Valores en Gs (equivalente). Documento de gestión interna, no válido como comprobante tributario.</p>
  <div style="border-top:1px solid #000;margin-top:30px;padding-top:8px;font-size:11px;color:#444">${emp.nombre || ""} · ${emp.tel || ""} · ${emp.dir || ""}</div></body></html>`);
}

// ============================================================ GRÁFICOS (SVG, sin librerías)
const MES_ABR = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
function ult6() {
  const arr = []; const d = new Date(); d.setDate(1);
  for (let i = 5; i >= 0; i--) { const m = new Date(d.getFullYear(), d.getMonth() - i, 1); arr.push({ key: m.toISOString().slice(0, 7), label: MES_ABR[m.getMonth()] }); }
  return arr;
}
function prox6() {
  const arr = []; const d = new Date(); d.setDate(1);
  for (let i = 0; i < 6; i++) { const m = new Date(d.getFullYear(), d.getMonth() + i, 1); arr.push({ key: m.toISOString().slice(0, 7), label: MES_ABR[m.getMonth()] }); }
  return arr;
}
const montoCorto = (v) => v >= 1e6 ? (v / 1e6).toFixed(1).replace(".0", "") + "M" : v >= 1e3 ? Math.round(v / 1e3) + "k" : String(Math.round(v));
function Barras({ data, color = C.acc, alto = 150, fmt = (v) => String(v) }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  const W = 320, H = alto, padX = 10, base = H - 22;
  const gap = (W - padX * 2) / Math.max(1, data.length);
  const bw = gap * 0.58;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: alto, marginTop: 8, display: "block" }} preserveAspectRatio="none">
      <line x1={padX} y1={base} x2={W - padX} y2={base} stroke={C.border} strokeWidth="1" />
      {data.map((d, i) => {
        const bh = max ? (d.value / max) * (base - 14) : 0;
        const x = padX + i * gap + (gap - bw) / 2; const y = base - bh;
        return (
          <g key={i}>
            <rect x={x} y={y} width={bw} height={Math.max(1, bh)} rx="3" fill={color} opacity={d.value ? 1 : 0.25} />
            {d.value > 0 && <text x={x + bw / 2} y={y - 4} textAnchor="middle" fontSize="9" fill={C.dim}>{fmt(d.value)}</text>}
            <text x={x + bw / 2} y={H - 6} textAnchor="middle" fontSize="10" fill={C.dim}>{d.label}</text>
          </g>
        );
      })}
    </svg>
  );
}

// ============================================================ ACTA DE ENTREGA (checklist)
function actaEntregaPDF(cli, venta, veh, cfg) {
  const emp = cfg.empresa || {};
  const items = ["Rueda de auxilio", "Gato y llave de rueda", "Documentos del vehículo (cédula/título)", "Certificado de nacionalización", "Manual del propietario", "Segunda llave / control", "Matafuego vigente", "Triángulo / chaleco", "Estado de carrocería conforme", "Estado mecánico conforme", "Tapizados y accesorios internos", "Nivel de combustible informado"];
  const check = items.map((t) => `<tr><td style="width:26px;text-align:center;font-size:16px">☐</td><td>${t}</td></tr>`).join("");
  printHTML(`<html><head><meta charset="utf-8"><title>Acta de entrega</title>
  <style>@page{margin:1.5cm}body{font-family:Arial,sans-serif;color:#000;max-width:720px;margin:0 auto;padding:20px 30px}
  .head{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #000;padding-bottom:12px;margin-bottom:14px}
  .logo{font-weight:800;font-size:20px;color:#1a4d8f;border:3px solid #1a4d8f;border-radius:8px;padding:4px 10px}.logo small{display:block;font-size:8px;letter-spacing:2px;text-align:center}
  h1{font-size:16px;margin:0}table{width:100%;border-collapse:collapse;margin:10px 0;font-size:13px}td,th{border:1px solid #ccc;padding:6px 8px}th{background:#f0f0f0;text-align:left}
  .obs{border:1px solid #ccc;border-radius:6px;min-height:70px;padding:8px;margin-top:8px}
  .firmas{display:flex;justify-content:space-between;margin-top:50px}.fbox{width:42%;text-align:center}.fimg{height:44px;display:flex;align-items:flex-end;justify-content:center}.fimg img{max-height:44px;max-width:100%}.flabel{border-top:1px solid #000;padding-top:6px}
  .foot{border-top:1px solid #000;margin-top:30px;padding-top:8px;font-size:11px;text-align:center;color:#444}</style></head>
  <body>${wmHTML(cfg)}<div class="head"><div>${hdrLogo(cfg)}</div><div style="text-align:right"><h1>ACTA DE ENTREGA DE VEHÍCULO</h1><div>${emp.nombre || ""}</div><div>${new Date().toLocaleDateString("es-PY")}</div></div></div>
  <table><tr><th>Comprador</th><td>${cli.nombre} (C.I./RUC ${cli.ci || "—"})</td></tr>
  <tr><th>Vehículo</th><td>${veh.marca || ""} ${veh.modelo || ""} ${veh.anio || ""} · ${veh.color || ""}</td></tr>
  <tr><th>Chapa / Chasis</th><td>${veh.chapa || "—"} / ${veh.vin || "—"}</td></tr>
  <tr><th>Kilometraje al entregar</th><td>${veh.km ? nf.format(veh.km) + " km" : "____________"}</td></tr></table>
  <h1 style="font-size:14px;margin:16px 0 4px">Verificación de entrega</h1>
  <table>${check}</table>
  <div>Observaciones:</div><div class="obs"></div>
  <p style="font-size:12px;margin-top:12px">El comprador declara recibir el vehículo en el estado descripto, habiendo verificado los ítems detallados. La presente acta acredita la entrega conforme.</p>
  <div class="firmas"><div class="fbox"><div class="fimg">${emp.firma ? `<img src="${emp.firma}"/>` : ""}</div><div class="flabel">ENTREGA (Vendedor)<br>${emp.nombre || ""}</div></div><div class="fbox"><div class="fimg">${cli.firma ? `<img src="${cli.firma}"/>` : ""}</div><div class="flabel">RECIBE (Comprador)<br>${cli.nombre}</div></div></div>
  <div class="foot">${emp.nombre || ""} · ${emp.tel || ""} · ${emp.dir || ""}</div></body></html>`);
}

// ============================================================ COTIZADOR RÁPIDO
function CotizadorCard({ cfg }) {
  const [d, setD] = useState({ precio: "", entrega: "", nCuotas: 12, cuotaManual: "", moneda: cfg.moneda });
  const set = (k, v) => setD((s) => ({ ...s, [k]: v }));
  const r = +d.precio ? generarPlan(+d.precio, +d.entrega || 0, +d.nCuotas || 1, 0, today(), null, +d.cuotaManual) : null;
  return (
    <div style={{ ...box, padding: 16 }}>
      <b>Cotizador rápido de cuotas</b>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 10 }}>Simulá una financiación para mostrarle al cliente sin registrar la venta.</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(5,1fr)", gap: 10 }}>
        <Field label="Moneda"><select style={inp} value={d.moneda} onChange={(e) => set("moneda", e.target.value)}><option>Gs</option><option>USD</option></select></Field>
        <Field label="Precio"><input type="number" style={inp} value={d.precio} onChange={(e) => set("precio", e.target.value)} /></Field>
        <Field label="Entrega"><input type="number" style={inp} value={d.entrega} onChange={(e) => set("entrega", e.target.value)} /></Field>
        <Field label="Cuotas"><input type="number" style={inp} value={d.nCuotas} onChange={(e) => set("nCuotas", e.target.value)} /></Field>
        <Field label="Monto de cuota"><input type="number" min="0" style={inp} value={d.cuotaManual} placeholder="Opcional" onChange={(e) => set("cuotaManual", e.target.value)} /></Field>
      </div>
      {r && <div style={{ ...box, background: C.panel2, padding: 12, marginTop: 12, display: "flex", gap: 24, flexWrap: "wrap" }}>
        <span style={{ color: C.dim }}>A financiar: <b style={{ color: C.txt }}>{money(r.capital, d.moneda)}</b></span>
        <span style={{ color: C.dim }}>Cuota mensual: <b style={{ color: C.ok, fontSize: 16 }}>{money(r.cuota, d.moneda)}</b></span>
        <span style={{ color: C.dim }}>Total a pagar: <b style={{ color: C.txt }}>{money(r.cuota * (+d.nCuotas || 0) + (+d.entrega || 0), d.moneda)}</b></span>
        {r.cuota * (+d.nCuotas || 0) - r.capital > 0 && <span style={{ color: C.dim }}>Recargo: <b style={{ color: C.warn }}>{money(r.cuota * (+d.nCuotas || 0) - r.capital, d.moneda)}</b></span>}
        {r.noCubre && <span style={{ color: C.bad, fontWeight: 600 }}>No cubre el saldo</span>}
      </div>}
    </div>
  );
}

// ============================================================ TALLER
const ITEM_ESTADO = ["Pendiente", "En proceso", "Listo"];
const itemColor = (e) => ({ Pendiente: C.warn, "En proceso": C.acc, Listo: C.ok }[e] || C.dim);
function Taller({ db, cfg, setVeh }) {
  const [envId, setEnvId] = useState("");
  const enTaller = db.vehiculos.filter((v) => v.estado === "En taller" || (v.gastosExtra || []).some((g) => g.taller));
  const candidatos = db.vehiculos.filter((v) => v.estado !== "Vendido" && v.estado !== "En taller");
  const tallerCost = (v) => (v.gastosExtra || []).filter((g) => g.taller).reduce((a, g) => a + (+g.monto || 0), 0);
  const totalTaller = enTaller.reduce((a, v) => a + tallerCost(v), 0);
  const enviar = () => { if (!envId) return alert("Elegí un vehículo"); setVeh(envId, { estado: "En taller" }); setEnvId(""); };
  return (
    <div>
      <Titulo icon="taller" sub="Vehículos en reparación y sus costos">Taller</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginBottom: 14 }}>
        <Kpi t="Autos en taller" v={enTaller.length} c={enTaller.length ? C.acc : C.ok} />
        <Kpi t="Costo de reparación acumulado" v={money(totalTaller, "Gs")} c={C.warn} />
        <Kpi t="Autos disponibles" v={db.vehiculos.filter((v) => v.estado === "Disponible").length} />
      </div>
      <div style={{ ...box, padding: 14, marginBottom: 16, display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap" }}>
        <Field label="Enviar vehículo a taller"><select style={{ ...inp, minWidth: 260 }} value={envId} onChange={(e) => setEnvId(e.target.value)}><option value="">— Elegir vehículo —</option>{candidatos.map((v) => <option key={v.id} value={v.id}>{v.marca} {v.modelo} {v.anio} · {v.estado}</option>)}</select></Field>
        <Btn kind="acc" onClick={enviar}>Enviar a taller</Btn>
      </div>
      {enTaller.length === 0 && <Empty t="No hay vehículos en taller." />}
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {enTaller.map((v) => <TallerCard key={v.id} v={v} cfg={cfg} setVeh={setVeh} costo={tallerCost(v)} />)}
      </div>
    </div>
  );
}
function TallerCard({ v, cfg, setVeh, costo }) {
  const [it, setIt] = useState({ concepto: "", monto: "", estado: "Pendiente" });
  const set = (k, val) => setIt((s) => ({ ...s, [k]: val }));
  const items = (v.gastosExtra || []).map((g, i) => ({ ...g, _i: i })).filter((g) => g.taller);
  const addItem = () => { if (!it.concepto || !it.monto) return alert("Completá concepto y monto"); setVeh(v.id, { gastosExtra: [...(v.gastosExtra || []), { id: uid(), concepto: it.concepto, monto: +it.monto, taller: true, estadoItem: it.estado, fecha: today() }] }); setIt({ concepto: "", monto: "", estado: "Pendiente" }); };
  const setEstadoItem = (idx, est) => setVeh(v.id, { gastosExtra: v.gastosExtra.map((g, i) => i === idx ? { ...g, estadoItem: est } : g) });
  const delItem = (idx) => setVeh(v.id, { gastosExtra: v.gastosExtra.filter((_, i) => i !== idx) });
  const pendientes = items.filter((g) => g.estadoItem !== "Listo").length;
  return (
    <div className="card-hover" style={box}>
      <div style={{ padding: 12, borderBottom: `1px solid ${C.border}`, display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ fontWeight: 700 }}>🔧 {v.marca} {v.modelo} {v.anio} <span style={{ color: C.dim, fontWeight: 400 }}>· chapa {v.chapa || "—"}</span></div>
        <span style={{ fontSize: 12, color: pendientes ? C.warn : C.ok }}>{pendientes ? `${pendientes} tarea(s) pendiente(s)` : "Todo listo"}</span>
        <div style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ fontSize: 13 }}>Reparación: <b style={{ color: C.warn }}>{money(costo, "Gs")}</b></span>
          {pendientes === 0 && <Btn small kind="ok" onClick={() => setVeh(v.id, { estado: "Disponible" })}>Marcar disponible</Btn>}
        </div>
      </div>
      <div style={{ padding: 12 }}>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr auto", gap: 8, alignItems: "end", marginBottom: 10 }}>
          <Field label="Trabajo / repuesto"><input style={inp} value={it.concepto} onChange={(e) => set("concepto", e.target.value)} placeholder="Ej. pastillas de freno, chapa y pintura…" /></Field>
          <Field label="Costo (Gs)"><input type="number" style={inp} value={it.monto} onChange={(e) => set("monto", e.target.value)} /></Field>
          <Field label="Estado"><select style={inp} value={it.estado} onChange={(e) => set("estado", e.target.value)}>{ITEM_ESTADO.map((s) => <option key={s}>{s}</option>)}</select></Field>
          <Btn kind="acc" onClick={addItem}>Agregar</Btn>
        </div>
        {items.length === 0 ? <div style={{ color: C.dim, fontSize: 13 }}>Sin trabajos cargados.</div> : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead><tr style={{ color: C.dim, textAlign: "left" }}><th style={th}>Trabajo</th><th style={th}>Fecha</th><th style={{ ...th, textAlign: "right" }}>Costo</th><th style={th}>Estado</th><th style={th}></th></tr></thead>
            <tbody>{items.map((g) => (
              <tr key={g._i} style={{ borderTop: `1px solid ${C.border}` }}>
                <td style={td}>{g.concepto}</td><td style={td}>{g.fecha || "—"}</td><td style={{ ...td, textAlign: "right" }}>{money(g.monto, "Gs")}</td>
                <td style={td}><select value={g.estadoItem || "Pendiente"} onChange={(e) => setEstadoItem(g._i, e.target.value)} style={{ ...inp, width: 130, color: itemColor(g.estadoItem), fontWeight: 600 }}>{ITEM_ESTADO.map((s) => <option key={s}>{s}</option>)}</select></td>
                <td style={td}><Btn small kind="ghost" onClick={() => delItem(g._i)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        <div style={{ fontSize: 12, color: C.dim, marginTop: 8 }}>Los costos de taller se suman al costeo del vehículo y ajustan su margen automáticamente.</div>
      </div>
    </div>
  );
}

// ============================================================ BUSCADOR GLOBAL
function BuscadorGlobal({ db, onCliente, onVehiculo, onVenta }) {
  const [q, setQ] = useState(""); const [open, setOpen] = useState(false);
  const t = q.trim().toLowerCase();
  const activo = t.length >= 2;
  const cli = activo ? db.clientes.filter((c) => (`${c.nombre} ${c.ci || ""} ${c.tel || ""}`).toLowerCase().includes(t)).slice(0, 6) : [];
  const veh = activo ? db.vehiculos.filter((v) => (`${v.marca || ""} ${v.modelo || ""} ${v.anio || ""} ${v.chapa || ""} ${v.color || ""}`).toLowerCase().includes(t)).slice(0, 6) : [];
  const ventasR = activo ? db.ventas.filter((vt) => { const c = db.clientes.find((x) => x.id === vt.clienteId) || {}; const vh = db.vehiculos.find((x) => x.id === vt.vehiculoId) || {}; return (`${c.nombre || ""} ${vh.marca || ""} ${vh.modelo || ""}`).toLowerCase().includes(t); }).slice(0, 6) : [];
  const hay = cli.length || veh.length || ventasR.length;
  const nombreV = (id) => { const c = db.clientes.find((x) => x.id === id) || {}; return c.nombre || "—"; };
  const nombreVeh = (id) => { const v = db.vehiculos.find((x) => x.id === id) || {}; return `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`.trim(); };
  const Grupo = ({ txt }) => <div style={{ padding: "6px 12px", fontSize: 12, fontWeight: 600, color: C.plata, background: C.panel2 }}>{txt}</div>;
  const Item = ({ main, sub, onClick }) => <div onMouseDown={onClick} style={{ padding: "8px 12px", cursor: "pointer", borderTop: `1px solid ${C.border}` }}><div style={{ fontSize: 13, fontWeight: 600, color: C.txt }}>{main}</div><div style={{ fontSize: 11, color: C.dim }}>{sub}</div></div>;
  return (
    <div style={{ position: "relative" }}>
      <input style={{ ...inp, width: 210 }} placeholder="Buscar cliente, auto, venta…" value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 180)} />
      {open && activo && (
        <div style={{ position: "absolute", top: "115%", right: 0, width: 320, ...box, zIndex: 60, maxHeight: 380, overflow: "auto", boxShadow: "0 12px 34px rgba(0,0,0,.5)" }}>
          {!hay && <div style={{ padding: 12, color: C.dim, fontSize: 13 }}>Sin resultados para “{q}”.</div>}
          {cli.length > 0 && <Grupo txt="Clientes" />}
          {cli.map((c) => <Item key={c.id} main={c.nombre} sub={`C.I. ${c.ci || "—"}${c.tel ? " · " + c.tel : ""}`} onClick={() => { onCliente(c.id); setQ(""); setOpen(false); }} />)}
          {veh.length > 0 && <Grupo txt="Vehículos" />}
          {veh.map((v) => <Item key={v.id} main={`${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}`} sub={`${v.estado || "Disponible"} · chapa ${v.chapa || "—"} · ${money(v.precioVenta, "Gs")}`} onClick={() => { onVehiculo(v.id); setQ(""); setOpen(false); }} />)}
          {ventasR.length > 0 && <Grupo txt="Ventas" />}
          {ventasR.map((vt) => <Item key={vt.id} main={`${nombreV(vt.clienteId)} — ${nombreVeh(vt.vehiculoId)}`} sub={`${vt.fecha} · ${vt.tipo === "contado" || !vt.plan ? "Contado" : "Crédito"} · ${money(vt.precio, vt.moneda)}`} onClick={() => { onVenta(vt); setQ(""); setOpen(false); }} />)}
        </div>
      )}
    </div>
  );
}

// ============================================================ RECIBO DE ABONO PARCIAL
function abonoPDF(cli, venta, veh, c, ab, m, cfg) {
  const emp = cfg.empresa || {};
  const cot = cfg.cotizacion || 1;
  const mon = (x) => m === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(x) : "Gs " + nf.format(Math.round(x));
  const pagadoMon = m === "USD" ? ab.pagadoGs / cot : ab.pagadoGs;
  const saldoMon = m === "USD" ? ab.saldoGs / cot : ab.saldoGs;
  const des = [];
  if (ab.pagoGs) des.push(`<tr><td>Recibido en guaraníes</td><td>Gs ${nf.format(Math.round(ab.pagoGs))}</td></tr>`);
  if (ab.pagoUSD) des.push(`<tr><td>Recibido en dólares</td><td>US$ ${new Intl.NumberFormat("en-US").format(ab.pagoUSD)}</td></tr>`);
  printHTML(`<html><head><meta charset="utf-8"><title>Recibo de abono</title>
  <style>body{font-family:Arial,sans-serif;color:#111;max-width:600px;margin:40px auto;padding:0 30px}
  .box{border:2px solid #2b7bff;border-radius:10px;padding:24px;position:relative}h1{color:#2b7bff;font-size:18px;margin:0 0 4px}
  table{width:100%;border-collapse:collapse;margin:14px 0}td{padding:6px 4px;border-bottom:1px solid #eee}.firma{margin-top:50px;border-top:1px solid #333;width:50%;text-align:center;padding-top:6px}</style></head>
  <body>${wmHTML(cfg)}<div class="box"><h1>RECIBO DE ABONO PARCIAL</h1><small>${emp.nombre || ""} · N° ${venta.id.toUpperCase()}-${c.n}</small>
  <table><tr><td>Fecha</td><td><b>${new Date().toLocaleDateString("es-PY")}</b></td></tr>
  <tr><td>Recibí de</td><td><b>${cli.nombre || "—"}</b> (C.I. ${cli.ci || "—"})</td></tr>
  <tr><td>Concepto</td><td>Abono a ${etiquetaCuota(c, venta.plan).toLowerCase()} — ${veh.marca} ${veh.modelo} ${veh.anio}</td></tr>
  ${des.join("")}
  <tr><td><b>ABONO RECIBIDO</b></td><td><b style="color:#2b7bff;font-size:16px">${mon(pagadoMon)}</b></td></tr>
  <tr><td>Saldo restante de la cuota</td><td><b>${mon(saldoMon)}</b></td></tr>
  </table><div class="firma">Firma y sello</div></div></body></html>`);
}

// ============================================================ NOTAS / TAREAS
function Notas({ db, setDb, tid }) {
  const [f, setF] = useState({ texto: "", tipo: "Tarea", vinTipo: "general", vinId: "", vence: "" });
  const [ver, setVer] = useState("pendientes");
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const add = () => { if (!f.texto.trim()) return alert("Escribí la nota o tarea"); setDb((s) => ({ ...s, notas: [{ id: uid(), tenantId: tid, texto: f.texto.trim(), tipo: f.tipo, hecha: false, fecha: today(), vence: f.vence, vinTipo: f.vinTipo, vinId: f.vinId }, ...(s.notas || [])] })); setF({ texto: "", tipo: "Tarea", vinTipo: "general", vinId: "", vence: "" }); };
  const toggle = (id) => setDb((s) => ({ ...s, notas: s.notas.map((n) => n.id === id ? { ...n, hecha: !n.hecha } : n) }));
  const del = (id) => setDb((s) => ({ ...s, notas: (s.notas || []).filter((n) => n.id !== id) }));
  const vinLabel = (n) => { if (n.vinTipo === "cliente") { const c = db.clientes.find((x) => x.id === n.vinId); return c ? "👤 " + c.nombre : ""; } if (n.vinTipo === "vehiculo") { const v = db.vehiculos.find((x) => x.id === n.vinId); return v ? "🚗 " + v.marca + " " + v.modelo : ""; } return ""; };
  const lista = (db.notas || []).filter((n) => ver === "todas" || !n.hecha).sort((a, b) => (a.vence || "9999").localeCompare(b.vence || "9999"));
  return (
    <div>
      <Titulo icon="notas" sub="Recordatorios y tareas internas">Notas y tareas</Titulo>
      <b>Nueva nota / tarea</b>
      <div style={{ ...box, padding: 16, marginTop: 10 }}>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr auto", gap: 10, alignItems: "end" }}>
          <Field label="Texto"><input style={inp} value={f.texto} onChange={(e) => set("texto", e.target.value)} placeholder="Ej. llamar a Pérez por transferencia…" /></Field>
          <Field label="Tipo"><select style={inp} value={f.tipo} onChange={(e) => set("tipo", e.target.value)}><option>Tarea</option><option>Nota</option></select></Field>
          <Field label="Vincular a"><select style={inp} value={f.vinTipo} onChange={(e) => { set("vinTipo", e.target.value); set("vinId", ""); }}><option value="general">General</option><option value="cliente">Cliente</option><option value="vehiculo">Vehículo</option></select></Field>
          <Field label="&nbsp;">{f.vinTipo === "cliente" ? <select style={inp} value={f.vinId} onChange={(e) => set("vinId", e.target.value)}><option value="">— Cliente —</option>{db.clientes.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}</select> : f.vinTipo === "vehiculo" ? <select style={inp} value={f.vinId} onChange={(e) => set("vinId", e.target.value)}><option value="">— Vehículo —</option>{db.vehiculos.map((v) => <option key={v.id} value={v.id}>{v.marca} {v.modelo} {v.anio}</option>)}</select> : <input style={{ ...inp, opacity: 0.4 }} disabled placeholder="—" />}</Field>
          <Btn kind="acc" onClick={add}>Agregar</Btn>
        </div>
        <div style={{ marginTop: 8 }}><Field label="Vencimiento (opcional)"><input type="date" style={{ ...inp, width: 180 }} value={f.vence} onChange={(e) => set("vence", e.target.value)} /></Field></div>
      </div>
      <div style={{ display: "flex", gap: 8, margin: "16px 0 10px" }}>
        {[["pendientes", "Pendientes"], ["todas", "Todas"]].map(([k, l]) => <Btn key={k} kind={ver === k ? "acc" : "ghost"} onClick={() => setVer(k)}>{l}</Btn>)}
      </div>
      {lista.length === 0 && <Empty t="Sin notas ni tareas." />}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {lista.map((n) => { const vencida = n.tipo === "Tarea" && !n.hecha && n.vence && n.vence < today(); return (
          <div key={n.id} style={{ ...box, padding: 12, display: "flex", alignItems: "center", gap: 12, opacity: n.hecha ? 0.55 : 1 }}>
            {n.tipo === "Tarea" ? <input type="checkbox" checked={n.hecha} onChange={() => toggle(n.id)} style={{ width: 18, height: 18 }} /> : <span style={{ color: C.hi }}>●</span>}
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 14, textDecoration: n.hecha ? "line-through" : "none" }}>{n.texto}</div>
              <div style={{ fontSize: 12, color: C.dim }}>{n.tipo} · creada {n.fecha}{n.vence ? " · vence " : ""}<span style={{ color: vencida ? C.bad : C.dim }}>{n.vence || ""}{vencida ? " ⚠" : ""}</span>{vinLabel(n) ? " · " + vinLabel(n) : ""}</div>
            </div>
            <Btn small kind="ghost" onClick={() => del(n.id)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn>
          </div>
        ); })}
      </div>
    </div>
  );
}

// ============================================================ ESCRIBANÍA
const TRAMITES_ESC = ["Transferencia", "Inscripción inicial", "Cédula verde", "Duplicado de título", "Poder", "Inscripción de prenda", "Cancelación de prenda", "Cambio de chapa", "Otro"];
const ESTADOS_ESC = ["Pendiente", "Documentos en escribanía", "En trámite (Registro)", "Listo para retirar", "Entregado"];
const COLOR_ESC = { "Pendiente": C.warn, "Documentos en escribanía": C.plata, "En trámite (Registro)": "#5aa9ff", "Listo para retirar": C.ok, "Entregado": C.dim };
const DOCS_ESC = ["Cédula verde / título", "Cédula de identidad del vendedor", "Cédula de identidad del comprador", "Informe de dominio", "Comprobante de pago de impuestos", "Constancia de RUC (si es empresa)"];
const ESC0 = { tramite: "Transferencia", vehiculoId: "", clienteId: "", escribania: "", escribano: "", telefono: "", estado: "Pendiente", ingreso: "", estimada: "", nroEscritura: "", costo: "", moneda: "Gs", pagaPor: "Cliente", docs: {}, notas: "" };

function Escribania({ db, setDb, tid, cfg }) {
  const [edit, setEdit] = useState(null); // trámite que se está editando (o nuevo)
  const [ver, setVer] = useState("activos");
  const [q, setQ] = useState("");
  const lista0 = db.escribania || [];
  const nomV = (id) => { const v = db.vehiculos.find((x) => x.id === id); return v ? `${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}${v.chapa ? " · " + v.chapa : ""}`.trim() : "—"; };
  const nomC = (id) => (db.clientes.find((c) => c.id === id) || {}).nombre || "—";
  const activos = lista0.filter((t) => t.estado !== "Entregado");
  const atrasados = activos.filter((t) => t.estimada && t.estimada < today());
  const listos = lista0.filter((t) => t.estado === "Listo para retirar");
  const mes = today().slice(0, 7);
  const costoMes = lista0.filter((t) => (t.ingreso || t.creado || "").slice(0, 7) === mes && t.pagaPor === "Playa").reduce((a, t) => a + toGs(+t.costo || 0, t.moneda, cfg), 0);
  const filtro = (t) => ver === "todos" ? true : ver === "listos" ? t.estado === "Listo para retirar" : ver === "atrasados" ? (t.estado !== "Entregado" && t.estimada && t.estimada < today()) : t.estado !== "Entregado";
  const texto = q.trim().toLowerCase();
  const lista = lista0.filter(filtro).filter((t) => !texto || [t.tramite, nomV(t.vehiculoId), nomC(t.clienteId), t.escribania, t.escribano, t.nroEscritura].join(" ").toLowerCase().includes(texto))
    .sort((a, b) => (a.estimada || "9999").localeCompare(b.estimada || "9999"));

  const guardar = () => {
    const t = edit;
    if (!t.vehiculoId && !t.clienteId) return alert("Elegí al menos el vehículo o el cliente del trámite");
    const reg = { ...t, costo: t.costo === "" ? "" : +t.costo };
    if (t.id) {
      setDb((s) => ({ ...s, escribania: (s.escribania || []).map((x) => x.id === t.id ? reg : x) }));
      auditar(setDb, "Editó trámite de escribanía", `${t.tramite} — ${nomV(t.vehiculoId)} · ${t.estado}`);
    } else {
      setDb((s) => ({ ...s, escribania: [{ ...reg, id: uid(), tenantId: tid, creado: today(), ingreso: t.ingreso || today() }, ...(s.escribania || [])] }));
      auditar(setDb, "Nuevo trámite de escribanía", `${t.tramite} — ${nomV(t.vehiculoId)}`);
    }
    setEdit(null);
  };
  const avanzar = (t) => {
    const i = ESTADOS_ESC.indexOf(t.estado); if (i < 0 || i >= ESTADOS_ESC.length - 1) return;
    const nuevo = ESTADOS_ESC[i + 1];
    setDb((s) => ({ ...s, escribania: (s.escribania || []).map((x) => x.id === t.id ? { ...x, estado: nuevo, ...(nuevo === "Entregado" ? { entregado: today() } : {}), ...(nuevo === "Listo para retirar" ? { listo: today() } : {}) } : x) }));
    auditar(setDb, "Trámite de escribanía", `${t.tramite} — ${nomV(t.vehiculoId)} → ${nuevo}`);
  };
  const borrar = (t) => {
    if (!confirm("¿Eliminar este trámite de escribanía?")) return;
    setDb((s) => ({ ...s, escribania: (s.escribania || []).filter((x) => x.id !== t.id) }));
    auditar(setDb, "Eliminó trámite de escribanía", `${t.tramite} — ${nomV(t.vehiculoId)}`);
  };
  const avisarCliente = (t) => {
    const c = db.clientes.find((x) => x.id === t.clienteId) || {};
    const tel = String(c.tel || c.telefono || "").replace(/[^0-9]/g, "").replace(/^0/, "");
    const txt = encodeURIComponent(`Hola ${c.nombre || ""}, le avisamos desde ${(cfg.empresa || {}).nombre || "la playa"} que el trámite de ${t.tramite.toLowerCase()} de su ${nomV(t.vehiculoId)} está listo para retirar.`);
    window.open(tel ? `https://wa.me/595${tel}?text=${txt}` : `https://wa.me/?text=${txt}`, "_blank");
  };
  const set = (k, v) => setEdit((s) => ({ ...s, [k]: v }));
  const docsListos = (t) => DOCS_ESC.filter((d) => t.docs && t.docs[d]).length;

  return (
    <div>
      <Titulo icon="escribania" sub="Transferencias, cédulas y demás trámites de cada auto">Escribanía</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 12, marginBottom: 16 }}>
        <Kpi t="Trámites en curso" v={activos.length} onClick={() => setVer("activos")} />
        <Kpi t="Atrasados" v={atrasados.length} c={atrasados.length ? C.bad : C.ok} onClick={() => setVer("atrasados")} />
        <Kpi t="Listos para retirar" v={listos.length} c={C.ok} onClick={() => setVer("listos")} />
        <Kpi t="Gastos de la playa este mes" v={money(costoMes, "Gs")} />
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
        {[["activos", "En curso"], ["atrasados", "Atrasados"], ["listos", "Listos"], ["todos", "Todos"]].map(([k, l]) => <Btn key={k} small kind={ver === k ? "acc" : "ghost"} onClick={() => setVer(k)}>{l}</Btn>)}
        <input style={{ ...inp, width: 240, marginLeft: "auto" }} placeholder="Buscar auto, cliente, escribanía…" value={q} onChange={(e) => setQ(e.target.value)} />
        <Btn kind="acc" onClick={() => setEdit({ ...ESC0, ingreso: today() })}>+ Nuevo trámite</Btn>
      </div>
      {lista.length === 0 && <Empty t={lista0.length ? "No hay trámites con este filtro." : "Todavía no cargaste trámites. Tocá “Nuevo trámite” para registrar una transferencia u otro trámite de escribanía."} />}
      <div style={{ display: "grid", gap: 10 }}>
        {lista.map((t) => { const atr = t.estado !== "Entregado" && t.estimada && t.estimada < today(); const col = COLOR_ESC[t.estado] || C.dim; const i = ESTADOS_ESC.indexOf(t.estado); return (
          <div key={t.id} style={{ ...box, padding: 14, borderLeft: `3px solid ${col}` }}>
            <div style={{ display: "flex", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ fontWeight: 700, fontSize: 15 }}>{t.tramite} · {nomV(t.vehiculoId)}</div>
                <div style={{ fontSize: 12.5, color: C.dim, marginTop: 3 }}>
                  Cliente: {nomC(t.clienteId)}{t.escribania || t.escribano ? ` · ${[t.escribania, t.escribano].filter(Boolean).join(" — ")}` : ""}{t.nroEscritura ? ` · Escritura N° ${t.nroEscritura}` : ""}
                </div>
                <div style={{ fontSize: 12.5, color: C.dim, marginTop: 2 }}>
                  Ingresó {t.ingreso || t.creado || "—"}{t.estimada ? <> · estimado <span style={{ color: atr ? C.bad : C.dim, fontWeight: atr ? 700 : 400 }}>{t.estimada}{atr ? " (atrasado)" : ""}</span></> : ""}{t.costo !== "" && t.costo != null ? ` · ${money(+t.costo, t.moneda)} (paga ${(t.pagaPor || "Cliente").toLowerCase()})` : ""} · documentos {docsListos(t)}/{DOCS_ESC.length}
                </div>
                {/* progreso del trámite */}
                <div style={{ display: "flex", gap: 4, marginTop: 10 }}>{ESTADOS_ESC.map((e, k) => <div key={e} title={e} style={{ flex: 1, height: 5, borderRadius: 3, background: k <= i ? col : C.border }} />)}</div>
                <div style={{ fontSize: 12, color: col, fontWeight: 600, marginTop: 5 }}>{t.estado}</div>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {i < ESTADOS_ESC.length - 1 && <Btn small kind="acc" onClick={() => avanzar(t)}>Pasar a: {ESTADOS_ESC[i + 1]}</Btn>}
                {t.estado === "Listo para retirar" && t.clienteId && <Btn small onClick={() => avisarCliente(t)}>Avisar por WhatsApp</Btn>}
                <Btn small kind="ghost" onClick={() => setEdit({ ...ESC0, ...t, costo: t.costo ?? "" })}>Editar</Btn>
                <Btn small kind="ghost" onClick={() => borrar(t)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn>
              </div>
            </div>
          </div>
        ); })}
      </div>

      {edit && (
        <Modal onClose={() => setEdit(null)} w={780}>
          <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 4 }}>{edit.id ? "Editar trámite" : "Nuevo trámite de escribanía"}</div>
          <SubT>Trámite</SubT>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
            <Field label="Tipo de trámite"><select style={inp} value={edit.tramite} onChange={(e) => set("tramite", e.target.value)}>{TRAMITES_ESC.map((x) => <option key={x}>{x}</option>)}</select></Field>
            <Field label="Vehículo"><select style={inp} value={edit.vehiculoId} onChange={(e) => { const v = db.vehiculos.find((x) => x.id === e.target.value); set("vehiculoId", e.target.value); if (v && v.clienteId && !edit.clienteId) set("clienteId", v.clienteId); }}><option value="">— Elegir —</option>{db.vehiculos.map((v) => <option key={v.id} value={v.id}>{`${v.marca || ""} ${v.modelo || ""} ${v.anio || ""}${v.chapa ? " · " + v.chapa : ""}`}</option>)}</select></Field>
            <Field label="Cliente"><select style={inp} value={edit.clienteId} onChange={(e) => set("clienteId", e.target.value)}><option value="">— Elegir —</option>{db.clientes.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}</select></Field>
            <Field label="Estado"><select style={inp} value={edit.estado} onChange={(e) => set("estado", e.target.value)}>{ESTADOS_ESC.map((x) => <option key={x}>{x}</option>)}</select></Field>
            <Field label="Fecha de ingreso"><input type="date" style={inp} value={edit.ingreso || ""} onChange={(e) => set("ingreso", e.target.value)} /></Field>
            <Field label="Fecha estimada de entrega"><input type="date" style={inp} value={edit.estimada || ""} onChange={(e) => set("estimada", e.target.value)} /></Field>
          </div>
          <SubT>Escribanía</SubT>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 10 }}>
            <Field label="Escribanía"><input style={inp} value={edit.escribania} onChange={(e) => set("escribania", e.target.value)} placeholder="Nombre de la escribanía" /></Field>
            <Field label="Escribano/a"><input style={inp} value={edit.escribano} onChange={(e) => set("escribano", e.target.value)} /></Field>
            <Field label="Teléfono"><input style={inp} value={edit.telefono} onChange={(e) => set("telefono", e.target.value)} /></Field>
            <Field label="N° de escritura"><input style={inp} value={edit.nroEscritura} onChange={(e) => set("nroEscritura", e.target.value)} /></Field>
          </div>
          <SubT>Costo</SubT>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 120px 1fr", gap: 10 }}>
            <Field label="Honorarios y gastos"><input type="number" style={inp} value={edit.costo} onChange={(e) => set("costo", e.target.value)} /></Field>
            <Field label="Moneda"><select style={inp} value={edit.moneda} onChange={(e) => set("moneda", e.target.value)}><option>Gs</option><option>USD</option></select></Field>
            <Field label="Lo paga"><select style={inp} value={edit.pagaPor} onChange={(e) => set("pagaPor", e.target.value)}><option>Cliente</option><option>Playa</option></select></Field>
          </div>
          <SubT>Documentos entregados</SubT>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {DOCS_ESC.map((d) => <label key={d} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, ...box, padding: "6px 10px", cursor: "pointer" }}><input type="checkbox" checked={!!(edit.docs || {})[d]} onChange={() => set("docs", { ...(edit.docs || {}), [d]: !(edit.docs || {})[d] })} />{d}</label>)}
          </div>
          <SubT>Notas</SubT>
          <textarea style={{ ...inp, minHeight: 70, resize: "vertical" }} value={edit.notas} onChange={(e) => set("notas", e.target.value)} placeholder="Observaciones, qué falta, con quién se habló…" />
          <div style={{ display: "flex", gap: 8, marginTop: 16, justifyContent: "flex-end" }}>
            <Btn kind="ghost" onClick={() => setEdit(null)}>Cancelar</Btn>
            <Btn kind="acc" onClick={guardar}>{edit.id ? "Guardar cambios" : "Crear trámite"}</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ============================================================ CATÁLOGO WEB PÚBLICO
function catalogoWeb(vehiculos, cfg, download) {
  const emp = cfg.empresa || {};
  const disp = vehiculos.filter((v) => v.estado === "Disponible");
  const tel = (emp.tel || "").replace(/[^0-9]/g, "");
  const waBase = (v) => { const txt = encodeURIComponent(`Hola, me interesa el ${v.marca || ""} ${v.modelo || ""} ${v.anio || ""} (${money(v.precioVenta, "Gs")}). ¿Sigue disponible?`); return tel ? `https://wa.me/595${tel.replace(/^0/, "")}?text=${txt}` : `https://wa.me/?text=${txt}`; };
  const cards = disp.map((v) => {
    const foto = (v.fotosExt || v.fotosInt || [])[0];
    const specs = [v.km ? nf.format(v.km) + " km" : "", v.combustible, v.condicion, v.chapa ? "Chapa " + v.chapa : ""].filter(Boolean).join(" · ");
    return `<div class="card">
      <div class="ph" style="${foto ? `background-image:url('${foto}')` : ""}">${foto ? "" : "Sin foto"}</div>
      <div class="info">
        <div class="ttl">${v.marca || ""} ${v.modelo || ""}</div>
        <div class="meta">${v.anio || ""}${v.color ? " · " + v.color : ""}</div>
        <div class="price">${money(v.precioVenta, "Gs")}</div>
        <div class="specs">${specs || "&nbsp;"}</div>
        <a class="wa" href="${waBase(v)}" target="_blank" rel="noopener">Consultar por WhatsApp</a>
      </div>
    </div>`;
  }).join("");
  const html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${emp.nombre || "Catálogo"} — Autos disponibles</title>
  <style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:'Segoe UI',Arial,sans-serif;background:#0a1424;color:#eaf0fb}
  .top{background:linear-gradient(135deg,#14345f,#0a1424);padding:22px 20px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;border-bottom:1px solid #22334f}
  .brand{font-weight:800;font-size:22px}.brand small{display:block;font-weight:400;font-size:12px;color:#8ea3c6}
  .contact{font-size:13px;color:#8ea3c6;text-align:right}.contact b{color:#eaf0fb}
  .logo{height:52px}
  .bar{padding:14px 20px;color:#8ea3c6;font-size:14px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;padding:0 20px 40px}
  .card{background:#101d33;border:1px solid #22334f;border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
  .ph{height:180px;background:#16243d center/cover no-repeat;display:flex;align-items:center;justify-content:center;color:#5b6b86;font-size:13px}
  .info{padding:14px}.ttl{font-weight:700;font-size:17px}.meta{color:#8ea3c6;font-size:13px;margin:2px 0 8px}
  .price{color:#2b7bff;font-weight:800;font-size:22px}.specs{color:#8ea3c6;font-size:12px;margin:6px 0 12px;min-height:16px}
  .wa{display:block;text-align:center;background:#25D366;color:#fff;text-decoration:none;padding:9px;border-radius:8px;font-weight:700;font-size:14px}
  .empty{padding:60px 20px;text-align:center;color:#8ea3c6}
  .foot{padding:20px;text-align:center;color:#5b6b86;font-size:12px;border-top:1px solid #22334f}
  .foot b{color:#2b7bff}
  @media print{.wa{border:1px solid #25D366}}</style></head>
  <body>
  <div class="top"><div class="brand">${emp.nombre || "MI PLAYA DE AUTOS"}<small>${emp.ciudad || ""}</small></div>${emp.logo ? `<img class="logo" src="${emp.logo}"/>` : ""}<div class="contact"><b>📞 ${emp.tel || ""}</b><br>📍 ${emp.dir || ""}</div></div>
  <div class="bar">${disp.length} vehículo(s) disponible(s) · Precios en guaraníes</div>
  ${disp.length ? `<div class="grid">${cards}</div>` : `<div class="empty">No hay vehículos disponibles en este momento.</div>`}
  <div class="foot">Catálogo generado con <b>MotorGestión</b> · Tu playa de autos, bajo control</div>
  </body></html>`;
  if (download) return descargar(`catalogo-${(emp.nombre || "playa").replace(/\s/g, "-").toLowerCase()}-${today()}.html`, html, "text/html");
  const w = window.open("", "_blank");
  if (!w) return alert("Permití las ventanas emergentes para ver el catálogo. También podés descargarlo desde Ajustes.");
  w.document.write(html); w.document.close();
}

// ============================================================ ACTIVIDAD (auditoría)
function Actividad({ db, setDb }) {
  const [q, setQ] = useState("");
  const acts = (db.actividad || []).filter((a) => (`${a.usuario} ${a.accion} ${a.detalle}`).toLowerCase().includes(q.toLowerCase()));
  const fmt = (ts) => { try { return new Date(ts).toLocaleString("es-PY"); } catch { return ts; } };
  const limpiar = () => { if (confirm("¿Borrar todo el registro de actividad? No se puede deshacer.")) setDb((s) => ({ ...s, actividad: (s.actividad || []).filter((a) => a.tenantId !== (AUDIT.tid)) })); };
  return (
    <div>
      <Titulo icon="log" sub="Quién hizo qué y cuándo">Actividad</Titulo>
      <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
        <b style={{ marginRight: "auto" }}>Registro de actividad ({(db.actividad || []).length})</b>
        <input style={{ ...inp, width: 220 }} placeholder="Buscar usuario, acción…" value={q} onChange={(e) => setQ(e.target.value)} />
        <Btn kind="ghost" onClick={() => exportCSV("actividad", (db.actividad || []).map((a) => ({ fecha: fmt(a.ts), usuario: a.usuario, accion: a.accion, detalle: a.detalle })))}>Exportar CSV</Btn>
        <Btn kind="ghost" onClick={limpiar} style={{ color: C.bad, borderColor: C.bad }}>Limpiar</Btn>
      </div>
      {acts.length === 0 ? <Empty t="Sin actividad registrada." /> : (
        <div style={{ ...box, overflow: "hidden" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead><tr style={{ background: C.panel2, color: C.dim, textAlign: "left" }}><th style={th}>Fecha y hora</th><th style={th}>Usuario</th><th style={th}>Acción</th><th style={th}>Detalle</th></tr></thead>
            <tbody>{acts.slice(0, 300).map((a) => (
              <tr key={a.id} style={{ borderTop: `1px solid ${C.border}` }}><td style={{ ...td, color: C.dim, whiteSpace: "nowrap" }}>{fmt(a.ts)}</td><td style={td}>{a.usuario}</td><td style={{ ...td, fontWeight: 600 }}>{a.accion}</td><td style={{ ...td, color: C.dim }}>{a.detalle}</td></tr>
            ))}</tbody>
          </table>
          {acts.length > 300 && <div style={{ padding: 10, textAlign: "center", color: C.dim, fontSize: 12 }}>Mostrando los 300 más recientes de {acts.length}.</div>}
        </div>
      )}
    </div>
  );
}

// ============================================================ FIRMA DIGITAL (canvas)
function FirmaPad({ valor, titulo, onSave, onClose }) {
  const ref = useRef(); const drawing = useRef(false);
  useEffect(() => {
    const cv = ref.current; const ctx = cv.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.strokeStyle = "#111"; ctx.lineWidth = 2.5; ctx.lineCap = "round"; ctx.lineJoin = "round";
    if (valor) { const img = new Image(); img.onload = () => ctx.drawImage(img, 0, 0, cv.width, cv.height); img.src = valor; }
  }, []);
  const pos = (e) => { const cv = ref.current; const r = cv.getBoundingClientRect(); const t = e.touches ? e.touches[0] : e; return { x: (t.clientX - r.left) * (cv.width / r.width), y: (t.clientY - r.top) * (cv.height / r.height) }; };
  const start = (e) => { drawing.current = true; const ctx = ref.current.getContext("2d"); const p = pos(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); };
  const move = (e) => { if (!drawing.current) return; e.preventDefault(); const ctx = ref.current.getContext("2d"); const p = pos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); };
  const end = () => { drawing.current = false; };
  const limpiar = () => { const cv = ref.current; const ctx = cv.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cv.width, cv.height); };
  return (
    <Modal onClose={onClose} w={440}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}><b>{titulo || "Firma"}</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 8 }}>Dibujá la firma con el mouse o el dedo.</div>
      <canvas ref={ref} width={400} height={180} style={{ width: "100%", background: "#fff", borderRadius: 8, border: `1px solid ${C.border}`, touchAction: "none", cursor: "crosshair" }} onMouseDown={start} onMouseMove={move} onMouseUp={end} onMouseLeave={end} onTouchStart={start} onTouchMove={move} onTouchEnd={end} />
      <div style={{ display: "flex", gap: 8, justifyContent: "space-between", marginTop: 12 }}>
        <Btn kind="ghost" onClick={limpiar}>Limpiar</Btn>
        <div style={{ display: "flex", gap: 8 }}>{valor && <Btn kind="ghost" onClick={() => onSave("")}>Quitar</Btn>}<Btn kind="ghost" onClick={onClose}>Cancelar</Btn><Btn kind="acc" onClick={() => onSave(ref.current.toDataURL("image/png"))}>Guardar firma</Btn></div>
      </div>
    </Modal>
  );
}

// ============================================================ CUENTAS POR PAGAR
function CuentasPorPagar({ db, cfg, setDb, tid }) {
  const [f, setF] = useState({ proveedor: "", concepto: "", monto: "", moneda: "Gs", fecha: today(), vence: "" });
  const [ver, setVer] = useState("pendientes");
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const lista = (db.cxp || []).filter((c) => ver === "todas" ? true : c.estado !== "pagada").sort((a, b) => (a.vence || "9999").localeCompare(b.vence || "9999"));
  const pend = (db.cxp || []).filter((c) => c.estado !== "pagada");
  const totalPend = pend.reduce((a, c) => a + toGs(c.monto, c.moneda, cfg), 0);
  const vencidas = pend.filter((c) => c.vence && c.vence < today());
  const totalVenc = vencidas.reduce((a, c) => a + toGs(c.monto, c.moneda, cfg), 0);
  const add = () => { if (!f.proveedor || !f.monto) return alert("Completá proveedor y monto"); setDb((s) => ({ ...s, cxp: [{ id: uid(), tenantId: tid, proveedor: f.proveedor, concepto: f.concepto, monto: +f.monto, moneda: f.moneda, fecha: f.fecha, vence: f.vence, estado: "pendiente" }, ...(s.cxp || [])] })); auditar(setDb, "Registró cuenta por pagar", `${f.proveedor} · ${money(+f.monto, f.moneda)}`); setF({ proveedor: "", concepto: "", monto: "", moneda: "Gs", fecha: today(), vence: "" }); };
  const pagar = (c) => { if (!confirm(`Marcar como pagada y registrar egreso en Caja: ${c.proveedor} · ${money(c.monto, c.moneda)}?`)) return; const gs = Math.round(toGs(c.monto, c.moneda, cfg)); setDb((s) => ({ ...s, cxp: s.cxp.map((x) => x.id === c.id ? { ...x, estado: "pagada", fechaPago: today() } : x), caja: [{ id: uid(), tenantId: tid, fecha: today(), tipo: "egreso", concepto: `Pago a ${c.proveedor}${c.concepto ? " — " + c.concepto : ""}`, monto: gs, moneda: "Gs", ref: `cxp:${c.id}`, auto: true }, ...(s.caja || [])] })); auditar(setDb, "Pagó cuenta", `${c.proveedor} · ${money(c.monto, c.moneda)}`); };
  const del = (c) => { if (confirm("¿Eliminar esta cuenta?")) setDb((s) => ({ ...s, cxp: s.cxp.filter((x) => x.id !== c.id), caja: (s.caja || []).filter((m) => m.ref !== `cxp:${c.id}`) })); };
  return (
    <div>
      <Titulo icon="cxp" sub="Deudas con proveedores, despacho y taller">Cuentas por pagar</Titulo>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginBottom: 14 }}>
        <Kpi t="Total por pagar (Gs eq.)" v={money(totalPend, "Gs")} c={totalPend ? C.warn : C.ok} />
        <Kpi t="Vencidas" v={vencidas.length} c={vencidas.length ? C.bad : C.ok} />
        <Kpi t="Monto vencido (Gs eq.)" v={money(totalVenc, "Gs")} c={totalVenc ? C.bad : C.ok} />
      </div>
      <b>Nueva cuenta por pagar</b>
      <div style={{ ...box, padding: 16, marginTop: 10 }}>
        <div style={{ display: "grid", gridTemplateColumns: "1.3fr 1.3fr 1fr auto 1fr auto", gap: 10, alignItems: "end" }}>
          <Field label="Proveedor"><input style={inp} value={f.proveedor} onChange={(e) => set("proveedor", e.target.value)} placeholder="Despacho, taller, proveedor…" /></Field>
          <Field label="Concepto"><input style={inp} value={f.concepto} onChange={(e) => set("concepto", e.target.value)} /></Field>
          <Field label="Monto"><input type="number" style={inp} value={f.monto} onChange={(e) => set("monto", e.target.value)} /></Field>
          <Field label="Moneda"><select style={inp} value={f.moneda} onChange={(e) => set("moneda", e.target.value)}><option>Gs</option><option>USD</option></select></Field>
          <Field label="Vence"><input type="date" style={inp} value={f.vence} onChange={(e) => set("vence", e.target.value)} /></Field>
          <Btn kind="acc" onClick={add}>Agregar</Btn>
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, margin: "16px 0 10px" }}>{[["pendientes", "Pendientes"], ["todas", "Todas"]].map(([k, l]) => <Btn key={k} kind={ver === k ? "acc" : "ghost"} onClick={() => setVer(k)}>{l}</Btn>)}</div>
      {lista.length === 0 && <Empty t="Sin cuentas por pagar." />}
      <div style={{ ...box, overflow: "hidden" }}>
        {lista.length > 0 && <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead><tr style={{ background: C.panel2, color: C.dim, textAlign: "left" }}><th style={th}>Proveedor</th><th style={th}>Concepto</th><th style={{ ...th, textAlign: "right" }}>Monto</th><th style={th}>Vence</th><th style={th}>Estado</th><th style={th}>Acciones</th></tr></thead>
          <tbody>{lista.map((c) => { const venc = c.estado !== "pagada" && c.vence && c.vence < today(); return (
            <tr key={c.id} style={{ borderTop: `1px solid ${C.border}`, opacity: c.estado === "pagada" ? 0.6 : 1, background: venc ? "rgba(255,92,98,.06)" : "transparent" }}>
              <td style={{ ...td, fontWeight: 600 }}>{c.proveedor}</td><td style={td}>{c.concepto || "—"}</td><td style={{ ...td, textAlign: "right", fontWeight: 700 }}>{money(c.monto, c.moneda)}</td>
              <td style={{ ...td, color: venc ? C.bad : C.dim }}>{c.vence || "—"}{venc ? " ⚠" : ""}</td>
              <td style={{ ...td, color: c.estado === "pagada" ? C.ok : venc ? C.bad : C.warn }}>{c.estado === "pagada" ? "Pagada " + (c.fechaPago || "") : venc ? "Vencida" : "Pendiente"}</td>
              <td style={td}><div style={{ display: "flex", gap: 6 }}>{c.estado !== "pagada" && <Btn small kind="ok" onClick={() => pagar(c)}>Pagar</Btn>}<Btn small kind="ghost" onClick={() => del(c)} style={{ color: C.bad, borderColor: C.bad }}>✕</Btn></div></td>
            </tr>
          ); })}</tbody>
        </table>}
      </div>
    </div>
  );
}

// ============================================================ PAGARÉ (número en letras)
function enLetras(num) {
  num = Math.round(Math.abs(num));
  if (num === 0) return "cero";
  const u = ["", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece", "catorce", "quince", "dieciséis", "diecisiete", "dieciocho", "diecinueve", "veinte", "veintiuno", "veintidós", "veintitrés", "veinticuatro", "veinticinco", "veintiséis", "veintisiete", "veintiocho", "veintinueve"];
  const d = ["", "", "", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
  const c = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos", "seiscientos", "setecientos", "ochocientos", "novecientos"];
  const seccion = (n) => { if (n === 100) return "cien"; let t = ""; const cen = Math.floor(n / 100), res = n % 100; if (cen) t += c[cen] + (res ? " " : ""); if (res < 30) t += u[res]; else { const dec = Math.floor(res / 10), un = res % 10; t += d[dec] + (un ? " y " + u[un] : ""); } return t.trim(); };
  const miles = (n) => { const mil = Math.floor(n / 1000), res = n % 1000; let t = ""; if (mil) { t += (mil === 1 ? "mil" : seccion(mil) + " mil"); if (res) t += " "; } if (res) t += seccion(res); return t.trim(); };
  const millones = Math.floor(num / 1e6), resto = num % 1e6; let t = "";
  if (millones) { t += (millones === 1 ? "un millón" : miles(millones) + " millones"); if (resto) t += " "; }
  if (resto) t += miles(resto);
  return t.trim();
}
function pagarePDF(cli, venta, veh, cfg) {
  const emp = cfg.empresa || {}; const m = venta.moneda;
  const unidad = m === "USD" ? "dólares americanos" : "guaraníes";
  const simb = (x) => m === "USD" ? "US$ " + new Intl.NumberFormat("en-US").format(Math.round(x)) : "Gs. " + nf.format(Math.round(x));
  const cuotas = venta.plan.filter((c) => !c.pagado).length ? venta.plan.filter((c) => !c.pagado) : venta.plan;
  const gar = venta.garante;
  const pagares = cuotas.map((c) => `<div class="pg">
    <div class="hd"><div class="ttl">PAGARÉ</div><div class="num">N° ${venta.id.toUpperCase()}-${c.n}</div></div>
    <div class="monto">${simb(c.monto)}</div>
    <div class="lugarfecha">${emp.ciudad || "Ciudad del Este"}, ______ de ____________ de 20____</div>
    <p>Por el presente <b>PAGARÉ</b> a la vista / con vencimiento el día <b>${c.venc}</b>, me(nos) obligo(amos) a pagar incondicional y solidariamente a la orden de <b>${emp.nombre || "________________"}</b>, la cantidad de <b>${simb(c.monto)}</b> (<i>${enLetras(c.monto)} ${unidad}</i>), correspondiente a${c.refuerzo ? "l" : " la"} ${etiquetaCuota(c, venta.plan).toLowerCase().replace("/", " de ")} por la compra del vehículo ${veh.marca || ""} ${veh.modelo || ""} ${veh.anio || ""} (chasis ${veh.vin || "—"}).</p>
    <p>El presente documento devengará, en caso de mora, un interés del ${cfg.tasaMora}% mensual. Sin protesto.</p>
    <div class="firmas"><div class="fb"><div class="fi">${cli.firma ? `<img src="${cli.firma}"/>` : ""}</div><div class="fl">Deudor: ${cli.nombre}<br>C.I. ${cli.ci || "—"}</div></div>${gar ? `<div class="fb"><div class="fi"></div><div class="fl">Garante: ${gar.nombre}<br>C.I. ${gar.ci || "—"}</div></div>` : ""}</div>
  </div>`).join("");
  printHTML(`<html><head><meta charset="utf-8"><title>Pagarés</title>
  <style>@page{margin:1.5cm}body{font-family:'Times New Roman',Georgia,serif;color:#000;font-size:14px;max-width:720px;margin:0 auto;padding:0}
  .pg{border:2px solid #111;border-radius:6px;padding:20px 24px;margin-bottom:22px;page-break-inside:avoid;position:relative}
  .hd{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #999;padding-bottom:6px}
  .ttl{font-weight:800;font-size:18px;letter-spacing:2px}.num{font-size:12px;color:#444}
  .monto{font-size:22px;font-weight:800;color:#1a4d8f;margin:12px 0}
  .lugarfecha{text-align:right;margin-bottom:10px}p{line-height:1.6;margin:8px 0;text-align:justify}
  .firmas{display:flex;justify-content:space-between;gap:20px;margin-top:44px}.fb{width:46%;text-align:center}.fi{height:40px;display:flex;align-items:flex-end;justify-content:center}.fi img{max-height:40px;max-width:100%}.fl{border-top:1px solid #000;padding-top:5px;font-size:12px}</style></head>
  <body>${wmHTML(cfg)}${pagares}</body></html>`);
}

// ============================================================ PAPELERA
function Papelera({ db, setDb, setVeh }) {
  const items = (db.papelera || []);
  const tipoLbl = (t) => ({ vehiculo: "Vehículo", cliente: "Cliente", venta: "Venta" }[t] || t);
  const restaurar = (p) => {
    setDb((s) => {
      const next = { ...s, papelera: (s.papelera || []).filter((x) => x.id !== p.id) };
      if (p.tipo === "vehiculo") next.vehiculos = [p.data, ...s.vehiculos];
      if (p.tipo === "cliente") next.clientes = [p.data, ...s.clientes];
      if (p.tipo === "venta") next.ventas = [p.data, ...s.ventas];
      return next;
    });
    if (p.tipo === "venta") setVeh(p.data.vehiculoId, { estado: "Vendido", clienteId: p.data.clienteId });
  };
  const eliminar = (p) => { if (confirm("¿Eliminar definitivamente? No se podrá recuperar.")) setDb((s) => ({ ...s, papelera: (s.papelera || []).filter((x) => x.id !== p.id) })); };
  const vaciar = () => { if (confirm("¿Vaciar la papelera por completo? No se podrá recuperar nada.")) setDb((s) => ({ ...s, papelera: (s.papelera || []).filter((x) => x.tenantId !== AUDIT.tid) })); };
  return (
    <div>
      <Titulo icon="papelera" sub="Elementos eliminados (recuperables)">Papelera</Titulo>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <b style={{ marginRight: "auto" }}>Papelera ({items.length})</b>
        {items.length > 0 && <Btn kind="ghost" onClick={vaciar} style={{ color: C.bad, borderColor: C.bad }}>Vaciar papelera</Btn>}
      </div>
      <div style={{ fontSize: 12, color: C.dim, marginBottom: 12 }}>Los vehículos, clientes y ventas eliminados quedan acá. Podés restaurarlos o borrarlos definitivamente. (Restaurar una venta no repone sus cobros en Caja.)</div>
      {items.length === 0 && <Empty t="La papelera está vacía." />}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {items.map((p) => (
          <div key={p.id} style={{ ...box, padding: 12, display: "flex", alignItems: "center", gap: 12 }}>
            <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: C.panel2, color: C.dim }}>{tipoLbl(p.tipo)}</span>
            <div style={{ flex: 1 }}><div style={{ fontWeight: 600 }}>{p.nombre || "—"}</div><div style={{ fontSize: 12, color: C.dim }}>Eliminado el {p.fecha}</div></div>
            <Btn small kind="ok" onClick={() => restaurar(p)}>Restaurar</Btn>
            <Btn small kind="ghost" onClick={() => eliminar(p)} style={{ color: C.bad, borderColor: C.bad }}>Eliminar definitivo</Btn>
          </div>
        ))}
      </div>
    </div>
  );
}

// ============================================================ USO POR EMPRESA + LÍMITE
function UsoModal({ susc, db, onClose, onSetLimite }) {
  const [lim, setLim] = useState(susc.limiteAutos || "");
  const autos = db.vehiculos.filter((v) => v.tenantId === susc.id);
  const enStock = autos.filter((v) => v.estado !== "Vendido").length;
  const ventas = db.ventas.filter((v) => v.tenantId === susc.id).length;
  const clientes = db.clientes.filter((c) => c.tenantId === susc.id).length;
  const usuarios = db.usuarios.filter((u) => u.tenantId === susc.id).length;
  const limN = +lim || 0;
  const pct = limN ? Math.min(100, (enStock / limN) * 100) : 0;
  const barColor = pct >= 100 ? C.bad : pct >= 80 ? C.warn : C.ok;
  return (
    <Modal onClose={onClose} w={460}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}><b>Uso — {susc.nombre}</b><Btn small kind="ghost" onClick={onClose}>✕</Btn></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: 10 }}>
        <Kpi t="Autos totales" v={autos.length} /><Kpi t="Autos en stock" v={enStock} /><Kpi t="Ventas" v={ventas} /><Kpi t="Clientes" v={clientes} /><Kpi t="Usuarios" v={usuarios} /><Kpi t="Plan" v={susc.plan} />
      </div>
      <SubT>Límite de autos del plan</SubT>
      <div style={{ display: "flex", gap: 10, alignItems: "end" }}>
        <Field label="Máximo de autos en stock (0 = ilimitado)"><input type="number" style={inp} value={lim} onChange={(e) => setLim(e.target.value)} placeholder="0" /></Field>
        <Btn kind="dev" onClick={() => onSetLimite(limN || null)}>Guardar límite</Btn>
      </div>
      {limN > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: C.dim, marginBottom: 4 }}><span>{enStock} de {limN} autos</span><span>{pct.toFixed(0)}%</span></div>
          <div style={{ height: 10, background: C.panel2, borderRadius: 6, overflow: "hidden" }}><div style={{ width: pct + "%", height: "100%", background: barColor }} /></div>
          {enStock >= limN && <div style={{ color: C.bad, fontSize: 12, marginTop: 6 }}>⚠ La empresa alcanzó su límite: no podrá cargar más autos hasta ampliar el plan.</div>}
        </div>
      )}
      <div style={{ fontSize: 12, color: C.dim, marginTop: 10 }}>El límite cuenta los autos NO vendidos (en stock). Al alcanzarlo, el sistema de la empresa bloquea la carga de nuevos vehículos.</div>
    </Modal>
  );
}
