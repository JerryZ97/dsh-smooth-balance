import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Config, apply, isIdleNow, normalizeConfig, resolveOutputPath, walletsToSmoothBalance } from '../index.js'

function createContext(account) {
  const disposers = []
  return {
    deepseekAccount: account,
    effect(setup) {
      const dispose = setup()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on() {},
    dispose() {
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('condition was not met before the timeout')
}

async function scratchDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'smooth-balance-test-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

test('config defaults and rejects invalid intervals', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.issues, undefined)
  assert.equal(defaults.value.intervalMinutes, 30)
  assert.equal(defaults.value.idleIntervalMinutes, 60)

  assert.ok(normalizeConfig({ intervalMinutes: 0 }).issues)
  assert.ok(normalizeConfig({ idleIntervalMinutes: 10 }).issues)
  assert.ok(normalizeConfig({ outputPath: 42 }).issues)
  assert.equal(normalizeConfig({ intervalMinutes: 15, idleIntervalMinutes: 60 }).value.intervalMinutes, 15)
  assert.equal(Config['~standard'].validate({ intervalMinutes: 15 }).value.intervalMinutes, 15)
})

test('a running long turn stays active for scheduling', () => {
  const now = Date.now()
  assert.equal(isIdleNow(now, now - 16 * 60_000, 0, 15), true)
  assert.equal(isIdleNow(now, now - 16 * 60_000, 1, 15), false)
  assert.equal(isIdleNow(now, now - 14 * 60_000, 0, 15), false)
})

test('wallets collapse into one total per currency including bonus', () => {
  const entries = walletsToSmoothBalance(
    [{ currency: 'CNY', balance: '10.10' }, { currency: 'USD', balance: '2.00' }],
    [{ currency: 'CNY', balance: '1.20' }, { currency: 'CNY', balance: '0E-16' }],
  )
  assert.deepEqual(entries, [
    { name: 'DeepSeek', maker: 'DeepSeek', balance: 11.3, currency: 'CNY' },
    { name: 'DeepSeek', maker: 'DeepSeek', balance: 2, currency: 'USD' },
  ])
})

test('output path expands environment variables and tilde', () => {
  process.env.SMOOTH_BALANCE_TEST_DIR = path.join(os.tmpdir(), 'smooth-balance-env')
  assert.equal(resolveOutputPath('%SMOOTH_BALANCE_TEST_DIR%/balance.json'), path.join(os.tmpdir(), 'smooth-balance-env', 'balance.json'))
  assert.equal(resolveOutputPath('~/balance.json'), path.join(os.homedir(), 'balance.json'))
})

test('startup writes Smooth balance JSON', async (t) => {
  const directory = await scratchDirectory(t)
  const outputPath = path.join(directory, 'deepseek-balance.json')
  const nextResult = {
    status: 'ready',
    value: [{ currency: 'CNY', balance: '40.00' }],
    bonusWallets: [{ currency: 'CNY', balance: '2.50' }],
  }
  const ctx = createContext({
    async getBalance(metadata) {
      assert.equal(typeof metadata.version, 'string')
      assert.equal(typeof metadata.locale, 'string')
      assert.equal(typeof metadata.timezoneOffsetSeconds, 'number')
      return nextResult
    },
  })
  apply(ctx, { outputPath, startupDelaySeconds: 0, intervalMinutes: 1, idleIntervalMinutes: 60 })
  await waitFor(async () => {
    try {
      await fs.stat(outputPath)
      return true
    } catch {
      return false
    }
  })
  const written = JSON.parse(await fs.readFile(outputPath, 'utf8'))
  assert.deepEqual(written, [{ name: 'DeepSeek', maker: 'DeepSeek', balance: 42.5, currency: 'CNY' }])
  ctx.dispose()
})

test('failed or signed-out refresh leaves an existing snapshot untouched', async (t) => {
  for (const result of [{ status: 'failed' }, null, new Error('offline')]) {
    const directory = await scratchDirectory(t)
    const outputPath = path.join(directory, 'deepseek-balance.json')
    const original = '[{"name":"DeepSeek","balance":12.34,"currency":"CNY"}]\n'
    await fs.writeFile(outputPath, original, 'utf8')
    const ctx = createContext({
      async getBalance() {
        if (result instanceof Error) throw result
        return result
      },
    })
    apply(ctx, { outputPath, startupDelaySeconds: 0, intervalMinutes: 1, idleIntervalMinutes: 60 })
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(await fs.readFile(outputPath, 'utf8'), original)
    ctx.dispose()
  }
})

test('ready with no wallets clears the old snapshot instead of showing a stale positive', async (t) => {
  const directory = await scratchDirectory(t)
  const outputPath = path.join(directory, 'deepseek-balance.json')
  await fs.writeFile(outputPath, '[{"name":"DeepSeek","balance":12.34,"currency":"CNY"}]\n', 'utf8')
  const ctx = createContext({
    async getBalance() {
      return { status: 'ready', value: [], bonusWallets: [] }
    },
  })
  apply(ctx, { outputPath, startupDelaySeconds: 0, intervalMinutes: 1, idleIntervalMinutes: 60 })
  await waitFor(async () => {
    try {
      return (await fs.readFile(outputPath, 'utf8')) === '[]\n'
    } catch {
      return false
    }
  })
  ctx.dispose()
})

test('signed-out result does not create a zero balance', async (t) => {
  const directory = await scratchDirectory(t)
  const outputPath = path.join(directory, 'deepseek-balance.json')
  const ctx = createContext({ async getBalance() { return null } })
  apply(ctx, { outputPath, startupDelaySeconds: 0, intervalMinutes: 1, idleIntervalMinutes: 60 })
  await new Promise((resolve) => setTimeout(resolve, 80))
  await assert.rejects(fs.stat(outputPath))
  ctx.dispose()
})
