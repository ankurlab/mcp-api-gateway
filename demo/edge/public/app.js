// MCP Gateway live demo: a small real MCP client in the browser.
// Upstream data is untrusted: the DOM is built with textContent only (no innerHTML with data), and image
// URLs are only ever built from validated integers.
"use strict";

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

const state = {
  catalog: null,
  key: sessionStorage.getItem("demo-access-key") || "",
  persona: null,
  token: null,
  claims: null,
  allowed: new Set(),
  tool: null,
  rpcId: 0,
  jsonMode: false,
};

const ORIGIN = location.origin;
const MCP_URL = `${ORIGIN}/mcp`;

// ------------------------------------------------------------------------------------------ examples

const EXAMPLES = {
  open_meteo__forecast: () => ({ latitude: 23.81, longitude: 90.41, current: ["temperature_2m", "apparent_temperature", "wind_speed_10m", "weather_code"], daily: ["temperature_2m_max", "temperature_2m_min", "precipitation_sum"], timezone: "auto", forecast_days: 7 }),
  worldbank__get_indicator: () => ({ country_code: "BD", indicator: "SP.POP.TOTL", mrv: 12 }),
  worldbank__get_country: () => ({ country_code: "JP" }),
  worldbank__list_countries: () => ({ region: "SAS", per_page: 20 }),
  openlibrary__search_books: () => ({ q: "the left hand of darkness", limit: 8, fields: "key,title,author_name,first_publish_year,cover_i,edition_count" }),
  openlibrary__search_authors: () => ({ q: "ursula k le guin", limit: 5 }),
  openlibrary__get_work: () => ({ work_id: "OL893414W" }),
  openlibrary__get_author: () => ({ author_id: "OL79034A" }),
  openlibrary__get_edition_by_isbn: () => ({ isbn: "9780441013593" }),
  openlibrary__get_subject: () => ({ subject: "science_fiction", limit: 8 }),
  pokeapi__get_pokemon: () => ({ id_or_name: "pikachu" }),
  pokeapi__list_pokemon: () => ({ limit: 24, offset: 0 }),
  pokeapi__get_type: () => ({ id_or_name: "electric" }),
  pokeapi__get_pokemon_species: () => ({ id_or_name: "bulbasaur" }),
  pokeapi__get_ability: () => ({ id_or_name: "static" }),
  petstore__find_pets_by_status: () => ({ status: "available" }),
  petstore__find_pets_by_tags: () => ({ tags: ["tag1"] }),
  petstore__get_pet: () => ({ petId: 10 }),
  petstore__get_inventory: () => ({}),
  petstore__get_order: () => ({ orderId: 3 }),
  petstore__add_pet: () => ({ body: { id: 1e6 + Math.floor(Math.random() * 9e6), name: "Mochi", photoUrls: [], status: "available", category: { id: 1, name: "Dogs" } } }),
  petstore__update_pet: () => ({ body: { id: 10, name: "Doggie v2", photoUrls: [], status: "pending" } }),
  petstore__update_pet_with_form: () => ({ petId: 10, name: "Rex", status: "sold" }),
  petstore__place_order: () => ({ body: { id: 1e6 + Math.floor(Math.random() * 9e6), petId: 10, quantity: 1, status: "placed", complete: false } }),
  petstore__delete_pet: () => ({ petId: 10 }),
  petstore__delete_order: () => ({ orderId: 3 }),
};

// ------------------------------------------------------------------------------------------ utils

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 2200);
}

function decodeJwt(token) {
  try {
    const p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(p))));
  } catch { return null; }
}

/** Syntax-highlighted JSON as DOM nodes (safe: text nodes only). */
function jsonNodes(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const frag = document.createDocumentFragment();
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  let m;
  const max = 200_000;
  const src = text.length > max ? text.slice(0, max) + "\n…" : text;
  while ((m = re.exec(src))) {
    if (m.index > last) frag.append(src.slice(last, m.index));
    if (m[1]) {
      frag.append(h("span", { class: m[2] ? "j-key" : "j-str", text: m[1] }));
      if (m[2]) frag.append(m[2]);
    } else if (m[3]) frag.append(h("span", { class: "j-bool", text: m[3] }));
    else if (m[4]) frag.append(h("span", { class: "j-null", text: m[4] }));
    else frag.append(h("span", { class: "j-num", text: m[5] }));
    last = re.lastIndex;
  }
  frag.append(src.slice(last));
  return frag;
}

function setCode(el, value) {
  el.replaceChildren(jsonNodes(value));
}

const fmt = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const isInt = (v) => Number.isInteger(v) && v >= 0 && v < 1e9;

// ------------------------------------------------------------------------------------------ MCP client

