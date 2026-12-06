// magpie 加载插件时调用这个函数（package.json 的 main）。
// 只在 magpie 调 server(input, options) 时启动服务，导入本模块本身无副作用。
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"

const here = path.dirname(fileURLToPath(import.meta.url))
let starting = null

const plugin = {
  id: "magpie-auto-group",
  server: async (_input, options) => {
    if (!starting) {
      const n = Number(options && options.port)
      const port = Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined
      starting = import(pathToFileURL(path.join(here, "server.mjs")).href)
        .then((m) => m.startServer({ port }))
        .then((port) => ({ ok: true, port }))
        .catch((err) => {
          starting = null // 允许 magpie 下次调用重试
          console.error("[magpie-auto-group] server not started:", (err && err.message) || err)
          throw err
        })
    }
    await starting
    return await starting
  },
}

export default plugin

// node index.mjs 直接跑（排障用）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  plugin.server().catch((e) => {
    console.error("[magpie-auto-group] not started:", (e && e.message) || e)
    process.exit(1)
  })
}
