import test from "node:test";
import assert from "node:assert/strict";
import { planCounts, recordPlan, daySummary, shiftStart } from "./planday.js";

const at = (s) => Date.parse(s);
const MSK_NOON = at("2026-12-18T12:00:00+03:00");
const snap = {
  managers: [{ id: 1, name: "А", group: "Группа продаж B2C МСК" }, { id: 2, name: "Б", group: "Группа продаж B2C НСК" }],
  views: {
    leads: {
      waiting: [{ id: 10, managerId: 1, since: "2026-12-18T10:00:00+03:00" }, { id: 11, managerId: 1, since: "2026-12-18T11:30:00+03:00" }],
      items: [{ id: 10, managerId: 1 }, { id: 12, managerId: 1 }],
      inWork: [{ id: 13, managerId: 1, hasPhone: true, lastCall: "2026-12-17T15:00:00+03:00" }, { id: 14, managerId: 1, hasPhone: true, lastCall: "2026-12-18T09:00:00+03:00" }, { id: 15, managerId: 1, hasPhone: false }],
    },
    deals: { rules: { plan: [
      { id: 20, managerId: 1, stage: "ready", payDate: null, taskDue: "2026-12-16T10:00:00+03:00", hasTask: true },
      { id: 21, managerId: 1, stage: "need", payDate: null, taskDue: "2026-12-18T15:00:00+03:00", hasTask: true },
      { id: 22, managerId: 1, stage: "need", payDate: null, taskDue: null, hasTask: false },
      { id: 23, managerId: 2, stage: "push", payDate: "2026-12-19T00:00:00+03:00", taskDue: "2026-12-20T10:00:00+03:00", hasTask: true },
    ], items: [] } },
  },
};
const reglament = { leads: [{ id: 30, managerId: 1, state: "open", end: "2026-12-18T20:00:00+03:00" }, { id: 31, managerId: 1, state: "open", end: "2026-12-19T20:00:00+03:00" }, { id: 32, managerId: 1, state: "miss", end: "2026-12-18T20:00:00+03:00" }] };
const undelivered = { items: [{ entity: "deal", id: 21, managerId: 1, at: "2026-12-18T09:00:00+03:00" }, { entity: "lead", id: 33, managerId: 1, at: "2026-12-17T19:00:00+03:00" }] };

test("planCounts mirrors the page's six steps: each card once, in its first step, with urgency", () => {
  const c = planCounts({ snap, reglament, undelivered, now: MSK_NOON });
  const s = c[1];
  assert.deepEqual(s[0].keys, ["lead:10", "lead:11", "deal:21"]);
  assert.deepEqual(s[0].urgent, ["lead:10"]);
  assert.deepEqual(s[1].keys, ["lead:30"]);
  assert.deepEqual(s[2].keys, ["deal:20"]);
  assert.deepEqual(s[2].urgent, ["deal:20"]); // after 11:00
  assert.deepEqual(s[3].keys, ["deal:22"]); // 20 is already in step 3, 21 in step 1
  assert.deepEqual(s[4].keys, ["lead:12"]); // 10 is in chats
  assert.deepEqual(s[5].keys, ["lead:13"]);
  assert.equal(c[2].every((x) => x.keys.length === 0), true);
});

test("shiftStart: НСК 10:00 local is 06:00 MSK, МСК 2/2 9:00, no schedule 10:00 MSK", () => {
  const d = at("2026-12-18T00:00:00+03:00");
  assert.equal(shiftStart({ tz: 7, from: 10 }, d), at("2026-12-18T06:00:00+03:00"));
  assert.equal(shiftStart({ tz: 3, from: 9 }, d), at("2026-12-18T09:00:00+03:00"));
  assert.equal(shiftStart(undefined, d), at("2026-12-18T10:00:00+03:00"));
});

test("recordPlan keeps the first computation after the shift start as morning and the latest as evening", () => {
  const managers = snap.managers;
  const schedules = { 1: { tz: 3, from: 9 } };
  const c = (keys) => ({ 1: [{ keys, urgent: [] }, ...Array(5).fill(0).map(() => ({ keys: [], urgent: [] }))] });
  let r = recordPlan(null, c(["lead:1"]), { now: at("2026-12-18T08:45:00+03:00"), managers, schedules });
  assert.equal(r.managers[1].morning, undefined);
  r = recordPlan(r, c(["lead:1", "lead:2"]), { now: at("2026-12-18T09:05:00+03:00"), managers, schedules, events: [{ managerId: 1, kind: "call", outgoing: true }, { managerId: 1, kind: "msg" }, { managerId: 1, kind: "call", outgoing: false }] });
  r = recordPlan(r, c(["lead:2", "lead:3"]), { now: at("2026-12-18T23:50:00+03:00"), managers, schedules });
  assert.equal(r.day, "2026-12-18");
  const sum = daySummary(r.managers[1]);
  assert.equal(sum.morningTotal, 2);
  assert.equal(sum.eveningTotal, 2);
  assert.equal(sum.closed, 1);
  assert.equal(sum.added, 1);
  assert.equal(sum.left, 1);
  const next = recordPlan(r, c([]), { now: at("2026-12-19T00:05:00+03:00"), managers, schedules });
  assert.equal(next.day, "2026-12-19");
  assert.equal(next.managers[1].morning, undefined);
});

test("planCounts: deals where the client waits go to chats; a call after a failed send or a task ahead clears a card", () => {
  const s2 = JSON.parse(JSON.stringify(snap));
  s2.views.deals.waiting = [{ id: 40, managerId: 1, since: "2026-12-18T08:00:00+03:00" }];
  s2.views.deals.rules.plan[0].taskAhead = true; // deal 20: pay date empty, but a task ahead
  const und = { items: [{ entity: "deal", id: 21, managerId: 1, at: "2026-12-18T09:00:00+03:00", calledAt: "2026-12-18T09:30:00+03:00" }] };
  const c = planCounts({ snap: s2, reglament, undelivered: und, now: MSK_NOON })[1];
  assert.deepEqual(c[0].keys, ["lead:10", "lead:11", "deal:40"]);
  assert.deepEqual(c[0].urgent, ["lead:10", "deal:40"]);
  assert.deepEqual(c[2].keys, []);
  assert.ok(c[3].keys.includes("deal:21"));
});
