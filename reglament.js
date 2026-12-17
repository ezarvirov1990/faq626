// «Лиды» → «Регламент» (user's rules 10.12.2026): a NEW lead taken to «Взят в работу» needs, within the owner's
// first 8 working hours after the move (window A — a lead taken late in the shift carries over to the next shift),
// with a phone: 2 outgoing calls at least 30 min apart + 2 chat messages; without a phone: 2 chat messages
// (3 + 2 / 3 until 16.12.2026 — the user lowered it). Messages = chat messages + outgoing SMS and e-mails from the
// lead card (user, 16.12.2026, lead 690266).
// A client's contact waives the norm (chat message, connected call, conversion, «Клиент ответил»).
// Duplicates and spam aren't checked. Taking the lead within 15 min is checked elsewhere (alerts) — not here.

import { shiftsOf } from "./replies.js";
import { chatSignals, massTexts } from "./stagerules.js";
import { managerIndex } from "./activity.js";
import { stageMoves } from "./weekstats.js";

const H = 3600e3;
const DAY = 24 * H;
export const IN_WORK = "IN_PROCESS";
export const WINDOW_MS = 8 * H;
export const CALL_GAP_MS = 30 * 60e3;
export const NEED = { phone: { calls: 2, msgs: 2 }, none: { calls: 0, msgs: 2 } };
export const MSG_PROVIDERS = new Set(["CRM_SMS", "CRM_EMAIL"]); // outgoing SMS / e-mail activities = messages
export const TALK_S = 15; // a call this long is a conversation
export const EARLY_MS = 5 * 60e3; // the call that moved the lead to the stage comes seconds before the move
export const NEW_LEAD_MS = 3 * DAY; // «new»: created at most this long before the move
export const SKIP_STATUS = new Set(["2", "3"]); // «Дубль», «Спам»
export const CONTACT_STATUS = new Set(["CONVERTED", "UC_J251QM"]); // qualified, «Клиент ответил»
export const DEFAULT_SCHEDULE = { tz: 3, from: 10, to: 19, weekdays: true }; // owners without a schedule (the head)

const localDay = (ms, tz) => new Date(ms + tz * H).toISOString().slice(0, 10);

// The owner's shifts from the lead's move on: 5/2 — weekdays; 2/2 — days with own actions (workedDays, local
// "YYYY-MM-DD"), the move day itself, and from today on every day (the future is unknown, so assume a shift)
export function shiftsFrom(s, entry, now, workedDays = new Set(), days = 14) {
  const list = [], today = localDay(now, s.tz), first = localDay(entry, s.tz);
  for (let i = 0; i < days; i++) {
    const d = localDay(entry + i * DAY, s.tz);
    if (s.weekdays || workedDays.has(d) || d === first || d >= today) list.push(d);
  }
  return shiftsOf(s, new Set(list));
}

// The moment `len` of working time after `start` has passed (null if the known shifts don't reach it)
export function windowEnd(shifts, start, len = WINDOW_MS) {
  let left = len;
  for (const [s, e] of shifts) {
    const lo = Math.max(s, start);
    if (e <= lo) continue;
    if (e - lo >= left) return lo + left;
    left -= e - lo;
  }
  return null;
}

// Deadline (user, 17.12.2026, lead 691616 taken at 20:51): 20:00 MSK — managers don't call clients later — of the
// first owner's shift day that still leaves at least 2 hours of shift time before 20:00 after the move (enough for two
// call attempts); otherwise the next working day. 2/2 9–21 → taken before 18:00, 5/2 10–19 → before 17:00,
// НСК (06–15 MSK) → before 13:00. History: 8 working hours (`windowEnd`) until 16.12, 21:00 of the day on 16.12.
export const DUE_HOUR_MSK = 20;
export const MIN_LEFT_MS = 2 * H;
export function dayDeadline(shifts, start) {
  for (const [s, e] of shifts) {
    if (e <= start) continue;
    const day = new Date(s + 3 * H).toISOString().slice(0, 10);
    const due = Date.parse(`${day}T${String(DUE_HOUR_MSK).padStart(2, "0")}:00:00+03:00`);
    if (Math.min(e, due) - Math.max(s, start) >= MIN_LEFT_MS) return due;
  }
  return null;
}

export const isEarlyJunk = (l, end) => l.STATUS_ID === "JUNK" && Date.parse(l.MOVED_TIME) <= (end ?? Infinity);

// Calls that count as separate attempts: each at least `gap` after the previous counted one
export function spacedCalls(times, gap = CALL_GAP_MS) {
  const out = [];
  for (const t of [...times].sort((a, b) => a - b)) if (!out.length || t - out[out.length - 1] >= gap) out.push(t);
  return out;
}

