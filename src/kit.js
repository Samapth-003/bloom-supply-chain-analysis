import { BloomError, formatIST, parseBatch, recordKey, stableStringify, toIST } from "../shared/bloom-core.js";
import { badge, clear, connectFrame, download, errorText, h, mountPage, notice, readFile, saveThroughDashboard, storage, toCSV, toast } from "../shared/bloom-ui.js";
import { flatten, importRows, templateColumns, toRecord } from "./import.js";

/* ------------------------------------------------ records kept on this device */

function openStore(id) {
  return new Promise((done) => {
    try {
      const request = indexedDB.open(`bloom-${id}`, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("kept");
      request.onsuccess = () => done(request.result);
      request.onerror = request.onblocked = () => done(null);
    } catch { done(null); }
  });
}
const settle = (request) => new Promise((done, fail) => { request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });

/* ----------------------------------------------------------------- workspace */

/** Where the page's records come from: sample, official (bundled public figures), device, server, or the dashboard. */
async function createWorkspace({ manifest, rules, bundled }) {
  const ws = new EventTarget();
  const db = await openStore(manifest.id);
  const order = (list) => list.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.uid < b.uid ? 1 : a.uid > b.uid ? -1 : 0));
  const emit = () => ws.dispatchEvent(new Event("change"));
  let server = null, generation = 0;

  const use = (place, records) => { ws.place = place; ws.records = order([...records]); emit(); };
  const keep = async (records) => {
    if (!db) return false;
    try {
      const store = db.transaction("kept", "readwrite").objectStore("kept");
      await settle(records ? store.put(records, "records") : store.delete("records"));
      return true;
    } catch { return false; }
  };
  const merge = (items) => {
    const all = new Map(ws.records.map((r) => [recordKey(r), r]));
    let changed = 0;
    for (const r of items.toReversed()) {
      const k = recordKey(r), old = all.get(k);
      if (old && stableStringify(old) === stableStringify(r)) continue;
      if (old && manifest.immutable) throw new BloomError("CONFLICT", "Saved records cannot be changed here");
      rules.beforeWrite?.(r, (subject, uid) => all.has(JSON.stringify([subject, uid])));
      all.set(k, r);
      changed += 1;
    }
    return { all: [...all.values()], changed };
  };

  ws.reset = async () => { await keep(null); use(bundled.place, bundled.records); };
  ws.add = async (rows) => {
    let received = 0, changed = 0;
    if (ws.place === "frame" && !ws.canSave) throw new BloomError("FORBIDDEN", "Open this function on its own to add records");
    const parts = [];
    for (let i = 0; i < rows.length; i += 5000) parts.push(parseBatch(rules.record, rows.slice(i, i + 5000)));
    if (!parts.length) throw new BloomError("INVALID_INPUT", "There is nothing to add");
    if (ws.place === "frame") return saveThroughDashboard(parts.flat());
    if (ws.place === "server") {
      for (let i = 0; i < parts.length; i += 1) {
        const result = await call("v2/ingest", { method: "POST", body: JSON.stringify(parts[i]) });
        received += result.received; changed += result.changed;
      }
      await load();
      return { received, changed };
    }
    const items = parts.flat();
    const sample = items.filter((r) => r.quality === "sample").length;
    if (sample && sample !== items.length) throw new BloomError("INVALID_INPUT", "Sample and real records cannot be mixed");
    // Trying things out on sample data changes nothing that is kept.
    if (sample) {
      if (ws.place === "device") throw new BloomError("INVALID_INPUT", "Sample records cannot be added to your own data");
      const result = merge(items);
      use("sample", result.all);
      return { received: items.length, changed: result.changed };
    }
    const before = ws.records, place = ws.place;
    if (place === "sample") ws.records = [];
    let result;
    try { result = merge(items); } catch (error) { ws.records = before; throw error; }
    const saved = await keep(result.all);
    use("device", result.all);
    if (!saved) toast("This browser does not allow saving. Your records last until you close the page.");
    return { received: items.length, changed: result.changed, replacedSample: place === "sample" };
  };

  /* A Bloom service on the same address, if there is one. */
  const call = async (path, options = {}) => {
    let response;
    try {
      response = await fetch(path, { ...options, headers: { authorization: `Bearer ${server.key}`, "content-type": "application/json" }, signal: options.signal ?? AbortSignal.timeout(20000) });
    } catch { throw new BloomError("UNAVAILABLE", "The service cannot be reached"); }
    if (options.raw && response.ok) return response;
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new BloomError(data?.error?.code ?? "UNAVAILABLE", data?.error?.message ?? "The service gave no clear answer", data?.error?.details);
    return data;
  };
  const load = async () => {
    const mine = (generation += 1), records = new Map();
    let offset = 0, more = true;
    while (more && offset < 50000) {
      const view = await call(`v2/view?limit=5000&offset=${offset}`);
      for (const r of view.records) records.set(recordKey(r), r);
      offset += 5000; more = view.more;
    }
    if (mine === generation && server) use("server", records.values());
  };
  const follow = async (current) => {
    let wait = 2000;
    while (server === current) {
      try {
        const reader = (await call("v2/stream", { raw: true, signal: current.stop.signal })).body.pipeThrough(new TextDecoderStream()).getReader();
        ws.offline = false; wait = 2000;
        await load();
        for (let text = ""; ;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += value;
          if (text.includes("event: change")) await load();
          text = text.slice(text.lastIndexOf("\n\n") + 1);
        }
      } catch (error) { if (error.code === "UNAUTHENTICATED") return ws.disconnect(); }
      if (server !== current) return undefined;
      ws.offline = true; emit();
      await new Promise((done) => setTimeout(done, wait));
      wait = Math.min(wait * 2, 60000);
    }
    return undefined;
  };
  ws.connect = async (key) => {
    server = { key, stop: new AbortController() };
    try { await load(); } catch (error) { server = null; throw error; }
    try { sessionStorage.setItem(`bloom.key.${manifest.id}`, key); } catch { /* Asked again next time. */ }
    follow(server);
  };
  ws.disconnect = async () => {
    server?.stop.abort(); server = null; generation += 1; ws.offline = false;
    try { sessionStorage.removeItem(`bloom.key.${manifest.id}`); } catch { /* Nothing was kept. */ }
    await ws.start();
  };
  ws.start = async () => {
    let kept = null;
    try { kept = db && await settle(db.transaction("kept").objectStore("kept").get("records")); } catch { /* Treated as empty. */ }
    if (kept?.length) {
      try { return use("device", parseBatchAll(kept)); } catch { toast("Some saved records no longer match this version. They were left out."); }
      const good = kept.filter((r) => { try { rules.record.parse(r); return true; } catch { return false; } });
      if (good.length) return use("device", good);
    }
    return use(bundled.place, bundled.records);
  };
  const parseBatchAll = (rows) => rows.map((r) => rules.record.parse(r));
  ws.fromFrame = (records) => use("frame", records);
  ws.findService = async () => {
    if (!/^https?:$/.test(location.protocol)) return;
    try {
      const response = await fetch("healthz", { signal: AbortSignal.timeout(4000) });
      const about = response.ok ? await response.json() : null;
      if (about?.id !== manifest.id || about.api !== manifest.api) return;
      ws.service = about; emit();
      const key = sessionStorage.getItem(`bloom.key.${manifest.id}`);
      if (key) await ws.connect(key);
    } catch { /* A plain web host has no service. The page works without one. */ }
  };
  ws.records = []; ws.place = bundled.place; ws.service = null; ws.offline = false;
  return ws;
}

