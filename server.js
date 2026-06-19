/* Сервер для блога: контент + рассылка пуш-уведомлений.
   Все секреты берутся из переменных окружения — в коде их нет. */
const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const fs = require("fs");
const path = require("path");
let geoip = null;
try { geoip = require("geoip-lite"); } catch (e) { console.warn("geoip-lite не установлен — страна по IP будет недоступна."); }

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:admin@example.com";
let VAPID_PUBLIC = process.env.VAPID_PUBLIC || "";
let VAPID_PRIVATE = process.env.VAPID_PRIVATE || "";

if (!ADMIN_PASSWORD) {
  console.warn("⚠️  ADMIN_PASSWORD не задан — задай его в переменных окружения, иначе в админку нельзя войти безопасно.");
}

/* ---------- простое хранилище в JSON-файле ---------- */
function defaultData() {
  return {
    content: {
      name: "",
      heroImage: "",
      gallery: [],
      contacts: [],
      i18n: { pl: {}, ru: {}, uk: {}, en: {} }
    },
    subscriptions: [],
    latestMessage: null,
    messages: [],
    blocked: [],
    devices: {}
  };
}
function load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
  catch (e) { return defaultData(); }
}
function save(d) {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2)); }
  catch (e) { console.error("Не удалось сохранить данные:", e.message); }
}
let db = load();
if (!Array.isArray(db.messages)) db.messages = [];
if (!Array.isArray(db.blocked)) db.blocked = [];
if (!db.devices || typeof db.devices !== "object") db.devices = {};

// VAPID-ключи: берём из переменных окружения; если их нет —
// генерируем один раз и сохраняем на диске (повторно не пересоздаём).
if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
  if (db.vapid && db.vapid.publicKey && db.vapid.privateKey) {
    VAPID_PUBLIC = db.vapid.publicKey;
    VAPID_PRIVATE = db.vapid.privateKey;
    console.log("VAPID-ключи загружены из хранилища.");
  } else {
    const kp = webpush.generateVAPIDKeys();
    VAPID_PUBLIC = kp.publicKey;
    VAPID_PRIVATE = kp.privateKey;
    db.vapid = { publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE };
    save(db);
    console.log("Сгенерированы и сохранены новые VAPID-ключи.");
  }
}
webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
console.log("VAPID настроен. Публичный ключ доступен на /api/vapid");

/* ---------- сервер ---------- */
const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

function checkAdmin(req, res, next) {
  const pw = req.get("x-admin-password") || "";
  if (ADMIN_PASSWORD && pw === ADMIN_PASSWORD) return next();
  return res.status(401).json({ error: "unauthorized" });
}

/* публичные эндпоинты */
app.get("/api/content", (req, res) => res.json(db.content || {}));
app.get("/api/vapid", (req, res) => res.json({ key: VAPID_PUBLIC }));
app.post("/api/subscribe", (req, res) => {
  const sub = req.body;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: "bad subscription" });
  if (!db.subscriptions.find(s => s.endpoint === sub.endpoint)) {
    db.subscriptions.push(sub);
    save(db);
  }
  res.json({ ok: true });
});

