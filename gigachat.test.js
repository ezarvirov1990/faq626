import { test } from "node:test";
import assert from "node:assert/strict";
import { createGigaChat } from "./gigachat.js";

const fake = (paid) => {
  const asked = [];
  const fetchImpl = async (url, opt) => {
    if (url.includes("/oauth")) return { ok: true, status: 200, json: async () => ({ access_token: "t", expires_at: Date.now() + 1800e3 }) };
    const model = JSON.parse(opt.body).model;
    asked.push(model);
    if (!paid.has(model)) return { ok: false, status: 402, json: async () => ({ message: "Payment Required" }) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "ответ " + model } }], usage: {} }) };
  };
  return { asked, giga: createGigaChat({ authKey: "k", fetchImpl }) };
};

test("a Max model without balance falls back to Pro; a paid Max is used as is", async () => {
  const a = fake(new Set(["GigaChat-2-Pro"]));
  const r = await a.giga.complete("q", { model: "GigaChat-2-Max" });
  assert.equal(r.model, "GigaChat-2-Pro");
  assert.deepEqual(a.asked, ["GigaChat-2-Max", "GigaChat-2-Pro"]);
  const b = fake(new Set(["GigaChat-2-Max"]));
  assert.equal((await b.giga.complete("q", { model: "GigaChat-2-Max" })).model, "GigaChat-2-Max");
  const c = fake(new Set());
  await assert.rejects(c.giga.complete("q", { model: "GigaChat-2-Pro" }), / 402:/);
});
