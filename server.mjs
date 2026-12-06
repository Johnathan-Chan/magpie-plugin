// 自动路由组插件：页面服务 + 后台维护。
//
// 三个约束决定了这里的写法（0.1.4798 实测）：
// 1. magpie 的插件页 CSP 是 connect-src 'none'，页面自己发不出任何请求 →
//    page/ 只做带路页，真正的 UI 由这个 service 吐；数据直接内联进 HTML，
//    页面里没有一处 fetch。
// 2. 沙盒 frame（sandbox allow-scripts）没有 allow-forms，表单提交会被拦 →
//    所有操作都是 GET 链接 + 整页刷新，不用 POST 表单也不用 fetch。
// 3. SetOptions/SetPageOptions 无条件重启 Bun host，而本 service 就在 host 里 →
//    插件状态只写自己的 state.json，绝不写 magpie 的 options。
import { createServer } from "node:http"
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { aliasKeys, applyMerge, enabledModels, groupByModel, groupId, nearMiss, pickModel, sameVersion, splitAliases } from "./lib.js"

const VERSION = "0.1.0"
const PLUGIN = "magpie-auto-group"
const ROUTING = PLUGIN + "/unlimited" // 与 unlimited.middleware.js 的 strategies key 对应
const DEFAULT_PORT = 3479

// ---- 状态 -----------------------------------------------------------------

function stateDir() {
  if (process.env.XDG_STATE_HOME) return path.join(process.env.XDG_STATE_HOME, PLUGIN)
  return path.join(os.homedir(), ".local", "state", PLUGIN)
}

const STATE_FILE = path.join(stateDir(), "state.json")

function loadState() {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return {
      // 用户点名要维护的模型：{q 原样输入, aliases 用 | 分开的叫法, keys 命中的分组键, id 组 id}
      // 删组即从此移除。早期版本存的是字符串或 {keys}，这里顺手迁移。
      wanted: (Array.isArray(s.wanted) ? s.wanted : []).map((w) => {
        if (typeof w === "string") return { q: w, aliases: splitAliases(w), keys: [w], id: groupId(w) }
        if (!w || typeof w !== "object") return null
        const keys = Array.isArray(w.keys) ? w.keys : []
        // 老条目没有 aliases：把原来的 q 和已经匹配到的键都当别名，组不会缩小。
        const aliases = Array.isArray(w.aliases) ? w.aliases : [...new Set([...splitAliases(w.q), ...keys])]
        return { ...w, aliases, keys }
      }).filter((w) => w && w.keys.length),
      blacklist: s.blacklist && typeof s.blacklist === "object" ? s.blacklist : {},
      bili: s.bili && typeof s.bili === "object" ? s.bili : {},
      llm: s.llm && typeof s.llm === "object" ? s.llm : {},
      groupDefaults: s.groupDefaults && typeof s.groupDefaults === "object" ? s.groupDefaults : {},
      lastSync: s.lastSync || null,
      lastBili: s.lastBili || null,
      lastLlm: s.lastLlm || null,
      lastMerge: s.lastMerge || null,
      lastError: s.lastError || "",
    }
  } catch {
    return { wanted: [], blacklist: {}, bili: {}, llm: {}, groupDefaults: {}, lastSync: null, lastBili: null, lastLlm: null, lastMerge: null, lastError: "" }
  }
}

function saveState(s) {
  mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  const tmp = STATE_FILE + ".tmp"
  writeFileSync(tmp, JSON.stringify(s, null, 2))
  renameSync(tmp, STATE_FILE)
}

// ---- magpie 调用 ----------------------------------------------------------

// web API（3430）要 cookie，key 在容器 env 里。
const WEB_KEY = process.env.MAGPIE_WEB_KEY || ""
const WEB_PORT = process.env.MAGPIE_WEB_PORT || "3430"

function loopback(addr) {
  let a = addr || "127.0.0.1:3425"
  if (a.startsWith("0.0.0.0:")) a = "127.0.0.1:" + a.slice(8)
  if (a.startsWith("[::]:")) a = "127.0.0.1:" + a.slice(5)
  return a
}

function webBase() {
  return "http://" + loopback(process.env.MAGPIE_ADDR).replace(/:\d+$/, "") + ":" + WEB_PORT
}

function gatewayBase() {
  return "http://" + loopback(process.env.MAGPIE_ADDR)
}

// 页面上「打开 magpie」要的是浏览器能到的地址：MAGPIE_PUBLIC_URL 是网关口，
// web UI 在 3430。
function publicWeb() {
  const pub = process.env.MAGPIE_PUBLIC_URL || ""
  if (!pub) return ""
  try {
    const u = new URL(pub)
    u.port = WEB_PORT
    u.pathname = "/"
    u.search = ""
    return u.origin
  } catch {
    return ""
  }
}

