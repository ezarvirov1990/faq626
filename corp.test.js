import { test } from "node:test";
import assert from "node:assert/strict";
import { corpRules, corpContactNote, CORP_STAGES, collectCorp, datedEntries } from "./corp.js";

const DAY = 864e5;
const HOUR = 3600e3;
const now = Date.parse("2026-11-06T12:00:00+03:00");
const st = Object.fromEntries(CORP_STAGES.map((s) => [s.key, s.id]));
const fresh = [{ at: now - 2 * DAY, text: "Звонок ЛПР в пятницу" }];
const deal = (o) => ({ id: 1, title: "ООО Ромашка", owner: 306916, amount: 0, createdAt: now - 100 * DAY, movedAt: now - 5 * DAY,
  tasks: [now + 3 * DAY], notes: fresh, contacts: [], ...o });
const codes = (r) => r.rules.map((x) => x.code).sort();

test("unknown stage → null", () => {
  assert.equal(corpRules(deal({ stageId: "C41:WON" }), now), null);
});

test("База на проработку: more than 2 months since creation; no task or comment rules", () => {
  assert.deepEqual(codes(corpRules(deal({ stageId: st.base, createdAt: now - 61 * DAY, tasks: [], notes: [] }), now)), ["old"]);
  assert.deepEqual(codes(corpRules(deal({ stageId: st.base, createdAt: now - 59 * DAY, tasks: [], notes: [] }), now)), []);
});

test("Новый клиент: more than a day on the stage", () => {
  assert.deepEqual(codes(corpRules(deal({ stageId: st.new, movedAt: now - 25 * HOUR, tasks: [], notes: [] }), now)), ["notaken"]);
  assert.deepEqual(codes(corpRules(deal({ stageId: st.new, movedAt: now - 23 * HOUR, tasks: [], notes: [] }), now)), []);
});

test("task: none, overdue, without a deadline, due today", () => {
  const r = (tasks) => corpRules(deal({ stageId: st.work, tasks }), now);
  assert.deepEqual(codes(r([])), ["notask"]);
  assert.equal(r([]).task.state, "none");
  assert.deepEqual(codes(r([now - 2 * DAY])), ["taskdue"]);
  assert.equal(r([now - 2 * DAY]).task.state, "due");
  assert.deepEqual(codes(r([null])), ["notask"]);
  assert.match(r([null]).rules[0].text, /нет срока/);
  const today = Date.parse("2026-11-06T09:00:00+03:00");
  assert.deepEqual(codes(r([today])), []);
  assert.equal(r([now + 5 * DAY, now + DAY]).task.next, now + DAY);
});

test("Взят в работу: 30 days max even with a task; middle stages allow it with an actual task", () => {
  assert.deepEqual(codes(corpRules(deal({ stageId: st.work, movedAt: now - 31 * DAY }), now)), ["over"]);
  assert.deepEqual(codes(corpRules(deal({ stageId: st.lpr, movedAt: now - 31 * DAY }), now)), []);
  assert.deepEqual(codes(corpRules(deal({ stageId: st.kp, movedAt: now - 31 * DAY, tasks: [] }), now)), ["notask", "over"]);
  assert.deepEqual(codes(corpRules(deal({ stageId: st.signed, movedAt: now - 29 * DAY, tasks: [] }), now)), ["notask"]);
});

test("comment: fresh within 30 days", () => {
  const r = (notes) => codes(corpRules(deal({ stageId: st.terms, notes }), now));
  assert.deepEqual(r([{ at: now - 29 * DAY, text: "x" }]), []);
  assert.deepEqual(r([{ at: now - 31 * DAY, text: "x" }]), ["nocomment"]);
  assert.deepEqual(r([]), ["nocomment"]);
  assert.equal(corpRules(deal({ stageId: st.terms, notes: [{ at: now - 40 * DAY, text: "a" }, { at: now - 31 * DAY, text: "b" }] }), now).lastNote, now - 31 * DAY);
});

test("Счет выставлен: no time limit, still task and comment", () => {
  assert.deepEqual(codes(corpRules(deal({ stageId: st.invoice, movedAt: now - 90 * DAY }), now)), []);
  assert.deepEqual(codes(corpRules(deal({ stageId: st.invoice, movedAt: now - 90 * DAY, tasks: [], notes: [] }), now)), ["nocomment", "notask"]);
});

