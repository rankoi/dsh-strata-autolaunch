/**
 * Host half of the strata-autolaunch bundle.
 *
 * Listens on the `llm/stream` waterfall. When a request targets the configured
 * Strata provider, it asks the Strata desktop app's host server
 * (`GET /api/native`) whether the selected model is loaded:
 *
 * - model ready -> let the request through;
 * - model not loaded -> ask the host to load it
 *   (`POST /api/native/operations {kind:'load'}`) and wait until it is ready;
 * - host not reachable -> start the Strata app, wait for its host server,
 *   then load the model as above.
 *
 * Requests to other providers pass through untouched. The host API needs no
 * API key for local scripts; the /v1 key stays a provider-side concern.
 *
 * EDITING RULE: the `llm/stream` listener at the bottom of this file must stay
 * a synchronous function returning an AsyncIterable. Never mark that listener
 * `async`: DSH composes the waterfall with `yield*`, so a returned Promise
 * breaks every turn with "yield* (intermediate value) is not async iterable".
 * Put asynchronous waiting inside the async generator it returns.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

/**
 * Common install locations for the Strata desktop app's main executable. The
 * first one that exists wins, so a fresh PC usually needs no `appPath` config.
 * Set `appPath` explicitly to override, or when Strata lives elsewhere.
 */