async function web(pathname, init) {
  const r = await fetch(webBase() + pathname, {
    ...init,
    headers: { "content-type": "application/json", cookie: "magpie_web_3430=" + WEB_KEY, ...(init && init.headers) },
    signal: AbortSignal.timeout(30000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error(pathname + " → " + r.status + " " + text.slice(0, 200))
  return text ? JSON.parse(text) : null
}

async function readProviders(state) {
  const r = await web("/api/providers")
  return Array.isArray(r.providers) ? r.providers : []
}

async function readGroups() {
  const r = await web("/api/groups")
  return Array.isArray(r.groups) ? r.groups : []
}


// ---- 策略模型（可选） -----------------------------------------------------
//
// 用户可能写多个叫法（用 | 分隔）。配了策略模型，就把「这几个叫法」和网关里
// 每个候选键一起交给它，由它判断哪些键是同一个底层模型；没配就只用别名匹配。

// 网关里全部候选键 → [{key, samples:[供应商 :: 模型名]}]
function keyIndex(providers, opts) {
  const map = new Map()
  for (const m of enabledModels(providers, opts)) {
    if (!map.has(m.key)) map.set(m.key, [])
    const list = map.get(m.key)
    const s = m.provider + " :: " + m.name
    if (list.length < 5 && !list.includes(s)) list.push(s)
  }
  return [...map].map(([key, samples]) => ({ key, samples }))
}

// 判断规则是 prompt，不是代码：改这里就能换判断口径。
const MERGE_RULES = `判断标准：
1. 同一个底层模型、只是不同供应商的叫法不同（大小写、连字符、vendor 前缀、厂商缩写 sn- 等）→ 是。
2. 同一模型的日期快照后缀（如 -1017、-20250630）→ 是；真正的版本号不同（如 4.1 与 4.2、5.3 与 5.4）→ 否。
3. 候选键完全没有任何版本号，而用户的叫法里带版本号 → 否（那通常是另一个更小的模型）。
4. free / 免费 与付费 → 否。
5. 尺寸或规格不同（如 35b 与 7b、omni 与普通、next 与普通）→ 否。
6. 拿不准 → 否。`

// d3 是决策模型（POST /v1/systemone），不是聊天模型：每个候选键问一个是/否，
// 一次读入所有问题，比逐个聊天快得多，也更容易守住「拿不准就说否」。
// 阈值 0.8 而非官方的 0.5：实测只输 "glm" 时，glm-5.4 / glm-5.2 会得到 0.59–0.66，
// 0.5 会把三个版本并成一组。
const D3_YES = 0.8

function aliasText(aliases) {
  return (aliases || []).map((a) => `「${a}」`).join("、")
}

async function askD3(base, aliases, index) {
  const questions = {}
  for (const x of index) {
    questions[x.key] = {
      type: "noul",
      instructions:
        `用户要建一个路由组，这个模型在网关里可能叫：${aliasText(aliases)}。
` +
        `候选模型键是「${x.key}」，由这些供应商提供：${x.samples.join("; ")}。
` +
        `它和用户说的这个模型是不是同一个底层模型？\n${MERGE_RULES}`,
    }
  }
  const r = await fetch(base + "/systemone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state: { task: "LLM 网关模型归并" }, questions }),
    signal: AbortSignal.timeout(60000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error("策略模型 " + r.status + " " + text.slice(0, 160))
  const j = JSON.parse(text)
  const keys = []
  for (const [k, v] of Object.entries(j.answers || {})) {
    if (v && !v.error && typeof v.noul === "number" && v.noul >= D3_YES) keys.push(k)
  }
  return { name: "", keys, model: j.model || "d3" }
}

function llmPrompt(aliases, index) {
  return `你在给一个 LLM 网关做模型归并。下面是网关里已有的模型分组键，括号里是提供它的供应商和它们自己的叫法。

${index.map((x) => "- " + x.key + "  (" + x.samples.join(" | ") + ")").join("\n")}

用户要建的路由组，这个模型在网关里可能叫：${aliasText(aliases)}

判断上面哪些键指的是同一个底层模型，并且和用户说的这个模型是同一个。

硬规则（违反即错）：
${MERGE_RULES}

只输出一行 JSON，不要解释：
{"name":"规范显示名","keys":["键1","键2"]}`
}

async function askChat(base, state, aliases, index) {
  const l = state.llm || {}
  const body = {
    model: l.model || (await firstModel(base)),
    messages: [{ role: "user", content: llmPrompt(aliases, index) }],
    temperature: 0,
    max_tokens: 1500,
  }
  if (l.key) body.api_key = l.key // 有些网关只认 body 里的 key，不认 Bearer
  const headers = { "content-type": "application/json" }
  if (l.key) headers.authorization = "Bearer " + l.key
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error("策略模型 " + r.status + " " + text.slice(0, 160))
  const j = JSON.parse(text)
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || {}
  // 有的模型把答案放在 reasoning 里，content 为 null。
  const out = pickModel(msg.content || msg.reasoning || msg.reasoning_content, index.map((x) => x.key))
  return { ...out, model: body.model }
}

// 两种协议自动区分：GET /models 回 {data:[…]} 是 OpenAI 兼容，回 {models:[…]} 是 d3。
// 地址允许写 http://host:4101 或 http://host:4102/v1，缺 /v1 时自动补一次。
async function llmKind(base) {
  for (const b of [base, base + "/v1"]) {
    let j
    try {
      const r = await fetch(b + "/models", { signal: AbortSignal.timeout(15000) })
      if (!r.ok) continue
      j = await r.json()
    } catch {
      continue
    }
    if (Array.isArray(j && j.models)) return { base: b, kind: "d3" }
    if (Array.isArray(j && j.data)) return { base: b, kind: "openai" }
  }
  throw new Error("策略模型 " + base + " 没有 OpenAI 兼容的 /models，也不是 d3")
}

async function askModel(state, aliases, index) {
  const l = state.llm || {}
  const url = String(l.url || "").trim().replace(/\/+$/, "").replace(/\/(chat\/completions|systemone)$/, "")
  if (!url) return null
  const probe = await llmKind(url)
  const out =
    probe.kind === "d3"
      ? await askD3(probe.base, aliases, index)
      : await askChat(probe.base, state, aliases, index)
  state.lastLlm = { at: Date.now(), query: aliases.join(" | "), kind: probe.kind, name: out.name, keys: out.keys, model: out.model }
  return out
}

async function firstModel(base) {
  const r = await fetch(base + "/models", { signal: AbortSignal.timeout(15000) })
  const j = await r.json()
  const id = j && j.data && j.data[0] && j.data[0].id
  if (!id) throw new Error("策略模型没有配 model，且 " + base + "/models 里没有模型")
  return id
}

// ---- 按别名解析（需求②） -------------------------------------------------
//
// 同款模型在不同供应商里叫法不一致（dumate 没有 merge，id 是 deepseek-v41-flash；
// minimax 有 minimax-m4 与 minimaxm4）。插件不做任何猜测：用户用 | 把几个叫法
// 都写上，每个叫法各自匹配，取并集建组。新增供应商时，只要它的叫法命中其中
// 任何一个，就自动进组。

// resolveWanted: 输入（可用 | 分隔多个叫法）→ 要维护的组。
// 别名匹配先算出来（它一定进组）；配了策略模型就再让它从全部候选键里补。
// 组 id 取第一个叫法命中的第一个键，所以把规范叫法写在最前面，id 就稳定。
async function resolveWanted(state, query, providers) {
  const aliases = splitAliases(query)
  const opts = { blacklist: state.blacklist }
  const named = aliasKeys(providers, aliases, opts)
  const index = keyIndex(providers, opts)
  const allKeys = index.map((x) => x.key)
  let keys = named
  let name = ""
  if (state.llm && state.llm.url) {
    try {
      const out = await askModel(state, aliases, index)
      if (out && out.keys.length) {
        // 策略模型给的键并进来，别名命中的永远保留。
        const merged = [...new Set([...named, ...out.keys])]
        // 用户没写版本号而它混了多个版本（"glm" → 5.4 + 5.3）：不建混版本的组。
        keys = sameVersion(aliases, merged) ? merged : []
        name = out.name || ""
        if (state.lastLlm) state.lastLlm.keys = keys
      }
    } catch (e) {
      state.lastLlm = { at: Date.now(), query: aliases.join(" | "), error: String((e && e.message) || e) }
    }
  }
  // 判为「不是同一个模型」的键记下来，定时同步时不必重问。
  const rejected = keys.length ? allKeys.filter((k) => !keys.includes(k)) : []
  return { q: String(query || "").trim(), name, aliases, keys, id: groupId(keys[0] || aliases[0] || "model"), rejected }
}

// mergeNewKeys: 定时同步时，网关里出现了组还没见过的键（新供应商/新模型），
// 只把这些新键交给策略模型判断，判为同款的并进组；判为不是的记进 rejected。
async function mergeNewKeys(state, w, providers) {
  if (!(state.llm && state.llm.url)) return
  const opts = { blacklist: state.blacklist }
  const index = keyIndex(providers, opts)
  const known = new Set(w.keys || [])
  const rejected = new Set(w.rejected || [])
  const fresh = index.filter((x) => !known.has(x.key) && !rejected.has(x.key))
  if (!fresh.length) return
  const out = await askModel(state, w.aliases || splitAliases(w.q), fresh)
  if (!out) return
  // 策略模型答了「都不是」也算答了：全部记进 rejected，否则每轮同步都重问一遍。
  const m = applyMerge(out.keys, w.keys, fresh.map((x) => x.key))
  w.keys = m.keys
  w.rejected = [...new Set([...(w.rejected || []), ...m.rejected])]
  if (m.added.length) w.mergedAt = Date.now()
  state.lastMerge = { at: Date.now(), query: (w.aliases || []).join(" | "), checked: fresh.length, added: m.added }
  return m.added.length
}

// ---- 组维护（需求②③④） ---------------------------------------------------

function defaultGroup(g, opts) {
  const d = opts || {}
  return {
    id: groupId(g.key),
    name: "magpie-auto-group/" + g.name,
    note: "由 " + PLUGIN + " 自动维护",
    members: g.members.map((m) => m.provider + "/" + m.model),
    routing: d.routing || ROUTING,
    affinity: d.affinity === undefined ? "session" : d.affinity,
    firstToken: d.firstToken === undefined ? 60 : Number(d.firstToken),
    context: d.context === undefined ? 0 : Number(d.context),
    sink: d.sink === undefined ? true : !!d.sink,
    unlists: d.unlists === undefined ? true : !!d.unlists,
  }
}

// 只维护用户点名的模型：wanted 里每项，找到就建/补成员，找不到就跳过。
async function syncGroups(state) {
  const [providers, groups] = await Promise.all([readProviders(state), readGroups()])
  const existing = new Map(groups.map((g) => [g.id, g]))
  const added = [], updated = [], missing = []
  const opts = { blacklist: state.blacklist }

  for (const w of state.wanted) {
    // 每轮都按别名重新匹配：新供应商只要叫法命中其中一个别名，就自动进组。
    const aliased = aliasKeys(providers, w.aliases || splitAliases(w.q), opts)
    if (aliased.length) w.keys = [...new Set([...w.keys, ...aliased])]
    // 别名没覆盖到的新键（别的供应商换了叫法）交给策略模型判断，判同款就并进来。
    await mergeNewKeys(state, w, providers).catch((e) => console.error("[auto-group] merge:", e.message))
    const g = groupByModel(providers, w.keys, opts)
    if (!g) { missing.push(w.q || w.id); continue }
    const want = defaultGroup(g, state.groupDefaults)
    want.id = w.id
    if (w.name) want.name = "magpie-auto-group/" + w.name
    const have = existing.get(want.id)
    if (!have) {
      await web("/api/groups/save", { method: "POST", body: JSON.stringify(want) })
      added.push(want.id)
      continue
    }
    // 后续新增的供应商自动追加；已有成员（含 :high 之类的档位后缀）原样保留。
    const haveMembers = new Set((have.members || []).map((m) => String(m).replace(/:[a-z]+$/, "")))
    const add = want.members.filter((m) => !haveMembers.has(m))
    if (add.length) {
      await web("/api/groups/save", {
        method: "POST",
        body: JSON.stringify({ ...want, name: have.name || want.name, members: [...(have.members || []), ...add] }),
      })
      updated.push({ id: want.id, added: add })
    }
  }

  state.lastSync = { at: Date.now(), wanted: state.wanted.length, added: added.length, updated: updated.length, missing }
  saveState(state)
  return { added, updated, missing }
}

async function deleteGroup(state, id) {
  // 组可能已经不在（用户先在 magpie 里删了），那不是错误：仍然从维护列表移除。
  await web("/api/groups/delete", { method: "POST", body: JSON.stringify({ ids: [id] }) }).catch((e) => {
    if (!/no group/.test(String((e && e.message) || e))) throw e
  })
  state.wanted = state.wanted.filter((w) => w.id !== id)
  saveState(state)
  return id
}

// ---- bili 同步（需求⑤） ---------------------------------------------------

async function syncBili(state) {
  const b = state.bili
  const base = String(b.url || "").replace(/\/+$/, "")
  if (!base) throw new Error("还没有配置 bili 地址")

  const r = await fetch(gatewayBase() + "/v1/models", { signal: AbortSignal.timeout(30000) })
  if (!r.ok) throw new Error("GET /v1/models → " + r.status)
  const models = await r.json()
  const want = {}
  for (const m of models.data || []) {
    const ctx = Number(m.context_window || m.context_length || 0)
    if (!ctx || !m.id) continue
    want[m.id] = { context: ctx, output: Number(m.max_output_tokens || 0) }
  }

  // bili 的 providers 是整体替换：必须先读、只改目标上游、再写回。
  const cfgRes = await fetch(base + "/__bili/config", { signal: AbortSignal.timeout(30000) })
  if (!cfgRes.ok) throw new Error("GET /__bili/config → " + cfgRes.status)
  const cfg = await cfgRes.json()
  const providers = cfg.providers || {}
  const target = b.upstream || Object.keys(providers)[0]
  if (!target || !providers[target]) throw new Error("bili 配置里没有上游 " + (target || "(空)"))

  const before = providers[target].models || {}
  // 只增改：先铺开已有项，再覆盖本次同步到的（不删 bili 里用户自己加的模型）。
  const merged = { ...before }
  for (const [k, v] of Object.entries(want)) merged[k] = { ...(before[k] || {}), ...v }
  providers[target].models = merged

  const put = await fetch(base + "/__bili/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providers }),
    signal: AbortSignal.timeout(30000),
  })
  if (!put.ok) throw new Error("PUT /__bili/config → " + put.status + " " + (await put.text()).slice(0, 200))
  await fetch(base + "/__bili/config/reload", { method: "POST", signal: AbortSignal.timeout(15000) }).catch(() => {})

  state.lastBili = {
    at: Date.now(),
    upstream: target,
    models: Object.keys(merged).length,
    added: Object.keys(merged).filter((k) => !before[k]).length,
    removed: Object.keys(before).filter((k) => !merged[k]).length,
  }
  saveState(state)
  return state.lastBili
}

// ---- 后台循环 ------------------------------------------------------------

let looping = false
async function loop() {
  if (looping) return
  looping = true
  try {
    const state = loadState()
    const every = Math.max(30, Number(state.bili.everySeconds) || 300) * 1000
    await syncGroups(state).catch((e) => console.error("[auto-group] sync:", e.message))
    if (state.bili.url && state.bili.on) {
      await syncBili(state).catch((e) => console.error("[auto-group] bili:", e.message))
    }
    setTimeout(loop, every).unref?.()
  } finally {
    looping = false
  }
}

// ---- HTTP -----------------------------------------------------------------

function hostOK(req, port) {
  const h = String(req.headers.host || "")
  return h === "127.0.0.1:" + port || h === "localhost:" + port
}

function originOK(req) {
  // 沙盒 frame 的请求带 Origin: null，导航不带 Origin；其它站点一律拒。
  const o = req.headers.origin
  return o === undefined || o === "null"
}

function send(res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
  res.writeHead(code, {
    "content-type": type || "application/json; charset=utf-8",
    "content-length": buf.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  })
  res.end(buf)
}

function json(res, code, v) {
  send(res, code, JSON.stringify(v), "application/json; charset=utf-8")
}

async function snapshot(state) {
  const [providers, groups] = await Promise.all([readProviders(state), readGroups()])
  const opts = { blacklist: state.blacklist }
  const found = []
  for (const w of state.wanted) {
    // 显示用别名 + 策略模型并进来的键，跟 syncGroups 的成员保持一致。
    const keys = [...new Set([...(w.keys || []), ...aliasKeys(providers, w.aliases || splitAliases(w.q), opts)])]
    const g = groupByModel(providers, keys, opts)
    const have = groups.find((x) => x.id === w.id)
    found.push({
      id: w.id,
      q: w.q || "",
      aliases: w.aliases || splitAliases(w.q),
      name: g ? (w.name || g.name) : (w.name || w.q || w.id),
      keys,
      members: g ? g.members.map((m) => m.provider + "/" + m.model) : [],
      exists: !!have,
      groupMembers: have ? (have.members || []).length : 0,
      routing: have ? have.routing : "",
    })
  }
  return {
    version: VERSION,
    routing: ROUTING,
    web: webBase(),
    gateway: gatewayBase(),
    providers: providers.map((p) => ({
      id: p.id,
      name: p.name || p.id,
      off: p.off === true,
      models: (p.models || []).filter((m) => m.on !== false).length,
      blocked: state.blacklist[p.id] === true,
    })),
    found,
    state: {
      wanted: state.wanted,
      blacklist: state.blacklist,
      bili: state.bili,
      groupDefaults: state.groupDefaults,
      lastSync: state.lastSync,
      lastBili: state.lastBili,
      llm: state.llm,
      lastLlm: state.lastLlm,
      lastMerge: state.lastMerge,
      lastError: state.lastError,
    },
  }
}

// magpie 连不上时页面仍要能开：返回带错误的快照，而不是 500 白屏。
async function safeSnapshot(state) {
  try {
    return await snapshot(state)
  } catch (e) {
    return {
      version: VERSION,
      routing: ROUTING,
      web: publicWeb(),
      gateway: gatewayBase(),
      providers: [],
      found: [],
      state: { ...state, lastError: String((e && e.message) || e) },
    }
  }
}

async function handle(req, res, port) {
  if (!originOK(req)) return json(res, 403, { error: "only this plugin's page may call the service" })
  if (!hostOK(req, port)) return json(res, 403, { error: "invalid host" })

  const url = new URL(req.url, "http://127.0.0.1")
  const p = url.pathname
  const q = url.searchParams

  try {
    // 所有动作都是 GET + 跳回首页：沙盒 frame 没有 allow-forms，也不能 fetch。
    if (p === "/add") {
      const state = loadState()
      const providers = await readProviders(state)
      const w = await resolveWanted(state, q.get("model"), providers)
      if (w.keys.length) {
        // 同一模型再添加别的叫法：并进已有的那一项，而不是建第二个组。
        const same = state.wanted.find((x) => x.id === w.id)
        if (same) {
          same.aliases = [...new Set([...(same.aliases || []), ...w.aliases])]
          // 叫法变了，之前判否的键要重新问一遍（新叫法可能正好是它）。
          same.rejected = []
        }
        else state.wanted.push(w)
        saveState(state)
        await syncGroups(state)
        return back(res)
      }
      // 没命中时把网关里相近的键列出来，用户照着补一个 | 叫法就能建组。
      const near = nearMiss(providers, w.aliases[0] || "", { blacklist: state.blacklist }).slice(0, 8)
      return back(
        res,
        "没找到模型 " + (q.get("model") || "") + (near.length ? "。网关里相近的有：" + near.join("、") + "（用 | 把要的写上）" : "，网关里没有相近的键")
      )
    }
    if (p === "/remove") {
      const state = loadState()
      const id = String(q.get("id") || "")
      if (q.get("yes") !== "1") return send(res, 200, confirmHTML(id, q), "text/html; charset=utf-8")
      await deleteGroup(state, id)
      return back(res)
    }
    if (p === "/sync") {
      const state = loadState()
      await syncGroups(state)
      return back(res)
    }
    if (p === "/blacklist") {
      const state = loadState()
      const id = String(q.get("provider") || "")
      if (q.get("on") === "1") state.blacklist[id] = true
      else delete state.blacklist[id]
      saveState(state)
      return back(res)
    }
    if (p === "/bili") {
      const state = loadState()
      state.bili = {
        ...state.bili,
        url: String(q.get("url") || "").trim(),
        upstream: String(q.get("upstream") || "").trim(),
        everySeconds: Math.max(30, Number(q.get("every")) || 300),
        on: q.get("on") === "1",
      }
      saveState(state)
      return back(res)
    }
    if (p === "/llm") {
      const state = loadState()
      state.llm = {
        url: String(q.get("url") || "").trim(),
        model: String(q.get("model") || "").trim(),
        key: String(q.get("key") || "").trim(),
      }
      saveState(state)
      return back(res)
    }
    if (p === "/open") {
      // 需求④：跳到 magpie 的路由组页面。web UI 要 ?k=，key 只在服务端拼。
      const base = publicWeb() || webBase()
      res.writeHead(303, { location: base + "/?k=" + encodeURIComponent(WEB_KEY) + "&view=groups", "cache-control": "no-store" })
      return res.end()
    }
    if (p === "/bili/sync") {
      const state = loadState()
      try {
        await syncBili(state)
        state.lastError = ""
      } catch (e) {
        state.lastError = String((e && e.message) || e)
      }
      saveState(state)
      return back(res)
    }
    if (p === "/api/state") return json(res, 200, await safeSnapshot(loadState()))
    if (p === "/" || p === "/index.html") return send(res, 200, pageHTML(await safeSnapshot(loadState()), q), "text/html; charset=utf-8")
    return json(res, 404, { error: "no " + req.method + " " + p })
  } catch (e) {
    return json(res, 500, { error: String((e && e.message) || e) })
  }
}

// 沙盒 frame 没有 allow-modals，confirm() 直接返回 false，只能自己画确认页。
function confirmHTML(id, q) {
  const zh = String(q.get("lang") || "zh").startsWith("zh")
  const t = (a, b) => (zh ? a : b)
  return `<!doctype html><html lang="${zh ? "zh" : "en"}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${t("删除自动组", "Delete group")}</title>
<style>body{margin:0;padding:1.2em;font:14px/1.6 system-ui,-apple-system,"Segoe UI","Noto Sans SC",sans-serif;color-scheme:light dark}
a{display:inline-block;margin-right:.6em;padding:.25em .8em;border:1px solid currentColor;border-radius:6px;text-decoration:none;color:inherit}
a.pri{background:#2563eb;border-color:#2563eb;color:#fff}a.danger{color:#b91c1c}</style></head>
<body><p>${t("删除路由组", "Delete routing group")} <code>${esc(id)}</code>？<br>
<span style="opacity:.7">${t("删除后不再自动维护它。", "It will no longer be maintained automatically.")}</span></p>
<p><a class="danger" href="remove?id=${encodeURIComponent(id)}&yes=1">${t("删除", "delete")}</a><a href="./">${t("取消", "cancel")}</a></p>
</body></html>`
}

function back(res, err) {
  res.writeHead(303, { location: err ? "./?err=" + encodeURIComponent(err) : "./", "cache-control": "no-store" })
  res.end()
}

let server = null
export async function startServer(opts) {
  const o = opts || {}
  if (server) return server.address().port
  const want = Number(o.port) || Number(process.env.PORT) || DEFAULT_PORT
  server = createServer((req, res) => {
    handle(req, res, server.address().port).catch((e) => json(res, 500, { error: String(e) }))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(want, "127.0.0.1", resolve)
  })
  // 开机跑一次，之后按 bili.everySeconds（最小 30s）
  setTimeout(loop, 1500).unref?.()
  return server.address().port
}

// ---- UI ------------------------------------------------------------------

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
}

function pageHTML(d, q) {
  const err = q.get("err") || d.state.lastError || ""
  const lang = String(q.get("lang") || "zh").startsWith("zh") ? "zh" : "en"
  const zh = lang === "zh"
  const t = (a, b) => (zh ? a : b)
  const theme = q.get("theme") === "dark" ? "dark" : q.get("theme") === "light" ? "light" : ""
  const b = d.state.bili || {}
  const s = d.state.lastSync
  const lb = d.state.lastBili
  const lm = d.state.lastLlm
  const lg = d.state.lastMerge
  const lc = d.state.llm || {}
  const codes = (list) => (list || []).map((k) => `<code>${esc(k)}</code>`).join(" + ")
  const llmNote = !lm
    ? t("还没用过策略模型", "strategy model not used yet")
    : lm.error
      ? t("上次失败 ", "last failed ") + new Date(lm.at).toLocaleString() + ` · ${esc(lm.query || "")} · ${esc(lm.error)}`
      : t("上次 ", "last ") + new Date(lm.at).toLocaleString() + ` · ${esc(lm.kind)} ${esc(lm.model || "")} · ${esc(lm.query || "")} → ` + (codes(lm.keys) || t("没有同款", "none"))
  const mergeNote = lg
    ? `<br>` + t("定时同步最近一次检查 ", "last background check ") + new Date(lg.at).toLocaleString() + ` · ${esc(lg.query || "")} · ` + t("查了 " + lg.checked + " 个新键", "checked " + lg.checked + " new keys") + " → " + (codes(lg.added) || t("没有新的同款模型", "no new matches"))
    : ""

  const providerRows = d.providers.map((p) =>
    `<tr><td><a class="act${p.blocked ? "" : " on"}" href="blacklist?provider=${encodeURIComponent(p.id)}&on=${p.blocked ? 0 : 1}">${p.blocked ? t("加入", "join") : t("排除", "exclude")}</a></td>` +
    `<td>${esc(p.name)}${p.off ? ` <span class="pill">${t("已关闭", "off")}</span>` : ""}</td>` +
    `<td class="num">${p.models}</td></tr>`
  ).join("")

  const foundRows = d.found.length
    ? d.found.map((f) =>
      `<tr><td>${esc(f.name)}<div class="mut sm"><code>${esc(f.id)}</code></div>` +
      (f.aliases && f.aliases.length > 1 ? `<div class="mut sm">${t("叫法 ", "names ")}${f.aliases.map((k) => `<code>${esc(k)}</code>`).join(" + ")}</div>` : "") +
      `</td>` +
      `<td>${f.members.length ? f.members.map((m) => `<code class="blk">${esc(m)}</code>`).join("") : `<span class="mut">${t("当前没有 2 个以上已启用供应商提供它", "no longer offered by 2+ enabled providers")}</span>`}</td>` +
      `<td>${f.exists ? `<span class="pill ok">${t("已建", "built")}</span> <span class="mut sm">${f.groupMembers} ${t("成员", "members")}</span>` : `<span class="pill warn">${t("待建", "pending")}</span>`}</td>` +
      `<td class="right"><a class="act" href="open">${t("打开 magpie", "open magpie")}</a> ` +
      `<a class="act danger" href="remove?id=${encodeURIComponent(f.id)}">${t("删除", "delete")}</a></td></tr>`
    ).join("")
    : `<tr><td colspan="4" class="mut">${t("还没有维护任何模型。在上面输入模型名添加。", "Nothing maintained yet. Add a model name above.")}</td></tr>`

  return `<!doctype html>
<html lang="${lang}"${theme ? ` data-theme="${theme}"` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t("自动路由组", "Auto Group")}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1b;--mut:#6b7280;--bd:#e5e7eb;--card:#fafafa;--pri:#2563eb;--ok:#15803d;--warn:#a16207;--err:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#16181c;--fg:#e8eaed;--mut:#9aa0a6;--bd:#2c3036;--card:#1c1f24;--pri:#5b8dff;--ok:#4ade80;--warn:#fbbf24;--err:#f87171}}
[data-theme=dark]{--bg:#16181c;--fg:#e8eaed;--mut:#9aa0a6;--bd:#2c3036;--card:#1c1f24;--pri:#5b8dff;--ok:#4ade80;--warn:#fbbf24;--err:#f87171}
[data-theme=light]{--bg:#fff;--fg:#1b1b1b;--mut:#6b7280;--bd:#e5e7eb;--card:#fafafa;--pri:#2563eb;--ok:#15803d;--warn:#a16207;--err:#b91c1c}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 system-ui,-apple-system,"Segoe UI","Noto Sans SC",sans-serif}
header{display:flex;gap:.75em;align-items:baseline;flex-wrap:wrap;padding:.8em 1em;border-bottom:1px solid var(--bd)}
h1{font-size:15px;margin:0;font-weight:650}
h2{font-size:13px;margin:0 0 .6em;font-weight:600}
main{padding:1em;max-width:64em}
.card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:.9em 1em;margin-bottom:.9em}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:.4em .45em;border-bottom:1px solid var(--bd);vertical-align:top}
th{color:var(--mut);font-weight:500;font-size:12px}
tr:last-child td{border-bottom:0}
.num{text-align:right;font-variant-numeric:tabular-nums}
.right{text-align:right;white-space:nowrap}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
code.blk{display:inline-block;background:var(--bg);border:1px solid var(--bd);border-radius:5px;padding:.05em .35em;margin:.1em .2em .1em 0}
.mut{color:var(--mut)}
.sm{font-size:12px}
.act{display:inline-block;font:inherit;font-size:12px;padding:.2em .6em;border:1px solid var(--bd);background:var(--bg);color:var(--fg);border-radius:6px;text-decoration:none;cursor:pointer}
.act.on{border-color:var(--pri);color:var(--pri)}
.act.pri{background:var(--pri);border-color:var(--pri);color:#fff}
.act.danger{color:var(--err);border-color:color-mix(in oklab,var(--err) 40%,var(--bd))}
.pill{display:inline-block;font-size:11px;padding:.05em .45em;border-radius:999px;border:1px solid var(--bd);color:var(--mut)}
.pill.ok{border-color:var(--ok);color:var(--ok)}
.pill.warn{border-color:var(--warn);color:var(--warn)}
.row{display:flex;gap:.5em;align-items:center;flex-wrap:wrap;margin:.3em 0}
input[type=text],input[type=number],select{font:inherit;font-size:13px;padding:.3em .45em;border:1px solid var(--bd);border-radius:6px;background:var(--bg);color:var(--fg)}
input[type=text]{min-width:16em}
.err{color:var(--err);font-size:12px;margin:.4em 0 0}
dl{display:grid;grid-template-columns:auto 1fr;gap:.25em .8em;margin:0;font-size:13px}
dt{color:var(--mut)}
dd{margin:0}
</style>
</head>
<body>
<header>
  <h1>${t("自动路由组", "Auto Group")}</h1>
  <span class="mut sm">v${esc(d.version)} · <code>${esc(d.routing)}</code></span>
</header>
<main>
${err ? `<div class="card"><div class="err">${esc(err)}</div></div>` : ""}

<div class="card">
  <h2>${t("按模型名建组", "Group by model name")}</h2>
  <p class="mut sm" style="margin:0 0 .6em">${t("输入模型名，把所有已启用供应商里提供它的自动建成一个路由组；之后新增的供应商会自动追加。", "Enter a model name: every enabled provider offering it becomes one routing group, and providers added later join automatically.")}</p>
  <p class="mut sm" style="margin:0 0 .6em">${t("同一模型不同供应商叫法不一样时，用 | 把几种叫法都写上，例如 <code>deepseek-v4.1-flash | deepseek-v41-flash</code>；命中任何一个叫法的供应商都会进同一个组。组 id 取第一个叫法，所以把最常见的写在最前面。", "When vendors name the same model differently, write each name separated by |, e.g. <code>deepseek-v4.1-flash | deepseek-v41-flash</code>; a provider matching any of them joins the same group. The group id comes from the first name, so put the usual one first.")}</p>
  <div class="row">
    <input type="text" id="model" placeholder="${t("模型名，多个用 | 分开", "model names, separated by |")}" autocomplete="off" style="min-width:24em">
    <button class="act pri" id="add">${t("添加并建组", "add & build")}</button>
  </div>
</div>

<div class="card">
  <h2>${t("策略模型（可选）", "Strategy model (optional)")}</h2>
  <p class="mut sm" style="margin:0 0 .6em">${t("配上之后，上面写的每个叫法都会和网关里所有模型键一起交给它判断，由它决定哪些键是同一个底层模型；没配就只用名称匹配。支持 d3（如 <code>http://192.168.1.115:4101</code>）与 OpenAI 兼容（如 <code>http://192.168.1.115:4102/v1</code>），地址可省 /v1。", "When set, every name above is judged against all gateway model keys by this model, which decides which keys are the same underlying model; without it only name matching is used. Works with d3 (e.g. <code>http://192.168.1.115:4101</code>) and OpenAI-compatible endpoints (e.g. <code>http://192.168.1.115:4102/v1</code>); /v1 may be omitted.")}</p>
  <div class="row">
    <input type="text" id="lurl" value="${esc(lc.url || "")}" placeholder="http://192.168.1.115:4101">
    <input type="text" id="lmodel" value="${esc(lc.model || "")}" placeholder="${t("模型（留空取第一个）", "model (first if empty)")}" style="min-width:12em">
    <input type="text" id="lkey" value="${esc(lc.key || "")}" placeholder="${t("api key（可选）", "api key (optional)")}" style="min-width:10em">
    <button class="act pri" id="lsave">${t("保存", "save")}</button>
  </div>
  <p class="mut sm" style="margin:.6em 0 0">${llmNote}${mergeNote}</p>
</div>

<div class="card">
  <h2>${t("维护中的自动组", "Maintained groups")}</h2>
  <table>
    <thead><tr><th>${t("模型 / 组 id", "model / group id")}</th><th>${t("成员", "members")}</th><th>${t("状态", "status")}</th><th></th></tr></thead>
    <tbody>${foundRows}</tbody>
  </table>
  <div class="row" style="margin-top:.7em">
    <a class="act" href="sync">${t("立即同步", "sync now")}</a>
    <span class="mut sm">${s ? t("上次 ", "last ") + new Date(s.at).toLocaleString() + t(" · 新增 " + s.added + " · 追加 " + s.updated + (s.missing && s.missing.length ? " · 暂不可用 " + s.missing.length : ""), " · added " + s.added + " · updated " + s.updated + (s.missing && s.missing.length ? " · unavailable " + s.missing.length : "")) : t("还没同步过", "never synced")}</span>
  </div>
</div>

<div class="card">
  <h2>${t("供应商黑名单", "Provider blacklist")}</h2>
  <p class="mut sm" style="margin:0 0 .6em">${t("被排除的供应商不会被自动加进任何组（不会关闭该供应商）。", "Excluded providers never join a group automatically (the provider itself stays on).")}</p>
  <table>
    <thead><tr><th></th><th>${t("供应商", "provider")}</th><th class="num">${t("模型", "models")}</th></tr></thead>
    <tbody>${providerRows}</tbody>
  </table>
</div>

<div class="card">
  <h2>billion-context ${t("同步", "sync")}</h2>
  <div class="row">
    <input type="text" id="burl" value="${esc(b.url || "")}" placeholder="http://192.168.1.118:8788">
    <input type="text" id="bup" value="${esc(b.upstream || "")}" placeholder="${t("上游键（留空取第一个）", "upstream key (first if empty)")}" style="min-width:14em">
    <label class="mut sm">${t("间隔秒", "every")} <input type="number" id="bevery" min="30" step="30" value="${Number(b.everySeconds) || 300}" style="width:5.5em"></label>
    <label class="mut sm"><input type="checkbox" id="bon"${b.on ? " checked" : ""}> ${t("定时同步", "on a timer")}</label>
    <button class="act pri" id="bsave">${t("保存", "save")}</button>
    <a class="act" href="bili/sync">${t("立即同步一次", "sync once")}</a>
  </div>
  <p class="mut sm" style="margin:.6em 0 0">${t("把 magpie 的 /v1/models 合并进 bili 该上游的 models 表（不删已有项），随后调用 /__bili/config/reload。", "Merges magpie's /v1/models into that bili upstream's model table (nothing existing is removed), then calls /__bili/config/reload.")}</p>
  <p class="mut sm" style="margin:.3em 0 0">${lb ? t("上次 ", "last ") + new Date(lb.at).toLocaleString() + ` · ${esc(lb.upstream)} · ${lb.models} ${t("个模型", "models")} (+${lb.added} / -${lb.removed})` : t("还没同步过", "never synced")}</p>
</div>

<div class="card">
  <h2>${t("关于", "About")}</h2>
  <dl>
    <dt>${t("策略", "strategy")}</dt><dd><code>${esc(d.routing)}</code> — ${t("无限火力：免费额度快到期 → 免费额度 → 5 小时用量快到期 → 5 小时用量 → 永久额度", "unlimited: expiring free quota → free quota → expiring 5h window → 5h window → permanent")}</dd>
    <dt>magpie</dt><dd><code>${esc(d.web)}</code></dd>
    <dt>gateway</dt><dd><code>${esc(d.gateway)}</code></dd>
  </dl>
  <p class="mut sm" style="margin:.7em 0 0">${t("策略跑在 magpie 的 moejs 里，只拿得到每个 seat 的 key / used / soon / pace / tokens / resting，没有免费额度与窗口类型字段，所以按 soon（各窗口重置点）近似分档：≤6h 视为 5 小时窗，≤24h 视为免费额度快到期。", "The strategy runs inside magpie's moejs and only sees each seat's key / used / soon / pace / tokens / resting — no free-quota or window-type field. Tiers are approximated from soon (each window's reset): ≤6h is the 5h window, ≤24h is expiring free quota.")}</p>
</div>
</main>
<script>
// 沙盒 frame 只有 allow-scripts：没有 allow-forms（表单提交会被拦），也不能 fetch。
// 所以动作一律是导航到服务的 GET 路径，服务改完状态 303 跳回首页。
const go = (u) => { location.href = u }
const add = document.getElementById("add")
if (add) add.onclick = () => {
  const v = document.getElementById("model").value.trim()
  if (v) go("add?model=" + encodeURIComponent(v))
}
const lsave = document.getElementById("lsave")
if (lsave) lsave.onclick = () => {
  const p = new URLSearchParams({
    url: document.getElementById("lurl").value.trim(),
    model: document.getElementById("lmodel").value.trim(),
    key: document.getElementById("lkey").value.trim(),
  })
  go("llm?" + p.toString())
}
const bsave = document.getElementById("bsave")
if (bsave) bsave.onclick = () => {
  const p = new URLSearchParams({
    url: document.getElementById("burl").value.trim(),
    upstream: document.getElementById("bup").value.trim(),
    every: String(Number(document.getElementById("bevery").value) || 300),
    on: document.getElementById("bon").checked ? "1" : "0",
  })
  go("bili?" + p.toString())
}
</script>
</body>
</html>`
}
