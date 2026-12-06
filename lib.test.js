// 自检：node --test（不依赖 magpie，也不需要网络）。
import test from "node:test"
import assert from "node:assert/strict"
import { applyMerge, baseKey, collapseWanted, expandSnapshots, groupByModel, groupId, matchModel, mergeKeys, modelKey, normKey, orderSeats, pickModel, preferBase, quotaTier } from "./lib.js"

const providers = [
  { id: "workbuddy", name: "WorkBuddy", models: [{ id: "deepseek-v4.1-flash", merge: "deepseek-v4-1-flash", context: 1000000 }] },
  { id: "loomy", name: "Loomy", models: [{ id: "DeepSeek-V4.1-Flash", merge: "deepseek-v4-1-flash", context: 768000 }] },
  { id: "meoo", name: "Meoo", models: [{ id: "deepseek-v4.1-flash-1017", merge: "deepseek-v4-1-flash-1017", context: 768000 }] },
  // 无 merge，只能靠 id 归一化
  { id: "qwenwork", name: "QwenWork", models: [{ id: "deepseek-flash", context: 768000 }] },
  { id: "lobsterai", name: "Lobster", models: [{ id: "deepseek-flash", context: 768000 }] },
  // 关闭的供应商、关闭的模型都不该进来
  { id: "offprov", name: "Off", off: true, models: [{ id: "deepseek-flash" }] },
  { id: "loomy2", name: "Loomy2", models: [{ id: "DeepSeek-V4.1-Flash", on: false }] },
]

test("normKey 抹平大小写、斜杠和标点", () => {
  assert.equal(normKey("deepseek-ai/DeepSeek-V4.1-Flash"), "deepseekv41flash")
  assert.equal(normKey("DeepSeek-V4.1-Flash"), normKey("deepseek-v4.1-flash"))
})

test("modelKey 优先用 merge", () => {
  assert.equal(modelKey({ id: "x", merge: "deepseek-v4-1-flash" }), "deepseek-v4-1-flash")
  assert.equal(modelKey({ id: "DeepSeek-V4.1-Flash" }), "deepseekv41flash")
})

test("groupByModel 按 merge 收成员，跳过关闭的", () => {
  const g = groupByModel(providers, "deepseek-v4-1-flash")
  assert.deepEqual(g.members.map((m) => m.provider), ["workbuddy", "loomy"]) // 上下文大的先
  assert.equal(g.members[0].context, 1000000)
})

test("groupByModel 无 merge 时靠归一化 id 分组，且成员不足两个返回 null", () => {
  const g = groupByModel(providers, normKey("deepseek-flash"))
  assert.deepEqual(g.members.map((m) => m.provider).sort(), ["lobsterai", "qwenwork"])
  assert.equal(groupByModel(providers, "deepseek-v4-1-flash-1017"), null) // meoo 只有一个
})

test("黑名单排除供应商", () => {
  const g = groupByModel(providers, "deepseek-v4-1-flash", { blacklist: { loomy: true } })
  assert.equal(g, null) // 只剩 workbuddy
})

test("matchModel 先精确后子串", () => {
  assert.deepEqual(matchModel(providers, "deepseek-v4-1-flash"), ["deepseek-v4-1-flash"])
  assert.deepEqual(matchModel(providers, "DeepSeek-V4.1-Flash"), ["deepseek-v4-1-flash"])
  assert.ok(matchModel(providers, "glm").length === 0)
})

test("groupByModel 接受多个键，把策略模型判定为同一模型的供应商并进一组", () => {
  const p2 = providers.concat([{ id: "dumate", name: "Dumate", models: [{ id: "deepseek-v41-flash" }] }])
  const g = groupByModel(p2, ["deepseek-v4-1-flash", normKey("deepseek-v41-flash")])
  assert.deepEqual(g.members.map((m) => m.provider).sort(), ["dumate", "loomy", "workbuddy"])
  assert.equal(g.key, "deepseek-v4-1-flash")
  assert.deepEqual(g.keys.sort(), ["deepseek-v4-1-flash", "deepseekv41flash"])
})

