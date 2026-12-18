// Дашборд «Лиды без касаний»: раз в N минут собирает снимок из Bitrix24 и отдаёт его под паролем.
import http from "node:http";
import { readFile, writeFile, rename, mkdir, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { createBitrix, collectSnapshot, loadConfig, mergeDealPipelines } from "./collector.js";
import { mergeHints } from "./hints.js";
import { collectLive, dialStats } from "./activity.js";
import { mskDayStart } from "./tasks.js";
import { decideAlerts, alertText, createMattermost, alertRecipient, BACKUP_ID, SCHEDULES, idleDay, MIN_WORKDAY_ACTIONS } from "./alerts.js";
import { collectWeek, weekStart, SUVVY_ID } from "./weekstats.js";
import { collectUndelivered } from "./undelivered.js";
import { activityByHour, collectPayments } from "./hourly.js";
import { collectReplies } from "./replies.js";
import { collectReglament } from "./reglament.js";
import { planCounts, recordPlan, daySummary } from "./planday.js";
import { collectCorp } from "./corp.js";
import { collectService, collectServiceTasks, serviceCache, SERVICE_TEAM } from "./service.js";

const env = process.env;
const config = loadConfig(env);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const missing = ["BITRIX_WEBHOOK", "DASHBOARD_PASSWORD"].filter((k) => !env[k]);
if (missing.length) log("Не заданы переменные:", missing.join(", "), "— дашборд не будет отдавать данные");

// Последний удачный снимок живёт в памяти; после перезапуска сервер соберёт новый
const state = { snapshot: null, lastAttemptAt: null, lastError: null, running: false, hints: {} };

// Подсказки по лидам хранятся на постоянном диске (DATA_DIR — volume Railway), а не в репозитории:
// в них данные клиентов. Без DATA_DIR живут только в памяти до перезапуска.
const hintsFile = env.DATA_DIR ? path.join(env.DATA_DIR, "hints.json") : null;
if (hintsFile) {
  try { state.hints = JSON.parse(await readFile(hintsFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") log("hints read error:", e.message); }
} else log("DATA_DIR не задан — подсказки не переживут перезапуск");

// The last good snapshot is also kept on disk, so after a restart the page shows it right away
// instead of waiting for a full collection (several minutes)
const snapshotFile = env.DATA_DIR ? path.join(env.DATA_DIR, "snapshot.json") : null;
if (snapshotFile) {
  try { state.snapshot = JSON.parse(await readFile(snapshotFile, "utf8")); log("snapshot loaded from disk:", state.snapshot.updatedAt); }
  catch (e) { if (e.code !== "ENOENT") log("snapshot read error:", e.message); }
}

async function saveSnapshot() {
  if (!snapshotFile) return;
  await mkdir(path.dirname(snapshotFile), { recursive: true });
  await writeFile(snapshotFile + ".tmp", JSON.stringify(state.snapshot), "utf8");
  await rename(snapshotFile + ".tmp", snapshotFile);
}

async function saveHints() {
  if (!hintsFile) return;
  await mkdir(path.dirname(hintsFile), { recursive: true });
  await writeFile(hintsFile + ".tmp", JSON.stringify(state.hints), "utf8");
  await rename(hintsFile + ".tmp", hintsFile);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error("Слишком большой запрос"), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function refresh() {
  if (state.running || !config.webhook) return;
  state.running = true;
  state.lastAttemptAt = new Date().toISOString();
  const started = Date.now();
  try {
    // Slow (big) pipelines are collected every SLOW_REFRESH_MINUTES; in between they come from the previous snapshot
    const prev = state.snapshot;
    const slowAt = prev && prev.slowUpdatedAt ? Date.parse(prev.slowUpdatedAt) : 0;
    const withSlow = started - slowAt >= (config.slowRefreshMinutes - 1) * 60e3;
    const prevRules = prev && prev.views && prev.views.deals && prev.views.deals.rules;
    // a snapshot from before the weeks has a rolling 7-day flow and no `weeks`: not reused as the current week
    const prevFunnel = prevRules && prevRules.weeks ? { current: prevRules.flow, weeks: prevRules.weeks } : null;
    let snap = await collectSnapshot(createBitrix(config.webhook), config, { withSlow, prevFunnel });
    // При ошибках отдельных запросов оставляем прежний снимок: на странице будет видно, что он устарел
    if (snap.batchErrors > 0) throw new Error(`Bitrix вернул ошибки в ${snap.batchErrors} запросах`);
    snap = withSlow ? { ...snap, slowUpdatedAt: snap.updatedAt } : { ...mergeDealPipelines(snap, prev), slowUpdatedAt: prev && prev.slowUpdatedAt };
    state.snapshot = snap;
    state.lastError = null;
    try { await saveSnapshot(); } catch (e) { log("snapshot save error:", e.message); }
    const summary = Object.entries(snap.views).map(([k, v]) => `${k} ${v.items.length}/${v.totalOpen}`).join(", ");
    log(`collect ok (${withSlow ? "full" : "fast"}): ${summary} in ${Math.round((Date.now() - started) / 1000)}s`);
    await updatePlan();
  } catch (e) {
    state.lastError = e.message;
    log("collect error:", e.message);
  } finally {
    state.running = false;
  }
}

// «Лента событий»: every LIVE_SECONDS (30) — online, calls, stages, tasks, messages of changed dialogs;
// notes of hot cards once a minute. The snapshot adds the full sweep of messages and notes.
// Всё живёт в памяти и только за сегодня (по Москве); «был в сети» сервер помнит с момента запуска.
const live = {
  day: 0, events: new Map(), online: {}, absent: {}, lastSeen: {}, updatedAt: null, error: null, running: false, tasksCheckedAt: 0,
  messagesAt: 0, notesAt: 0, chatCache: new Map(), watch: new Map(),
};
const LIVE_MS = Number(env.LIVE_SECONDS || 30) * 1e3;

// Уведомления руководителю в Mattermost о 20 минутах тишины (alerts.js). Без переменных — выключены.
// Открытые «простои» лежат на постоянном диске, чтобы после перезапуска не слать повторно.
const mattermost = env.MATTERMOST_URL && env.MATTERMOST_TOKEN && env.ALERT_MM_USER
  ? createMattermost({ url: env.MATTERMOST_URL, token: env.MATTERMOST_TOKEN }) : null;
if (!mattermost) log("MATTERMOST_URL / MATTERMOST_TOKEN / ALERT_MM_USER не заданы — уведомления о тишине выключены");
const alertsFile = env.DATA_DIR ? path.join(env.DATA_DIR, "alerts.json") : null;
let alertsOpen = {};
if (alertsFile) {
  try { alertsOpen = JSON.parse(await readFile(alertsFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") log("alerts read error:", e.message); }
}

async function runAlerts(now) {
  if (!mattermost || !state.snapshot) return;
  const p = await activityPayload();
  const { send, open } = decideAlerts({
    now, managers: state.snapshot.managers, events: p.events, absent: live.absent, open: alertsOpen,
    // messages are read live now; fall back to the snapshot if the live part hasn't run yet
    messagesAt: Math.max(live.messagesAt || 0, Date.parse(state.snapshot.updatedAt)),
  });
  alertsOpen = open;
  if (alertsFile) {
    await mkdir(path.dirname(alertsFile), { recursive: true });
    await writeFile(alertsFile, JSON.stringify(alertsOpen), "utf8");
  }
  const feedUrl = env.PUBLIC_URL ? env.PUBLIC_URL.replace(/\/+$/, "") + "/#feed" : undefined;
  // Руководителю шлём только «нет активности 20 минут» (решение 30.09.2026): без «снова в работе» и «смена началась, действий нет»,
  // в её рабочее время; после него — Кондратьевой (ALERT_MM_BACKUP_USER) в её смену; иначе простой помечен открытым, но не отправляется
  const silent = send.filter((x) => x.kind === "silent");
  const skipped = [];
  for (const a of silent) {
    const who = alertRecipient(now, a.manager.id, { absent: live.absent, backupId: env.ALERT_MM_BACKUP_USER ? BACKUP_ID : null });
    if (!who) { skipped.push(a.manager.name); continue; }
    try {
      await mattermost.direct(who === "backup" ? env.ALERT_MM_BACKUP_USER : env.ALERT_MM_USER, alertText(a, { online: live.online[a.manager.id], feedUrl }));
      log(`alert ${a.kind}${who === "backup" ? " (backup)" : ""}: ${a.manager.name}`);
    } catch (e) { log("alert send error:", e.message); }
  }
  if (skipped.length) log(`alerts skipped (recipient off duty): ${skipped.join(", ")}`);
}

// Feed covers the main groups plus other pipelines' people (upsell group); alerts stay with the main groups
function feedManagers() {
  const snap = state.snapshot;
  if (!snap) return null;
  const extra = (snap.views.deals && snap.views.deals.extraManagers) || [];
  return [...snap.managers, ...extra.filter((m) => !snap.managers.some((x) => x.id === m.id))];
}

async function refreshLive() {
  const managers = feedManagers();
  if (live.running || !config.webhook || !managers) return;
  live.running = true;
  const started = Date.now();
  try {
    const day = mskDayStart(started);
    if (day !== live.day) {
      // the finished day goes to the archive before its events are dropped
      if (live.day) await saveFeedDay(live.day).catch((e) => log("feed save error:", e.message));
      Object.assign(live, { day, events: new Map(), tasksCheckedAt: 0, watch: new Map() });
    }
    // Историю задач перечитываем только по тем, что менялись с прошлого раза (с запасом 2 минуты).
    // Dialogs: those changed since the last check (1 min overlap; the first run looks 2 minutes back —
    // earlier messages of the day come from the snapshot). Notes of hot cards — once a minute.
    const notes = started - live.notesAt >= 60e3 - 5e3;
    const res = await collectLive(createBitrix(config.webhook), managers, {
      now: started, tasksSince: live.tasksCheckedAt - 2 * 60e3,
      sessionsSince: (live.messagesAt || started - 60e3) - 60e3, chatCache: live.chatCache, watch: live.watch, notes,
    });
    for (const e of res.events) live.events.set(e.key, e);
    for (const [id, on] of Object.entries(res.online)) if (on) live.lastSeen[id] = started;
    live.online = res.online;
    live.absent = res.absent;
    live.tasksCheckedAt = started;
    live.messagesAt = started;
    if (notes) live.notesAt = started;
    live.updatedAt = new Date(started).toISOString();
    live.error = null;
    try { await runAlerts(Date.now()); } catch (e) { log("alerts error:", e.message); }
  } catch (e) {
    live.error = e.message;
    log("live error:", e.message);
  } finally {
    live.running = false;
  }
}

// «Не доставлено» (undelivered.js): today's manager messages Wazzup could not deliver, nothing reached the
// client after them. Own run every UNDELIVERED_MINUTES (~30 s: every chat touched today), in memory only.
const undelivered = { data: null, error: null, running: false };
const UNDELIVERED_MS = Number(env.UNDELIVERED_MINUTES || 15) * 60e3;
// «План на день» — how the day ended (planday.js): after every collection the six steps are recomputed per manager;
// the morning (first computation after the shift start) and the evening (the last one of the MSK day) are kept in
// DATA_DIR/plan/<day>.json, PLAN_KEEP_DAYS of them
const planDir = env.DATA_DIR ? path.join(env.DATA_DIR, "plan") : null;
const PLAN_FILE = /^\d{4}-\d{2}-\d{2}\.json$/, PLAN_KEEP_DAYS = 62;
const planDay = { rec: null, loaded: false };
async function updatePlan() {
  const snap = state.snapshot;
  if (!snap || !snap.managers) return;
  try {
    // today's record saved before a restart keeps its morning
    if (!planDay.loaded && planDir) {
      planDay.loaded = true;
      try { planDay.rec = JSON.parse(await readFile(path.join(planDir, isoDay(mskDayStart(Date.now())) + ".json"), "utf8")); } catch (e) { if (e.code !== "ENOENT") log("plan read error:", e.message); }
    }
    const now = Date.now(), today = mskDayStart(now);
    const counts = planCounts({ snap, reglament: reglament.data, undelivered: undelivered.data, now });
    const events = live.day === today ? [...live.events.values()] : [];
    planDay.rec = recordPlan(planDay.rec, counts, { now, managers: snap.managers, schedules: SCHEDULES, events });
    if (!planDir) return;
    await mkdir(planDir, { recursive: true });
    const file = path.join(planDir, planDay.rec.day + ".json");
    await writeFile(file + ".tmp", JSON.stringify({ ...planDay.rec, savedAt: new Date(now).toISOString() }), "utf8");
    await rename(file + ".tmp", file);
    const oldest = isoDay(today - PLAN_KEEP_DAYS * DAY_MS);
    for (const f of await readdir(planDir)) if (PLAN_FILE.test(f) && f.slice(0, 10) < oldest) await unlink(path.join(planDir, f)).catch(() => {});
  } catch (e) { log("plan error:", e.message); }
}
async function planDays() {
  if (!planDir) return [];
  const today = isoDay(mskDayStart(Date.now()));
  return (await readdir(planDir).catch(() => [])).filter((f) => PLAN_FILE.test(f)).map((f) => f.slice(0, 10)).filter((d) => d < today).sort().reverse();
}

async function refreshUndelivered() {
  const managers = feedManagers();
  if (undelivered.running || !config.webhook || !managers) return;
  undelivered.running = true;
  const started = Date.now();
  try {
    undelivered.data = await collectUndelivered(createBitrix(config.webhook), managers, { now: started });
    undelivered.error = null;
    log(`undelivered ok: ${undelivered.data.items.length} in ${Math.round((Date.now() - started) / 1000)}s`);
    await updatePlan();
  } catch (e) {
    undelivered.error = e.message;
    log("undelivered error:", e.message);
  } finally {
    undelivered.running = false;
  }
}

// One MSK day's feed events: the live ones plus the snapshot sweep (messages and notes)
function dayEvents(day) {
  const snap = state.snapshot;
  const events = new Map(live.day === day ? live.events : []);
  for (const e of (snap && snap.activity && snap.activity.events) || []) if (e.at >= day && e.at < day + DAY_MS) events.set(e.key, e);
  return [...events.values()].sort((a, b) => b.at - a.at);
}

// Inactivity per manager with a schedule (idleDay in alerts.js): pauses of 20+ minutes inside the shift
function idleOf(managers, events, day, now, absent) {
  const out = {};
  for (const m of managers) {
    const r = idleDay(events.filter((e) => e.managerId === m.id), SCHEDULES[m.id], day, now, { absent: Boolean(absent[m.id]) });
    if (r) out[m.id] = r;
  }
  return out;
}

// «Лента событий» history (02.11.2026): each MSK day goes to DATA_DIR/feed/<YYYY-MM-DD>.json — saved every 5 minutes
// and when the day turns, read back after a restart; FEED_KEEP_DAYS days are kept
const DAY_MS = 864e5;
const feedDir = env.DATA_DIR ? path.join(env.DATA_DIR, "feed") : null;
const FEED_KEEP_DAYS = 62;
const FEED_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;
const isoDay = (day) => new Date(day + 3 * 3600e3).toISOString().slice(0, 10);
async function saveFeedDay(day) {
  if (!feedDir) return;
  const events = dayEvents(day);
  if (!events.length) return;
  await mkdir(feedDir, { recursive: true });
  const file = path.join(feedDir, isoDay(day) + ".json");
  const data = { day: isoDay(day), savedAt: new Date().toISOString(), managers: feedManagers() || [], absent: live.day === day ? live.absent : {}, events };
  await writeFile(file + ".tmp", JSON.stringify(data), "utf8");
  await rename(file + ".tmp", file);
  const oldest = isoDay(day - FEED_KEEP_DAYS * DAY_MS);
  for (const f of await readdir(feedDir)) if (FEED_FILE.test(f) && f.slice(0, 10) < oldest) await unlink(path.join(feedDir, f)).catch(() => {});
}
async function feedDays() {
  if (!feedDir) return [];
  const today = isoDay(mskDayStart(Date.now()));
  return (await readdir(feedDir).catch(() => [])).filter((f) => FEED_FILE.test(f)).map((f) => f.slice(0, 10)).filter((d) => d < today).sort().reverse();
}
// today's events saved before a restart come back into the live map
if (feedDir) {
  const day = mskDayStart(Date.now());
  try {
    const saved = JSON.parse(await readFile(path.join(feedDir, isoDay(day) + ".json"), "utf8"));
    Object.assign(live, { day, events: new Map(saved.events.map((e) => [e.key, e])) });
    log(`feed restored: ${saved.events.length} events of ${saved.day}`);
  } catch (e) { if (e.code !== "ENOENT") log("feed read error:", e.message); }
}

// per manager: distinct numbers dialled and numbers dialled 2+ times that day
const dialOf = (events) => { const by = {}; for (const e of events) if (e.kind === "call") (by[e.managerId] ||= []).push(e); return Object.fromEntries(Object.entries(by).map(([id, ls]) => [id, dialStats(ls)])); };
async function pastActivity(dayIso) {
  const day = Date.parse(dayIso + "T00:00:00+03:00");
  const saved = JSON.parse(await readFile(path.join(feedDir, dayIso + ".json"), "utf8"));
  return {
    day: dayIso, past: true, updatedAt: saved.savedAt, messagesUpdatedAt: null, error: null, managers: saved.managers, online: {},
    events: saved.events, idle: idleOf(saved.managers, saved.events, day, day + DAY_MS, saved.absent || {}), dial: dialOf(saved.events), days: await feedDays(),
  };
}

// «Взят в работу → не звонили вчера»: did each B2C manager work yesterday (MSK)? With a schedule — idleDay says it was
// a working day (5/2 weekends, the absence chart and 2/2 days with under MIN_WORKDAY_ACTIONS actions are days off);
// without one — any action that day. Read from yesterday's feed file, cached for 10 minutes.
let workedCache = null;
async function workedYesterday() {
  if (!feedDir) return null;
  const now = Date.now(), day = mskDayStart(now) - DAY_MS, iso = isoDay(day);
  if (workedCache && workedCache.day === iso && now - workedCache.at < 10 * 60e3) return workedCache.data;
  let data = null;
  try {
    const saved = JSON.parse(await readFile(path.join(feedDir, iso + ".json"), "utf8"));
    const worked = {};
    for (const m of (state.snapshot && state.snapshot.managers) || saved.managers || []) {
      const ev = saved.events.filter((e) => e.managerId === m.id);
      worked[m.id] = SCHEDULES[m.id]
        ? Boolean(idleDay(ev, SCHEDULES[m.id], day, day + DAY_MS, { absent: Boolean((saved.absent || {})[m.id]) }))
        : ev.length > 0;
    }
    data = { day: iso, worked };
  } catch (e) { if (e.code !== "ENOENT") log("worked yesterday:", e.message); }
  workedCache = { day: iso, at: now, data };
  return data;
}

// «Регламент новых лидов» (reglament.js, user's rules 10.12.2026): new leads taken to «Взят в работу» in the last 7 days,
// own run every REGLAMENT_MINUTES (15); final results are kept in DATA_DIR/reglament.json and not fetched again
const reglamentFile = env.DATA_DIR ? path.join(env.DATA_DIR, "reglament.json") : null;
const reglament = { data: null, running: false };
if (reglamentFile) {
  try { reglament.data = JSON.parse(await readFile(reglamentFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") log("reglament read error:", e.message); }
}
const REGLAMENT_MS = Number(env.REGLAMENT_MINUTES || 15) * 60e3;
// Shift days of 2/2 managers: MSK days (their time zone) with MIN_WORKDAY_ACTIONS+ actions — saved feed days and today
async function workedDaysSince(from) {
  const n = new Map(); // id → Map(day → count)
  const add = (day, events) => { for (const e of events) { const m = n.get(e.managerId) || new Map(); m.set(day, (m.get(day) || 0) + 1); n.set(e.managerId, m); } };
  for (const d of await feedDays()) {
    if (d < isoDay(from)) continue;
    try { add(d, JSON.parse(await readFile(path.join(feedDir, d + ".json"), "utf8")).events); } catch (e) { log("reglament feed read:", d, e.message); }
  }
  const today = mskDayStart(Date.now());
  add(isoDay(today), dayEvents(today));
  return new Map([...n].map(([id, m]) => [id, new Set([...m].filter(([, c]) => c >= MIN_WORKDAY_ACTIONS).map(([d]) => d))]));
}
async function refreshReglament() {
  const managers = state.snapshot && state.snapshot.managers;
  if (reglament.running || !config.webhook || !managers) return;
  reglament.running = true;
  try {
    const now = Date.now(), since = mskDayStart(now) - 7 * DAY_MS;
    const worked = await workedDaysSince(since - 3 * DAY_MS);
    reglament.data = await collectReglament(createBitrix(config.webhook), { now, since, managers, schedules: SCHEDULES, workedDays: (id) => worked.get(id) || new Set(), prev: reglament.data, log });
    if (reglamentFile) { await writeFile(reglamentFile + ".tmp", JSON.stringify(reglament.data), "utf8"); await rename(reglamentFile + ".tmp", reglamentFile); }
    log(`reglament ok: ${reglament.data.leads.length} leads in ${Math.round((Date.now() - now) / 1000)}s`);
    await updatePlan();
  } catch (e) {
    log("reglament error:", e.message);
  } finally {
    reglament.running = false;
  }
}

async function activityPayload() {
  const now = Date.now();
  const day = mskDayStart(now);
  const events = dayEvents(day);
  const managers = feedManagers() || [];
  return {
    day: isoDay(day), idle: idleOf(managers, events, day, now, live.absent), dial: dialOf(events), days: await feedDays(),
    updatedAt: live.updatedAt,
    messagesUpdatedAt: state.snapshot ? state.snapshot.updatedAt : null,
    error: live.error,
    managers,
    online: Object.fromEntries(Object.entries(live.online).map(([id, on]) => [id, { online: on, lastSeenAt: live.lastSeen[id] ? new Date(live.lastSeen[id]).toISOString() : null, absentUntil: live.absent[id] || null }])),
    events,
  };
}

function basicAuth(req, user, password) {
  if (!password) return false;
  const [scheme, encoded] = (req.headers.authorization || "").split(" ");
  if (scheme !== "Basic" || !encoded) return false;
  const given = Buffer.from(Buffer.from(encoded, "base64").toString("utf8"));
  const expected = Buffer.from(`${user}:${password}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
const authorized = (req) => basicAuth(req, config.user, config.password);

// «Корпоративные клиенты» (corp.js, 06.11.2026): the corporate sales team's page /corp with its own login —
// the B2C login doesn't open it and the corp login opens nothing else. Collected every CORP_MINUTES, kept on disk.
const corpCreds = env.CORP_USER && env.CORP_PASSWORD ? { user: env.CORP_USER, password: env.CORP_PASSWORD } : null;
const corp = { data: null, error: null, running: false };
const CORP_MS = Number(env.CORP_MINUTES || 15) * 60e3;
const corpFile = env.DATA_DIR ? path.join(env.DATA_DIR, "corp.json") : null;
if (corpCreds && corpFile) {
  try { corp.data = JSON.parse(await readFile(corpFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") log("corp read error:", e.message); }
}
async function refreshCorp() {
  if (!corpCreds || corp.running || !config.webhook) return;
  corp.running = true;
  const started = Date.now();
  try {
    corp.data = await collectCorp(createBitrix(config.webhook), started);
    corp.error = null;
    if (corpFile) await writeFile(corpFile + ".tmp", JSON.stringify(corp.data)).then(() => rename(corpFile + ".tmp", corpFile));
    log(`corp ok: ${corp.data.items.length} deals, ${corp.data.items.filter((i) => i.rules.length).length} with violations in ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    corp.error = e.message;
    log("corp error:", e.message);
  } finally {
    corp.running = false;
  }
}

// «Сервис B2C» (service.js, 10.11.2026): the service team's page /service with its own login. The current week is
// recounted every SERVICE_MINUTES (messages read incrementally through the cache), the previous week once — from disk
// if it was saved, else collected and saved once it ended 2+ days ago. Current state on disk for restarts.
const serviceCreds = env.SERVICE_USER && env.SERVICE_PASSWORD ? { user: env.SERVICE_USER, password: env.SERVICE_PASSWORD } : null;
const service = { data: null, error: null, running: false, cache: serviceCache() };
const SERVICE_MS = Number(env.SERVICE_MINUTES || 15) * 60e3;
const serviceFile = env.DATA_DIR ? path.join(env.DATA_DIR, "service.json") : null;
const serviceWeekFile = (from) => path.join(env.DATA_DIR || ".", `service-${from}.json`);
if (serviceCreds && serviceFile) {
  try { service.data = JSON.parse(await readFile(serviceFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") log("service read error:", e.message); }
}
async function refreshService() {
  if (!serviceCreds || service.running || !config.webhook) return;
  service.running = true;
  const started = Date.now();
  try {
    const bx = createBitrix(config.webhook);
    const cur = weekStart(started);
    const prev = new Date(Date.parse(cur + "T00:00:00Z") - 7 * 864e5).toISOString().slice(0, 10);
    const old = (service.data && service.data.weeks) || {};
    const weeks = {};
    if (old[prev] && old[prev].final) weeks[prev] = old[prev];
    else {
      try { weeks[prev] = JSON.parse(await readFile(serviceWeekFile(prev), "utf8")); } catch {
        weeks[prev] = await collectService(bx, { from: prev, now: started, cache: service.cache, log });
        if (started > Date.parse(prev + "T00:00:00+03:00") + 9 * 864e5) {
          weeks[prev].final = true;
          await writeFile(serviceWeekFile(prev) + ".tmp", JSON.stringify(weeks[prev])).then(() => rename(serviceWeekFile(prev) + ".tmp", serviceWeekFile(prev)));
        }
      }
      weeks[prev].final = true;
    }
    weeks[cur] = await collectService(bx, { from: cur, now: started, cache: service.cache, log });
    // keep the cache lean: messages older than the current week's context aren't needed again
    const keep = Date.parse(cur + "T00:00:00+03:00") - 3 * 864e5;
    for (const [id, c] of service.cache.chats) { c.messages = c.messages.filter((m) => m.at >= keep); if (!c.messages.length) service.cache.chats.delete(id); }
    for (const k of Object.keys(service.cache.weeks || {})) if (k !== cur) delete service.cache.weeks[k];
    const tasks = await collectServiceTasks(bx, { now: started });
    service.data = { updatedAt: new Date(started).toISOString(), portal: bx.portal, team: SERVICE_TEAM.map(({ id, name }) => ({ id, name })), weeks, tasks };
    service.error = null;
    if (serviceFile) await writeFile(serviceFile + ".tmp", JSON.stringify(service.data)).then(() => rename(serviceFile + ".tmp", serviceFile));
    log(`service ok: ${weeks[cur].episodes.length} requests, ${weeks[cur].promises.length} promises, ${weeks[cur].incoming.length} calls, ${tasks.length} overdue tasks in ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    service.error = e.message;
    log("service error:", e.message);
  } finally {
    service.running = false;
  }
}

const page = await readFile(new URL("./public/index.html", import.meta.url));
const corpPage = await readFile(new URL("./public/corp.html", import.meta.url));
const servicePage = await readFile(new URL("./public/service.html", import.meta.url));
const weekPage = await readFile(new URL("./public/week.html", import.meta.url));

// «Неделя»: computed on request from three lead lists (~5 s), cached 5 min (past weeks — 1 h)
const weekCache = new Map();
const WEEKS_BACK = 12;
// {ids:[...]} leads left out of «Неделя»: Bitrix opened them for our win-back sends (20–21.10.2026). Kept out of the public repo
const weekExcludeFile = path.join(env.DATA_DIR || ".", "week-exclude.json");
function weekData(from) {
  const now = Date.now();
  const hit = weekCache.get(from);
  if (hit && now - hit.at < (from === weekStart(now) ? 5 * 60e3 : 3600e3)) return hit.promise;
  const owners = [...state.snapshot.managers.map((m) => ({ id: m.id, name: m.name, group: m.group })), { id: SUVVY_ID, name: "Савви (ИИ-агент)", group: "бот" }];
  const promise = readFile(weekExcludeFile, "utf8").then((t) => JSON.parse(t).ids || [], (e) => { if (e.code !== "ENOENT") log("week exclude read error:", e.message); return []; })
    .then((exclude) => collectWeek(createBitrix(config.webhook), { from, now, owners, exclude }));
  weekCache.set(from, { at: now, promise });
  promise.catch(() => weekCache.delete(from));
  return promise;
}
// «Неделя» → activity and payments by hour of one day (hourly.js): events from the feed (today live, past days from
// DATA_DIR/feed), payments from Bitrix stage history; cached 5 min (today) / 1 h (past days)
const hourlyCache = new Map();
function hourlyData(dayIso, today) {
  const now = Date.now(), hit = hourlyCache.get(dayIso);
  if (hit && now - hit.at < (dayIso === today ? 5 * 60e3 : 3600e3)) return hit.promise;
  const day = Date.parse(dayIso + "T00:00:00+03:00"), ids = state.snapshot.managers.map((m) => m.id);
  const events = dayIso === today ? Promise.resolve(dayEvents(day))
    : readFile(path.join(feedDir || ".", dayIso + ".json"), "utf8").then((t) => JSON.parse(t).events);
  const promise = Promise.all([events, collectPayments(createBitrix(config.webhook), day)]).then(([ev, pay]) => ({
    day: dayIso, today, now, activity: activityByHour(ev, ids), ...pay,
  }));
  hourlyCache.set(dayIso, { at: now, promise });
  promise.catch(() => hourlyCache.delete(dayIso));
  for (const [k, v] of hourlyCache) if (now - v.at > 6 * 3600e3) hourlyCache.delete(k);
  return promise;
}

// «Неделя» → reply speed: every chat of the week paged through (~2 min), so it is never computed inside a request.
// The current week is recounted in the background every REPLIES_MINUTES (30) and served from memory meanwhile;
// a past week is computed on first request and, once it ended 2+ days ago (late answers are in), kept on disk for good.
const REPLIES_MS = Number(env.REPLIES_MINUTES || 30) * 60e3;
const repliesCache = new Map(); // from → { data, at, running }
const repliesFile = (from) => path.join(env.DATA_DIR || ".", `replies-${from}.json`);
function repliesFor(from, { force = false } = {}) {
  const now = Date.now();
  const c = repliesCache.get(from) || repliesCache.set(from, {}).get(from);
  const fresh = c.data && (c.final || now - c.at < (from === weekStart(now) ? REPLIES_MS : 3600e3));
  if (c.running || (fresh && !force) || !state.snapshot) return c;
  c.running = (async () => {
    if (!c.data) try { Object.assign(c, { data: JSON.parse(await readFile(repliesFile(from), "utf8")), final: true, at: now }); return; } catch {}
    const managers = state.snapshot.managers.map((m) => ({ id: m.id, name: m.name }));
    const data = await collectReplies(createBitrix(config.webhook), { from, now, managers, owners: managers.filter((m) => SCHEDULES[m.id]), schedules: SCHEDULES, log });
    Object.assign(c, { data, at: now, error: null });
    if (now > Date.parse(from + "T00:00:00+03:00") + 9 * 864e5) {
      c.final = true;
      await writeFile(repliesFile(from) + ".tmp", JSON.stringify(data)).then(() => rename(repliesFile(from) + ".tmp", repliesFile(from)));
    }
  })().catch((e) => { log("replies error:", e.message); c.error = e.message; }).finally(() => { c.running = null; });
  return c;
}
const baseHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
};

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");

  // Проверка живости для Railway — без пароля и без данных
  if (pathname === "/healthz") {
    res.writeHead(200, { ...baseHeaders, "Content-Type": "text/plain" });
    return res.end("ok");
  }
  if (pathname === "/corp" || pathname === "/api/corp") {
    if (!corpCreds) { res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" }); return res.end("Страница не настроена"); }
    if (!basicAuth(req, corpCreds.user, corpCreds.password)) {
      res.writeHead(401, { ...baseHeaders, "WWW-Authenticate": 'Basic realm="Corporate dashboard", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Нужен логин и пароль");
    }
    if (req.method !== "GET") { res.writeHead(405, baseHeaders); return res.end(); }
    if (pathname === "/corp") { res.writeHead(200, { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" }); return res.end(corpPage); }
    res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ data: corp.data, error: corp.error, running: corp.running }));
  }
  if (pathname === "/service" || pathname === "/api/service") {
    if (!serviceCreds) { res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" }); return res.end("Страница не настроена"); }
    if (!basicAuth(req, serviceCreds.user, serviceCreds.password)) {
      res.writeHead(401, { ...baseHeaders, "WWW-Authenticate": 'Basic realm="Service dashboard", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Нужен логин и пароль");
    }
    if (req.method !== "GET") { res.writeHead(405, baseHeaders); return res.end(); }
    if (pathname === "/service") { res.writeHead(200, { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" }); return res.end(servicePage); }
    res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ data: service.data, error: service.error, running: service.running }));
  }
  if (!authorized(req)) {
    res.writeHead(401, { ...baseHeaders, "WWW-Authenticate": 'Basic realm="Leads dashboard", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
    return res.end(config.password ? "Нужен логин и пароль" : "Дашборд не настроен: задайте DASHBOARD_PASSWORD");
  }
  // Загрузка подсказок: POST { "<ID лида>": {request, outcome, next, at?} | null }
  if (pathname === "/api/hints" && req.method === "POST") {
    readBody(req, 2e6)
      .then(async (raw) => {
        state.hints = mergeHints(state.hints, JSON.parse(raw));
        await saveHints();
        res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, total: Object.keys(state.hints).length, persisted: Boolean(hintsFile) }));
      })
      .catch((e) => {
        res.writeHead(e.status || 400, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    return;
  }
  if (req.method !== "GET") {
    res.writeHead(405, baseHeaders);
    return res.end();
  }
  if (pathname === "/") {
    res.writeHead(200, { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" });
    return res.end(page);
  }
  if (pathname === "/api/snapshot") {
    res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({
      snapshot: state.snapshot,
      hints: state.hints,
      undelivered: undelivered.data && { ...undelivered.data, error: undelivered.error },
      workedYesterday: await workedYesterday(),
      reglament: reglament.data,
      status: { lastAttemptAt: state.lastAttemptAt, lastError: state.lastError, running: state.running },
    }));
  }
  // «План на день»: the saved days (?day=YYYY-MM-DD → morning/evening per manager with the summary)
  if (pathname === "/api/plan") {
    const json = (code, body) => { res.writeHead(code, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
    const day = new URL(req.url, "http://localhost").searchParams.get("day");
    const days = await planDays();
    if (!day) return json(200, { days, today: planDay.rec && planDay.rec.day });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(400, { error: "неверный день" });
    let rec = planDay.rec && planDay.rec.day === day ? planDay.rec : null;
    if (!rec && planDir) { try { rec = JSON.parse(await readFile(path.join(planDir, day + ".json"), "utf8")); } catch (e) { /* no such day */ } }
    if (!rec) return json(404, { error: "за этот день итога нет" });
    const managers = Object.fromEntries(Object.entries(rec.managers).map(([id, m]) => [id, { name: m.name, group: m.group, done: m.done, summary: daySummary(m),
      left: m.evening ? m.evening.steps.map((s) => ({ keys: s.keys, urgent: s.urgent })) : null, morningAt: m.morning && m.morning.at, eveningAt: m.evening && m.evening.at }]));
    return json(200, { day: rec.day, savedAt: rec.savedAt, managers, days });
  }
  if (pathname === "/week") {
    res.writeHead(200, { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" });
    return res.end(weekPage);
  }
  if (pathname === "/api/week") {
    const now = Date.now();
    const from = new URL(req.url, "http://localhost").searchParams.get("from") || weekStart(now);
    const json = (code, body) => { res.writeHead(code, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
    const ms = Date.parse(from + "T12:00:00+03:00");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || weekStart(ms) !== from || ms > now + 864e5 || now - ms > (WEEKS_BACK + 1) * 7 * 864e5) return json(400, { error: "неделя вне диапазона" });
    if (!state.snapshot) return json(503, { error: "первый сбор данных ещё идёт" });
    weekData(from).then(
      (d) => json(200, { ...d, current: weekStart(now), weeksBack: WEEKS_BACK }),
      (e) => { log("week error:", e.message); json(502, { error: "Bitrix24 не ответил, попробуйте через минуту" }); });
    return;
  }
  if (pathname === "/api/hourly") {
    const now = Date.now(), today = isoDay(mskDayStart(now));
    const dayIso = new URL(req.url, "http://localhost").searchParams.get("day") || today;
    const json = (code, body) => { res.writeHead(code, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayIso) || dayIso > today) return json(400, { error: "день вне диапазона" });
    if (!state.snapshot) return json(503, { error: "первый сбор данных ещё идёт" });
    hourlyData(dayIso, today).then((d) => json(200, d), (e) => { log("hourly error:", e.message); json(502, { error: e.code === "ENOENT" ? "за этот день нет истории действий" : "Bitrix24 не ответил, попробуйте через минуту" }); });
    return;
  }
  if (pathname === "/api/replies") {
    const now = Date.now();
    const from = new URL(req.url, "http://localhost").searchParams.get("from") || weekStart(now);
    const ms = Date.parse(from + "T12:00:00+03:00");
    res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || weekStart(ms) !== from || ms > now + 864e5 || now - ms > (WEEKS_BACK + 1) * 7 * 864e5) return res.end(JSON.stringify({ error: "неделя вне диапазона" }));
    const c = repliesFor(from);
    return res.end(JSON.stringify({ from, data: c.data || null, running: Boolean(c.running), error: c.error || null }));
  }
  if (pathname === "/api/activity") {
    const dayIso = new URL(req.url, "http://localhost").searchParams.get("day");
    if (dayIso && dayIso !== isoDay(mskDayStart(Date.now()))) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayIso) || !feedDir) { res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" }); return res.end("Нет данных за этот день"); }
      try {
        const body = JSON.stringify(await pastActivity(dayIso));
        res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
        return res.end(body);
      } catch (e) {
        res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Нет данных за этот день");
      }
    }
    // an error here must not take the whole server down (02.11.2026: an unhandled rejection stopped it)
    let body;
    try { body = JSON.stringify(await activityPayload()); } catch (e) {
      log("activity error:", e.message);
      res.writeHead(500, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Ошибка ленты");
    }
    res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
    return res.end(body);
  }
  res.writeHead(404, { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" });
  res.end("Не найдено");
});

server.listen(config.port, () => log(`listening on ${config.port}, refresh every ${config.refreshMinutes} min`));
refresh().then(refreshLive).then(refreshUndelivered).then(() => repliesFor(weekStart(Date.now()))).then(refreshCorp).then(refreshService).then(refreshReglament);
setInterval(refreshCorp, CORP_MS);
setInterval(refreshService, SERVICE_MS);
setInterval(refresh, config.refreshMinutes * 60e3);
setInterval(refreshLive, LIVE_MS);
setInterval(() => saveFeedDay(mskDayStart(Date.now())).catch((e) => log("feed save error:", e.message)), 5 * 60e3);
setInterval(refreshUndelivered, UNDELIVERED_MS);
setInterval(refreshReglament, REGLAMENT_MS);
setInterval(() => repliesFor(weekStart(Date.now()), { force: true }), REPLIES_MS);
