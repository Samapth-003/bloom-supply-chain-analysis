import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseBatch, parseManifest } from "../shared/bloom-core.js";
import { createService, listen } from "../shared/bloom-service.js";
import * as rules from "../src/index.js";

const root = join(import.meta.dirname, ".."), read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const manifest = read("bloom.json"), sample = read("src/sample.json"), key = "k".repeat(40);

async function start(t, options = {}) {
  const service = await createService({ manifest, rules, sample, root, key, mode: "sample", ...options });
  const port = await listen(service.server, 0);
  t.after(() => service.stop());
  return (path, init = {}) => fetch(`http://127.0.0.1:${port}/${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...init.headers } });
}

test("the manifest and sample data follow the contract", () => {
  parseManifest(manifest);
  assert.equal(manifest.version, read("package.json").version);
  const records = parseBatch(rules.record, sample);
  assert.equal(records.length, sample.length);
  assert.ok(records.every((r) => r.quality === "sample"));
});

test("the summary does not depend on the order of the input", () => {
  const a = rules.summarize(parseBatch(rules.record, sample)), b = rules.summarize(parseBatch(rules.record, sample.toReversed()));
  assert.deepEqual(a, b);
  rules.summarize([]);
});

test("the service answers, protects data and ignores repeats", async (t) => {
  const call = await start(t);
  assert.equal((await (await call("healthz")).json()).id, manifest.id);
  assert.equal((await call("v2/view", { headers: { authorization: "" } })).status, 401);
  const view = await (await call("v2/view?limit=5000")).json();
  assert.equal(view.total, sample.length);
  assert.deepEqual(view.summary, JSON.parse(JSON.stringify(rules.summarize(parseBatch(rules.record, sample)))));
  const again = await call("v2/ingest", { method: "POST", body: JSON.stringify(sample) });
  assert.deepEqual(await again.json(), { received: sample.length, changed: 0 });
  const broken = await call("v2/ingest", { method: "POST", body: JSON.stringify([{ ...sample[0], uid: "new-1" }, { ...sample[0], uid: "new-2", at: "yesterday" }]) });
  assert.equal(broken.status, 422);
  assert.equal((await (await call("v2/view?limit=1")).json()).total, sample.length, "a bad batch must save nothing");
});

test("the page and every file it needs are served, and nothing else", async (t) => {
  const call = await start(t);
  const worker = readFileSync(join(root, "sw.js"), "utf8"), files = JSON.parse(/const FILES = (\[[^;]+\]);/.exec(worker)[1]);
  for (const file of files) {
    assert.ok(file === "./" || existsSync(join(root, file)), file);
    assert.equal((await call(file === "./" ? "" : file)).status, 200, file);
  }
  for (const secret of ["package.json", "server.js", ".data/live.db", "test/service.test.js", "src/..%2fserver.js"]) assert.equal((await call(secret)).status, 404, secret);
});