// Pure: one lead → { state: ok | miss | contact | open, need, got, end, contact }
// calls: [{ at, talk }] outgoing; human / client: chat message times; contactAt: conversion / «Клиент ответил»
export function leadNorm({ entry, hasPhone, calls = [], human = [], client = [], contactAt = null, shifts, now }) {
  const end = dayDeadline(shifts, entry);
  const until = Math.min(end ?? Infinity, now);
  const from = entry - EARLY_MS;
  const inWin = (t) => t >= from && t <= until;
  const contacts = [
    ...client.filter((t) => t > entry && t <= until),
    ...calls.filter((c) => inWin(c.at) && c.talk >= TALK_S).map((c) => c.at),
    ...(contactAt && contactAt >= from && contactAt <= until ? [contactAt] : []),
  ];
  const contact = contacts.length ? Math.min(...contacts) : null;
  const need = hasPhone ? NEED.phone : NEED.none;
  const callTimes = spacedCalls(calls.filter((c) => inWin(c.at)).map((c) => c.at));
  const msgTimes = human.filter(inWin).sort((a, b) => a - b);
  const done = callTimes.length >= need.calls && msgTimes.length >= need.msgs;
  const state = contact ? "contact" : done ? "ok" : end !== null && end <= now ? "miss" : "open";
  return { state, need, got: { calls: callTimes.length, msgs: msgTimes.length }, calls: callTimes, msgs: msgTimes, end, contact };
}

// A result that can't change any more: the client answered, the norm is done, or the window is over
export const isFinal = (r) => r.state !== "open";
// a kept result judged by an older norm / older counting is recounted
export const RULES_V = 6; // 2: SMS and e-mails count as messages; 3: deadline 21:00 MSK; 4: early JUNK skipped; 5: 20:00 + 2 h; 6: quoted client replies are the client's
const sameNeed = (r) => { const n = r.hasPhone ? NEED.phone : NEED.none; return r.v === RULES_V && !!r.need && r.need.calls === n.calls && r.need.msgs === n.msgs; };