/* --------------------------------------------------------------------- forms */

const words = (name) => { const t = name.replace(/([A-Z])/g, " $1").toLowerCase(); return t[0].toUpperCase() + t.slice(1); };
let fieldId = 0;

/** A form made from the record's own rules. `fields` lists what to ask, with plain labels. */
export function recordForm({ rules, fields, defaults = {}, instruments = [], submit = "Add record", onsubmit }) {
  const { properties, required } = rules.record.schema;
  const inputs = new Map(), id = (fieldId += 1);
  const problem = h("div", { "aria-live": "polite" });
  const rows = Object.entries(fields).map(([name, given]) => {
    const f = typeof given === "string" ? { label: given } : given, rule = properties[name] ?? { type: "string" };
    const must = f.required ?? required.includes(name);
    const list = rule.description === "EXCHANGE:SYMBOL" && instruments.length ? `names-${id}` : null;
    const value = defaults[name] ?? "";
    const input = rule.enum ? h("select", { name, required: must }, must ? null : h("option", { value: "" }, "Not given"), rule.enum.map((x) => h("option", { value: x, selected: x === value }, f.names?.[x] ?? x)))
      : rule.type === "boolean" ? h("select", { name }, [["", "Not given"], ["yes", "Yes"], ["no", "No"]].map(([v, t]) => h("option", { value: v }, t)))
        : f.long ? h("textarea", { name, rows: 4, required: must, maxlength: rule.maxLength }, value)
          : h("input", { name, value, required: must, list, autocomplete: "off", maxlength: rule.maxLength ?? null,
            type: rule.format === "date-time" ? "datetime-local" : rule.format === "date" ? "date" : rule.format === "uri" ? "url" : "text",
            inputmode: rule.type === "number" || rule.type === "integer" ? ((rule.minimum ?? rule.exclusiveMinimum ?? -1) < 0 ? "text" : "decimal") : null,
            autocapitalize: list ? "characters" : null, placeholder: f.example ?? null });
    inputs.set(name, { input, f });
    return h("label", { style: f.long ? { "grid-column": "1 / -1" } : null }, h("span", {}, f.label ?? words(name), must ? null : h("span", { class: "muted" }, " (optional)")), input);
  });
  const button = h("button", { class: "primary", type: "submit" }, submit);
  const form = h("form", { class: "stack", novalidate: true, onsubmit: async (event) => {
    event.preventDefault();
    clear(problem);
    const row = {};
    for (const [name, { input, f }] of inputs) {
      input.removeAttribute("aria-invalid");
      if (input.value.trim() !== "") row[f.crore ? `${name} (crore)` : name] = input.value;
    }
    button.disabled = true;
    try {
      for (const [name, { input, f }] of inputs) if (input.required && !input.value.trim()) throw new BloomError("INVALID_INPUT", `${f.label ?? words(name)} is needed`, { field: name });
      await onsubmit(row);
      for (const [name, { input, f }] of inputs) if (!f.keep) input.value = defaults[name] ?? (input.tagName === "SELECT" ? input.options[0].value : "");
    } catch (error) {
      const bad = inputs.get(String(error.details?.field ?? "").replace(/\[.*/, ""))?.input;
      bad?.setAttribute("aria-invalid", "true");
      clear(problem, notice(errorText(error).replace(/^Record 1: /, ""), "error"));
      bad?.focus();
      if (!(error instanceof BloomError)) console.error(error);
    } finally { button.disabled = false; }
  } }, h("div", { class: "form-grid" }, rows), instruments.length ? h("datalist", { id: `names-${id}` }, instruments.map((x) => h("option", { value: x }))) : null, problem, h("div", {}, button));
  return form;
}

/* --------------------------------------------------------------- data section */

const PLACES = {
  sample: "You are looking at invented sample data. Add your own records to replace it.",
  official: "These are figures published by official sources, bundled with this page.",
  device: "Your records are kept in this browser, on this device only.",
  server: "Connected to your Bloom service. Changes appear on every connected device.",
  frame: "These records come from your Bloom dashboard.",
};

function dataPanel({ ws, manifest, rules, form, about, sources = [] }) {
  const status = h("div", { class: "stack" }), actions = h("div", { class: "row" }), connect = h("div", {}), result = h("div", { "aria-live": "polite" });
  const say = (r, note = "") => {
    const text = `${r.received} ${r.received === 1 ? "record" : "records"} read, ${r.changed} new or changed.${r.companies ? ` ${r.companies} new ${r.companies === 1 ? "company was" : "companies were"} added to your list.` : ""}${r.replacedSample ? " The sample data is gone." : ""} ${note}`.trim();
    clear(result, notice(text)); toast(text);
  };
  const picker = h("input", { type: "file", accept: ".csv,.json,text/csv,application/json", class: "sr", tabindex: "-1", "aria-hidden": "true", onchange: async () => {
    const [file] = picker.files;
    picker.value = "";
    if (!file) return;
    try {
      const { rows, note } = importRows(rules, await readFile(file), { now: null });
      say(await ws.add(rows), note);
    } catch (error) { clear(result, notice(errorText(error), "error")); if (!(error instanceof BloomError)) console.error(error); }
  } });
  const name = manifest.repository;
  const draw = () => {
    const fixed = ws.place === "frame" && !ws.canSave;
    formBox?.toggleAttribute("hidden", fixed);
    clear(status, h("p", {}, PLACES[ws.place], ws.place === "frame" && ws.canSave ? " What you add here is saved there." : ""), ws.offline ? notice("The service is not answering. These are the last records received. Trying again.", "warn") : null);
    clear(actions, fixed ? null : h("button", { type: "button", onclick: () => picker.click() }, "Import CSV or JSON"),
      fixed ? null : h("button", { type: "button", class: "plain", onclick: () => download(`${name}-template.csv`, toCSV(templateColumns(rules), []), "text/csv") }, "Blank CSV"),
      ws.records.length ? h("button", { type: "button", class: "plain", onclick: () => { const cols = Object.keys(rules.record.schema.properties).flatMap((k) => (k === "source" ? ["source", "sourceUrl"] : [k])); download(`${name}.csv`, toCSV(cols, ws.records.map(flatten)), "text/csv"); } }, "Download CSV") : null,
      ws.records.length ? h("button", { type: "button", class: "plain", onclick: () => download(`${name}.json`, JSON.stringify(ws.records, null, 1)) }, "Download JSON") : null,
      ws.place === "device" ? h("button", { type: "button", class: "plain", onclick: remove }, "Delete my records") : null,
      ws.place === "server" ? h("button", { type: "button", class: "plain", onclick: () => ws.disconnect() }, "Disconnect") : null);
    if (ws.service && ws.place !== "server" && !connect.firstChild) {
      const key = h("input", { type: "password", name: "key", autocomplete: "current-password", required: true });
      const problem = h("div", { "aria-live": "polite" });
      connect.append(h("form", { class: "stack", onsubmit: async (event) => {
        event.preventDefault(); clear(problem);
        try { await ws.connect(key.value.trim()); } catch (error) { clear(problem, notice(errorText(error), "error")); }
      } }, h("div", { class: "row end" }, h("label", { style: { flex: "1 1 220px" } }, "Service key, shown where you started the service", key), h("button", { type: "submit" }, "Connect")), problem));
    }
    if (ws.place === "server") connect.replaceChildren();
  };
  let armed = 0;
  const remove = async (event) => {
    if (Date.now() - armed > 6000) { armed = Date.now(); event.target.textContent = "Press again to delete"; return; }
    armed = 0;
    await ws.reset(); clear(result, notice("Your records were deleted from this browser."));
  };
  const formBox = form ? h("details", { class: "as-table" }, h("summary", {}, form.title ?? "Add a record by hand"), h("div", { style: { padding: "12px 0" } }, recordForm({ rules, ...form, onsubmit: async (row) => say(await ws.add([toRecord(rules, row, { now: toIST(Date.now()) })])) }))) : null;
  ws.addEventListener("change", draw);
  draw();
  return h("section", { class: "panel", "aria-labelledby": "data-title" }, h("header", {}, h("h2", { id: "data-title" }, "Your data")),
    h("div", { class: "body stack" }, status, actions, picker, result, connect, formBox,
      about || sources.length ? h("details", { class: "as-table" }, h("summary", {}, "Where can real data come from?"), h("div", { class: "stack", style: { "padding-block": "8px" } }, about, sources.map((s) => h("p", {}, h("b", {}, `${s.name}. `), s.terms)))) : null));
}

/* ---------------------------------------------------------------------- page */

/** Starts a function's page. `draw(ws)` fills the page each time the records change. */
export async function startPage({ rules, draw, form, about, sources, places, segment = null }) {
  const loadJson = async (path) => globalThis.BLOOM_FILES?.[path] ?? (await fetch(path)).json();
  const manifest = await loadJson("bloom.json");
  let main = document.querySelector("main");
  main = mountPage({ title: manifest.title, description: manifest.description, segment });
  const body = h("div", { class: "stack", style: { gap: "20px" } }, h("p", { class: "muted" }, "Loading"));
  main.append(body);
  try {
    const official = places?.official ? await loadJson(places.official) : null;
    const bundled = { place: official ? "official" : "sample", records: (official ?? await loadJson("src/sample.json")).map((r) => rules.record.parse(r)) };
    const ws = await createWorkspace({ manifest, rules, bundled });
    let frame = { context: {} };
    let composing = false, waiting = false;
    /** Redraws without disturbing someone who is typing: same field, same cursor, and never in the middle of an Indic or other composed character. */
    const paint = () => {
      if (composing) { waiting = true; return; }
      const active = body.contains(document.activeElement) ? document.activeElement : null;
      const spot = active?.name ? { selector: `${active.tagName.toLowerCase()}[name="${CSS.escape(active.name)}"]`, start: active.selectionStart, end: active.selectionEnd } : null;
      main.setSample(ws.records.some((r) => r.quality === "sample"));
      clear(body, draw(ws, frame.context));
      const again = spot && body.querySelector(spot.selector);
      if (!again) return;
      again.focus({ preventScroll: true });
      try { if (typeof spot.start === "number") again.setSelectionRange(spot.start, spot.end); } catch { /* Not a text field. */ }
    };
    body.addEventListener("compositionstart", () => { composing = true; });
    body.addEventListener("compositionend", () => { composing = false; if (waiting) { waiting = false; setTimeout(paint); } });
    await ws.start();
    paint();
    ws.addEventListener("change", paint);
    main.append(dataPanel({ ws, manifest, rules, form, about, sources }));
    const framed = connectFrame(({ input, context }) => {
      frame = { context: context ?? {} };
      ws.canSave = Boolean(context?.canSave);
      const rows = Array.isArray(input) ? input : input?.records ?? input?.view?.records;
      if (Array.isArray(rows)) ws.fromFrame(rows.map((r) => rules.record.parse(r))); else paint();
    });
    if (!framed) {
      ws.findService();
      if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => { /* Only offline use is lost. */ });
    }
    return ws;
  } catch (error) {
    console.error(error);
    clear(body, notice(`This page could not start. ${errorText(error)}`, "error"));
    return null;
  }
}

