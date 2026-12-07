/**
 * Minimal Chrome DevTools Protocol client for controlling a Blockbench (Electron) window.
 * Uses the global WebSocket and fetch available in Node 22+/Electron main.
 */

const DEFAULT_HTTP_TIMEOUT_MS = 4000
const DEFAULT_CALL_TIMEOUT_MS = 30000

/** A minimal CDP page session: JSON-RPC over a WebSocket to one page target. */
export class CdpSession {
  constructor(socket, target) {
    this.socket = socket
    this.target = target
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    socket.addEventListener('message', event => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch (error) {
        return
      }
      const entry = message.id !== undefined ? this.pending.get(message.id) : undefined
      if (!entry) return
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(`CDP ${entry.method} failed: ${message.error.message || JSON.stringify(message.error)}`))
      else entry.resolve(message.result)
    })
    socket.addEventListener('close', () => {
      this.closed = true
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`The Blockbench DevTools connection closed while waiting for ${entry.method}`))
      }
      this.pending.clear()
    })
    socket.addEventListener('error', () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`The Blockbench DevTools connection failed while waiting for ${entry.method}`))
      }
      this.pending.clear()
    })
  }

  /** Send one CDP command and resolve with its result. */
  send(method, params = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new Error('The Blockbench DevTools connection is closed'))
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Blockbench did not answer ${method} within ${timeoutMs} ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  /**
   * Evaluate an expression in the Blockbench page and return its JSON value.
   * Throws the page exception message when the expression throws.
   */
  async evaluate(expression, options = {}) {
    const awaitPromise = options.awaitPromise !== false
    const timeoutMs = options.timeoutMs || DEFAULT_CALL_TIMEOUT_MS
    const response = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
        timeout: timeoutMs,
      },
      timeoutMs + 5000,
    )
    if (response.exceptionDetails) {
      const details = response.exceptionDetails
      const description = details.exception?.description || details.exception?.value || details.text || 'Evaluation failed'
      const error = new Error(String(description).split('\n')[0])
      error.details = String(description)
      throw error
    }
    const value = response.result?.value
    return value === undefined ? null : value
  }

  /** Capture the window as a PNG buffer. */
  async screenshot() {
    const result = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, 20000)
    return Buffer.from(result.data, 'base64')
  }

  /** Close the WebSocket connection. */
  close() {
    this.closed = true
    try {
      this.socket.close()
    } catch (error) {}
  }
}

/** Fetch a JSON document with a timeout. */
export async function fetchJson(url, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

/** List DevTools page targets of a Blockbench instance, or null when it is not listening. */
export async function listTargets(port, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  try {
    const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, timeoutMs)
    return Array.isArray(targets) ? targets : []
  } catch (error) {
    return null
  }
}

/** Pick the Blockbench app page among DevTools targets. */
export function pickPageTarget(targets) {
  if (!Array.isArray(targets) || !targets.length) return null
  const pages = targets.filter(target => target && target.type === 'page' && target.webSocketDebuggerUrl)
  if (!pages.length) return null
  const isBlockbench = page => /Blockbench/i.test(page.title || '') || /app\.asar/i.test(page.url || '') || /blockbench/i.test(page.url || '')
  return pages.find(isBlockbench) || pages[0]
}

/** Open one CDP page session against the Blockbench DevTools endpoint. */
export async function connect(port, options = {}) {
  if (typeof WebSocket !== 'function') {
    throw new Error('This Harness build has no global WebSocket; the Blockbench DevTools client cannot connect')
  }
  const timeoutMs = options.timeoutMs || DEFAULT_HTTP_TIMEOUT_MS
  const targets = await listTargets(port, timeoutMs)
  if (targets === null) {
    throw new Error(`No Blockbench DevTools endpoint is listening on 127.0.0.1:${port}. Call blockbench_launch first.`)
  }
  const target = pickPageTarget(targets)
  if (!target) throw new Error(`The DevTools endpoint on port ${port} has no Blockbench page target yet; wait for the window to finish loading`)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out opening the Blockbench DevTools WebSocket on port ${port}`)), timeoutMs)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error(`Could not open the Blockbench DevTools WebSocket on port ${port}`))
    }, { once: true })
  })
  return new CdpSession(socket, target)
}

/** Wait until the Blockbench page target answers on the DevTools port. */
export async function waitForPage(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const targets = await listTargets(port, 2000)
    if (targets) {
      const target = pickPageTarget(targets)
      if (target) return target
    }
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  throw new Error(`Blockbench did not expose its DevTools page on 127.0.0.1:${port} within ${Math.round(timeoutMs / 1000)} s`)
}

/** Wait until Blockbench finished booting (setup succeeded, formats registered). */
export async function waitForBlockbench(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    let session
    try {
      session = await connect(port, { timeoutMs: 2500 })
      const ready = await session.evaluate(
        '(typeof Blockbench !== "undefined" && Blockbench.setup_successful === true && typeof Formats !== "undefined" && Object.keys(Formats).length > 0 && typeof Project !== "undefined") || false',
        { timeoutMs: 5000 },
      )
      if (ready === true) return true
    } catch (error) {
      lastError = error
    } finally {
      if (session) session.close()
    }
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  throw new Error(
    `Blockbench did not finish loading on 127.0.0.1:${port} within ${Math.round(timeoutMs / 1000)} s` +
    (lastError ? ` (${lastError.message})` : ''),
  )
}

/** True when a page on the port evaluates successfully (i.e. Blockbench is live). */
export async function probe(port) {
  let session
  try {
    session = await connect(port, { timeoutMs: 3000 })
    const version = await session.evaluate('(typeof Blockbench !== "undefined" && Blockbench.version) || null', { timeoutMs: 5000 })
    return { port, version, target: session.target.url, title: session.target.title }
  } catch (error) {
    return null
  } finally {
    if (session) session.close()
  }
}