test("applyMerge 只并入策略模型判为同款的新键，其余记进 rejected 不再重问", () => {
  const w = { q: "Deepseek v4.1 flash", keys: ["deepseek-v4-1-flash", "deepseekv41flash"] }
  const candidates = ["deepseek-v4-1-flash-1017", "deepseekflash", "glm-5-3-flash"]
  // 策略模型说 1017 也是同一模型：日期快照算同一版本，并进来（数字 41 相同）
  let m = applyMerge(w.q, ["deepseek-v4-1-flash-1017"], w, candidates)
  assert.deepEqual(m.added, ["deepseek-v4-1-flash-1017"])
  assert.deepEqual(m.keys, ["deepseek-v4-1-flash", "deepseekv41flash", "deepseek-v4-1-flash-1017"])
  assert.deepEqual(m.rejected.sort(), ["deepseekflash", "glm-5-3-flash"])

  // 新供应商把同一个模型叫成 deepseek-v41-flash：数字一致，并进来
  const w2 = { q: "Deepseek v4.1 flash", keys: ["deepseek-v4-1-flash"], rejected: ["glm-5-3-flash"] }
  m = applyMerge(w2.q, ["deepseekv41flash"], w2, ["deepseekv41flash", "qwen3-8-flash"])
  assert.deepEqual(m.added, ["deepseekv41flash"])
  assert.deepEqual(m.keys, ["deepseek-v4-1-flash", "deepseekv41flash"])
  assert.deepEqual(m.rejected.sort(), ["glm-5-3-flash", "qwen3-8-flash"])
})

test("baseKey 去掉日期快照后缀，但保留版本号", () => {
  assert.equal(baseKey("deepseek-v4-1-flash-1017"), "deepseek-v4-1-flash")
  assert.equal(baseKey("deepseek-v4-1-flash-20250630"), "deepseek-v4-1-flash")
  assert.equal(baseKey("glm-5-3-flash"), "glm-5-3-flash") // 53 不是合法月日
  assert.equal(baseKey("glm-5-4"), "glm-5-4")
  assert.equal(baseKey("qwen3-8-flash"), "qwen3-8-flash") // 38 不是合法月日
  assert.equal(baseKey("minimax-m4"), "minimax-m4")
  assert.equal(baseKey("deepseek-v4-1-flash-1225"), "deepseek-v4-1-flash") // 12-25 是合法月日
})

test("expandSnapshots 把同 baseKey 的快照键一起带上", () => {
  const all = ["deepseek-v4-1-flash", "deepseekv41flash", "deepseek-v4-1-flash-1017", "sndeepseekv41flash1017", "glm-5-3-flash"]
  assert.deepEqual(expandSnapshots(["deepseek-v4-1-flash"], all).sort(), [
    "deepseek-v4-1-flash",
    "deepseek-v4-1-flash-1017",
    "deepseekv41flash",
  ])
  // 1017 的名字归一化后也是同一个 baseKey，所以从带日期的那一边也能带上不带日期的
  assert.deepEqual(expandSnapshots(["deepseek-v4-1-flash-1017"], all).sort(), [
    "deepseek-v4-1-flash",
    "deepseek-v4-1-flash-1017",
    "deepseekv41flash",
  ])
})

test("preferBase 优先不带日期后缀的键", () => {
  assert.equal(preferBase(["deepseek-v4-1-flash-1017", "deepseek-v4-1-flash"]), "deepseek-v4-1-flash")
  assert.equal(preferBase(["deepseek-v4-1-flash-1017"]), "deepseek-v4-1-flash-1017")
})

test("collapseWanted 把同一模型的两个快照维护项并成一项，并交出多余组 id", () => {
  const wanted = [
    { q: "DeepSeek-V4.1-Flash", keys: ["deepseek-v4-1-flash", "deepseekv41flash"], id: "magpie-auto-group-deepseek-v4-1-flash" },
    { q: "DeepSeek V4.1 Flash 1017", keys: ["deepseek-v4-1-flash-1017", "sndeepseekv41flash1017"], id: "magpie-auto-group-deepseek-v4-1-flash-1017" },
    { q: "MiniMax M4", keys: ["minimaxm4"], id: "magpie-auto-group-minimaxm4" },
  ]
  const m = collapseWanted(wanted)
  assert.equal(m.wanted.length, 2)
  assert.deepEqual(m.removed, ["magpie-auto-group-deepseek-v4-1-flash-1017"])
  const ds = m.wanted.find((w) => w.keys.includes("deepseek-v4-1-flash"))
  assert.equal(ds.id, "magpie-auto-group-deepseek-v4-1-flash")
  assert.deepEqual(ds.keys.sort(), [
    "deepseek-v4-1-flash",
    "deepseek-v4-1-flash-1017",
    "deepseekv41flash",
    "sndeepseekv41flash1017",
  ])
})