async function mcp(method, params, { record = false } = {}) {
  const body = { jsonrpc: "2.0", id: ++state.rpcId, method, params };
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${state.token}`, "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (record) {
    const shown = JSON.parse(JSON.stringify(body));
    setCode($("#raw-req"), `POST /mcp HTTP/1.1\nAuthorization: Bearer ${state.token.slice(0, 18)}…\nContent-Type: application/json\n\n${JSON.stringify(shown, null, 2)}`);
    setCode($("#raw-res"), `HTTP/1.1 ${res.status}\n\n${JSON.stringify(data, null, 2)}`);
  }
  if (res.status === 401) throw Object.assign(new Error("Session expired"), { status: 401 });
  if (!data) throw new Error(`HTTP ${res.status}`);
  if (data.error) throw Object.assign(new Error(data.error.message), { rpc: data.error });
  return data.result;
}

// ------------------------------------------------------------------------------------------ boot

async function boot() {
  $("#mcp-url").textContent = MCP_URL;
  fillConnect();
  wireStatic();
  wireAccess();
  try {
    const res = await fetch("/api/demo/catalog");
    state.catalog = await res.json();
  } catch {
    const s = $("#edge-status");
    s.classList.add("bad");
    s.lastElementChild.textContent = "offline";
    return;
  }
  const c = state.catalog;
  const s = $("#edge-status");
  s.classList.add("ok");
  s.lastElementChild.textContent = `edge · ${c.tools.length} tools`;
  $('[data-stat="apis"]').textContent = Object.keys(c.apis).length;
  $('[data-stat="tools"]').textContent = c.tools.length;
  $('[data-stat="rules"]').textContent = c.policy.rules.length;
  if (c.access?.contact_url) $$('a[href="https://ankurlabs.com"]').forEach((a) => { a.href = c.access.contact_url; });
  renderAccess();
  renderPersonas();
  renderCatalog();
  renderMatrix();
  renderRules();
  // Deep links: ?persona=alice&tool=open_meteo__forecast&run=1
  const q = new URLSearchParams(location.search);
  const first = q.get("persona");
  if (first && c.personas.some((p) => p.id === first)) {
    await selectPersona(first);
    const tool = q.get("tool");
    if (tool && c.tools.some((t) => t.name === tool)) {
      showTool(tool);
      if (q.get("run") === "1") $("#tool-form").requestSubmit();
    }
  }
}

// ------------------------------------------------------------------------------------------ personas

function allowedCount(p) {
  return Object.values(p.decisions).filter((d) => d.effect === "allow").length;
}

function renderPersonas() {
  const total = state.catalog.tools.length;
  const root = $("#personas");
  root.replaceChildren(...state.catalog.personas.map((p) => {
    const n = allowedCount(p);
    const fill = h("span");
    fill.style.width = `${(n / total) * 100}%`;
    return h("button", { class: "persona", role: "radio", "aria-checked": "false", dataset: { id: p.id }, onclick: () => selectPersona(p.id), type: "button" },
      h("div", { class: "persona-top" },
        h("span", { class: "avatar", dataset: { persona: p.id }, text: p.name[0] }),
        h("div", {}, h("div", { class: "persona-name", text: p.name }), h("div", { class: "persona-title", text: p.title }))),
      h("div", { class: "persona-roles" }, p.roles.length ? p.roles.map((r) => h("span", { class: "role", text: r })) : h("span", { class: "role", text: "no roles" })),
      h("div", { class: "meter" }, fill),
      h("div", { class: "persona-foot" }, h("span", { text: "tools visible" }), h("strong", { text: n })),
    );
  }));
}

// ------------------------------------------------------------------------------------------ access key

function renderAccess(error = "") {
  const unlocked = Boolean(state.key);
  const form = $("#access-form");
  form.classList.toggle("unlocked", unlocked);
  form.classList.toggle("error", Boolean(error));
  $("#access-input").hidden = unlocked;
  $("#access-ok").hidden = !unlocked;
  $("#access-title").textContent = error ? error : unlocked ? "Access key saved for this tab" : "The live demo is invite-only";
  $("#personas").classList.toggle("locked", !unlocked);
}

function setKey(key) {
  state.key = key;
  if (key) sessionStorage.setItem("demo-access-key", key);
  else sessionStorage.removeItem("demo-access-key");
}

function wireAccess() {
  $("#access-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("#access-key").value.trim();
    if (!v) return;
    setKey(v);
    $("#access-key").value = "";
    renderAccess();
    selectPersona(state.persona?.id || state.catalog.personas[0].id);
  });
  $("#access-forget").addEventListener("click", () => {
    setKey("");
    state.token = null;
    renderAccess();
    $("#access-key").focus();
  });
}

async function selectPersona(id) {
  const p = state.catalog.personas.find((x) => x.id === id);
  if (!p) return;
  if (!state.key) {
    renderAccess("Enter your access key first");
    $("#access-key").focus();
    $("#access-form").scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  $$(".persona").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.id === id)));
  state.persona = p;
  try {
    const res = await fetch("/api/demo/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ persona: id, key: state.key }) });
    const data = await res.json();
    if (res.status === 401 && data.error === "invalid_access_key") {
      setKey("");
      state.token = null;
      $$(".persona").forEach((b) => b.setAttribute("aria-checked", "false"));
      renderAccess("That access key isn't valid");
      $("#access-key").focus();
      return;
    }
    if (!res.ok) throw new Error(data.error_description || data.error || `HTTP ${res.status}`);
    state.token = data.access_token;
    state.claims = decodeJwt(state.token);
    await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-gateway-demo-web", version: "1.0" } });
    const list = await mcp("tools/list", {});
    const before = state.allowed;
    state.allowed = new Set(list.tools.map((t) => t.name));
    renderSession();
    $("#empty-title").textContent = list.tools.length ? `${p.name} can use ${list.tools.length} tools. Pick one.` : `${p.name} has no tools. Pick a blocked one to see what happens.`;
    renderCatalog(before);
    fillConnect();
    if (state.tool) showTool(state.tool.name);
    toast(`Signed in as ${p.name}: tools/list returned ${list.tools.length} tool${list.tools.length === 1 ? "" : "s"}`);
  } catch (e) {
    toast(`Sign-in failed: ${e.message}`);
  }
}

function renderSession() {
  const p = state.persona;
  const c = state.claims || {};
  $("#session").hidden = false;
  const av = $("#session-avatar");
  av.dataset.persona = p.id;
  av.textContent = p.name[0];
  $("#session-name").textContent = `${p.name} · ${p.title}`;
  const mins = c.exp ? Math.round((c.exp * 1000 - Date.now()) / 60000) : 60;
  $("#session-detail").textContent = ` — ${p.blurb} Token expires in ${mins} min.`;
  $("#session-claims").replaceChildren(jsonNodes(c));
}

// ------------------------------------------------------------------------------------------ catalog

function toolsByApi() {
  const groups = new Map();
  for (const t of state.catalog.tools) {
    if (!groups.has(t.api)) groups.set(t.api, []);
    groups.get(t.api).push(t);
  }
  return groups;
}

function renderCatalog(previous) {
  const filter = $("#tool-filter").value.trim().toLowerCase();
  const showDenied = $("#show-denied").checked;
  const signedIn = Boolean(state.persona);
  const root = $("#catalog");
  const groups = [];
  let visible = 0;
  for (const [api, tools] of toolsByApi()) {
    const meta = state.catalog.apis[api];
    const rows = [];
    let allowedInApi = 0;
    for (const t of tools) {
      const allowed = state.allowed.has(t.name);
      if (allowed) allowedInApi++;
      const hay = `${t.name} ${t.title || ""} ${t.path}`.toLowerCase();
      if (filter && !hay.includes(filter)) continue;
      if (signedIn && !allowed && !showDenied) continue;
      const cls = ["tool-row", signedIn && !allowed ? "denied" : "", previous && allowed && !previous.has(t.name) ? "flash" : ""].join(" ");
      rows.push(h("button", { class: cls, type: "button", "aria-current": String(state.tool?.name === t.name), dataset: { tool: t.name }, onclick: () => showTool(t.name), title: t.title || t.name },
        h("span", { class: `method ${t.method}`, text: t.method }),
        h("span", { class: "t-text" }, h("span", { class: "t-name", text: t.name.split("__")[1] }), h("span", { class: "t-title", text: t.title || t.path })),
        signedIn ? h("span", { class: allowed ? "okmark" : "lock", "aria-label": allowed ? "allowed" : "blocked" }) : null,
      ));
    }
    visible += allowedInApi;
    if (!rows.length) continue;
    groups.push(h("div", { class: "api-group" },
      h("div", { class: "api-head" },
        h("div", {}, h("div", { class: "api-name", text: meta.display_name }), h("div", { class: "api-host", text: meta.host })),
        signedIn ? h("span", { class: "api-count", text: `${allowedInApi}/${tools.length}` }) : null),
      rows));
  }
  root.replaceChildren(...(groups.length ? groups : [h("p", { class: "muted small", text: "No tools match." })]));
  $("#visible-count").textContent = signedIn ? `${visible} of ${state.catalog.tools.length} visible` : `${state.catalog.tools.length} tools`;
}

// ------------------------------------------------------------------------------------------ tool view

function decisionFor(name) {
  return state.persona ? state.persona.decisions[name] : null;
}

function showTool(name) {
  const t = state.catalog.tools.find((x) => x.name === name);
  if (!t) return;
  state.tool = t;
  $$(".tool-row").forEach((r) => r.setAttribute("aria-current", String(r.dataset.tool === name)));
  $("#tool-empty").hidden = true;
  $("#tool-view").hidden = false;
  $("#result").hidden = true;
  const m = $("#tv-method");
  m.className = `method ${t.method}`;
  m.textContent = t.method;
  $("#tv-path").textContent = `${state.catalog.apis[t.api].host}${t.path}`;
  $("#tv-title").textContent = t.title || t.name;
  $("#tv-name").textContent = t.name;
  const desc = (t.description || "").replace(/\n\nHTTP: .*$/s, "").split("\n\n");
  if (desc.length > 1 && desc[0].trim() === (t.title || "").trim()) desc.shift();
  $("#tv-desc").textContent = desc.join("\n\n");

  const a = t.annotations || {};
  const chips = [];
  if (a.readOnlyHint) chips.push(h("span", { class: "chip safe", text: "read-only" }));
  if (a.destructiveHint) chips.push(h("span", { class: "chip danger", text: "destructive" }));
  if (a.idempotentHint) chips.push(h("span", { class: "chip", text: "idempotent" }));
  chips.push(h("span", { class: "chip", text: state.catalog.apis[t.api].display_name }));
  $("#tv-annotations").replaceChildren(...chips);

  const v = $("#tv-verdict");
  const d = decisionFor(name);
  if (!d) {
    v.className = "verdict";
    v.replaceChildren(h("strong", { text: "Sign in first" }), "Pick a persona to see the policy decision.");
  } else if (state.allowed.has(name)) {
    v.className = "verdict allow";
    v.replaceChildren(h("strong", { text: "Allowed" }), h("span", {}, "by rule ", d.rules.map((r, i) => [i ? ", " : "", h("code", { text: r })])));
  } else {
    v.className = "verdict deny";
    v.replaceChildren(h("strong", { text: "Blocked" }), h("span", {}, d.rules.length ? ["explicit deny: ", h("code", { text: d.rules.join(", ") })] : "no rule allows it (default deny)"));
  }
  $("#run-btn").textContent = !d ? "Sign in to run" : state.allowed.has(name) ? "Run tool" : "Try anyway";
  $("#run-btn").disabled = !d;
  $("#run-hint").textContent = d && !state.allowed.has(name) ? "The gateway will refuse. See how." : "";
  buildForm(t, (EXAMPLES[name] || (() => ({})))());
  if (window.matchMedia("(max-width: 900px)").matches) $("#tool-view").scrollIntoView({ behavior: "smooth", block: "start" });
}

function fieldType(s) {
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  if (s.enum) return "enum";
  if (t === "array" && s.items && s.items.enum) return "multi";
  if (t === "integer" || t === "number") return "number";
  if (t === "boolean") return "boolean";
  if (t === "string" || (!t && !s.properties)) return "string";
  return "json";
}

function buildForm(tool, values) {
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const rank = (n) => (required.has(n) ? 2 : 0) + (values[n] !== undefined ? 1 : 0);
  const ordered = Object.entries(props).sort(([a], [b]) => rank(b) - rank(a));
  const fields = ordered.map(([name, s]) => {
    const kind = fieldType(s);
    const id = `f-${name}`;
    const val = values[name];
    const label = h("label", { for: id }, name, required.has(name) ? h("span", { class: "req", text: "*" }) : null,
      h("span", { class: "type", text: kind === "multi" ? "array" : kind === "json" ? (Array.isArray(s.type) ? s.type[0] : s.type || "object") : (Array.isArray(s.type) ? s.type[0] : s.type || "") }));
    let input;
    if (kind === "enum") {
      input = h("select", { id, dataset: { name, kind } }, required.has(name) ? null : h("option", { value: "", text: "—" }),
        s.enum.filter((e) => e !== null).map((e) => h("option", { value: String(e), text: String(e), selected: val !== undefined && String(val) === String(e) })));
    } else if (kind === "multi") {
      const chosen = new Set(Array.isArray(val) ? val : []);
      input = h("div", { class: "multi", id, dataset: { name, kind } }, s.items.enum.map((e) => h("label", {}, h("input", { type: "checkbox", value: e, checked: chosen.has(e) }), h("span", { text: e }))));
    } else if (kind === "number") {
      input = h("input", { id, type: "number", step: s.type === "integer" ? "1" : "any", min: s.minimum, max: s.maximum, value: val ?? "", placeholder: s.default !== undefined ? `default ${s.default}` : "", dataset: { name, kind, int: s.type === "integer" ? "1" : "" } });
    } else if (kind === "boolean") {
      input = h("select", { id, dataset: { name, kind } }, h("option", { value: "", text: "—" }), h("option", { value: "true", text: "true", selected: val === true }), h("option", { value: "false", text: "false", selected: val === false }));
    } else if (kind === "string") {
      const ex = s.examples && s.examples[0];
      input = h("input", { id, type: "text", value: val ?? "", placeholder: ex !== undefined ? `e.g. ${ex}` : s.default !== undefined ? `default ${s.default}` : "", autocomplete: "off", spellcheck: "false", dataset: { name, kind } });
    } else {
      input = h("textarea", { id, spellcheck: "false", dataset: { name, kind } });
      input.value = val !== undefined ? JSON.stringify(val, null, 2) : "";
      input.placeholder = "JSON";
    }
    const help = s.description ? h("span", { class: "help", text: s.description.length > 160 ? s.description.slice(0, 157) + "…" : s.description }) : null;
    return h("div", { class: `field ${kind === "multi" || kind === "json" ? "wide" : ""}` }, label, input, help);
  });
  $("#fields").replaceChildren(...(fields.length ? fields : [h("p", { class: "muted small", text: "This tool takes no arguments." })]));
  $("#args-json").value = JSON.stringify(values, null, 2);
  setJsonMode(state.jsonMode);
}

function collectArgs() {
  if (state.jsonMode) {
    const text = $("#args-json").value.trim();
    return text ? JSON.parse(text) : {};
  }
  const args = {};
  for (const el of $$("[data-name]", $("#fields"))) {
    const { name, kind } = el.dataset;
    if (kind === "multi") {
      const v = $$("input:checked", el).map((i) => i.value);
      if (v.length) args[name] = v;
    } else if (kind === "number") {
      if (el.value !== "") args[name] = el.dataset.int ? parseInt(el.value, 10) : Number(el.value);
    } else if (kind === "boolean") {
      if (el.value !== "") args[name] = el.value === "true";
    } else if (kind === "json") {
      if (el.value.trim()) args[name] = JSON.parse(el.value);
    } else if (el.value !== "") {
      args[name] = el.value;
    }
  }
  return args;
}

function setJsonMode(on) {
  if (on && !state.jsonMode) {
    try { $("#args-json").value = JSON.stringify(collectArgs(), null, 2); } catch { /* keep */ }
  }
  if (!on && state.jsonMode) {
    try { buildForm(state.tool, JSON.parse($("#args-json").value || "{}")); } catch { toast("Fix the JSON first"); return; }
  }
  state.jsonMode = on;
  $("#args-json").hidden = !on;
  $("#fields").hidden = on;
  $("#json-toggle").setAttribute("aria-pressed", String(on));
  $("#json-toggle").textContent = on ? "Edit as form" : "Edit as JSON";
}

// ------------------------------------------------------------------------------------------ run

const STEP_LABELS = { auth: "Auth", policy: "Policy", rate_limit: "Rate limit", schema: "Schema", ssrf_guard: "SSRF guard", upstream: "Upstream", shape: "Shape" };
const ALL_STEPS = Object.keys(STEP_LABELS);

function renderTrace(steps, deniedExplain) {
  const byStep = new Map(steps.map((s) => [s.step, s]));
  const failedAt = steps.findIndex((s) => !s.ok);
  const items = ALL_STEPS.map((name, i) => {
    const s = byStep.get(name);
    const cls = s ? (s.ok ? "ok" : "fail") : "notrun";
    const li = h("li", { class: cls },
      h("span", { class: "s-name" }, STEP_LABELS[name]),
      h("span", { class: "s-detail", text: s ? s.detail : failedAt >= 0 ? "not reached" : "—" }),
      s && s.ms !== undefined ? h("span", { class: "s-ms", text: `${s.ms} ms` }) : null);
    li.style.animationDelay = `${i * 90}ms`;
    return li;
  });
  $("#trace").replaceChildren(...items);
  const note = $("#trace-note");
  note.hidden = !deniedExplain;
  if (deniedExplain) note.replaceChildren(...deniedExplain);
}

async function run(ev) {
  ev.preventDefault();
  const t = state.tool;
  if (!t || !state.token) return;
  let args;
  try { args = collectArgs(); } catch (e) { toast(`Invalid JSON: ${e.message}`); return; }
  const btn = $("#run-btn");
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "Running…";
  const started = performance.now();
  try {
    const result = await mcp("tools/call", { name: t.name, arguments: args }, { record: true });
    const ms = Math.round(performance.now() - started);
    $("#result").hidden = false;
    const trace = result._meta && result._meta["gateway/trace"];
    if (trace) {
      renderTrace(trace);
    } else {
      // Denied or unknown: by design the gateway answers exactly like it does for a tool that doesn't exist,
      // and sends no trace. The explanation below comes from the published policy, not from the response.
      const d = decisionFor(t.name);
      renderTrace(
        [{ step: "auth", ok: true, detail: `token valid · ${state.persona.name}` }, { step: "policy", ok: false, detail: d && d.rules.length ? `deny · rule ${d.rules.join(", ")}` : "deny · no allow rule (default deny)" }],
        ["Notice the answer: ", h("code", { text: result.content[0].text }), ". A blocked tool looks exactly like one that doesn't exist, so clients can't probe for what they're missing. The reason above comes from the policy matrix; the gateway only writes it to the audit log."],
      );
    }
    renderResult(t, args, result);
    selectTab("preview");
    $("#run-hint").textContent = `${ms} ms round trip`;
  } catch (e) {
    if (e.status === 401) { toast("Token expired, signing in again…"); await selectPersona(state.persona.id); }
    else toast(`Request failed: ${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

function selectTab(name) {
  $$("[data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  $$("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== name));
}

// ------------------------------------------------------------------------------------------ previews

function parseResult(result) {
  if (result.structuredContent) return result.structuredContent;
  try { return JSON.parse(result.content[0].text); } catch { return undefined; }
}

function renderResult(tool, args, result) {
  const text = result.content.map((c) => c.text || "").join("\n");
  setCode($("#out-text"), text);
  const pv = $("#preview");
  if (result.isError) {
    pv.replaceChildren(h("div", { class: "pv-error" }, h("strong", { text: "isError: true" }), h("pre", { text })));
    return;
  }
  const data = parseResult(result);
  let node = null;
  try {
    const r = RENDERERS[tool.name];
    node = r ? r(data, args, text) : null;
  } catch (e) { node = null; }
  const truncated = /\[truncated: output exceeded ([\d,]+) characters\]/.exec(text);
  const extra = truncated ? h("p", { class: "pv-note", text: `The upstream sent more than this. The gateway capped the tool output at ${fmt.format(Number(truncated[1]))} characters (max_tool_output_chars) to protect the model's context window.` }) : null;
  if (!node) node = h("pre", { class: "code" }, jsonNodes(data !== undefined ? data : text));
  pv.replaceChildren(node, extra || "");
}

function factList(pairs) {
  return h("dl", { class: "facts" }, pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => h("div", {}, h("dt", { text: k }), h("dd", { text: String(v) }))));
}

