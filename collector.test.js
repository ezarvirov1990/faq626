import test from "node:test";
import assert from "node:assert/strict";
import { parseDealPipelines, skipStageIds, mergeDealPipelines, silenceStart, waitingAfter, loadConfig, inWorkLead, notARequest } from "./collector.js";

test("client waits: a connected call answers, a failed outgoing call is only an attempt", () => {
  const wrote = Date.parse("2026-10-01T09:00:00+03:00");
  const call = (time, type, dur, code) => ({ CALL_START_DATE: time, CALL_TYPE: type, CALL_DURATION: dur, CALL_FAILED_CODE: code });
  assert.deepEqual(waitingAfter(wrote, []), { waiting: true, attemptAt: null });
  assert.deepEqual(waitingAfter(wrote, [call("2026-10-01T10:15:00+03:00", "1", "0", "603")]),
    { waiting: true, attemptAt: Date.parse("2026-10-01T10:15:00+03:00") });
  assert.equal(waitingAfter(wrote, [call("2026-10-01T10:15:00+03:00", "1", "95", "200")]).waiting, false);
  assert.equal(waitingAfter(wrote, [call("2026-10-01T10:20:00+03:00", "2", "40", "200")]).waiting, false); // client called in, we talked
  // a conversation before the client's message doesn't answer it
  assert.equal(waitingAfter(wrote, [call("2026-10-01T08:00:00+03:00", "1", "95", "200")]).waiting, true);
});

test("returning client: a new lead's silence starts at its creation, not at the old chat's last touch", () => {
  const may = Date.parse("2026-05-22T10:11:00+03:00"), created = Date.parse("2026-09-30T21:14:00+03:00");
  assert.equal(silenceStart("lead", may, created), created);
  assert.equal(silenceStart("lead", created + 3600e3, created), created + 3600e3); // touched after creation
  assert.equal(silenceStart("lead", 0, created), created); // never touched
  assert.equal(silenceStart("deal", may, created), may); // deals keep the real silence
});

const pipe = (id, open, slow = false) => ({ id, title: "P" + id, thresholdHours: 720, totalOpen: Object.values(open).reduce((a, n) => a + n, 0), openByManager: open, slow });
const item = (id, pipeline, silentSince) => ({ id, pipeline, silentSince, managerId: 1 });

test("fast collection carries slow pipelines over from the previous snapshot", () => {
  const prev = { views: { deals: {
    pipelines: [pipe(27, { 1: 5 }), pipe(65, { 9: 7 }, true)],
    items: [item(1, 27, "2026-08-01"), item(2, 65, "2026-07-01")],
    extraManagers: [{ id: 9, name: "Юлия" }],
  } } };
  const fresh = { views: { leads: { items: [] }, deals: {
    title: "В2С", pipelines: [pipe(27, { 1: 4 })], openByManager: { 1: 4 }, totalOpen: 4, items: [item(3, 27, "2026-08-15")], extraManagers: [],
  } } };
  const d = mergeDealPipelines(fresh, prev).views.deals;
  assert.deepEqual(d.pipelines.map((p) => p.id), [27, 65]);
  assert.deepEqual(d.items.map((x) => x.id), [2, 3]); // old main-pipeline item 1 is replaced by the fresh ones
  assert.deepEqual(d.openByManager, { 1: 4, 9: 7 });
  assert.equal(d.totalOpen, 11);
  assert.deepEqual(d.extraManagers.map((m) => m.id), [9]);
});

test("fast collection keeps today's feed events of other pipelines' people", () => {
  const today = Date.parse("2026-09-30T00:00:00+03:00");
  const ev = (key, managerId, at) => ({ key, managerId, at, kind: "msg" });
  const prev = {
    views: { deals: { pipelines: [pipe(27, {}), pipe(65, {}, true)], items: [], extraManagers: [{ id: 9, name: "Юлия" }] } },
    activity: { since: new Date(today).toISOString(), events: [ev("msg:1", 9, today + 1e3), ev("msg:2", 1, today + 2e3), ev("msg:0", 9, today - 1e3)] },
  };
  const fresh = {
    views: { deals: { pipelines: [pipe(27, {})], items: [], extraManagers: [{ id: 9, name: "Юлия" }] } },
    activity: { since: new Date(today).toISOString(), events: [ev("msg:3", 1, today + 3e3)] },
  };
  const keys = mergeDealPipelines(fresh, prev).activity.events.map((e) => e.key).sort();
  assert.deepEqual(keys, ["msg:1", "msg:3"]); // main-group events come fresh; yesterday's are dropped
});

test("nothing to carry over: fresh snapshot stays as is", () => {
  const fresh = { views: { deals: { pipelines: [pipe(27, {}), pipe(65, {}, true)], items: [] } } };
  assert.equal(mergeDealPipelines(fresh, { views: { deals: { pipelines: [pipe(27, {})], items: [] } } }), fresh);
  assert.equal(mergeDealPipelines(fresh, null), fresh);
});

