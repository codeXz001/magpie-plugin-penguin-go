/**
 * 本机邮箱池管理接入（F:\emailManage）。
 * 优先直连 http://127.0.0.1:8777（node:http 绕过宿主 fetch 代理），
 * 服务未启动时自动降级调用 mailpool.py CLI。
 */
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import http from "node:http"
import { join } from "node:path"

export const DEFAULT_WEBUI_URL = "http://127.0.0.1:8777"
export const DEFAULT_MAILPOOL_DIR = "F:\\emailManage"

const PYTHON_CANDIDATES = [
  process.env.PENGUIN_PYTHON,
  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python310\\python.exe",
  "python",
]

function findPython() {
  return PYTHON_CANDIDATES.find((p) => p && (p === "python" || existsSync(p))) || "python"
}

function defaultHttpJson(url, { method = "GET", body, timeoutMs = 15000, signal } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const u = new URL(url)
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8")
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port) || 80,
        path: `${u.pathname}${u.search}`,
        method,
        headers: {
          accept: "application/json",
          ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json = null
          try { json = JSON.parse(text) } catch {}
          if ((res.statusCode ?? 500) >= 400) {
            rejectPromise(new Error(json?.error || `邮箱池 HTTP ${res.statusCode}`))
            return
          }
          resolvePromise(json ?? {})
        })
      },
    )
    const onAbort = () => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("已取消"))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    req.on("timeout", () => req.destroy(new Error("连接本机邮箱池超时")))
    req.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort)
      rejectPromise(err)
    })
    req.on("close", () => signal?.removeEventListener("abort", onAbort))
    if (payload) req.write(payload)
    req.end()
  })
}

function runMailpoolCli(args, { mailpoolDir = DEFAULT_MAILPOOL_DIR, timeoutMs = 25000, signal } = {}) {
  const script = join(mailpoolDir, "mailpool.py")
  if (!existsSync(script)) {
    return Promise.reject(new Error(`未找到本机邮箱池脚本：${script}`))
  }
  const py = findPython()
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      py,
      [script, ...args],
      { cwd: mailpoolDir, timeout: timeoutMs, windowsHide: true, signal },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error((stderr || stdout || err.message || "mailpool.py 执行失败").trim()))
          return
        }
        resolvePromise(String(stdout ?? ""))
      },
    )
  })
}

export function extractSixDigitCode(text) {
  const s = String(text ?? "")
  const m = s.match(/(?:验证码|verification\s*code|login\s*code|one-time\s*code|code)[^0-9]{0,24}(\d{6})\b/i)
    || s.match(/(?:^|\s)(\d{6})(?:\s|$)/m)
    || s.match(/\b(\d{6})\b/)
  return m ? m[1] : ""
}