/* -------------------------------------------------------------- small pieces */

export const symbol = (key) => key.slice(key.indexOf(":") + 1);
/** Instruments present in the records, most recent first use not needed: alphabetical is easier to scan. */
export const instrumentsOf = (records, pick = (r) => r.instrument) => [...new Set(records.map(pick))].sort();
export const panel = (title, body, { side, flush = false } = {}) => h("section", { class: "panel" }, h("header", {}, h("h2", {}, title), side ?? null), flush ? body : h("div", { class: "body" }, body));
export const choose = (label, options, value, onchange) => h("label", {}, label, h("select", { name: `choose ${label}`, onchange: (e) => onchange(e.target.value) }, options.map((o) => { const [v, t] = Array.isArray(o) ? o : [o, o]; return h("option", { value: v, selected: v === value }, t); })));
export const facts = (pairs) => h("dl", { class: "facts" }, pairs.filter(Boolean).map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", { class: "num" }, v))));
export const sourceLine = (r) => h("p", { class: "small muted" }, "Source: ", sourceLink(r.source), `, ${formatIST(r.at)}`);
export const sourceLink = (source) => (source.url ? h("a", { href: source.url, target: "_blank", rel: "noopener noreferrer" }, source.name) : source.name);
/** Keeps what the reader picked while records refresh around it. */
export const remember = (name, fallback) => ({ get: () => storage.get(name, fallback), set: (v) => storage.set(name, v) });
/** A search box that keeps its focus: only `update` redraws, never the box. */
export const searchBox = (label, value, oninput) => h("label", {}, label, h("input", { type: "search", name: "search", value, autocomplete: "off", oninput: (e) => oninput(e.target.value) }));
export { badge, toCSV };