test("bases: monthly contact — Bitrix contact or any manager note", () => {
  const r = (o) => corpRules(deal({ stageId: st.partners, movedAt: now - 200 * DAY, ...o }), now);
  assert.deepEqual(codes(r({ contacts: [{ at: now - 10 * DAY, kind: "call" }] })), []);
  assert.deepEqual(codes(r({ contacts: [{ at: now - 40 * DAY, kind: "call" }], notes: [{ at: now - 40 * DAY, text: "Обсудили план" }] })), ["nocomment", "nocontact"]);
  // any fresh note is contact (deal 562425: «Обновление отчета запланировано на 9 декабря»)
  assert.deepEqual(codes(r({ notes: [{ at: now - 5 * DAY, text: "Обновление отчета запланировано на 9 декабря" }] })), []);
  const viaNote = r({ notes: [{ at: now - 5 * DAY, text: "Созвонились, обсудили план на ноябрь" }] });
  assert.deepEqual(codes(viaNote), []);
  assert.deepEqual(viaNote.lastContact, { at: now - 5 * DAY, kind: "note" });
  assert.deepEqual(codes(r({ notes: [{ at: now - 5 * DAY, text: "Не отвечает, недозвон" }] })), ["nocontact"]);
  assert.deepEqual(codes(corpRules(deal({ stageId: st.agents, tasks: [], notes: [] }), now)), ["nocomment", "nocontact", "notask"]);
});

test("corpContactNote: any note is contact unless it says the client wasn't reached", () => {
  assert.equal(corpContactNote("Обновление отчета запланировано на 9 декабря 2026"), true);
  assert.equal(corpContactNote("Отправил договор на подпись юристам"), true);
  assert.equal(corpContactNote("  "), false);
  assert.equal(corpContactNote("Созвонились с ЛПР"), true);
  assert.equal(corpContactNote("Встреча в офисе клиента, договорились о пилоте"), true);
  assert.equal(corpContactNote("Звонил — не берет трубку"), false);
});

