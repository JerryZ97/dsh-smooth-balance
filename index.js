import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN_ID = 'smooth-balance'
const CURRENCY_NAME = 'DeepSeek'

const DEFAULTS = Object.freeze({
  intervalMinutes: 30,
  idleAfterMinutes: 15,
  idleIntervalMinutes: 60,
  retryMinutes: 5,
  startupDelaySeconds: 3,
  outputPath: '',
  clientVersion: '0.4.0-rc.1',
})

const INTEGER_FIELDS = {
  intervalMinutes: [1, 1440],
  idleAfterMinutes: [1, 1440],
  idleIntervalMinutes: [1, 1440],
  retryMinutes: [1, 120],
  startupDelaySeconds: [0, 300],
}

export const inject = ['deepseekAccount']

/** Normalize the row config. Exported for the unit tests; Cordis uses Config below. */
export function normalizeConfig(input) {
  const issues = []
  const value = { ...DEFAULTS }
  if (input === undefined || input === null) return { value }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { issues: [{ message: 'config must be an object' }] }
  }
  for (const [key, [min, max]] of Object.entries(INTEGER_FIELDS)) {
    if (input[key] === undefined) continue
    const raw = input[key]
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < min || raw > max) {
      issues.push({ message: `${key} must be an integer from ${min} to ${max}`, path: [key] })
    } else {
      value[key] = raw
    }
  }
  for (const key of ['outputPath', 'clientVersion']) {
    if (input[key] === undefined) continue
    if (typeof input[key] !== 'string') issues.push({ message: `${key} must be a string`, path: [key] })
    else value[key] = key === 'outputPath' ? input[key].trim() : input[key].trim() || DEFAULTS.clientVersion
  }
  if (value.idleIntervalMinutes < value.intervalMinutes) {
    issues.push({ message: 'idleIntervalMinutes must be at least intervalMinutes', path: ['idleIntervalMinutes'] })
  }
  return issues.length ? { issues } : { value }
}

/** Minimal Standard Schema so Cordis normalizes this row's config. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-smooth-balance',
    validate: normalizeConfig,
  },
}

export function resolveOutputPath(configured = '') {
  const fallbackBase = process.env.LOCALAPPDATA
    || (process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local')
      : path.join(os.homedir(), '.local', 'share'))
  let raw = typeof configured === 'string' ? configured.trim() : ''
  if (!raw) return path.join(fallbackBase, 'Smooth', 'deepseek-balance.json')
  raw = raw.replace(/%([^%]+)%/g, (whole, key) => process.env[key] ?? whole)
  if (raw === '~') raw = os.homedir()
  else if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = path.join(os.homedir(), raw.slice(2))
  return path.resolve(raw)
}

function toAmount(balance) {
  if (typeof balance !== 'string' && typeof balance !== 'number') return null
  const amount = Number(balance)
  return Number.isFinite(amount) ? amount : null
}

function roundMoney(amount) {
  const rounded = Math.round((amount + Math.sign(amount) * Number.EPSILON) * 100) / 100
  return Object.is(rounded, -0) ? 0 : rounded
}

/** Collapse recharge and bonus wallets into one Smooth balance entry per currency. */
export function walletsToSmoothBalance(wallets, bonusWallets) {
  const totals = new Map()
  for (const wallet of [...(Array.isArray(wallets) ? wallets : []), ...(Array.isArray(bonusWallets) ? bonusWallets : [])]) {
    if (wallet === null || typeof wallet !== 'object') continue
    const currency = typeof wallet.currency === 'string' ? wallet.currency.trim().toUpperCase() : ''
    const amount = toAmount(wallet.balance)
    if (!/^[A-Z]{3}$/.test(currency) || amount === null) continue
    totals.set(currency, (totals.get(currency) ?? 0) + amount)
  }
  return [...totals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, total]) => ({
      name: CURRENCY_NAME,
      maker: CURRENCY_NAME,
      balance: roundMoney(total),
      currency,
    }))
}