/* ---------- входящие сообщения от посетителей ---------- */
const rl = new Map(); // ключ -> [метки времени], в памяти (сбрасывается при рестарте)
function clip(s, n){ return (typeof s === "string" ? s : "").slice(0, n); }
function isBlocked(fp){
  if (!fp) return false;
  return (fp.hash && db.blocked.includes(fp.hash)) || (fp.visitorId && db.blocked.includes(fp.visitorId));
}
function looksSpam(text){
  const links = (text.match(/https?:\/\//gi) || []).length;
  const kw = /(viagra|casino|crypto|loan|porn|bit\.ly|earn \$|заработок|казино|ставк|кредит|продвижени|реклам)/i;
  return links >= 2 || kw.test(text);
}
function rateOk(key){
  const now = Date.now();
  const arr = (rl.get(key) || []).filter(t => now - t < 3600000);          // за последний час
  if (arr.length >= 6) { rl.set(key, arr); return false; }                  // не более 6/час
  if (arr.length && now - arr[arr.length - 1] < 15000) return false;        // не чаще раза в 15 сек
  arr.push(now); rl.set(key, arr); return true;
}
app.post("/api/message", (req, res) => {
  const b = req.body || {};
  if (b.hp) return res.json({ ok: true });                                  // ловушка для ботов
  if (typeof b.dt === "number" && b.dt < 2000) return res.json({ ok: true });// слишком быстро = бот
  const text = clip(b.text, 2000).trim();
  if (!text) return res.status(400).json({ error: "empty" });
  const fp = (b.fp && typeof b.fp === "object") ? {
    hash: clip(b.fp.hash, 64),
    visitorId: clip(b.fp.visitorId, 64),
    ua: clip(b.fp.ua, 300),
    attrs: (b.fp.attrs && typeof b.fp.attrs === "object") ? b.fp.attrs : {}
  } : {};
  if (isBlocked(fp)) return res.json({ ok: true });                         // заблокированных молча отбрасываем
  const ip = (req.headers["x-forwarded-for"] || req.ip || "").toString().split(",")[0].trim();
  if (!rateOk(fp.visitorId || ip || "anon")) return res.json({ ok: true }); // лимит частоты

  db.messages.push({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: clip(b.name, 60).trim(),
    text,
    fp,
    spam: looksSpam(text),
    ts: Date.now()
  });
  if (db.messages.length > 500) db.messages = db.messages.slice(-500);
  save(db);
  res.json({ ok: true });
});

/* ---------- фиксация визита + проверка блокировки ----------
   Вызывается на каждой загрузке: записываем устройство в реестр
   и отвечаем, заблокировано ли оно (тогда сайт закроет доступ). */
app.post("/api/visit", (req, res) => {
  const fp = (req.body && req.body.fp) || {};
  const hash = clip(fp.hash, 64);
  const visitorId = clip(fp.visitorId, 64);
  const now = Date.now();
  const ip = (req.headers["x-forwarded-for"] || req.ip || "").toString().split(",")[0].trim();
  const geo = (geoip && ip) ? geoip.lookup(ip) : null;
  if (hash) {
    const d = db.devices[hash] || { hash, firstSeen: now, visits: 0 };
    d.lastSeen = now;
    d.visits = (d.visits || 0) + 1;
    d.visitorId = visitorId || d.visitorId || "";
    d.ua = clip(fp.ua, 300) || d.ua || "";
    d.attrs = (fp.attrs && typeof fp.attrs === "object") ? fp.attrs : (d.attrs || {});
    if (geo) { d.country = geo.country || d.country || ""; d.city = geo.city || d.city || ""; d.ipTz = geo.timezone || d.ipTz || ""; }
    db.devices[hash] = d;
    const keys = Object.keys(db.devices);
    if (keys.length > 1000) {
      keys.sort((a, b) => (db.devices[a].lastSeen || 0) - (db.devices[b].lastSeen || 0));
      for (let i = 0; i < keys.length - 1000; i++) delete db.devices[keys[i]];
    }
    save(db);
  }
  res.json({ blocked: isBlocked({ hash, visitorId }) });
});
app.get("/api/admin/check", checkAdmin, (req, res) =>
  res.json({ ok: true, subscribers: db.subscriptions.length }));
app.get("/api/admin/content", checkAdmin, (req, res) => res.json(db.content || {}));
app.post("/api/admin/content", checkAdmin, (req, res) => {
  db.content = req.body || {};
  save(db);
  res.json({ ok: true });
});
app.post("/api/admin/broadcast", checkAdmin, async (req, res) => {
  const { title, body, url } = req.body || {};
  if (!title) return res.status(400).json({ error: "title required" });
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return res.status(400).json({ error: "vapid not configured" });

  db.latestMessage = { title, body: body || "", url: url || "/", ts: Date.now() };
  save(db);

  const payload = JSON.stringify({ title, body: body || "", url: url || "/" });
  let sent = 0, removed = 0;
  await Promise.all((db.subscriptions || []).map(async sub => {
    try { await webpush.sendNotification(sub, payload); sent++; }
    catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        db.subscriptions = db.subscriptions.filter(s => s.endpoint !== sub.endpoint);
        removed++;
      }
    }
  }));
  if (removed) save(db);
  res.json({ ok: true, sent, removed });
});

/* сообщения: просмотр / блокировка устройства / удаление */
app.get("/api/admin/messages", checkAdmin, (req, res) => {
  const msgs = db.messages || [];
  const countByHash = {};
  for (const m of msgs) { const h = (m.fp && m.fp.hash) || ""; if (h) countByHash[h] = (countByHash[h] || 0) + 1; }
  const out = msgs.slice().sort((a, b) => b.ts - a.ts).map(m => ({
    ...m,
    deviceCount: (m.fp && m.fp.hash) ? (countByHash[m.fp.hash] || 1) : 1,
    blocked: isBlocked(m.fp)
  }));
  res.json({ messages: out, blocked: db.blocked });
});
app.post("/api/admin/block", checkAdmin, (req, res) => {
  const { hash, visitorId, unblock } = req.body || {};
  const keys = [hash, visitorId].filter(Boolean);
  if (!keys.length) return res.status(400).json({ error: "no key" });
  if (unblock) db.blocked = db.blocked.filter(k => !keys.includes(k));
  else for (const k of keys) if (!db.blocked.includes(k)) db.blocked.push(k);
  save(db);
  res.json({ ok: true, blocked: db.blocked });
});
app.post("/api/admin/message-delete", checkAdmin, (req, res) => {
  const { id } = req.body || {};
  db.messages = (db.messages || []).filter(m => m.id !== id);
  save(db);
  res.json({ ok: true });
});
app.get("/api/admin/stats", checkAdmin, (req, res) => {
  const subs = db.subscriptions || [];
  const byPlatform = { android: 0, ios: 0, other: 0 };
  for (const s of subs) {
    const ep = (s && s.endpoint) || "";
    if (/apple/i.test(ep)) byPlatform.ios++;
    else if (/google|fcm|android/i.test(ep)) byPlatform.android++;
    else byPlatform.other++;
  }
  res.json({ total: subs.length, byPlatform, messages: (db.messages || []).length, devices: Object.keys(db.devices || {}).length });
});

/* устройства (кто заходил на сайт) */
app.get("/api/admin/devices", checkAdmin, (req, res) => {
  const msgs = db.messages || [];
  const msgCount = {};
  for (const m of msgs) { const h = (m.fp && m.fp.hash) || ""; if (h) msgCount[h] = (msgCount[h] || 0) + 1; }
  const list = Object.values(db.devices || {}).map(d => {
    const devTz = (d.attrs && d.attrs.tz) || "";
    return {
      ...d,
      messages: msgCount[d.hash] || 0,
      blocked: isBlocked({ hash: d.hash, visitorId: d.visitorId }),
      tzMismatch: !!(devTz && d.ipTz && devTz !== d.ipTz)
    };
  }).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  res.json({ devices: list, blocked: db.blocked });
});

app.get("/", (req, res) => res.redirect("/admin.html"));

app.listen(PORT, () => console.log("Сервер запущен на порту " + PORT));