test("collectCorp: team, deals, tasks, notes, contacts via the company", async () => {
  const calls = [];
  const deals = [
    { ID: "11", TITLE: "Альфа", STAGE_ID: st.work, ASSIGNED_BY_ID: "306916", DATE_CREATE: "2026-10-01T10:00:00+03:00", MOVED_TIME: "2026-10-20T10:00:00+03:00", OPPORTUNITY: "150000.00", CONTACT_ID: "0", COMPANY_ID: "0" },
    { ID: "12", TITLE: "Бета", STAGE_ID: st.partners, ASSIGNED_BY_ID: "181", DATE_CREATE: "2025-01-01T10:00:00+03:00", MOVED_TIME: "2025-03-01T10:00:00+03:00", OPPORTUNITY: "0", CONTACT_ID: "501", COMPANY_ID: "701" },
  ];
  const bx = {
    portal: "https://x.bitrix24.ru",
    async call(method, body) {
      calls.push(method);
      if (method === "user.get") return { result: [{ ID: "306916", NAME: "Светлана", LAST_NAME: "Камелина" }, { ID: "181", NAME: "Евгений", LAST_NAME: "Зарвиров" }, { ID: "192776", NAME: "Инесса", LAST_NAME: "Ершова" }] };
      if (method === "crm.deal.list") return { result: deals, total: 2 };
      if (method === "voximplant.statistic.get") return { result: [] };
      throw new Error("unexpected " + method);
    },
    async batch(cmds) {
      const out = {};
      for (const [k, q] of Object.entries(cmds)) {
        if (q.startsWith("crm.activity.list") && q.includes("CRM_TASKS_TASK")) out[k] = q.includes("start=0") ? [{ ID: "1", OWNER_ID: "11", DEADLINE: "2026-11-10T19:00:00+03:00" }] : [];
        else if (q.startsWith("crm.timeline.comment.list")) out[k] = q.includes("ENTITY_ID]=11") ? [{ CREATED: "2026-11-01T10:00:00+03:00", COMMENT: "План" }] : [];
        else if (q.startsWith("crm.activity.list") && q.includes("OWNER_TYPE_ID]=4")) out[k] = [{ ID: "9", OWNER_TYPE_ID: "4", OWNER_ID: "701", PROVIDER_ID: "CRM_EMAIL", CREATED: "2026-11-02T10:00:00+03:00", LAST_UPDATED: "2026-11-02T10:00:00+03:00", COMPLETED: "Y" }];
        else if (q.startsWith("crm.item.list") && q.includes("companyId][]=701") && q.includes("start=0")) out[k] = { items: [{ id: 4622, opportunity: 51500, companyId: 701, parentId2: null, begindate: "2026-11-02T03:00:00+03:00" }] };
        else if (q.startsWith("crm.item.list") && q.includes("parentId2") && q.includes("start=0")) out[k] = { items: [{ id: 4622, opportunity: 51500, companyId: 701, parentId2: null, begindate: "2026-11-02T03:00:00+03:00" }, { id: 4700, opportunity: 10000, companyId: 0, parentId2: 11, begindate: "2026-11-03T03:00:00+03:00" }] };
        else if (q.startsWith("crm.item.list")) out[k] = { items: [] };
        else out[k] = [];
      }
      return { out, errors: 0 };
    },
  };
  const r = await collectCorp(bx, now, { pause: 0 });
  assert.deepEqual(r.team.map((m) => m.name), ["Светлана Камелина", "Евгений Зарвиров"]);
  assert.equal(r.items.length, 2);
  const a = r.items.find((x) => x.id === 11), b = r.items.find((x) => x.id === 12);
  assert.equal(a.amount, 150000);
  assert.equal(a.task.next, Date.parse("2026-11-10T19:00:00+03:00"));
  assert.equal(a.lastNote, Date.parse("2026-11-01T10:00:00+03:00"));
  assert.deepEqual(b.lastContact, { at: Date.parse("2026-11-02T10:00:00+03:00"), kind: "email" });
  assert.ok(b.rules.some((x) => x.code === "notask"));
  assert.ok(!b.rules.some((x) => x.code === "nocontact"));
  // invoices «Отправлен клиенту»: by the company or bound to the deal; one invoice counted once in the total
  const nov2 = Date.parse("2026-11-02T03:00:00+03:00"), nov3 = Date.parse("2026-11-03T03:00:00+03:00");
  assert.deepEqual(b.waiting, { sum: 51500, count: 1, since: nov2, invoices: [{ id: 4622, sum: 51500, at: nov2 }] });
  assert.deepEqual(a.waiting, { sum: 10000, count: 1, since: nov3, invoices: [{ id: 4700, sum: 10000, at: nov3 }] });
  assert.deepEqual(r.waiting, { sum: 61500, count: 2 });
});

test("a pinned comment with dated lines: each dated line is an entry of that day; numbers and future plans are not dates", () => {
  const created = Date.parse("2026-11-06T13:35:00+03:00"), now = Date.parse("2026-12-03T10:00:00+03:00");
  const text = "03.12.2026 в ноябре принимали участие в акции Черная Пятница. Продаж их тестов нет.\n\nЛендинг запустили, продаж пока мало. Планируем запуск акции на ЧП.";
  const e = datedEntries(text, created, now);
  assert.equal(e.length, 1);
  assert.equal(e[0].at, Date.parse("2026-12-03T00:00:00+03:00"));
  assert.match(e[0].text, /Лендинг запустили/);
  const two = datedEntries("Итоги встречи[br]25.11 позвонили, договорились о КП\n01.12.26 КП отправлено", created, now);
  assert.deepEqual(two.map((x) => new Date(x.at + 3 * 3600e3).toISOString().slice(0, 10)), ["2026-11-06", "2026-11-25", "2026-12-01"]);
  assert.equal(datedEntries("1.50 млн до конца года\n15.12.2026 созвон по договору", created, now).length, 1);
  assert.equal(datedEntries("", created, now)[0].at, created);
  // the old comment with a fresh dated line counts as a fresh comment
  const r = corpRules({ stageId: "C41:PREPARATION", createdAt: created, movedAt: now - 5 * 864e5, tasks: [now + 864e5], notes: datedEntries(text, created, now), contacts: [] }, now);
  assert.ok(!r.rules.some((x) => x.code === "nocomment"));
});