test("pipelines by default: main B2C sales plus upsell and GenConf for the upsell group", () => {
  const p = parseDealPipelines({});
  assert.deepEqual(p.map((x) => [x.id, x.days]), [[27, 30], [65, 14], [53, 30]]);
  assert.equal(p[0].departments, undefined); // main pipeline uses DEPARTMENTS
  assert.deepEqual(p[1].departments, [206]);
  assert.ok(p[1].excludeUsers.includes(77)); // the head isn't listed in upsell pipelines
});

test("main pipeline still follows DEAL_CATEGORY_ID and DEAL_THRESHOLD_DAYS", () => {
  const [main] = parseDealPipelines({ DEAL_CATEGORY_ID: "41", DEAL_THRESHOLD_DAYS: "20" });
  assert.deepEqual([main.id, main.days], [41, 20]);
});

test("DEAL_PIPELINES replaces the defaults", () => {
  assert.deepEqual(parseDealPipelines({ DEAL_PIPELINES: '[{"id":1,"days":5}]' }), [{ id: 1, days: 5 }]);
});

test("GenConf stages after the ticket purchase are skipped", () => {
  const stages = {
    "C53:NEW": "Новая заявка", "C53:PREPARATION": "Готов оплачивать",
    "C53:1": "Купили билет оффлайн", "C53:2": "Купили билет онлайн", "C53:3": "Подтвердили визит", "C53:4": "Посетил мероприятие",
  };
  const genconf = parseDealPipelines({}).find((x) => x.id === 53);
  assert.deepEqual([...skipStageIds(stages, genconf.skipStages)].sort(), ["C53:1", "C53:2", "C53:3", "C53:4"]);
  assert.equal(skipStageIds(stages).size, 0);
});

test("home group: Самусевич defaults to НСК, env overrides or clears it", () => {
  assert.deepEqual(loadConfig({}).homeDepartment, { 77: 198 });
  assert.deepEqual(loadConfig({ HOME_DEPARTMENT: "77:256, 5:198" }).homeDepartment, { 77: 256, 5: 198 });
  assert.deepEqual(loadConfig({ HOME_DEPARTMENT: "" }).homeDepartment, {});
});

test("inWorkLead: last outgoing call, stage entry time, phone", () => {
  const it = { ID: "5", HAS_PHONE: "Y", DATE_CREATE: "2026-12-01T10:00:00+03:00", MOVED_TIME: "2026-12-02T11:00:00+03:00" };
  const calls = [
    { DIRECTION: "1", START_TIME: "2026-12-09T09:00:00+03:00", CREATED: "2026-12-09T09:00:00+03:00" },
    { DIRECTION: "2", START_TIME: "2026-12-08T15:00:00+03:00", CREATED: "2026-12-08T15:01:00+03:00" },
  ];
  const today = Date.parse("2026-12-09T00:00:00+03:00");
  assert.deepEqual(inWorkLead(it, calls, 7, today), {
    id: 5, managerId: 7, hasPhone: true, created: "2026-12-01T07:00:00.000Z", moved: "2026-12-02T08:00:00.000Z",
    lastCall: "2026-12-08T12:00:00.000Z", prevCall: "2026-12-08T12:00:00.000Z",
  });
  // called today too: lastCall is today's, prevCall the latest one before today
  const both = inWorkLead(it, [{ DIRECTION: "2", START_TIME: "2026-12-09T10:00:00+03:00" }, ...calls], 7, today);
  assert.equal(both.lastCall, "2026-12-09T07:00:00.000Z");
  assert.equal(both.prevCall, "2026-12-08T12:00:00.000Z");
  const r = inWorkLead({ ID: "6", HAS_PHONE: "N", DATE_CREATE: "2026-12-01T10:00:00+03:00" }, [], 7, today);
  assert.equal(r.prevCall, null);
  assert.equal(r.lastCall, null);
  assert.equal(r.moved, "2026-12-01T07:00:00.000Z");
  assert.equal(r.hasPhone, false);
});

test("notARequest: Wazzup stub, thanks and story mentions don't make the client wait", () => {
  for (const t of ["Вам что-то прислали. Такой формат сообщений пока не поддерживается. Попросите собеседника отправить информацию", "Спасибо", "Хорошо, спасибо", "Спасмбо!", "ок 👍", "You mentioned in the story"])
    assert.equal(notARequest(t), true, t);
  for (const t of ["Спасибо, а сколько стоит?", "Я с другого номера оплачиваю", "Да", "Жду", "Спасибо, да, конечно", "не звоните мне"])
    assert.equal(notARequest(t), false, t);
});
