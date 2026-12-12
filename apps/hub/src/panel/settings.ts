import { API_MODEL_ID, EFFORT_NAME, MODEL_SLUG, RUNNER_CLIS, type CliModel, type RunnerCli } from "@open-counselor/core";
import {
  addApiKey,
  addCounselorConfig,
  createRunnerToken,
  getApiCredential,
  getCounselorConfig,
  listApiKeys,
  listConfigEvents,
  listRunnerTokens,
  getSeating,
  moveCounselor,
  moveCounselorTo,
  normalizeBaseUrl,
  removeApiKey,
  removeCounselorConfig,
  revokeRunnerToken,
  setCounselorDefault,
  setCounselorEffort,
  setCounselorOrder,
  setSeating,
  type ApiKeyInfo,
  type ApiProvider,
} from "../config-store.js";
import { codexUpdates, type CodexUpdate } from "../cli-updates.js";
import { CLI_NAMES, counselorStatuses, MAX_COUNCIL } from "../counselors/registry.js";

/** Where the installer puts agy for the runner's user. */
const ANTIGRAVITY_BIN = "/home/counselor/.local/bin/agy";
import { CUSTOM_EFFORTS, KeyRejectedError, listProviderModels, PROVIDERS } from "../counselors/providers.js";
import { onlineRunners, runnerHub } from "../counselors/runner.js";
import { keysSecretReady } from "../crypto.js";
import type { HubEnv } from "../env.js";
import type { LoginRecord, OnlineRunner } from "../runners.js";
import { agentsSections, handleAgents } from "./agents.js";
import { back, flash, str } from "./forms.js";
import { html, page, PANEL_CSP, timeAgo, type Raw } from "./html.js";
// Drag-to-reorder for the Council page, served as /panel/council.js.
import reorderScript from "./council-reorder.js.txt";