function barChart(points, format = (v) => compact.format(v)) {
  const max = Math.max(...points.map((p) => p.value), 1);
  return h("div", { class: "bars" }, points.map((p) => {
    const fill = h("span", { class: "bar-fill" });
    fill.style.height = `${Math.max(3, (p.value / max) * 100)}%`;
    return h("div", { class: "bar" }, h("span", { class: "bar-val", text: format(p.value) }), fill, h("span", { class: "bar-lbl", text: p.label }));
  }));
}

const WMO = { 0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Rime fog", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 80: "Rain showers", 81: "Rain showers", 82: "Violent showers", 95: "Thunderstorm", 96: "Thunderstorm, hail", 99: "Thunderstorm, hail" };
const artwork = (id) => `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/${id}.png`;
const sprite = (id) => `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/${id}.png`;
const idFromUrl = (u) => { const m = /\/(\d+)\/?$/.exec(String(u || "")); return m ? Number(m[1]) : null; };

const RENDERERS = {
  open_meteo__forecast(d) {
    if (!d) return null;
    const cu = d.current || {};
    const units = d.current_units || {};
    const now = cu.temperature_2m !== undefined ? h("div", { class: "wx-now" },
      h("div", { class: "wx-temp", text: `${Math.round(cu.temperature_2m)}${units.temperature_2m || "°"}` }),
      h("div", { class: "wx-sub", text: [WMO[cu.weather_code], cu.apparent_temperature !== undefined ? `feels ${Math.round(cu.apparent_temperature)}°` : null, cu.wind_speed_10m !== undefined ? `wind ${cu.wind_speed_10m} ${units.wind_speed_10m || ""}` : null].filter(Boolean).join(" · ") }),
      h("div", { class: "wx-sub", text: `${d.latitude?.toFixed(2)}, ${d.longitude?.toFixed(2)} · ${d.timezone || ""}` })) : null;
    const daily = d.daily || {};
    let chart = null;
    if (Array.isArray(daily.time) && Array.isArray(daily.temperature_2m_max)) {
      chart = barChart(daily.time.map((t, i) => ({ label: new Date(t + "T12:00").toLocaleDateString("en", { weekday: "short" }), value: daily.temperature_2m_max[i] })), (v) => `${Math.round(v)}°`);
    }
    if (!now && !chart) return null;
    return h("div", { class: "weather" }, now || h("span"), chart ? h("div", {}, h("p", { class: "pv-h", text: "Daily max temperature" }), chart) : h("span"));
  },
  worldbank__get_indicator(d) {
    const rows = Array.isArray(d) && Array.isArray(d[1]) ? d[1].filter((r) => r.value !== null).reverse() : null;
    if (!rows || !rows.length) return null;
    const first = rows[0];
    return h("div", {}, h("p", { class: "pv-h", text: `${first.indicator?.value} · ${first.country?.value}` }), barChart(rows.map((r) => ({ label: r.date, value: r.value }))));
  },
  worldbank__get_country(d) {
    const c = Array.isArray(d) && Array.isArray(d[1]) ? d[1][0] : null;
    if (!c) return null;
    return h("div", {}, h("p", { class: "pv-h", text: c.name }), factList([["Capital", c.capitalCity], ["Region", c.region?.value], ["Income level", c.incomeLevel?.value], ["ISO code", c.id], ["Coordinates", c.latitude ? `${Number(c.latitude).toFixed(2)}, ${Number(c.longitude).toFixed(2)}` : null], ["Lending", c.lendingType?.value]]));
  },
  worldbank__list_countries(d) {
    const rows = Array.isArray(d) && Array.isArray(d[1]) ? d[1] : null;
    if (!rows) return null;
    return h("div", { class: "cards-grid" }, rows.slice(0, 30).map((c) => h("div", { class: "pet" }, h("strong", { text: c.name }), h("span", { class: "muted", text: `${c.capitalCity || "—"} · ${c.incomeLevel?.value || ""}` }))));
  },
  openlibrary__search_books(d) {
    if (!d || !Array.isArray(d.docs)) return null;
    return h("div", {}, h("p", { class: "pv-h", text: `${fmt.format(d.numFound ?? d.docs.length)} results` }),
      h("div", { class: "cards-grid" }, d.docs.map((b) => h("div", { class: "book" },
        isInt(b.cover_i) ? h("img", { src: `https://covers.openlibrary.org/b/id/${b.cover_i}-M.jpg`, alt: "", loading: "lazy" }) : h("div", { class: "cover-ph", text: b.title }),
        h("div", { class: "book-body" }, h("strong", { text: b.title }), h("span", { class: "muted", text: [(b.author_name || [])[0], b.first_publish_year].filter(Boolean).join(" · ") }))))));
  },
  openlibrary__get_subject(d) {
    if (!d || !Array.isArray(d.works)) return null;
    return h("div", {}, h("p", { class: "pv-h", text: `${d.name} · ${fmt.format(d.work_count || d.works.length)} works` }),
      h("div", { class: "cards-grid" }, d.works.map((b) => h("div", { class: "book" },
        isInt(b.cover_id) ? h("img", { src: `https://covers.openlibrary.org/b/id/${b.cover_id}-M.jpg`, alt: "", loading: "lazy" }) : h("div", { class: "cover-ph", text: b.title }),
        h("div", { class: "book-body" }, h("strong", { text: b.title }), h("span", { class: "muted", text: (b.authors || []).map((a) => a.name).join(", ") }))))));
  },
  openlibrary__search_authors(d) {
    if (!d || !Array.isArray(d.docs)) return null;
    return h("div", { class: "cards-grid" }, d.docs.map((a) => h("div", { class: "pet" }, h("strong", { text: a.name }), h("span", { class: "muted", text: [a.birth_date, a.top_work].filter(Boolean).join(" · ") }), h("div", { class: "pv-note", text: `${a.key} · ${fmt.format(a.work_count || 0)} works` }))));
  },
  pokeapi__get_pokemon(d, args, text) {
    // The full record is ~350 kB, so the gateway caps it and the JSON may be cut off. Recover what we can.
    const id = d?.id ?? Number((/\n  "id": (\d+)/.exec(text) || [])[1]);
    if (!isInt(id)) return null;
    const name = d?.name || String(args.id_or_name || "");
    const height = d?.height ?? Number((/\n  "height": (\d+)/.exec(text) || [])[1]);
    const types = d?.types?.map((t) => t.type.name);
    return h("div", { class: "hero-mon" }, h("img", { src: artwork(id), alt: name, loading: "lazy" }),
      h("div", {}, h("h4", { text: name }), h("p", { class: "muted", text: `#${String(id).padStart(4, "0")}` }),
        types ? h("div", { class: "typechips" }, types.map((t) => h("span", { text: t }))) : null,
        factList([["Height", isInt(height) ? `${height / 10} m` : null], ["Weight", d?.weight ? `${d.weight / 10} kg` : null], ["Base experience", d?.base_experience]])));
  },
  pokeapi__list_pokemon(d) {
    if (!d || !Array.isArray(d.results)) return null;
    return h("div", {}, h("p", { class: "pv-h", text: `${fmt.format(d.count)} Pokémon in total` }),
      h("div", { class: "cards-grid" }, d.results.map((p) => { const id = idFromUrl(p.url); return h("div", { class: "mon" }, isInt(id) ? h("img", { src: sprite(id), alt: "", loading: "lazy" }) : null, p.name); })));
  },
  pokeapi__get_type(d, args, text) {
    const rel = d?.damage_relations;
    if (!rel) return null;
    const chips = (list, cls) => h("div", { class: `typechips ${cls}` }, list.length ? list.map((t) => h("span", { text: t.name })) : h("span", { text: "none" }));
    return h("div", {}, h("h4", { class: "pv-h", text: `${d.name} type` }),
      h("p", { class: "pv-h", text: "Strong against (2× damage to)" }), chips(rel.double_damage_to, "good"),
      h("p", { class: "pv-h", text: "Weak against (2× damage from)" }), chips(rel.double_damage_from, "bad"),
      h("p", { class: "pv-h", text: `Pokémon of this type (${d.pokemon?.length || 0})` }),
      h("div", { class: "cards-grid" }, (d.pokemon || []).slice(0, 12).map((p) => { const id = idFromUrl(p.pokemon.url); return h("div", { class: "mon" }, isInt(id) ? h("img", { src: sprite(id), alt: "", loading: "lazy" }) : null, p.pokemon.name); })));
  },
  petstore__find_pets_by_status(d, args, text) {
    let list;
    try { list = JSON.parse(text); } catch { return null; }
    if (!Array.isArray(list)) return null;
    return h("div", {}, h("p", { class: "pv-h", text: `${list.length} pets` }),
      h("div", { class: "cards-grid" }, list.slice(0, 24).map((p) => h("div", { class: "pet" }, h("strong", { text: p.name || "(no name)" }), h("span", { class: `st ${p.status}`, text: p.status || "" }), h("div", { class: "pv-note", text: `#${p.id}${p.category?.name ? ` · ${p.category.name}` : ""}` })))));
  },
  petstore__get_inventory(d) {
    if (!d || typeof d !== "object") return null;
    const pts = Object.entries(d).filter(([, v]) => typeof v === "number").sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => ({ label: k.slice(0, 10), value: v }));
    return pts.length ? h("div", {}, h("p", { class: "pv-h", text: "Pets by status" }), barChart(pts, (v) => fmt.format(v))) : null;
  },
};
RENDERERS.petstore__find_pets_by_tags = RENDERERS.petstore__find_pets_by_status;