function detectAppPath() {
  const candidates = [
    'D:\\Strata\\strata-desktop.exe',
    'C:\\Strata\\strata-desktop.exe',
    `${process.env.LOCALAPPDATA ?? ''}\\Programs\\Strata\\strata-desktop.exe`,
    `${process.env.LOCALAPPDATA ?? ''}\\Strata\\strata-desktop.exe`,
    `${process.env.ProgramFiles ?? ''}\\Strata\\strata-desktop.exe`,
    `${(process.env['ProgramFiles(x86)'] ?? '')}\\Strata\\strata-desktop.exe`,
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Validates and normalizes the row config without a schema package, so the
 * bundle stays dependency-free. Misconfiguration throws at activation, never
 * silently falls back.
 */
function normalizeConfig(raw) {
  const config = raw ?? {}
  const fail = (message) => { throw new Error(`strata-autolaunch: invalid config: ${message}`) }
  if (typeof config.provider !== 'string' || !config.provider.trim()) fail('provider must be a non-empty string')
  const host = (config.host ?? 'http://127.0.0.1:47831').replace(/\/+$/, '')
  if (!/^https?:\/\/\S+$/.test(host)) fail('host must be an http(s) URL')
  let appPath = typeof config.appPath === 'string' && config.appPath.trim() ? config.appPath.trim() : null
  if (config.appPath !== undefined && config.appPath !== null && typeof appPath !== 'string') fail('appPath must be a string when set')
  if (!appPath) appPath = detectAppPath()
  if (!appPath) {
    throw new Error('strata-autolaunch: could not find strata-desktop.exe; set appPath in the plugin config to the Strata desktop app executable.')
  }
  if (!existsSync(appPath)) {
    throw new Error(`strata-autolaunch: appPath does not exist: ${appPath}`)
  }
  const models = config.models ?? []
  if (!Array.isArray(models)) fail('models must be an array')
  for (const entry of models) {
    if (!entry || typeof entry.model !== 'string' || typeof entry.strataModel !== 'string') {
      fail('each models entry must be { model: string, strataModel: string }')
    }
  }
  const readyTimeoutMs = config.readyTimeoutMs ?? 1800000
  if (typeof readyTimeoutMs !== 'number' || !(readyTimeoutMs > 0)) fail('readyTimeoutMs must be a positive number')
  const pollIntervalMs = config.pollIntervalMs ?? 3000
  if (typeof pollIntervalMs !== 'number' || !(pollIntervalMs > 0)) fail('pollIntervalMs must be a positive number')
  const hostWaitMs = config.hostWaitMs ?? 120000
  if (typeof hostWaitMs !== 'number' || !(hostWaitMs > 0)) fail('hostWaitMs must be a positive number')
  const hideWindow = config.hideWindow !== false
  const windowHideWaitMs = config.windowHideWaitMs ?? 20000
  if (typeof windowHideWaitMs !== 'number' || !(windowHideWaitMs > 0)) fail('windowHideWaitMs must be a positive number')
  return {
    provider: config.provider.trim(),
    host,
    appPath: appPath.trim(),
    models,
    readyTimeoutMs,
    pollIntervalMs,
    hostWaitMs,
    hideWindow,
    windowHideWaitMs,
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const norm = (value) => String(value ?? '').trim().toLowerCase()

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const strataModelByDsh = new Map(config.models.map((entry) => [norm(entry.model), entry.strataModel.trim()]))

  // One launch/load at a time: concurrent requests share the same wait.
  let pending = null

  async function fetchState(timeoutMs = 8000) {
    const res = await fetch(`${config.host}/api/native`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw new Error(`${config.host}/api/native answered ${res.status}`)
    return res.json()
  }

  function findInstance(state, strataModel) {
    const key = norm(strataModel)
    return (state?.instances ?? []).find((instance) =>
      [instance?.model, instance?.apiModelId, ...(Array.isArray(instance?.aliases) ? instance.aliases : [])]
        .some((value) => norm(value) === key))
  }

  function lastFailedLoadJob(state, strataModel) {
    const key = norm(strataModel)
    for (const job of [...(state?.jobs ?? [])].reverse()) {
      if (job?.kind !== 'load') continue
      if (norm(job?.args?.model ?? job?.model) !== key) continue
      if (job.state === 'failed' || job.state === 'error' || job.state === 'cancelled') {
        return job.error ?? `the load job ended as ${job.state}`
      }
    }
    return null
  }

  async function requestLoad(strataModel) {
    const res = await fetch(`${config.host}/api/native/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'load', args: { model: strataModel } }),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok && res.status !== 202) {
      const text = await res.text().catch(() => '')
      throw new Error(`Strata refused the load request (${res.status}). ${text.slice(0, 300)}`)
    }
    ctx.logger.info(`strata-autolaunch: asked the Strata app to load "${strataModel}".`)
  }

  async function launchApp() {
    ctx.logger.info(`strata-autolaunch: the Strata app is not reachable on ${config.host}; starting ${config.appPath}`)
    const child = spawn(config.appPath, [], { detached: true, stdio: 'ignore' })
    child.unref()
    return child.pid ?? null
  }

  /** Runs one PowerShell command and resolves its trimmed stdout, or null when it could not run. */
  function runPowerShell(script) {
    return new Promise((resolve) => {
      let settled = false
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      child.stdout.on('data', (chunk) => { out += chunk })
      const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
      child.on('error', () => finish(null))
      child.on('exit', () => finish(out.trim()))
    })
  }

  /**
   * Closes the app's main window once it exists. With the app's "minimise to
   * tray" preference (shell-prefs `tray`), the close request hides the window
   * and keeps Strata running in the tray; without it the window closes as
   * usual. Gives up after `windowHideWaitMs` and leaves the window open.
   */
  async function hideWindowToTray(pid, signal) {
    if (!pid) return
    const deadline = Date.now() + (config.windowHideWaitMs ?? 20000)
    const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow(); 'closed' } else { 'nowindow' }`
    for (;;) {
      if (signal?.aborted) return
      const result = await runPowerShell(script)
      if (result === 'closed') {
        ctx.logger.info('strata-autolaunch: hid the Strata window to the tray.')
        return
      }
      if (Date.now() >= deadline) {
        ctx.logger.info('strata-autolaunch: the Strata window did not appear or could not be closed; left it as is.')
        return
      }
      await sleep(1500)
    }
  }

  async function ensureModel(model, signal) {
    const strataModel = strataModelByDsh.get(norm(model)) ?? String(model ?? '').trim()
    if (!strataModel) return // Nothing to launch for; let the request fail as usual.

    let state = null
    try {
      state = await fetchState()
    } catch {
      state = null
    }

    if (!state) {
      const pid = await launchApp()
      const hostDeadline = Date.now() + config.hostWaitMs
      for (;;) {
        if (signal?.aborted) return
        await sleep(config.pollIntervalMs)
        try {
          state = await fetchState()
          break
        } catch {
          // The app is still starting.
        }
        if (Date.now() >= hostDeadline) {
          throw new Error(`the Strata app did not answer on ${config.host} within ${Math.round(config.hostWaitMs / 1000)}s`)
        }
      }
      if (config.hideWindow) await hideWindowToTray(pid, signal)
    }

    let instance = findInstance(state, strataModel)
    if (instance?.status === 'ready') return
    if (instance?.status === 'error') {
      throw new Error(`the Strata instance for "${strataModel}" is in an error state: ${instance.error ?? 'no detail'}`)
    }
    if (!instance) await requestLoad(strataModel)

    const deadline = Date.now() + config.readyTimeoutMs
    let lastNote = null
    for (;;) {
      if (signal?.aborted) return
      await sleep(config.pollIntervalMs)
      try {
        state = await fetchState()
      } catch (error) {
        lastNote = `the host stopped answering: ${error.message}`
        continue
      }
      instance = findInstance(state, strataModel)
      if (instance?.status === 'ready') return
      if (instance?.status === 'error') {
        throw new Error(`Strata failed to load "${strataModel}": ${instance.error ?? 'no detail'}`)
      }
      if (Date.now() >= deadline) {
        const jobError = lastFailedLoadJob(state, strataModel)
        throw new Error(
          `Strata did not finish loading "${strataModel}" within ${Math.round(config.readyTimeoutMs / 1000)}s.`
          + (jobError ? ` Last load job error: ${jobError}.` : lastNote ? ` ${lastNote}.` : ''),
        )
      }
    }
  }

  // `llm/stream` is a waterfall whose listener MUST return an AsyncIterable
  // synchronously. Do not write `async (options, next) => ...`: an async
  // function returns a Promise, so DSH's `yield*` fails with
  // "yield* (intermediate value) is not async iterable" and every turn dies.
  // Wait inside an async generator and hand its iterable back immediately.
  ctx.on('llm/stream', (options, next) => {
    if (options?.provider !== config.provider) return next()
    return (async function* () {
      if (!pending) {
        pending = ensureModel(options.model, options.signal).finally(() => { pending = null })
      }
      await pending
      yield* next()
    })()
  })
}
