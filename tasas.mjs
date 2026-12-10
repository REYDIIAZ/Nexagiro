// Nexagiro · actualizador automático de tasas (se ejecuta en GitHub Actions cada ~10 min).
// Fuente principal: Yadio (api.yadio.io). Respaldo por moneda: CriptoYa.
// Lee tu % de ganancia de Firestore (private/ajustes, solo visible para ti) y publica las tasas finales.
const API_KEY = "AIzaSyAIanYIuTVtrjMT0w9G6wGAloGlFOcn2vE"; // clave pública del proyecto (no es un secreto)
const PROJECT = "nexagiro";
const DB = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const FIAT = { VE: "VES", CO: "COP", PE: "PEN", BR: "BRL", US: "USD", EC: "USD", ES: "EUR", AR: "ARS", CL: "CLP", MX: "MXN" };
const MAXJUMP = 0.25; // si una tasa cambia más de 25% de golpe, se conserva la anterior y se avisa
const { BOT_EMAIL, BOT_PASSWORD } = process.env;
if (!BOT_EMAIL || !BOT_PASSWORD) { console.error("Faltan los secretos BOT_EMAIL y BOT_PASSWORD en GitHub."); process.exit(1); }

const enc = v => typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : typeof v === "boolean" ? { booleanValue: v } : typeof v === "string" ? { stringValue: v }
  : v && typeof v === "object" ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } } : { nullValue: null };
const dec = f => { if (!f) return null; if ("doubleValue" in f) return f.doubleValue; if ("integerValue" in f) return Number(f.integerValue);
  if ("stringValue" in f) return f.stringValue; if ("booleanValue" in f) return f.booleanValue;
  if ("mapValue" in f) { const o = {}; for (const [k, v] of Object.entries(f.mapValue.fields || {})) o[k] = dec(v); return o } return null };

async function login() {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: BOT_EMAIL, password: BOT_PASSWORD, returnSecureToken: true }) });
  const j = await r.json();
  if (!r.ok) throw new Error("No se pudo iniciar sesión el bot: " + (j.error && j.error.message));
  return j.idToken;
}
async function getDoc(path, tok) {
  const r = await fetch(`${DB}/${path}`, { headers: { authorization: "Bearer " + tok } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`No se pudo leer ${path}: HTTP ${r.status}`);
  const j = await r.json(); return dec({ mapValue: { fields: j.fields || {} } });
}
async function patch(path, obj, tok) {
  const mask = Object.keys(obj).map(k => "updateMask.fieldPaths=" + encodeURIComponent(k)).join("&");
  const r = await fetch(`${DB}/${path}?${mask}`, { method: "PATCH",
    headers: { authorization: "Bearer " + tok, "content-type": "application/json" },
    body: JSON.stringify({ fields: Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, enc(v)])) }) });
  if (!r.ok) throw new Error(`No se pudo escribir ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
}

// ---- Fuentes de precios (unidades de cada moneda por 1 USD/USDT) ----
async function yadio(fiats) {
  const r = await fetch("https://api.yadio.io/exrates/USD", { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error("Yadio: HTTP " + r.status);
  const j = await r.json(), m = j.USD || j.rates || j, out = {};
  for (const f of fiats) { const v = f === "USD" ? 1 : Number(m[f]); if (v > 0) out[f] = { a: v, b: v, src: "Yadio" } }
  return out;
}
const med = a => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); if (!s.length) return NaN; const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2 };
async function criptoya(f) {
  const r = await fetch(`https://criptoya.com/api/usdt/${f.toLowerCase()}/100`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`CriptoYa ${f}: HTTP ${r.status}`);
  const j = await r.json(), ent = Object.entries(j).filter(([, v]) => v && Number(v.ask) > 0 && Number(v.bid) > 0);
  if (!ent.length) throw new Error(`CriptoYa ${f}: sin datos`);
  const p = ent.find(([k]) => /binance/i.test(k) && /p2p/i.test(k));
  if (p) return { a: Number(p[1].ask), b: Number(p[1].bid), src: "CriptoYa/" + p[0] };
  return { a: med(ent.map(([, v]) => Number(v.ask))), b: med(ent.map(([, v]) => Number(v.bid))), src: `CriptoYa/mediana de ${ent.length}` };
}

const tok = await login();
const aj = await getDoc("private/ajustes", tok);
let m = Number(aj && aj.margen);
if (!(m >= 0 && m < 50)) { console.log("Aviso: no hay un 'margen' válido en private/ajustes; se usa 0 %. Guárdalo desde el panel."); m = 0 }
const prevCfg = await getDoc("config/main", tok);
if (!prevCfg) { console.error("Primero guarda la configuración desde el panel (pestaña Tasas)."); process.exit(1) }
const pxPrev = prevCfg.px || {};
const fiats = [...new Set(Object.values(FIAT))], warn = [], q = {};
try { Object.assign(q, await yadio(fiats)); console.log("Yadio OK:", Object.keys(q).join(", ")) } catch (e) { warn.push(e.message); console.error(e.message) }
for (const f of fiats) if (!q[f]) { try { q[f] = await criptoya(f); console.log(`${f}: respaldo ${q[f].src}`) } catch (e) { warn.push(e.message); console.error(e.message) } }
if (!Object.keys(q).length) { console.error("No se obtuvo ningún precio. No se modifica nada."); process.exit(1) }

const s = Math.sqrt(1 - m / 100), raw = {}, px = {}, t = Date.now();
for (const [k, f] of Object.entries(FIAT)) {
  const p = q[f];
  if (!p) { if (pxPrev[k]) px[k] = pxPrev[k]; continue }
  raw[k] = { a: p.a, b: p.b };
  const n = { a: p.a / s, b: p.b * s }, o = pxPrev[k];
  if (o && (Math.abs(n.a / o.a - 1) > MAXJUMP || Math.abs(n.b / o.b - 1) > MAXJUMP)) { warn.push(`${k}: cambio brusco, se conserva la tasa anterior`); px[k] = o; continue }
  px[k] = n;
}
await patch("private/crudo", { raw, t, warn: warn.join(" | "), src: [...new Set(Object.values(q).map(x => x.src))].join(", ") }, tok);
await patch("config/main", { px, pxt: t, pxsrc: "Yadio/CriptoYa" }, tok);
console.log(`Tasas actualizadas ✓ (${Object.keys(px).length} países, ganancia ${m} %)` + (warn.length ? "\nAvisos: " + warn.join(" | ") : ""));
