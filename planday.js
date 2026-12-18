// «План на день» — how each manager's day ended (user, 18.12.2026: «утро → вечер», the result at 23:59 MSK).
// The server recomputes the six steps of the plan after every collection (mirrors planOf in public/index.html —
// keep the two in step): «morning» = the first computation at or after the manager's shift start, «evening» = the
// last one of the MSK day (the 15-min collection, so ~23:45–23:59). Saved per MSK day in DATA_DIR/plan/<day>.json.
const HOUR = 3600e3, DAY = 24 * HOUR;
export const PLAN_STEPS = ["chats", "norm", "pay", "tasks", "silent", "calls"];
const mskDay = (ms) => Math.floor((ms + 3 * HOUR) / DAY) * DAY - 3 * HOUR;
const isoDay = (ms) => new Date(mskDay(ms) + 3 * HOUR).toISOString().slice(0, 10);
const localHour = (ms, tz) => new Date(ms + tz * HOUR).getUTCHours();
const tzOf = (m) => (m && /НСК/.test(m.group) ? 7 : 3);
const t = (s) => (s ? Date.parse(s) : NaN);

// Per manager: for each step the cards in it ("lead:1", "deal:2") and the urgent ones. «Today» is the MSK day for
// everyone (the result is taken at 23:59 MSK); urgency hours are the manager's local time, as on the page.
export function planCounts({ snap, reglament, undelivered, now }) {
  const out = {};
  if (!snap || !snap.views) return out;
  const lv = snap.views.leads || {};
  const rules = snap.views.deals && snap.views.deals.rules;
  const today = mskDay(now), tomorrow = today + DAY;
  for (const m of snap.managers || []) {
    const id = m.id, hour = localHour(now, tzOf(m));
    const own = (x) => x.managerId === id;
    const seen = new Set();
    const steps = PLAN_STEPS.map(() => ({ keys: [], urgent: [] }));
    const put = (i, entity, xid, urgent) => {
      const k = entity + ":" + xid;
      if (seen.has(k)) return;
      seen.add(k);
      steps[i].keys.push(k);
      if (urgent) steps[i].urgent.push(k);
    };
    for (const x of (lv.waiting || []).filter(own)) put(0, "lead", x.id, now - t(x.since) > HOUR);
    for (const x of ((snap.views.deals || {}).waiting || []).filter(own)) put(0, "deal", x.id, now - t(x.since) > HOUR);
    if (undelivered && undelivered.items) for (const x of undelivered.items.filter((x) => own(x) && t(x.at) >= today && !x.calledAt)) put(0, x.entity, x.id, false);
    if (reglament && reglament.leads) for (const x of reglament.leads.filter((x) => own(x) && x.state === "open" && x.end && t(x.end) < tomorrow)) put(1, "lead", x.id, t(x.end) - now < 3 * HOUR);
    const deals = rules ? (rules.plan || rules.items).filter(own) : [];
    for (const x of deals.filter((x) => x.stage === "ready" || x.stage === "push")) {
      const bad = rules.plan ? (!x.payDate || mskDay(t(x.payDate)) < today) && !x.taskAhead : (x.rules || []).some((r) => r.code === "paydate");
      if (bad) put(2, "deal", x.id, hour >= 11);
    }
    const byDue = deals.filter((x) => x.taskDue).sort((a, b) => t(a.taskDue) - t(b.taskDue));
    for (const x of byDue) if (t(x.taskDue) < today) put(3, "deal", x.id, true);
    for (const x of byDue) if (t(x.taskDue) >= today && t(x.taskDue) < tomorrow) put(3, "deal", x.id, hour >= 17);
    for (const x of deals) if (x.hasTask === false) put(3, "deal", x.id, false);
    for (const x of (lv.items || []).filter(own)) put(4, "lead", x.id, false);
    for (const x of (lv.inWork || []).filter((x) => own(x) && x.hasPhone && !(x.lastCall && t(x.lastCall) >= today))) put(5, "lead", x.id, false);
    out[id] = steps;
  }
  return out;
}

// Start of the manager's shift on the MSK day `day` (ms); no schedule — 10:00 MSK
export function shiftStart(schedule, day) {
  const s = schedule || { tz: 3, from: 10 };
  // the local calendar day that holds this MSK day's daytime
  const localMidnight = mskDay(day + 12 * HOUR) + 3 * HOUR - s.tz * HOUR;
  return localMidnight + s.from * HOUR;
}

// Folds one computation into the day record: morning once at/after the shift start, evening every time
export function recordPlan(rec, counts, { now, managers, schedules = {}, events = [] }) {
  const day = isoDay(now);
  const r = rec && rec.day === day ? rec : { day, managers: {} };
  const done = {};
  for (const e of events) {
    if (!(e.kind === "call" && e.outgoing) && e.kind !== "msg") continue;
    const d = done[e.managerId] || (done[e.managerId] = { calls: 0, msgs: 0 });
    if (e.kind === "call") d.calls++; else d.msgs++;
  }
  const at = new Date(now).toISOString();
  for (const m of managers || []) {
    const steps = counts[m.id];
    if (!steps) continue;
    const cur = r.managers[m.id] || (r.managers[m.id] = { name: m.name, group: m.group });
    cur.name = m.name; cur.group = m.group;
    const shot = { at, steps };
    if (!cur.morning && now >= shiftStart(schedules[m.id], mskDay(now))) cur.morning = shot;
    cur.evening = shot;
    cur.done = done[m.id] || { calls: 0, msgs: 0 };
  }
  return r;
}

// The day's summary per manager: left per step morning → evening, closed of the morning's cards, new ones
export function daySummary(m) {
  const ev = m.evening ? m.evening.steps : null;
  const mo = m.morning ? m.morning.steps : null;
  const evKeys = new Set(ev ? ev.flatMap((s) => s.keys) : []);
  const moKeys = mo ? mo.flatMap((s) => s.keys) : [];
  const moSet = new Set(moKeys);
  return {
    steps: PLAN_STEPS.map((k, i) => ({ key: k, morning: mo ? mo[i].keys.length : null, evening: ev ? ev[i].keys.length : null, urgent: ev ? ev[i].urgent.length : 0 })),
    left: ev ? ev.filter((s) => s.keys.length).length : null,
    morningTotal: mo ? moKeys.length : null,
    closed: mo ? moKeys.filter((k) => !evKeys.has(k)).length : null,
    added: mo ? [...evKeys].filter((k) => !moSet.has(k)).length : null,
    eveningTotal: ev ? evKeys.size : null,
  };
}