// ------------------------------------------------------------------------------------------ policy matrix

function renderMatrix() {
  const c = state.catalog;
  const head = h("tr", {}, h("th", { text: "" }), c.personas.map((p) => h("th", { scope: "col" }, h("span", { class: "avatar sm", dataset: { persona: p.id }, text: p.name[0] }), p.name)));
  const body = [];
  for (const [api, tools] of toolsByApi()) {
    body.push(h("tr", { class: "api-row" }, h("th", { colspan: c.personas.length + 1, text: c.apis[api].display_name })));
    for (const t of tools) {
      body.push(h("tr", {}, h("th", { scope: "row" }, h("span", { class: `method ${t.method}`, text: t.method }), " ", t.name.split("__")[1]),
        c.personas.map((p) => {
          const d = p.decisions[t.name];
          const explicit = d.effect === "deny" && d.rules.length > 0;
          const cls = d.effect === "allow" ? "allow" : explicit ? "xdeny" : "deny";
          const tip = d.effect === "allow" ? `${p.name}: allowed by ${d.rules.join(", ")}` : explicit ? `${p.name}: denied by ${d.rules.join(", ")}` : `${p.name}: default deny`;
          return h("td", {}, h("span", { class: `cell ${cls}`, title: tip, "aria-label": tip, text: d.effect === "allow" ? "✓" : explicit ? "✕" : "·" }));
        })));
    }
  }
  const legend = h("caption", { class: "legend" },
    h("span", {}, h("span", { class: "cell allow", text: "✓" }), "allowed by a rule"),
    h("span", {}, h("span", { class: "cell xdeny", text: "✕" }), "explicit deny (wins over allow)"),
    h("span", {}, h("span", { class: "cell deny", text: "·" }), "default deny"));
  $("#matrix").replaceChildren(legend, h("thead", {}, head), h("tbody", {}, body));
}