/**
 * Settings pages: pick counselors (model + effort + order + default council),
 * sign subscriptions in through a server, add API keys, add servers.
 * Plain forms, no JavaScript; every POST redirects back (303).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_PROVIDERS = (Object.keys(PROVIDERS) as ApiProvider[]).filter((p) => PROVIDERS[p].needsKey);
const MAX_MODELS_SHOWN = 60;

/** Routes under /panel/council and /panel/connections. Returns null if the path isn't one of them. */
export async function handleSettings(request: Request, env: HubEnv, url: URL, path: string): Promise<Response | null> {
  const post = request.method === "POST";
  const agents = await handleAgents(request, env, url, path, (extra) => connectionsPage(env, new URL("/panel/connections", url), extra));
  if (agents) return agents;
  if (path === "/panel/council") return post ? null : councilPage(env, url);
  if (path === "/panel/council/update" && post) return updateCounselor(env, await request.formData());
  if (path === "/panel/council/seating" && post) return updateSeating(env, await request.formData());
  if (path === "/panel/council/order" && post) return saveOrder(env, await request.formData());
  if (path === "/panel/council.js" && !post) {
    return new Response(reorderScript, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" } });
  }
  if (path === "/panel/council/add") return post ? addCounselor(env, await request.formData()) : addPage(env, url);
  if (path === "/panel/connections") return post ? null : connectionsPage(env, url);
  if (path === "/panel/connections/keys" && post) return addKey(env, await request.formData());
  if (path === "/panel/connections/custom" && post) return addCustom(env, await request.formData());
  if (path === "/panel/connections/keys/remove" && post) return removeKey(env, await request.formData());
  if (path === "/panel/connections/servers" && post) return addServer(env, url, await request.formData());
  if (path === "/panel/connections/servers/revoke" && post) return revokeServer(env, await request.formData());
  if (path === "/panel/connections/login" && post) return startLogin(env, await request.formData());
  const m = /^\/panel\/connections\/login\/([^/]+)$/.exec(path);
  if (m && UUID.test(m[1]) && !post) return loginPage(env, m[1]);
  return null;
}

// ---------- sources of models ----------

interface Source {
  key: string;
  kind: "runner" | "api";
  title: string;
  subtitle: string;
  cli?: RunnerCli;
  provider?: ApiProvider;
  keyId?: string;
  /** Custom providers: model ids can be typed in by hand. */
  manual?: boolean;
  /** Why models can't be added from it right now. */
  blocked?: string;
}

function runnerModels(runners: OnlineRunner[], cli: RunnerCli): CliModel[] {
  for (const r of runners) {
    const c = r.clis.find((x) => x.cli === cli && x.loggedIn !== false && x.models.length);
    if (c) return c.models;
  }
  return [];
}

function sources(env: HubEnv, runners: OnlineRunner[], keys: ApiKeyInfo[]): Source[] {
  const out: Source[] = [];
  for (const cli of RUNNER_CLIS) {
    const on = runners.filter((r) => r.clis.some((c) => c.cli === cli));
    if (!on.length) continue;
    const signedIn = on.filter((r) => r.clis.find((c) => c.cli === cli)?.loggedIn !== false);
    out.push({
      key: `cli:${cli}`,
      kind: "runner",
      cli,
      title: CLI_NAMES[cli],
      subtitle: `subscription on ${on.map((r) => r.runner).join(", ")}`,
      blocked: signedIn.length ? undefined : "Not signed in yet. Sign in on the Connections page first.",
    });
  }
  for (const k of keys) {
    if (k.provider === "custom") {
      out.push({ key: `key:${k.id}`, kind: "api", provider: k.provider, keyId: k.id, manual: true, title: k.label, subtitle: customSubtitle(k) });
    } else {
      out.push({ key: `key:${k.id}`, kind: "api", provider: k.provider, keyId: k.id, title: PROVIDERS[k.provider]?.name ?? k.provider, subtitle: `${k.label} · ••••${k.hint}` });
    }
  }
  if (env.AI) out.push({ key: "provider:workers-ai", kind: "api", provider: "workers-ai", title: PROVIDERS["workers-ai"].name, subtitle: "free daily allocation, no key" });
  return out;
}

function customSubtitle(k: ApiKeyInfo): string {
  let host = k.baseUrl ?? "";
  try {
    host = new URL(k.baseUrl ?? "").host;
  } catch {}
  return `custom · ${host}${k.hint ? ` · ••••${k.hint}` : " · no key"}`;
}

async function modelsFor(env: HubEnv, source: Source, runners: OnlineRunner[]): Promise<CliModel[]> {
  if (source.kind === "runner") return runnerModels(runners, source.cli!);
  const cred = source.keyId && keysSecretReady(env.KEYS_SECRET) ? await getApiCredential(env.DB, env.KEYS_SECRET, source.keyId) : null;
  if (source.keyId && !cred) throw new Error("This key can't be read. Is the hub's KEYS_SECRET set?");
  return listProviderModels(source.provider!, cred?.key || null, fetch, cred?.baseUrl, env.AI);
}

/** Tells the owner a server's Codex is too old to be offered the newest models. */
function codexUpdateNotice(origin: string, runner: string, u: CodexUpdate): Raw {
  return html`<div class="notice small">
    <b>Codex on ${runner} is ${u.installed}; ${u.latest} is out.</b> OpenAI offers each Codex version only the models it supports,
    so models released since won't show up until you update the server (this keeps its token and logins):
    <pre class="copy">curl -fsSL ${origin}/install.sh | sudo bash</pre>
  </div>`;
}

/** Efforts to suggest for a typed model: every effort the source's models list, else the common three. */
function effortSuggestions(models: CliModel[]): string[] {
  const seen = [...new Set(models.flatMap((m) => m.efforts))];
  return seen.length ? seen : CUSTOM_EFFORTS;
}

// ---------- Council ----------

async function councilPage(env: HubEnv, url: URL): Promise<Response> {
  const runners = await onlineRunners(env);
  const [statuses, seating] = await Promise.all([counselorStatuses(env, runners), getSeating(env.DB)]);
  const inDefault = statuses.filter((s) => s.config.inDefault);
  const readyDefault = inDefault.filter((s) => s.available);
  const moderator = seating === "ordered" ? readyDefault[0] : undefined;

  const effortsFor = (s: (typeof statuses)[number]): string[] => {
    if (s.config.source === "runner" && s.config.model) {
      const live = runnerModels(runners, s.config.provider as RunnerCli).find((m) => m.slug === s.config.model);
      if (live) return live.efforts;
    }
    return s.config.efforts;
  };

  const card = (s: (typeof statuses)[number], i: number) => {
    const c = s.config;
    const listed = effortsFor(s);
    const efforts = c.effort && !listed.includes(c.effort) ? [...listed, c.effort] : listed;
    const source = c.source === "runner" ? CLI_NAMES[c.provider as RunnerCli] ?? c.provider : PROVIDERS[c.provider as ApiProvider]?.name ?? c.provider;
    return html`<div class="card" data-id="${c.id}" data-default="${c.inDefault ? "1" : "0"}" data-ready="${s.available ? "1" : "0"}">
      <div class="turn-head">
        <strong><button type="button" class="grip" aria-label="Move ${c.modelName}${c.effort ? ` · ${c.effort}` : ""}: drag, or use the up and down arrow keys">⠿</button><span class="rank">${i + 1}</span>${c.modelName}</strong>
        <span>${c.inDefault ? html`<span class="pill accent">default council</span>` : html`<span class="pill mode">on request</span>`}
          ${s.available ? html`<span class="pill ok">ready</span>` : html`<span class="pill warn">${s.reason}</span>`}</span>
      </div>
      <div class="small muted">${source}${c.typed ? " · typed in" : ""} · id <code>${c.id}</code><span class="synth"${moderator && moderator.config.id === c.id ? "" : " hidden"}> · writes the synthesis</span></div>
      <form class="controls" method="post" action="/panel/council/update">
        <input type="hidden" name="id" value="${c.id}">
        ${efforts.length
          ? html`<select name="effort" aria-label="Reasoning effort">
              <option value="">Model default effort</option>
              ${efforts.map((e) => html`<option value="${e}" ${c.effort === e ? "selected" : ""}>${e}</option>`)}
            </select>
            <button class="small ghost" name="action" value="effort">Save effort</button>`
          : html`<span class="small muted">No reasoning effort setting</span>`}
        <button class="small ghost" name="action" value="${c.inDefault ? "undefault" : "default"}">${c.inDefault ? "Remove from default" : "Add to default"}</button>
        <span class="reorder-fallback">
          <button class="small ghost" name="action" value="up" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
          <button class="small ghost" name="action" value="down" ${i === statuses.length - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
          ${statuses.length > 2
            ? html`<select name="seat" aria-label="Seat">
                ${statuses.map((_, n) => html`<option value="${n + 1}" ${n === i ? "selected" : ""}>Seat ${n + 1}${n === 0 && seating === "ordered" ? " (top)" : ""}</option>`)}
              </select>
              <button class="small ghost" name="action" value="seat">Move</button>`
            : ""}
        </span>
        <button class="small danger" name="action" value="remove">Remove</button>
      </form>
    </div>`;
  };

  return page(
    "Council",
    html`
      <h1>Council</h1>
      ${flash(url)}
      <p class="muted">Agents get your <b>default council</b> unless they name counselors. Up to ${MAX_COUNCIL} sit at once.
        ${seating === "ordered"
          ? "Order matters: the top default counselor that answers writes the synthesis."
          : "Seating is shuffled: each council seats the ready default counselors in a new random order, so who writes the synthesis changes every time."}</p>
      ${statuses.length > 1
        ? html`<form class="card" method="post" action="/panel/council/seating">
            <b>Seating</b>
            <div class="controls">
              <label><input type="radio" name="seating" value="ordered" ${seating === "ordered" ? "checked" : ""}> In this order</label>
              <label><input type="radio" name="seating" value="shuffled" ${seating === "shuffled" ? "checked" : ""}> Shuffled for each council</label>
              <button class="small ghost">Save</button>
            </div>
          </form>`
        : ""}
      ${statuses.length
        ? html`<div class="stats">
            <div class="stat"><b>${readyDefault.length}/${inDefault.length}</b><span>default counselors ready</span></div>
            <div class="stat"><b>${statuses.length}</b><span>counselors set up</span></div>
          </div>
          ${inDefault.length > MAX_COUNCIL
            ? html`<p class="notice">${inDefault.length} counselors are in the default council; ${seating === "ordered" ? `only the first ${MAX_COUNCIL} ready ones sit` : `a random ${MAX_COUNCIL} of the ready ones sit each time`}.</p>`
            : ""}
          <div class="council-list" data-seating="${seating}">
            <p class="small muted reorder-hint">Press and hold a counselor, then drag it to a new seat (on a computer, just drag). The order saves when you let go.</p>
            ${statuses.map(card)}
          </div>
          <script src="/panel/council.js" defer></script>`
        : html`<div class="card"><p><b>No counselors yet.</b></p><p class="muted">Connect a subscription or an API key, then pick the models you want and how hard each should think.</p></div>`}
      <div class="controls">
        <a class="button" href="/panel/council/add">Add counselors</a>
        <a class="button ghost small" href="/panel/counselors">Usage stats</a>
      </div>
    `,
    // The drag-to-reorder script, and the request it saves the order with.
    { nav: "council", headers: { "content-security-policy": PANEL_CSP.replace("default-src 'none';", "default-src 'none'; script-src 'self'; connect-src 'self';") } },
  );
}

/** Saves the order a drag left (the Council page script); 204, or 409 if the list changed meanwhile. */
async function saveOrder(env: HubEnv, form: FormData): Promise<Response> {
  const ids = str(form, "order", 32_000).split(",").filter(Boolean);
  if (!(await setCounselorOrder(env.DB, ids))) return new Response("The council changed; reload the page.", { status: 409, headers: { "cache-control": "no-store" } });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

async function updateCounselor(env: HubEnv, form: FormData): Promise<Response> {
  const id = str(form, "id", 60);
  const action = str(form, "action", 20);
  const config = await getCounselorConfig(env.DB, id);
  if (!config) return back("/panel/council", { err: "That counselor no longer exists." });
  if (action === "effort") {
    const effort = str(form, "effort", 20) || null;
    if (effort !== null) {
      const runners = config.source === "runner" ? await onlineRunners(env) : [];
      const live = config.source === "runner" ? runnerModels(runners, config.provider as RunnerCli).find((m) => m.slug === config.model) : undefined;
      const allowed = [...(live?.efforts ?? config.efforts), ...(config.effort ? [config.effort] : [])];
      if (!EFFORT_NAME.test(effort) || !allowed.includes(effort)) return back("/panel/council", { err: `${config.modelName} doesn't support "${effort}".` });
    }
    const newId = await setCounselorEffort(env.DB, id, effort);
    return back("/panel/council", { ok: `${config.modelName} now uses ${effort ?? "its default"} effort${newId && newId !== id ? ` (id ${newId})` : ""}.` });
  }
  if (action === "default" || action === "undefault") {
    await setCounselorDefault(env.DB, id, action === "default");
    return back("/panel/council");
  }
  if (action === "up" || action === "down") {
    await moveCounselor(env.DB, id, action === "up" ? -1 : 1);
    return back("/panel/council");
  }
  if (action === "seat") {
    const seat = Number(str(form, "seat", 3));
    if (!(await moveCounselorTo(env.DB, id, seat))) return back("/panel/council");
    return back("/panel/council", { ok: `${config.modelName}${config.effort ? ` · ${config.effort}` : ""} is now in seat ${seat}.` });
  }
  if (action === "remove") {
    await removeCounselorConfig(env.DB, id);
    return back("/panel/council", { ok: `Removed ${config.modelName}${config.effort ? ` · ${config.effort}` : ""}.` });
  }
  return back("/panel/council");
}

async function updateSeating(env: HubEnv, form: FormData): Promise<Response> {
  const seating = str(form, "seating", 10);
  if (seating !== "ordered" && seating !== "shuffled") return back("/panel/council", { err: "Pick how the council is seated." });
  await setSeating(env.DB, seating);
  return back("/panel/council", {
    ok: seating === "shuffled" ? "Seating is shuffled: every council gets a new random order." : "Councils sit in this order again: the top one that answers writes the synthesis.",
  });
}

async function addPage(env: HubEnv, url: URL): Promise<Response> {
  const runners = await onlineRunners(env);
  const keys = await listApiKeys(env.DB);
  const all = sources(env, runners, keys);
  const selected = all.find((s) => s.key === url.searchParams.get("source"));
  const q = url.searchParams.get("q")?.trim().toLowerCase().slice(0, 100) ?? "";

  let body: Raw;
  if (!selected) {
    body = html`
      <p class="muted">Pick where the model comes from.</p>
      ${all.length
        ? all.map(
            (s) => html`<a class="card row" href="/panel/council/add?source=${encodeURIComponent(s.key)}">
              <div class="row-title">${s.title}</div>
              <div class="meta"><span>${s.subtitle}</span>${s.blocked ? html`<span class="pill warn">not signed in</span>` : ""}</div>
            </a>`,
          )
        : html`<div class="card muted">Nothing is connected yet.</div>`}
      <p><a href="/panel/connections">Connect a subscription or add an API key →</a></p>`;
  } else if (selected.blocked) {
    body = html`<p class="notice">${selected.blocked}</p><p><a class="button" href="/panel/connections">Go to Connections</a></p>`;
  } else {
    let models: CliModel[] = [];
    let error = "";
    try {
      models = await modelsFor(env, selected, runners);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const updates = selected.cli === "codex" ? await codexUpdates(runners.filter((r) => r.clis.some((c) => c.cli === "codex" && c.loggedIn !== false))) : new Map<string, CodexUpdate>();
    const filtered = q ? models.filter((m) => `${m.slug} ${m.name}`.toLowerCase().includes(q)) : models;
    const shown = filtered.slice(0, MAX_MODELS_SHOWN);
    const modelCard = (m: CliModel | null) => {
      const efforts = m?.efforts ?? [];
      return html`<div class="card">
        <div class="turn-head"><strong>${m ? m.name : "Default model"}</strong><span class="small muted">${m ? m.slug : "whatever the CLI uses by default"}</span></div>
        ${m?.description ? html`<div class="small muted">${m.description}</div>` : ""}
        <form class="controls" method="post" action="/panel/council/add">
          <input type="hidden" name="source" value="${selected.key}">
          <input type="hidden" name="model" value="${m?.slug ?? ""}">
          ${efforts.length
            ? html`<select name="effort" aria-label="Reasoning effort">
                <option value="">Default effort${m?.defaultEffort ? ` (${m.defaultEffort})` : ""}</option>
                ${efforts.map((e) => html`<option value="${e}">${e}</option>`)}
              </select>`
            : ""}
          <button class="small" name="in_default" value="1">Add to default council</button>
          <button class="small ghost" name="in_default" value="0">Add, on request only</button>
        </form>
      </div>`;
    };
    // Any source takes a typed model id and effort, for what its list doesn't show (yet).
    const manualForm = html`<div class="card">
        <div class="turn-head"><strong>${selected.manual || !models.length ? "Type a model id" : "Not in the list? Type a model id"}</strong><span class="small muted">exactly as ${selected.title} names it</span></div>
        <form class="controls" method="post" action="/panel/council/add">
          <input type="hidden" name="source" value="${selected.key}">
          <input type="hidden" name="typed" value="1">
          <input type="text" name="model" required maxlength="80" placeholder="e.g. ${models[0]?.slug ?? (selected.manual ? "llama-3.3-70b-versatile" : "model-id")}" aria-label="Model id">
          <input type="text" name="effort" maxlength="16" list="typed-efforts" placeholder="effort (optional)" aria-label="Reasoning effort" style="max-width:10em">
          <datalist id="typed-efforts">${effortSuggestions(models).map((e) => html`<option value="${e}"></option>`)}</datalist>
          <button class="small" name="in_default" value="1">Add to default council</button>
          <button class="small ghost" name="in_default" value="0">Add, on request only</button>
        </form>
        <p class="small muted">Use this for a model ${selected.kind === "runner" ? "the server's CLI" : "the provider"} offers that isn't listed here yet. Leave effort empty for the model's default; a typed effort is passed on as is${selected.kind === "api" ? html` (as <code>reasoning_effort</code>)` : ""}, so pick one the model supports or its answers will fail.</p>
      </div>`;
    const manualFirst = selected.manual || !models.length;
    body = html`
      <p class="muted"><b>${selected.title}</b> · ${selected.subtitle}. Add the same model more than once with different efforts if you like; each becomes its own counselor.</p>
      ${error ? html`<p class="notice">Couldn't list models: ${error}</p>` : ""}
      ${[...updates].map(([runner, u]) => codexUpdateNotice(url.origin, runner, u))}
      ${manualFirst ? manualForm : ""}
      ${models.length > 12
        ? html`<form class="search" method="get" action="/panel/council/add">
            <input type="hidden" name="source" value="${selected.key}">
            <input type="search" name="q" value="${q}" placeholder="Filter ${models.length} models">
            <button type="submit">Filter</button>
          </form>`
        : ""}
      ${selected.kind === "runner" && !q ? modelCard(null) : ""}
      ${shown.map(modelCard)}
      ${filtered.length > shown.length ? html`<p class="small muted">Showing ${shown.length} of ${filtered.length}. Filter to find others.</p>` : ""}
      ${manualFirst ? "" : manualForm}
      ${!error && !models.length && selected.kind === "runner" ? html`<p class="small muted">The server hasn't reported a model list yet. Use the default model, or check back in a minute.</p>` : ""}
      ${selected.cli === "codex" && !updates.size
        ? html`<p class="small muted">These are the models your server's Codex offers; the list refreshes every 10 minutes. A model OpenAI just released may need the latest Codex: update the server from Connections.</p>`
        : ""}
      <p><a href="/panel/council/add">← Other sources</a></p>`;
  }
  return page("Add counselors", html`<h1>Add counselors</h1>${flash(url)}${body}`, { nav: "council" });
}

async function addCounselor(env: HubEnv, form: FormData): Promise<Response> {
  const runners = await onlineRunners(env);
  const source = sources(env, runners, await listApiKeys(env.DB)).find((s) => s.key === str(form, "source", 80));
  const there = (msg: string) => back(`/panel/council/add${source ? `?source=${encodeURIComponent(source.key)}` : ""}`, { err: msg });
  if (!source) return there("That source isn't connected anymore.");
  if (source.blocked) return there(source.blocked);

  // Typed in by hand: accepted even if the source's list doesn't (yet) show the model or effort.
  // Custom providers also take model ids their list lacks, as they may list only some.
  const typed = str(form, "typed", 1) === "1";
  const anyModel = typed || source.manual === true;
  const slug = str(form, "model", 100) || null;
  const effort = str(form, "effort", 20).toLowerCase() || null;
  if (slug !== null && !(source.kind === "runner" ? MODEL_SLUG : API_MODEL_ID).test(slug)) return there("That model name isn't valid.");
  if (effort !== null && !EFFORT_NAME.test(effort)) return there("That effort name isn't valid.");
  if (slug === null && (anyModel || source.kind !== "runner")) return there(typed ? "Type a model id." : "Pick a model.");

  let model: CliModel | undefined;
  let listed = true;
  if (slug !== null) {
    let list: CliModel[] = [];
    try {
      list = await modelsFor(env, source, runners);
    } catch (err) {
      // Some providers don't list models (or list only some); typed ids are accepted.
      if (!anyModel) return there(`Couldn't check the model: ${err instanceof Error ? err.message : err}`);
    }
    model = list.find((m) => m.slug === slug);
    if (!model) {
      if (!anyModel) return there(`${slug} isn't offered by ${source.title} anymore.`);
      listed = false;
      model = { slug, name: slug, efforts: effortSuggestions(list) };
    }
  }
  let efforts = model?.efforts ?? [];
  if (effort !== null && !efforts.includes(effort)) {
    if (!typed) return there(`That model doesn't support "${effort}" effort.`);
    efforts = [...efforts, effort];
  }

  const id = await addCounselorConfig(env.DB, {
    source: source.kind,
    provider: source.kind === "runner" ? source.cli! : source.provider!,
    keyId: source.keyId ?? null,
    model: slug,
    modelName: model?.name ?? `${source.title} default model`,
    effort,
    efforts,
    typed: !listed,
    inDefault: str(form, "in_default", 1) !== "0",
  });
  return back("/panel/council", { ok: `Added ${model?.name ?? "the default model"}${effort ? ` · ${effort}` : ""} as ${id}.` });
}

// ---------- Connections ----------

async function connectionsPage(env: HubEnv, url: URL, extra?: Raw): Promise<Response> {
  const [runners, keys, tokens, events, agents] = await Promise.all([
    onlineRunners(env),
    listApiKeys(env.DB),
    listRunnerTokens(env.DB),
    listConfigEvents(env.DB, 15),
    agentsSections(env, url.origin),
  ]);
  const updates = await codexUpdates(runners);
  const secretOk = keysSecretReady(env.KEYS_SECRET);

  const cliRow = (r: OnlineRunner, c: OnlineRunner["clis"][number]) => html`<div class="controls" style="justify-content:space-between">
      <span><b>${CLI_NAMES[c.cli]}</b> <span class="small muted">${c.version}</span><br>
        ${c.loggedIn === false
          ? html`<span class="pill warn">not signed in</span>`
          : html`<span class="pill ok">${c.loggedIn ? "signed in" : "ready"}</span> <span class="small muted">${c.models.length} models</span>`}
        ${c.cli === "codex" && updates.has(r.runner) ? html` <span class="pill warn">update available</span>` : ""}</span>
      ${c.cli === "codex"
        ? html`<form method="post" action="/panel/connections/login">
            <input type="hidden" name="runner" value="${r.runner}"><input type="hidden" name="cli" value="${c.cli}">
            <button class="small ${c.loggedIn === false ? "" : "ghost"}">${c.loggedIn === false ? "Sign in with ChatGPT" : "Sign in again"}</button>
          </form>`
        : c.cli === "antigravity" && c.loggedIn === false
          ? html`<span class="small muted">Sign in on the server: <code>sudo -iu counselor ${ANTIGRAVITY_BIN}</code>, then <code>sudo systemctl restart open-counselor-runner</code></span>`
          : ""}
    </div>
    ${c.cli === "codex" && updates.has(r.runner) ? codexUpdateNotice(url.origin, r.runner, updates.get(r.runner)!) : ""}`;

  return page(
    "Connections",
    html`
      <h1>Connections</h1>
      ${flash(url)}
      ${extra ?? ""}
      ${agents}
      <h2>Subscriptions (servers)</h2>
      <p class="muted small">A server runs your subscription CLIs (ChatGPT via Codex) and connects out to this hub. Sign in from here; logins stay on the server.</p>
      ${runners.length
        ? runners.map(
            (r) => html`<div class="card">
              <div class="turn-head"><strong>${r.runner}</strong><span class="small muted">online · runner ${r.version || "?"} · connected ${timeAgo(new Date(r.connectedAt).toISOString())}</span></div>
              ${r.clis.length ? r.clis.map((c) => cliRow(r, c)) : html`<p class="small muted">No supported CLI is installed on this server.</p>`}
            </div>`,
          )
        : html`<div class="card muted">No server is online. Add one below, or check that yours is running.</div>`}
      <details class="card">
        <summary>Add a server</summary>
        <p class="small muted">Any Ubuntu/Debian machine that stays on, such as a free Oracle Cloud VM. You get one command to paste on it; it installs everything and connects here.</p>
        <form class="controls" method="post" action="/panel/connections/servers">
          <input type="text" name="name" placeholder="Name, e.g. oracle-vm" maxlength="40" pattern="[A-Za-z0-9._-]{1,40}" required>
          <button class="small">Create setup command</button>
        </form>
        ${tokens.length
          ? html`<h4>Server tokens</h4>${tokens.map(
              (t) => html`<div class="controls" style="justify-content:space-between">
                <span>${t.name} <span class="small muted">created ${timeAgo(t.createdAt)}${t.revokedAt ? " · revoked" : ""}</span></span>
                ${t.revokedAt
                  ? ""
                  : html`<form method="post" action="/panel/connections/servers/revoke"><input type="hidden" name="id" value="${t.id}"><button class="small danger">Revoke</button></form>`}
              </div>`,
            )}`
          : ""}
        <h4>Update a server</h4>
        <p class="small muted">Gets the latest runner and Codex; keeps its token and logins.</p>
        <pre class="copy">curl -fsSL ${url.origin}/install.sh | sudo bash</pre>
      </details>

      <h2>API keys</h2>
      ${secretOk ? "" : html`<p class="notice">The hub's <code>KEYS_SECRET</code> isn't set, so keys can't be stored yet.</p>`}
      ${keys.map(
        (k) => html`<div class="card"><div class="controls" style="justify-content:space-between;margin:0">
          ${k.provider === "custom"
            ? html`<span><b>${k.label}</b> <span class="small muted">${customSubtitle(k)} · added ${timeAgo(k.createdAt)}</span></span>`
            : html`<span><b>${PROVIDERS[k.provider]?.name ?? k.provider}</b> · ${k.label} <span class="small muted">••••${k.hint} · added ${timeAgo(k.createdAt)}</span></span>`}
          <span class="controls" style="margin:0">
            <a class="button small ghost" href="/panel/council/add?source=${encodeURIComponent(`key:${k.id}`)}">Pick models</a>
            <form method="post" action="/panel/connections/keys/remove"><input type="hidden" name="id" value="${k.id}"><button class="small danger">Remove</button></form>
          </span>
        </div></div>`,
      )}
      <div class="card">
        <form class="stack" method="post" action="/panel/connections/keys">
          <label>Provider
            <select name="provider">${KEY_PROVIDERS.map((p) => html`<option value="${p}">${PROVIDERS[p].name}: ${PROVIDERS[p].keyHint}</option>`)}</select>
          </label>
          <label>API key <input type="password" name="key" autocomplete="off" required placeholder="Paste the key"></label>
          <label>Label (optional) <input type="text" name="label" maxlength="60" placeholder="e.g. personal"></label>
          <button ${secretOk ? "" : "disabled"}>Save key</button>
        </form>
        <p class="small muted">Keys are checked, then stored encrypted; only the last 4 characters are ever shown. Workers AI needs no key: add its models from Council.</p>
        <p class="small">Get a key: ${KEY_PROVIDERS.map((p, i) => html`${i ? " · " : ""}<a href="${PROVIDERS[p].keyUrl}" rel="noopener noreferrer" target="_blank">${PROVIDERS[p].name}</a>`)}</p>
      </div>
      <details class="card">
        <summary>Add a custom provider</summary>
        <p class="small muted">Any API that speaks the OpenAI chat format (<code>/chat/completions</code>): Groq, DeepSeek, Mistral, Together, xAI, OpenRouter-style gateways, or your own model server.</p>
        <form class="stack" method="post" action="/panel/connections/custom">
          <label>Name <input type="text" name="label" required maxlength="40" placeholder="e.g. Groq"></label>
          <label>Base URL <input type="text" name="base_url" required maxlength="200" inputmode="url" placeholder="https://api.groq.com/openai/v1"></label>
          <label>API key (if it needs one) <input type="password" name="key" autocomplete="off" placeholder="Paste the key"></label>
          <button ${secretOk ? "" : "disabled"}>Save provider</button>
        </form>
        <p class="small muted">The base URL is the part before <code>/chat/completions</code>, and must be https. Examples: <code>https://api.groq.com/openai/v1</code>, <code>https://api.deepseek.com/v1</code>, <code>https://api.mistral.ai/v1</code>, <code>https://api.together.xyz/v1</code>, <code>https://api.x.ai/v1</code>. Check the provider's docs; these change. Keys are stored encrypted like the others.</p>
      </details>

      ${events.length
        ? html`<h2>Recent changes</h2><div class="card"><ol class="timeline">${events.map(
            (e) => html`<li><time datetime="${e.created_at}">${timeAgo(e.created_at)}</time><span>${e.event.replaceAll("_", " ")} <span class="muted">· ${e.subject.length > 30 ? `${e.subject.slice(0, 8)}…` : e.subject}</span></span></li>`,
          )}</ol></div>`
        : ""}
    `,
    { nav: "connections", headers: { "cache-control": "no-store" } },
  );
}

async function addKey(env: HubEnv, form: FormData): Promise<Response> {
  if (!keysSecretReady(env.KEYS_SECRET)) return back("/panel/connections", { err: "The hub's KEYS_SECRET isn't set." });
  const provider = str(form, "provider", 20) as ApiProvider;
  const key = String(form.get("key") ?? "").trim();
  const label = str(form, "label", 60) || "key";
  if (!KEY_PROVIDERS.includes(provider)) return back("/panel/connections", { err: "Pick a provider." });
  if (key.length < 8 || key.length > 400 || /\s/.test(key)) return back("/panel/connections", { err: "That doesn't look like an API key." });
  let count = 0;
  try {
    count = (await listProviderModels(provider, key)).length;
  } catch (err) {
    return back("/panel/connections", { err: `${PROVIDERS[provider].name} rejected the key: ${err instanceof Error ? err.message : err}` });
  }
  const id = await addApiKey(env.DB, env.KEYS_SECRET, { provider, label, key });
  return back(`/panel/council/add?source=${encodeURIComponent(`key:${id}`)}`, { ok: `Key saved. ${count} models available; pick the ones you want.` });
}

async function addCustom(env: HubEnv, form: FormData): Promise<Response> {
  if (!keysSecretReady(env.KEYS_SECRET)) return back("/panel/connections", { err: "The hub's KEYS_SECRET isn't set." });
  const label = str(form, "label", 40);
  const baseUrl = normalizeBaseUrl(str(form, "base_url", 200));
  const key = String(form.get("key") ?? "").trim();
  if (!label) return back("/panel/connections", { err: "Give the provider a name." });
  if (!baseUrl) return back("/panel/connections", { err: "The base URL must be a full https:// address, like https://api.example.com/v1." });
  if (key && (key.length < 8 || key.length > 400 || /\s/.test(key))) return back("/panel/connections", { err: "That doesn't look like an API key." });
  let note: string;
  try {
    const count = (await listProviderModels("custom", key || null, fetch, baseUrl)).length;
    note = count ? `${count} models available; pick the ones you want.` : "It didn't list any models; type the model ids you want.";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof KeyRejectedError) return back("/panel/connections", { err: `${label} refused the ${key ? "key" : "request (does it need a key?)"}: ${msg}` });
    note = `Couldn't list its models (${msg.slice(0, 200)}); type the model ids you want.`;
  }
  const id = await addApiKey(env.DB, env.KEYS_SECRET, { provider: "custom", label, key, baseUrl });
  return back(`/panel/council/add?source=${encodeURIComponent(`key:${id}`)}`, { ok: `${label} saved. ${note}` });
}

async function removeKey(env: HubEnv, form: FormData): Promise<Response> {
  const id = str(form, "id", 40);
  if (!UUID.test(id)) return back("/panel/connections");
  await removeApiKey(env.DB, id);
  return back("/panel/connections", { ok: "Key removed, along with the counselors that used it." });
}

async function addServer(env: HubEnv, url: URL, form: FormData): Promise<Response> {
  const name = str(form, "name", 40);
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(name)) return back("/panel/connections", { err: "Use letters, digits, dots, dashes or underscores for the name." });
  const { token } = await createRunnerToken(env.DB, name);
  const command = `curl -fsSL ${url.origin}/install.sh | sudo OC_RUNNER_TOKEN=${token} bash`;
  // Rendered directly (not redirected), so the token appears only in this response.
  return connectionsPage(
    env,
    new URL("/panel/connections", url),
    html`<div class="card synthesis">
      <p><b>Setup command for ${name}</b></p>
      <p class="small muted">On the server (Ubuntu/Debian), paste this once. It installs Node, Codex and the runner, then connects here. This command contains the server's token and is shown only now.</p>
      <pre class="copy">${command}</pre>
      <p class="small muted">When it says it's done, reload this page and tap <b>Sign in with ChatGPT</b> next to ${name}.</p>
    </div>`,
  );
}

async function revokeServer(env: HubEnv, form: FormData): Promise<Response> {
  const id = str(form, "id", 40);
  if (UUID.test(id)) await revokeRunnerToken(env.DB, id);
  return back("/panel/connections", { ok: "Token revoked. That server can no longer connect (it stays connected until it reconnects)." });
}

async function startLogin(env: HubEnv, form: FormData): Promise<Response> {
  const runner = str(form, "runner", 60);
  const cli = str(form, "cli", 20) as RunnerCli;
  if (!RUNNER_CLIS.includes(cli)) return back("/panel/connections");
  const res = await runnerHub(env).startLogin(runner, cli);
  if (!res.ok) return back("/panel/connections", { err: res.error });
  return back(`/panel/connections/login/${res.loginId}`);
}

async function loginPage(env: HubEnv, loginId: string): Promise<Response> {
  const rec: LoginRecord | null = await runnerHub(env).loginState(loginId);
  if (!rec) return back("/panel/connections", { err: "That sign-in has expired. Start it again." });
  const name = CLI_NAMES[rec.cli];
  let body: Raw;
  if (rec.state === "starting") {
    body = html`<div class="card"><p>Asking <b>${rec.runner}</b> for a sign-in code…</p><p class="small muted">This page refreshes by itself.</p></div>`;
  } else if (rec.state === "pending") {
    let host = "";
    try {
      host = new URL(rec.url ?? "").host;
    } catch {}
    body = html`<p class="notice"><b>Only enter this code if you tapped Sign in here yourself, just now</b> (started ${timeAgo(new Date(rec.createdAt).toISOString())}).
      It signs your ${name} account in on the server <b>${rec.runner}</b>, and whoever controls that server can use your plan.
      Never enter a code someone sent you. If you didn't start this, close this page and revoke ${rec.runner}'s token under Connections.</p>
    <div class="card synthesis stack">
      <p><b>1.</b> Open <a href="${rec.url}" target="_blank" rel="noopener noreferrer">${rec.url}</a>${host ? html` <span class="small muted">(${host})</span>` : ""} and sign in to your ${rec.cli === "codex" ? "ChatGPT" : ""} account.</p>
      <p><b>2.</b> Enter this code:</p>
      <p class="big-code copy">${rec.code}</p>
      <p class="small muted">Waiting for you to finish. This page refreshes by itself. If ChatGPT says device code sign-in is off, turn it on under ChatGPT Settings → Security, then start again.</p>
    </div>`;
  } else if (rec.state === "done") {
    body = html`<div class="card"><p class="ok-note">${name} is signed in on ${rec.runner}.</p>
      <div class="controls"><a class="button" href="/panel/council/add?source=${encodeURIComponent(`cli:${rec.cli}`)}">Pick models</a><a class="button ghost small" href="/panel/connections">Back to Connections</a></div></div>`;
  } else {
    body = html`<div class="card"><p class="notice">The sign-in didn't complete${rec.message ? html`: ${rec.message}` : "."}</p>
      <form method="post" action="/panel/connections/login"><input type="hidden" name="runner" value="${rec.runner}"><input type="hidden" name="cli" value="${rec.cli}"><button>Try again</button></form></div>`;
  }
  return page(`Sign in to ${name}`, html`<h1>Sign in to ${name}</h1>${body}`, {
    nav: "connections",
    refreshSeconds: rec.state === "starting" || rec.state === "pending" ? 3 : undefined,
    headers: { "cache-control": "no-store" },
  });
}