// Bitrix: first moves to «Взят в работу» since `since` → leads → calls and chats → leadNorm per lead.
// prev: { leads: [...] } from the last run — final results are kept, not fetched again.
// workedDays(id) → Set of the owner's local days with a shift (2/2).
export async function collectReglament(bx, { now = Date.now(), since, managers, schedules, workedDays = () => new Set(), prev = null, log = () => {} }) {
  const ids = new Set(managers.map((m) => m.id));
  const kept = new Map((prev ? prev.leads : []).filter((r) => isFinal(r) && sameNeed(r) && ids.has(Number(r.managerId)) && Date.parse(r.entry) >= since).map((r) => [String(r.id), r]));

  // first move per lead; a lead moved before `since` (looked back NEW_LEAD_MS) is not new here
  const moves = await stageMoves(bx, { STATUS_ID: IN_WORK, ">=CREATED_TIME": new Date(since - NEW_LEAD_MS).toISOString() });
  const firstMove = new Map();
  for (const m of moves) {
    const k = String(m.OWNER_ID), at = Date.parse(m.CREATED_TIME);
    if (!firstMove.has(k) || at < firstMove.get(k)) firstMove.set(k, at);
  }
  const fresh = [...firstMove].filter(([k, at]) => at >= since && !kept.has(k)).map(([k]) => k);

  const leads = [];
  for (let i = 0; i < fresh.length; i += 50) {
    leads.push(...await bx.list("crm.lead.list", {
      filter: { ID: fresh.slice(i, i + 50) },
      select: ["ID", "ASSIGNED_BY_ID", "HAS_PHONE", "STATUS_ID", "DATE_CREATE", "DATE_CLOSED", "MOVED_TIME"],
    }));
  }
  const todo = leads.filter((l) => {
    const entry = firstMove.get(String(l.ID));
    return ids.has(Number(l.ASSIGNED_BY_ID)) && !SKIP_STATUS.has(l.STATUS_ID) && entry - Date.parse(l.DATE_CREATE) <= NEW_LEAD_MS;
  });

  // calls and chats of every lead in one batch run
  const cmds = {};
  for (const l of todo) {
    cmds["c" + l.ID] = `crm.activity.list?filter[OWNER_TYPE_ID]=1&filter[OWNER_ID]=${l.ID}&filter[DIRECTION]=2` +
      `&select[]=ID&select[]=TYPE_ID&select[]=PROVIDER_ID&select[]=START_TIME&select[]=END_TIME&select[]=CREATED`;
    cmds["h" + l.ID] = `imopenlines.crm.chat.get?CRM_ENTITY_TYPE=LEAD&CRM_ENTITY=${l.ID}&ACTIVE_ONLY=N`;
  }
  const { out, errors } = await bx.batch(cmds);

  // chat messages, newest first, paged back to the earliest move among the chat's leads
  const chats = new Map(); // chat → { since, users, messages }
  for (const l of todo) for (const c of out["h" + l.ID] || []) if (c && c.CHAT_ID) {
    const k = String(c.CHAT_ID), from = firstMove.get(String(l.ID)) - EARLY_MS;
    const ch = chats.get(k) || { since: from, users: [], messages: [] };
    ch.since = Math.min(ch.since, from);
    chats.set(k, ch);
  }
  let queue = [...chats.keys()].map((c) => ({ c, last: 0 }));
  for (let round = 1; queue.length && round <= 10; round++) {
    const { out: got } = await bx.batch(Object.fromEntries(queue.map(({ c, last }) => ["m" + c, `im.dialog.messages.get?DIALOG_ID=chat${c}&LIMIT=50${last ? "&LAST_ID=" + last : ""}`])));
    const next = [];
    for (const { c } of queue) {
      const r = got["m" + c];
      if (!r) continue;
      const ch = chats.get(c);
      for (const u of r.users || []) if (!ch.users.some((x) => String(x.id) === String(u.id))) ch.users.push(u);
      const ms = r.messages || [];
      ch.messages.push(...ms);
      if (ms.length === 50 && Math.min(...ms.map((m) => Date.parse(m.date))) >= ch.since) next.push({ c, last: Math.min(...ms.map((m) => Number(m.id))) });
    }
    queue = next;
  }
  const index = managerIndex(managers);
  const mass = massTexts([...chats.values()]);
  const signals = new Map([...chats].map(([c, d]) => [c, chatSignals(d, index, mass)]));

  const results = [...kept.values()];
  for (const l of todo) {
    const owner = Number(l.ASSIGNED_BY_ID), s = schedules[owner] || DEFAULT_SCHEDULE;
    const entry = firstMove.get(String(l.ID));
    const acts = out["c" + l.ID] || [];
    const calls = acts.filter((a) => String(a.TYPE_ID) === "2").map((a) => {
      const at = Date.parse(a.START_TIME || a.CREATED), end = Date.parse(a.END_TIME);
      return { at, talk: Number.isFinite(end) ? (end - at) / 1000 : 0 };
    }).filter((c) => Number.isFinite(c.at));
    const human = [], client = [];
    for (const c of out["h" + l.ID] || []) {
      const sg = c && signals.get(String(c.CHAT_ID));
      if (sg) { human.push(...sg.human); client.push(...sg.client); }
    }
    for (const a of acts) if (MSG_PROVIDERS.has(a.PROVIDER_ID)) { const t = Date.parse(a.CREATED || a.START_TIME); if (Number.isFinite(t)) human.push(t); }
    // MOVED_TIME = the exact move; DATE_CLOSED is a bare date (00:00 MSK) — before the move, so a conversion was never seen (lead 690288)
    const contactAt = CONTACT_STATUS.has(l.STATUS_ID) ? Date.parse(l.MOVED_TIME || l.DATE_CLOSED) || null : null;
    const r = leadNorm({ entry, hasPhone: l.HAS_PHONE === "Y", calls, human, client, contactAt, shifts: shiftsFrom(s, entry, now, workedDays(owner)), now });
    // closed as «Не прошёл BANT» before the deadline = the manager judged it not a lead (user, 16.12.2026, lead 688858:
    // a returning client's message opened a new lead, closed 28 s after the move) — not checked. «Недозвон» isn't
    // exempt: closing on day one must not dodge the calls.
    if (isEarlyJunk(l, r.end)) continue;
    results.push({
      v: RULES_V, id: Number(l.ID), managerId: owner, hasPhone: l.HAS_PHONE === "Y", entry: new Date(entry).toISOString(),
      state: r.state, need: r.need, got: r.got,
      calls: r.calls.map((t) => new Date(t).toISOString()), msgs: r.msgs.map((t) => new Date(t).toISOString()),
      end: r.end ? new Date(r.end).toISOString() : null, contact: r.contact ? new Date(r.contact).toISOString() : null,
    });
  }
  results.sort((a, b) => a.entry.localeCompare(b.entry));
  log(`reglament: ${firstMove.size} moves, ${fresh.length} fetched, ${todo.length} checked, ${kept.size} kept, ${chats.size} chats, ${errors} batch errors`);
  return { updatedAt: new Date(now).toISOString(), since: new Date(since).toISOString(), leads: results };
}