function renderRules() {
  const pol = state.catalog.policy;
  $("#rules").replaceChildren(...pol.rules.map((r) => {
    const scope = r.endpoints ? r.endpoints.map((e) => `${e.method} ${e.path}`).join(" · ") : r.tools ? r.tools.join(" · ") : "all tools";
    const who = r.principals.map((p) => (p === "*" ? "everyone" : (pol.principals[p]?.roles || []).join(", ") || p)).join(" | ");
    return h("div", { class: "rule" },
      h("div", { class: "rule-head" }, h("span", { class: "rule-id", text: r.id }), h("span", { class: `eff ${r.effect}`, text: r.effect })),
      h("p", { text: r.description || "" }),
      h("div", { class: "scope", text: `who: ${who}` }),
      h("div", { class: "scope", text: `api: ${r.api} · ${scope}` }));
  }));
}

// ------------------------------------------------------------------------------------------ connect

function fillConnect() {
  const fill = (k, v) => $$(`[data-fill="${k}"]`).forEach((el) => (el.textContent = v));
  fill("cmd-code", `claude mcp add --transport http gateway-demo ${MCP_URL}`);
  fill("cmd-vscode", JSON.stringify({ servers: { "gateway-demo": { type: "http", url: MCP_URL } } }, null, 2));
  fill("cmd-inspector", `npx @modelcontextprotocol/inspector\n# Server URL: ${MCP_URL}`);
  const tok = state.token || "<pick a persona in the playground>";
  fill("cmd-curl", `curl -s ${MCP_URL} \\\n  -H 'Content-Type: application/json' \\\n  -H 'Accept: application/json, text/event-stream' \\\n  -H 'Authorization: Bearer ${tok}' \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`);
}

// ------------------------------------------------------------------------------------------ wiring

function wireStatic() {
  $("#tool-form").addEventListener("submit", run);
  $("#tool-filter").addEventListener("input", () => renderCatalog());
  $("#show-denied").addEventListener("change", () => renderCatalog());
  $("#preset-btn").addEventListener("click", () => {
    if (!state.tool) return;
    const v = (EXAMPLES[state.tool.name] || (() => ({})))();
    buildForm(state.tool, v);
    $("#args-json").value = JSON.stringify(v, null, 2);
  });
  $("#json-toggle").addEventListener("click", () => setJsonMode(!state.jsonMode));
  $$("[data-tab]").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab)));
  $$("[data-ctab]").forEach((b) => b.addEventListener("click", () => {
    $$("[data-ctab]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    $$("[data-cpanel]").forEach((p) => (p.hidden = p.dataset.cpanel !== b.dataset.ctab));
  }));
  $$("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
    const el = $(b.dataset.copy);
    try { await navigator.clipboard.writeText(el.textContent); toast("Copied"); } catch { toast("Copy failed"); }
  }));
}

boot();
