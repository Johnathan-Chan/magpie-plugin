// 共享的纯函数：模型匹配、按模型分组、额度分档排序。
// 既被 unlimited.middleware.js（moejs，只能相对导入）用，也被 server.mjs 用。
// 这里不能碰 fetch / process / fs：moejs 里只有 console。

// normKey: 把一个模型 id 压成可比较的键。deepseek-v4.1-flash / DeepSeek-V4.1-Flash
// / deepseek-ai/DeepSeek-V4.1-Flash 都落到同一个键，因为不同供应商写法不一致。
export function normKey(id) {
  return String(id || "")
    .toLowerCase()
    .replace(/^.*\//, "") // 去掉 modelscope 那种 vendor 前缀
    .replace(/[^a-z0-9]/g, "")
}

// slug: 给人看的 id 片段，保留横线。
export function slug(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
}

// modelKey: 一个模型条目的分组键。merge 是 magpie 自己的同款模型键，最可靠；
// 没有就退回 id 归一化。
export function modelKey(m) {
  if (m && m.merge) return String(m.merge)
  return normKey(m && m.id)
}

// enabledModels: /api/providers 的 providers 数组 → 扁平模型列表，跳过关闭的
// 供应商、关闭的模型和被黑名单的供应商。
export function enabledModels(providers, opts) {
  const o = opts || {}
  const blacklist = o.blacklist || {}
  const out = []
  for (const p of providers || []) {
    if (!p || p.off === true || !p.id) continue
    if (blacklist[p.id] === true) continue
    for (const m of p.models || []) {
      if (!m || m.on === false) continue
      const key = modelKey(m)
      if (!key) continue
      if (Array.isArray(blacklist[key]) && blacklist[key].indexOf(p.id) >= 0) continue
      out.push({
        key,
        provider: p.id,
        providerName: p.name || p.id,
        model: m.id,
        name: m.name || m.id,
        merge: m.merge || "",
        context: Number(m.context) || 0,
        output: Number(m.output) || 0,
      })
    }
  }
  return out
}

// 网关里全部候选键（已启用供应商的 merge 键，没有 merge 就用归一化 id）。
function allKeysOf(providers, opts) {
  return [...new Set(enabledModels(providers, opts).map((m) => m.key))]
}

// matchModel: 用户写的一个叫法 → 命中的分组键。
// 先按原样相等、再按归一化相等（merge 键与 id 归一化后往往相同，两个都算），
// 都没有才退回子串 —— 而且子串只在一个键上命中才算：
// 命中多个说明名字太笼统（glm 会命中 5.4/5.3/5.2），交给用户用 | 写清楚，
// 不猜、也不建一个混版本的组。
export function matchModel(providers, query, opts) {
  const q = String(query || "").trim()
  if (!q) return []
  const nq = normKey(q)
  const keys = allKeysOf(providers, opts)
  const exact = keys.filter((k) => k.toLowerCase() === q.toLowerCase() || normKey(k) === nq)
  if (exact.length) return exact
  const sub = keys.filter((k) => normKey(k).indexOf(nq) >= 0)
  return sub.length === 1 ? sub : []
}

// nearMiss: 名字太笼统时，子串能命中的那些键 —— 只为把错误提示写具体。
export function nearMiss(providers, query, opts) {
  const nq = normKey(query)
  if (!nq) return []
  return allKeysOf(providers, opts).filter((k) => normKey(k).indexOf(nq) >= 0)
}

// groupByModel: 给定分组键（一个键，或策略模型判定为同一模型的几个键），
// 把提供该模型的已启用供应商收成成员。
// 返回 {key, name, members:[{provider, model, context}]} 或 null（成员 < 2）。
export function groupByModel(providers, keys, opts) {
  const want = new Set(Array.isArray(keys) ? keys : [keys])
  const members = []
  let name = ""
  for (const m of enabledModels(providers, opts)) {
    if (!want.has(m.key)) continue
    if (members.some((x) => x.provider === m.provider)) continue
    members.push({ provider: m.provider, providerName: m.providerName, model: m.model, context: m.context })
    if (!name && m.name) name = m.name
  }
  if (members.length < 2) return null
  // 同组内：日期版本新的优先，其次上下文大的优先。
  members.sort((a, b) => versionRank(b.model) - versionRank(a.model) || b.context - a.context)
  const first = Array.isArray(keys) ? keys[0] : keys
  return { key: first, keys: [...want], name: name || first, members }
}

const DATE_SUFFIX = /(?:^|[^0-9])(\d{4})(?:$|[^0-9])/

function versionRank(id) {
  const m = DATE_SUFFIX.exec(String(id || "").toLowerCase())
  return m ? Number(m[1]) : 0
}

// groupId: magpie 的组 id 只能是小写字母数字点和横线，斜杠只能出现在 name 里。
export function groupId(key) {
  return "magpie-auto-group-" + (slug(key) || "model")
}

// memberRef: magpie 的成员写法 provider/model，模型 id 里本身可能带斜杠。
export function memberRef(m) {
  return m.provider + "/" + m.model
}

// splitAliases: 用户用 | 写的多个叫法 → 名称数组。
// 「DeepSeek-V4.1-Flash | DeepSeek V4.1 Flash 1017」= 这两个名字都算同一个模型。
export function splitAliases(query) {
  return String(query || "")
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean)
}

// aliasKeys: 多个叫法各自匹配到的分组键的并集。
// 同款模型不同供应商叫法不一致（dumate 的 deepseek-v41-flash、minimax-m4 与
// minimaxm4），就把两种叫法都写进 | 列表里；这里只做匹配，不做任何猜测。
export function aliasKeys(providers, aliases, opts) {
  const out = []
  for (const a of Array.isArray(aliases) ? aliases : splitAliases(aliases)) {
    for (const k of matchModel(providers, a, opts)) if (out.indexOf(k) < 0) out.push(k)
  }
  return out
}

