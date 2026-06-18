/* Сервер для блога: контент + рассылка пуш-уведомлений.
   Все секреты берутся из переменных окружения — в коде их нет. */
const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const VAPID_PUBLIC = process.env.VAPID_PUBLIC || "";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE || "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:admin@example.com";

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
} else {
  console.warn("⚠️  VAPID-ключи не заданы — рассылка работать не будет, пока не добавишь VAPID_PUBLIC и VAPID_PRIVATE.");
}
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
    latestMessage: null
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

/* админ-эндпоинты */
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

app.get("/", (req, res) => res.redirect("/admin.html"));

app.listen(PORT, () => console.log("Сервер запущен на порту " + PORT));
