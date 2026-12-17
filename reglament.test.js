import { test } from "node:test";
import assert from "node:assert/strict";
import { leadNorm, windowEnd, dayDeadline, isEarlyJunk, spacedCalls, shiftsFrom, DEFAULT_SCHEDULE } from "./reglament.js";

const H = 3600e3, M = 60e3;
const msk = (s) => Date.parse(s + "+03:00");
const S = { tz: 3, from: 10, to: 19, weekdays: true };

test("window: 8 working hours, a late lead carries over to the next shift (and past a weekend)", () => {
  const now = msk("2026-12-20T12:00:00");
  assert.equal(windowEnd(shiftsFrom(S, msk("2026-12-09T10:30:00"), now), msk("2026-12-09T10:30:00")), msk("2026-12-09T18:30:00"));
  assert.equal(windowEnd(shiftsFrom(S, msk("2026-12-09T18:30:00"), now), msk("2026-12-09T18:30:00")), msk("2026-12-10T17:30:00"));
  // Friday 18:00 → Monday 17:00
  assert.equal(windowEnd(shiftsFrom(S, msk("2026-12-11T18:00:00"), now), msk("2026-12-11T18:00:00")), msk("2026-12-14T17:00:00"));
  // taken at night → starts with the shift
  assert.equal(windowEnd(shiftsFrom(S, msk("2026-12-09T23:00:00"), now), msk("2026-12-09T23:00:00")), msk("2026-12-10T18:00:00"));
});

test("deadline: 20:00 MSK of the first shift day with 2+ hours left before it", () => {
  const now = msk("2026-12-20T12:00:00");
  const due = (s, t, w) => dayDeadline(shiftsFrom(s, msk(t), now, w), msk(t));
  assert.equal(due(S, "2026-12-09T10:30:00"), msk("2026-12-09T20:00:00"));
  assert.equal(due(S, "2026-12-09T16:59:00"), msk("2026-12-09T20:00:00")); // 5/2 10–19: 2 h of shift left
  assert.equal(due(S, "2026-12-09T17:30:00"), msk("2026-12-10T20:00:00")); // less than 2 h → next day
  assert.equal(due(S, "2026-12-11T17:30:00"), msk("2026-12-14T20:00:00")); // Friday evening → Monday
  assert.equal(due(S, "2026-12-09T03:00:00"), msk("2026-12-09T20:00:00")); // night → the same day
  const nsk = { tz: 7, from: 10, to: 19, weekdays: true }; // 06–15 MSK
  assert.equal(due(nsk, "2026-12-09T12:30:00"), msk("2026-12-09T20:00:00"));
  assert.equal(due(nsk, "2026-12-09T13:30:00"), msk("2026-12-10T20:00:00"));
  const s22 = { tz: 3, from: 9, to: 21, weekdays: true }; // 2/2 9–21
  assert.equal(due(s22, "2026-12-09T17:59:00"), msk("2026-12-09T20:00:00"));
  assert.equal(due(s22, "2026-12-09T20:51:00"), msk("2026-12-10T20:00:00")); // lead 691616
});

test("JUNK before the deadline is not checked; «Недозвон» is", () => {
  const end = msk("2026-12-10T20:00:00");
  assert.equal(isEarlyJunk({ STATUS_ID: "JUNK", MOVED_TIME: "2026-12-10T14:53:37+03:00" }, end), true);
  assert.equal(isEarlyJunk({ STATUS_ID: "JUNK", MOVED_TIME: "2026-12-11T10:00:00+03:00" }, end), false);
  assert.equal(isEarlyJunk({ STATUS_ID: "4", MOVED_TIME: "2026-12-10T14:53:37+03:00" }, end), false);
});

test("window 2/2: only worked days count; the future is assumed worked", () => {
  const s = { tz: 3, from: 9, to: 21, weekdays: false };
  const entry = msk("2026-12-08T19:00:00"), now = msk("2026-12-20T12:00:00");
  // worked 08, off 09–10, back 11
  assert.equal(windowEnd(shiftsFrom(s, entry, now, new Set(["2026-12-11"])), entry), msk("2026-12-11T15:00:00"));
  // today unknown yet → open window ends today
  const now2 = msk("2026-12-09T08:00:00");
  assert.equal(windowEnd(shiftsFrom(s, entry, now2, new Set()), entry), msk("2026-12-09T15:00:00"));
});

test("calls count only 30+ min apart", () => {
  const t = msk("2026-12-09T10:00:00");
  assert.equal(spacedCalls([t, t + 2 * M, t + 31 * M, t + 40 * M, t + 70 * M]).length, 3);
});

test("leadNorm: phone — 2 spaced calls + 2 messages", () => {
  const entry = msk("2026-12-09T10:00:00"), now = msk("2026-12-10T12:00:00");
  const shifts = shiftsFrom(S, entry, now);
  const calls = [0, 1, 2].map((i) => ({ at: entry + i * H, talk: 0 }));
  const ok = leadNorm({ entry, hasPhone: true, calls, human: [entry + 5 * M, entry + 3 * H], shifts, now });
  assert.equal(ok.state, "ok");
  const miss = leadNorm({ entry, hasPhone: true, calls: calls.slice(0, 1), human: [entry + 5 * M, entry + 3 * H], shifts, now });
  assert.deepEqual([miss.state, miss.got], ["miss", { calls: 1, msgs: 2 }]);
  // three calls in a row = one attempt
  const burst = leadNorm({ entry, hasPhone: true, calls: [0, 1, 2].map((i) => ({ at: entry + i * M, talk: 0 })), human: [entry, entry + H], shifts, now });
  assert.equal(burst.got.calls, 1);
  // after the window doesn't count
  const late = leadNorm({ entry, hasPhone: true, calls: [...calls.slice(0, 1), { at: entry + 12 * H, talk: 0 }], human: [entry, entry + H], shifts, now });
  assert.equal(late.state, "miss");
  // the call that moved the lead (seconds before) counts
  const before = leadNorm({ entry, hasPhone: true, calls: [{ at: entry - 30e3, talk: 0 }, ...calls.slice(1)], human: [entry, entry + H], shifts, now });
  assert.equal(before.got.calls, 3);
});

test("leadNorm: no phone — 2 messages; contact waives; open while the window runs", () => {
  const entry = msk("2026-12-09T10:00:00"), now = msk("2026-12-10T12:00:00");
  const shifts = shiftsFrom(S, entry, now);
  assert.equal(leadNorm({ entry, hasPhone: false, human: [entry, entry + M], shifts, now }).state, "ok");
  assert.equal(leadNorm({ entry, hasPhone: false, human: [entry], shifts, now }).state, "miss");
  assert.equal(leadNorm({ entry, hasPhone: false, human: [entry], client: [entry + H], shifts, now }).state, "contact");
  assert.equal(leadNorm({ entry, hasPhone: true, calls: [{ at: entry + H, talk: 120 }], shifts, now }).state, "contact");
  assert.equal(leadNorm({ entry, hasPhone: true, contactAt: entry + 2 * H, shifts, now }).state, "contact");
  // a client message before the move is not a reply
  assert.equal(leadNorm({ entry, hasPhone: false, client: [entry - H], shifts, now }).state, "miss");
  const open = leadNorm({ entry, hasPhone: true, calls: [{ at: entry, talk: 0 }], shifts, now: entry + 2 * H });
  assert.deepEqual([open.state, open.end], ["open", msk("2026-12-09T20:00:00")]);
  assert.ok(DEFAULT_SCHEDULE.weekdays);
});