export function messageSignature(item) {
  return [
    String(item?.from || "").trim(),
    String(item?.subject || "").trim(),
    String(item?.body || "").trim().slice(0, 160),
    String(item?.code || "").trim(),
  ].join("|")
}
export function createMailpoolClient({
  webuiUrl = DEFAULT_WEBUI_URL,
  mailpoolDir = DEFAULT_MAILPOOL_DIR,
  httpJson = defaultHttpJson,
  cliRunner = runMailpoolCli,
} = {}) {
  const base = String(webuiUrl || DEFAULT_WEBUI_URL).replace(/\/+$/, "")

  async function overview(signal) {
    return httpJson(`${base}/api/overview`, { signal })
  }

  async function createMailbox({ source = "mail.tm", signal } = {}) {
    try {
      const res = await httpJson(`${base}/api/create`, {
        method: "POST",
        body: { source, n: 1 },
        timeoutMs: 25000,
        signal,
      })
      const addr = Array.isArray(res?.created) ? String(res.created[0] ?? "").trim() : ""
      if (addr) return { address: addr, source, reused: false }
      const errMsg = Array.isArray(res?.errors) && res.errors.length ? res.errors.join("; ") : "创建邮箱失败"
      throw new Error(errMsg)
    } catch (err) {
      if (err?.name === "AbortError") throw err
      // 仅当 8777 连接不可达时降级调用 mailpool.py
      if (!/ECONNREFUSED|ECONNRESET|connect/i.test(String(err?.code || err?.message))) {
        throw err
      }
      const out = await cliRunner(["create", "--source", source, "-n", "1"], { mailpoolDir, signal })
      const m = out.match(/([a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/)
      if (!m) throw new Error(`mailpool.py 未返回有效邮箱地址：${out.slice(0, 200)}`)
      return { address: m[1], source, reused: false }
    }
  }

  async function acquireMailbox({ preferredSources = ["mail.tm", "shiroteam"], allowReuse = true, exclude = new Set(), signal } = {}) {
    const errors = []
    for (const src of preferredSources) {
      try {
        const created = await createMailbox({ source: src, signal })
        if (created?.address && !exclude.has(created.address)) return created
      } catch (err) {
        if (err?.name === "AbortError") throw err
        errors.push(`${src}: ${err.message}`)
      }
    }
    if (allowReuse) {
      try {
        const ov = await overview(signal)
        const list = Array.isArray(ov?.mailboxes) ? ov.mailboxes : []
        const candidate = list.find((m) =>
          m?.address
          && m?.status === "active"
          && !String(m?.note || "").trim()
          && preferredSources.includes(m.source)
          && !exclude.has(m.address),
        )
        if (candidate) {
          return { address: candidate.address, source: candidate.source, reused: true }
        }
      } catch (err) {
        errors.push(`overview: ${err.message}`)
      }
    }
    throw new Error(`本机邮箱池取号失败（${errors.join("；") || "无可用邮箱源"}）`)
  }

  async function fetchMessages(address, { signal } = {}) {
    try {
      const res = await httpJson(`${base}/api/messages?address=${encodeURIComponent(address)}`, {
        timeoutMs: 20000,
        signal,
      })
      if (res?.error && (!Array.isArray(res.items) || res.items.length === 0)) {
        throw new Error(res.error)
      }
      return Array.isArray(res?.items) ? res.items : []
    } catch (err) {
      if (err?.name === "AbortError") throw err
      if (!/ECONNREFUSED|ECONNRESET|connect/i.test(String(err?.code || err?.message))) {
        throw err
      }
      const out = await cliRunner(["read", address], { mailpoolDir, signal })
      const blocks = out.split(/-{20,}/).map((b) => b.trim()).filter(Boolean)
      return blocks.map((b) => {
        const from = (b.match(/^From\s*:\s*(.+)$/m) || [])[1] || ""
        const subject = (b.match(/^Subject\s*:\s*(.+)$/m) || [])[1] || ""
        const code = (b.match(/^Code\s*:\s*(.+)$/m) || [])[1] || extractSixDigitCode(b)
        const body = (b.match(/^Body\s*:\s*([\s\S]+)$/m) || [])[1] || b
        return { from: from.trim(), subject: subject.trim(), code: code.trim(), body: body.trim() }
      })
    }
  }

  async function markNote(address, note, { signal } = {}) {
    try {
      await httpJson(`${base}/api/note`, {
        method: "POST",
        body: { address, note },
        timeoutMs: 5000,
        signal,
      })
    } catch {}
  }

  async function snapshotMessages(address, { signal } = {}) {
    try {
      const items = await fetchMessages(address, { signal })
      return new Set(items.map(messageSignature))
    } catch {
      return new Set()
    }
  }

  async function waitForCode(address, { timeoutMs = 120000, intervalMs = 3000, ignoreSignatures = null, signal } = {}) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      signal?.throwIfAborted?.()
      let items = []
      try {
        items = await fetchMessages(address, { signal })
      } catch (err) {
        if (err?.name === "AbortError") throw err
      }
      const ordered = [...items].sort((a, b) => {
        const score = (m) => (/qying|penguin|auth\s*center|验证码|登录/i.test(`${m?.from || ""} ${m?.subject || ""}`) ? 1 : 0)
        return score(b) - score(a)
      })
      for (const item of ordered) {
        if (ignoreSignatures && ignoreSignatures.has(messageSignature(item))) continue
        const raw = `${item?.subject || ""}\n${item?.body || ""}`
        const code = extractSixDigitCode(raw) || String(item?.code || "").trim()
        if (/^\d{6}$/.test(code)) {
          return code
        }
      }
      await new Promise((done) => {
        const timer = setTimeout(done, intervalMs)
        const onAbort = () => {
          clearTimeout(timer)
          done()
        }
        signal?.addEventListener("abort", onAbort, { once: true })
      })
    }
    throw new Error(`等待邮箱 ${address} 收取验证码超时`)
  }

  return {
    overview,
    createMailbox,
    acquireMailbox,
    fetchMessages,
    snapshotMessages,
    markNote,
    waitForCode,
  }
}
