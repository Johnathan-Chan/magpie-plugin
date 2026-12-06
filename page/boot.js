// 带路页：把 magpie 的框架导航到本插件的 service。
//
// 目标优先用 window.magpie.service：magpie web 在自己域名下替插件服务转发，
// 远程访问时由 magpie 自己的 key 保护；桌面窗口没有 service，回退 127.0.0.1:<port>。
// 不探测服务：页面 CSP 是 connect-src 'none'，fetch 必失败。
//
// 这里必须先加载 bridge 并发 hello（magpie.ready），否则 magpie 10 秒后把页面
// 判成「没有响应」——这是之前远程打不开的直接原因。
(async () => {
  const DEFAULT_PORT = 3479
  const bar = document.getElementById("bar")
  const msg = document.getElementById("msg")
  const say = (t, bad) => { if (msg) { msg.textContent = t; msg.classList.toggle("bad", !!bad) } }
  const setBar = (p) => { if (bar) bar.style.width = p + "%" }
  setBar(20)
  const creep = setInterval(() => setBar(Math.min(40, (parseFloat(bar && bar.style.width) || 20) + 3)), 300)

  let lang = String(navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en"
  let theme = ""
  let port = DEFAULT_PORT
  let service = ""
  try {
    const cur = await (window.magpie && window.magpie.ready)
    if (cur) {
      if (typeof cur.lang === "string" && cur.lang) lang = cur.lang.toLowerCase().startsWith("zh") ? "zh" : "en"
      if (typeof cur.dark === "boolean") theme = cur.dark ? "dark" : "light"
    }
  } catch (e) { /* 桥接失败也要能回退 */ }
  try {
    const opts = await (window.magpie && window.magpie.options && window.magpie.options.get && window.magpie.options.get())
    const n = Number(opts && opts.port)
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n
  } catch (e) { /* 用默认口 */ }
  try {
    const s = window.magpie && window.magpie.service
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s
  } catch (e) { /* 桌面 */ }

  clearInterval(creep)
  setBar(75)
  say(service ? "已定位配置页，正在跳转…" : "正在打开本机配置页…")
  let target = service || ("http://127.0.0.1:" + port + "/")
  try {
    const u = new URL(target, location.href)
    u.searchParams.set("lang", lang)
    if (theme) u.searchParams.set("theme", theme)
    target = u.href
  } catch (e) { /* 保持原样 */ }
  const go = document.getElementById("go")
  if (go) go.setAttribute("content", "0;url=" + target)
  setTimeout(() => { try { location.replace(target) } catch (e) {} }, 300)
})()