test("pickModel 只认已知键，容忍前后文和 reasoning 里的答案", () => {
  const all = ["deepseek-v4-1-flash", "deepseekv41flash", "deepseekflash"]
  assert.deepEqual(
    pickModel('{"name":"DeepSeek V4.1 Flash","keys":["deepseek-v4-1-flash","deepseekv41flash"]}', all),
    { name: "DeepSeek V4.1 Flash", keys: ["deepseek-v4-1-flash", "deepseekv41flash"] }
  )
  // 编出来的键要丢掉
  assert.deepEqual(pickModel('{"keys":["nope","deepseekflash"]}', all).keys, ["deepseekflash"])
  assert.deepEqual(pickModel("I cannot help", all), { name: "", keys: [] })
})

test("mergeKeys 挡住过度合并，但保留策略模型对同版本不同叫法的判断", () => {
  const named = ["deepseek-v4-1-flash", "deepseekv41flash"]
  // 115 上的模型会把 deepseekflash（lobsterai 无 merge）也并进来：版本号不一致，丢掉
  assert.deepEqual(
    mergeKeys("Deepseek v4.1 flash", ["deepseek-v4-1-flash", "deepseekv41flash", "deepseekflash"], named),
    ["deepseek-v4-1-flash", "deepseekv41flash"]
  )
  // qwen3-8-flash 的 -next / -omni 变体要挡住
  assert.deepEqual(
    mergeKeys("qwen3.8 flash", ["qwen3-8-flash", "qwen3-8-flash-next", "qwen3-8-omni-flash"], ["qwen3-8-flash"]),
    ["qwen3-8-flash"]
  )
  // 版本号相同、只是供应商写法不同（glm 5.3 flash）可以并
  assert.deepEqual(
    mergeKeys("GLM 5.3 flash", ["glm-5-3-flash", "glm53flash"], ["glm-5-3-flash", "glm53flash"]),
    ["glm-5-3-flash", "glm53flash"]
  )
  // 名称里带变体词不会清空已命中的键（kimi-k3-1-pro）
  assert.deepEqual(mergeKeys("kimi", ["kimi-k3-1-pro", "snkimik31pro"], ["kimi-k3-1-pro", "snkimik31pro"]), ["kimi-k3-1-pro", "snkimik31pro"])
  // 完全没版本线索且命中多个不同版本（flash）→ 不猜，返回空
  assert.deepEqual(mergeKeys("flash", [], ["deepseek-v4-1-flash", "glm-5-3-flash", "qwen3-8-flash"]), [])
  // 没版本线索但命中的键版本一致 → 照常合并
  assert.deepEqual(mergeKeys("deepseek", ["deepseekflash"], ["deepseekflash"]), ["deepseekflash"])
})

test("groupId 只用小写字母数字点和横线", () => {
  assert.equal(groupId("DeepSeek V4.1 Flash"), "magpie-auto-group-deepseek-v4.1-flash")
  assert.match(groupId("a/b"), /^magpie-auto-group-[a-z0-9.-]+$/)
})

test("quotaTier 分档", () => {
  const now = 1_000_000_000_000
  const h = 3600_000
  assert.equal(quotaTier({ soon: [now + 2 * h] }, now), 2) // 5 小时窗快到期
  assert.equal(quotaTier({ soon: [now + 12 * h] }, now), 0) // 免费额度快到期
  assert.equal(quotaTier({ soon: [now + 36 * h] }, now), 1) // 免费额度
  assert.equal(quotaTier({ soon: [now + 200 * h] }, now), 3) // 5 小时用量（更远）
  assert.equal(quotaTier({ soon: [] }, now), 4) // 永久额度
  assert.equal(quotaTier({ soon: [], resting: true }, now), 5)
  assert.equal(quotaTier({ soon: [], used: 100 }, now), 5)
})

test("orderSeats 返回下标的排列，档位小的在前", () => {
  const now = 1_000_000_000_000
  const seats = [
    { key: "permanent", soon: [] },
    { key: "window", soon: [now + 2 * 3600_000] },
    { key: "free-expiring", soon: [now + 12 * 3600_000] },
    { key: "resting", soon: [], resting: true },
  ]
  const out = orderSeats(seats, { now })
  assert.deepEqual([...out].sort(), [0, 1, 2, 3]) // 是排列
  assert.deepEqual(out, [2, 1, 0, 3])
})