// staleMembers: 从已有的组成员里挑出供应商已经不再提供的成员。
// magpie 的 /api/groups memberInfo 对不可用成员只有 ready:false、没有原因字段，
// /api/providers 的模型项也没有「已下架」标记 —— 只能这样判：
//   - 供应商不在了 → 废弃；
//   - 供应商关着或没就绪（off/ready:false）→ 只是暂时拿不到，保留；
//   - 供应商的 models 里没有这个模型 id → 厂商已下架（loomy 那类，magpie 把它挪进了
//     providers.json 的 delisted，但 API 不返回）；
//   - 模型在列表里但 on === false → 供应商没启用它（没勾选/被禁用），magpie 解析
//     不到它，组里的 memberInfo.ready 就是 false。
// 返回被判定为废弃的成员（原样，含 :档位 后缀）。
export function staleMembers(members, providers) {
  const byId = new Map((providers || []).map((p) => [p.id, p]))
  const out = []
  for (const m of members || []) {
    const ref = String(m).replace(/:[a-z]+$/, "")
    const cut = ref.indexOf("/")
    if (cut < 0) continue
    const pid = ref.slice(0, cut)
    const mid = ref.slice(cut + 1)
    const p = byId.get(pid)
    if (!p) {
      out.push(m)
      continue
    }
    if (p.off === true || p.ready === false) continue
    // 模型列表为空或拉取报错时判断不了，宁可不删。
    if (p.listError || !Array.isArray(p.models) || p.models.length === 0) continue
    const model = p.models.find((x) => x && x.id === mid)
    if (!model || model.on === false) out.push(m)
  }
  return out
}

// pickModel: 从策略模型的回复里取出它判定为同一模型的键。
// 回复可能是纯 JSON，也可能带前后文（有的模型把答案放在 reasoning 里），
// 所以按字段名找，再把不认识的键丢掉。
export function pickModel(text, allKeys) {
  const s = String(text || "")
  const known = new Set(allKeys)
  const km = /"keys"\s*:\s*\[([^\]]*)\]/.exec(s)
  const keys = km ? [...km[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).filter((k) => known.has(k)) : []
  const nm = /"name"\s*:\s*"([^"]*)"/.exec(s)
  return { name: nm ? nm[1].trim() : "", keys: [...new Set(keys)] }
}

// applyMerge: 定时同步时，策略模型对新键的判断 → 更新组的键与「已判否」列表。
// 别名命中的键（known）永远保留；策略模型说同款的并进来；其余记进 rejected，
// 下次同步不再重复问。
export function applyMerge(llmKeys, known, candidates) {
  const keys = [...new Set([...(known || []), ...(Array.isArray(llmKeys) ? llmKeys : [])])]
  return {
    keys,
    rejected: (candidates || []).filter((k) => !keys.includes(k)),
    added: keys.filter((k) => !(known || []).includes(k)),
  }
}

// digitsOf: 键里的版本数字（deepseek-v4-1-flash → 41，glm-5-3-flash → 53）。
// 只用来判断「策略模型有没有把不同版本混成一组」，不参与匹配。
export function digitsOf(key) {
  return normKey(key).replace(/[^0-9]/g, "")
}

// sameVersion: 用户没写版本号时（只写 "glm"），策略模型给的键必须版本一致，
// 否则它多半把 5.4 与 5.3 混了 —— 不建组，让用户补版本号。
export function sameVersion(aliases, keys) {
  const said = (aliases || []).some((a) => /[0-9]/.test(String(a)))
  if (said) return true
  return new Set((keys || []).map(digitsOf)).size <= 1
}

const HOUR = 3600000

// quotaTier: 一个 seat 落在需求里的第几档，越小越先用。
//   0 免费额度快到期   1 免费额度   2 5 小时用量快到期
//   3 5 小时用量       4 永久额度   5 被限流/用尽（排最后）
// moejs 只给得到 seat 的 key/used/soon/pace/tokens/resting，拿不到「免费额度」
// 与「窗口类型」，所以按 soon（各窗口的重置点）近似分档：重置点在 6 小时内
// 一定是 5 小时窗；24 小时内是短周期的免费/日额度；更远的是长窗与永久额度。
export function quotaTier(seat, nowMs) {
  const now = nowMs || Date.now()
  if (!seat) return 5
  if (seat.resting) return 5
  if (typeof seat.used === "number" && seat.used >= 100) return 5
  const soon = Array.isArray(seat.soon) ? seat.soon.filter((t) => t > 0) : []
  const soonest = soon.length ? Math.min.apply(null, soon) : 0
  if (!soonest) return 4
  const left = soonest - now
  if (left <= 6 * HOUR) return 2
  if (left <= 24 * HOUR) return 0
  if (left <= 48 * HOUR) return 1
  return 3
}

// orderSeats: 策略入口。返回 seat 下标的排列。
// 档位相同则：剩余额度多的先用（tokens 是已用，越小越好），再按已用比例低的。
export function orderSeats(seats, options) {
  const list = Array.isArray(seats) ? seats : []
  if (list.length <= 1) return list.map((_, i) => i)
  const now = Number(options && options.now) || Date.now()
  const keyed = list.map((s, i) => ({
    i,
    tier: quotaTier(s, now),
    tokens: num(s.tokens),
    used: num(s.used),
  }))
  keyed.sort((a, b) => a.tier - b.tier || a.tokens - b.tokens || a.used - b.used || a.i - b.i)
  return keyed.map((x) => x.i)
}

function num(v) {
  return typeof v === "number" && isFinite(v) ? v : 0
}