async function writeJsonAtomically(file, value) {
  const directory = path.dirname(file)
  await fs.mkdir(directory, { recursive: true })
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  const body = `${JSON.stringify(value, null, 2)}\n`
  try {
    await fs.writeFile(temporary, body, 'utf8')
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Running sessions count as active even during a long turn with no status change. */
export function isIdleNow(now, lastActivityAt, runningSessions, idleAfterMinutes) {
  return runningSessions === 0 && now - lastActivityAt >= idleAfterMinutes * 60_000
}

export function apply(ctx, config) {
  const settings = normalizeConfig(config ?? {})
  if (settings.issues) throw new TypeError(settings.issues.map((issue) => issue.message).join('; '))
  const options = settings.value
  const outputFile = resolveOutputPath(options.outputPath)
  const account = ctx.deepseekAccount
  if (!account || typeof account.getBalance !== 'function') {
    throw new TypeError('deepseekAccount.getBalance is unavailable')
  }

  let disposed = false
  let started = false
  let inFlight = false
  let lastAttemptAt = 0
  let lastActivityAt = Date.now()
  let lastFailure = null
  let lastLoggedState = ''
  const runningSessions = new Set()

  const report = (level, message) => {
    const line = `[${PLUGIN_ID}] ${message}`
    if (level === 'error') console.error(line)
    else console.log(line)
  }

  const clientMetadata = () => ({
    version: options.clientVersion,
    locale: Intl.DateTimeFormat().resolvedOptions().locale || 'en-US',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  })

  const setState = (state, message, level = 'error') => {
    if (lastLoggedState === state) return
    lastLoggedState = state
    if (message) report(level, message)
  }

  async function refresh() {
    if (disposed || inFlight) return
    inFlight = true
    lastAttemptAt = Date.now()
    try {
      const result = await account.getBalance(clientMetadata())
      if (disposed) return
      if (result === null) {
        lastFailure = 'signed-out'
        setState('signed-out', 'DeepSeek account is not signed in; keeping any previous snapshot.')
        return
      }
      if (result.status !== 'ready') {
        lastFailure = 'failed'
        setState('failed', 'The balance query failed; keeping any previous snapshot.')
        return
      }
      const entries = walletsToSmoothBalance(result.value, result.bonusWallets)
      if (entries.length === 0) {
        await writeJsonAtomically(outputFile, [])
        if (disposed) return
        lastFailure = null
        setState('empty', 'The balance query returned no wallets; wrote an empty snapshot.', 'info')
        return
      }
      await writeJsonAtomically(outputFile, entries)
      if (disposed) return
      lastFailure = null
      setState('ok', `wrote ${entries.length} balance total(s) to ${outputFile}`, 'info')
    } catch (error) {
      if (disposed) return
      lastFailure = 'error'
      const detail = error instanceof Error ? error.message : String(error)
      setState('error', `Balance refresh failed; keeping any previous snapshot: ${detail}`)
    } finally {
      inFlight = false
    }
  }

  function tick() {
    if (disposed || !started || inFlight) return
    const now = Date.now()
    const idle = isIdleNow(now, lastActivityAt, runningSessions.size, options.idleAfterMinutes)
    const intervalMinutes = lastFailure
      ? options.retryMinutes
      : (idle ? options.idleIntervalMinutes : options.intervalMinutes)
    if (lastAttemptAt === 0 || now - lastAttemptAt >= intervalMinutes * 60_000) void refresh()
  }

  ctx.effect(() => {
    const startup = setTimeout(() => {
      started = true
      tick()
    }, options.startupDelaySeconds * 1000)
    const timer = setInterval(tick, 15_000)
    if (typeof timer.unref === 'function') timer.unref()
    if (typeof startup.unref === 'function') startup.unref()
    return () => {
      disposed = true
      clearTimeout(startup)
      clearInterval(timer)
    }
  })

  // Running status and durable session activity both keep the snapshot hot.
  // Tracking running sessions also covers one long turn without a status change.
  ctx.on('api-session/status', (sessionId, running) => {
    if (typeof running !== 'boolean') return
    if (running) runningSessions.add(sessionId)
    else runningSessions.delete(sessionId)
    lastActivityAt = Date.now()
  })
  ctx.on('session/event', () => {
    lastActivityAt = Date.now()
  })
}
