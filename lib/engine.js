/**
 * 更新引擎：读取已安装的 profile 插件、向 npm registry 查最新兼容稳定版，
 * 再通过官方 pluginManager 逐个更新；失败插件按旧版本回滚，更新前做 profile 快照。
 *
 * 当前 DSH 的 pluginManager 没有 updateBundle，所以一次更新是
 * removeBundle(name) → installBundle(name@latest)；本插件自身不在更新范围内。
 */

import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { compareVersions, isPrerelease, parseVersion, satisfies } from './semver.js'

export const OWN_NAME = 'dsh-go-plugin-updater'
export const CHECK_TTL = 30 * 60 * 1000
const CONCURRENCY = 3
const SNAPSHOT_FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml', 'cordis.yml']
const SNAPSHOT_KEEP = 5
const WAIT_IDLE_POLL_MS = 15_000
const WAIT_IDLE_DEADLINE_MS = 30 * 60 * 1000

const PROTOCOL_SOURCE = /^(?:file:|link:|workspace:|portal:|git\+|git:|github:|https?:|ssh:)/i
const DRIVE_PATH = /^[A-Za-z]:[\\/]/
const RELATIVE_PATH = /^\.{0,2}[\\/]/

export function coded(code) {
  const error = new Error(code)
  error.code = code
  return error
}

export function errorCode(error) {
  const code = error?.code ?? error?.message
  if (typeof code === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(code)) return code
  return 'operation-failed'
}

/** 解析依赖来源；本地 / Git / workspace / 别名安装不在本引擎处理范围内。 */
export function parseBundleSource(bundle) {
  const source = bundle?.source
  if (typeof source !== 'string' || source.trim() === '') return null
  if (PROTOCOL_SOURCE.test(source) || DRIVE_PATH.test(source) || RELATIVE_PATH.test(source)) return null
  const separator = source.lastIndexOf('@')
  const name = separator > 0 ? source.slice(0, separator) : source
  if (name !== bundle.name) return null
  return { name, selector: separator > 0 ? source.slice(separator + 1) : 'latest' }
}

/** 候选行：已安装、profile 归属、可移除、无错误、来源为 npm registry。 */
export function selectCandidates(bundles, ownName = OWN_NAME) {
  if (!Array.isArray(bundles)) return []
  const seen = new Set()
  const candidates = []
  for (const bundle of bundles) {
    if (!bundle || typeof bundle !== 'object') continue
    if (bundle.installed !== true) continue
    if (bundle.availability !== 'profile') continue
    if (bundle.removable === false) continue
    if (bundle.readOnlyReason !== undefined) continue
    if (bundle.error !== undefined) continue
    if (typeof bundle.name !== 'string' || typeof bundle.version !== 'string') continue
    if (parseVersion(bundle.version) === null) continue
    if (parseBundleSource(bundle) === null) continue
    if (bundle.name === ownName) continue // 自身不纳入自动更新
    if (seen.has(bundle.name)) continue
    seen.add(bundle.name)
    candidates.push({
      name: bundle.name,
      version: bundle.version,
      enabled: bundle.enabled !== false,
      source: bundle.source,
      description: typeof bundle.description === 'string' ? bundle.description : '',
    })
  }
  return candidates
}

/** 判断一个 registry 版本是否可以替换当前版本。范围无法解析时按兼容处理。 */
export function evaluateManifest(version, manifest, environment = {}) {
  if (typeof version !== 'string' || parseVersion(version) === null) return { compatible: false, reason: 'invalid-version' }
  if (isPrerelease(version)) return { compatible: false, reason: 'prerelease' }
  if (!manifest || typeof manifest !== 'object') return { compatible: false, reason: 'invalid-release' }
  if (manifest.deprecated) return { compatible: false, reason: 'deprecated' }
  if (!manifest.dsh || typeof manifest.dsh.bundle !== 'object') return { compatible: false, reason: 'not-bundle' }
  if (typeof manifest.dist?.integrity !== 'string' || manifest.dist.integrity === '') return { compatible: false, reason: 'invalid-integrity' }

  const checks = [
    [manifest.engines?.node, environment.nodeVersion],
    [manifest.engines?.dsh, environment.runtimeVersion],
  ]
  for (const [range, actual] of checks) {
    if (range === undefined || actual === undefined) continue
    if (satisfies(actual, range) === false) return { compatible: false, reason: 'engine-range' }
  }
  return { compatible: true, publishedAt: typeof manifest.dist?.publishedAt === 'string' ? manifest.dist.publishedAt : null }
}

function successful(result) {
  return Boolean(result) && result.error == null
    && (result.application === 'applied' || result.application === 'restart-required' || result.application === undefined)
}

/**
 * @param {object} options
 * @param {object} [options.manager] 主机 pluginManager（缺失时引擎进入只读提示态）
 * @param {object} options.registry registry 客户端
 * @param {object} [options.store] 持久化状态
 * @param {(bundles: unknown[]) => string | undefined} [options.runtimeVersion]
 * @param {() => Promise<{ known: boolean, busy: boolean }>} [options.activity]
 * @param {string} [options.profileDir]
 * @param {string} [options.snapshotDir]
 * @param {{ info?: Function, warn?: Function, error?: Function }} [options.logger]
 * @param {() => number} [options.clock]
 * @param {string} [options.ownName]
 */
export function createEngine({
  manager,
  registry,
  store = null,
  activity = async () => ({ known: false, busy: false }),
  profileDir = undefined,
  snapshotDir = undefined,
  logger = {},
  clock = () => Date.now(),
  ownName = OWN_NAME,
} = {}) {
  const supported = Boolean(manager
    && typeof manager.listBundles === 'function'
    && typeof manager.installBundle === 'function'
    && typeof manager.removeBundle === 'function')

  const state = {
    supported,
    checking: false,
    checkedAt: 0,
    installedCount: 0,
    rows: [],
    job: null,
    restart: { pending: false, names: [] },
    error: null,
  }

  const listeners = new Set()
  let disposed = false
  let timer = null
  const fallback = { notify: false, mode: 'auto' }

  const now = () => clock()
  const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.() })
  const log = (level, ...args) => { const w = logger?.[level]; if (typeof w === 'function') w(...args) }

  function snapshot() {
    const job = state.job
    const running = Boolean(job && !job.finishedAt)
    const available = state.rows.filter((r) => r.available === true).length
    const notify = store ? store.state.notify === true : fallback.notify
    return {
      supported: state.supported,
      mode: store?.state?.mode ?? fallback.mode,
      notify,
      notificationVisible: notify === true && available > 0,
      checking: state.checking,
      checkedAt: state.checkedAt,
      installed: state.installedCount,
      available,
      rows: state.rows
        .filter((r) => r.available === true)
        .map((r) => ({
          title: r.name,
          subtitle: `${r.version} → ${r.latest}`,
          trailing: '更新',
          icon: 'plugin',
          action: { id: 'update-one', args: { name: r.name } },
        })),
      allRows: state.rows.length,
      job: {
        running,
        total: job?.total ?? 0,
        done: job?.done ?? 0,
        percent: job && job.total ? Math.round((job.done / job.total) * 100) : 0,
        current: job?.current ?? null,
        failures: job?.failures ?? 0,
        items: (job?.items ?? []).map((i) => ({ name: i.name, status: i.status, error: i.error })),
      },
      restart: state.restart,
      error: state.error,
    }
  }

  function notify() {
    const snap = snapshot()
    for (const fn of listeners) { try { fn(snap) } catch { /* 忽略订阅者异常 */ } }
  }

  function subscribe(fn) {
    fn(snapshot())
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  function setMode(mode) {
    if (store) store.setMode(mode)
    else fallback.mode = mode
    notify()
  }

  function setNotify(on) {
    const value = on === true
    if (store) store.setNotify(value)
    else fallback.notify = value
    notify()
  }

  async function listBundles() {
    if (!supported) return []
    return manager.listBundles()
  }

  function runtimeVersionOf(bundles) {
    const base = bundles.find((b) => b?.name === '@deepseek-ai/dsh-base' && typeof b.version === 'string')
    return base?.version
  }

  async function checkCandidate(candidate, env) {
    try {
      const release = await registry.release(candidate.name, undefined, {})
      const evaluation = evaluateManifest(release.version, release.manifest, env)
      const available = evaluation.compatible === true && compareVersions(release.version, candidate.version) === 1
      return { ...candidate, latest: release.version, registry: release.registry, available, reason: evaluation.reason ?? null }
    } catch (error) {
      return { ...candidate, latest: null, registry: null, available: false, reason: errorCode(error) }
    }
  }

  async function check({ force = false } = {}) {
    if (!supported) return []
    if (state.checking) return state.rows
    if (!force && state.checkedAt > 0 && now() - state.checkedAt < CHECK_TTL) return state.rows

    state.checking = true
    state.error = null
    notify()
    try {
      const bundles = await listBundles()
      state.installedCount = bundles.filter((b) => b?.installed === true && b?.availability === 'profile').length
      const env = { runtimeVersion: runtimeVersionOf(bundles), nodeVersion: process.versions.node }
      const candidates = selectCandidates(bundles, ownName)
      const rows = []
      for (let i = 0; i < candidates.length; i += CONCURRENCY) {
        const chunk = candidates.slice(i, i + CONCURRENCY)
        rows.push(...await Promise.all(chunk.map((c) => checkCandidate(c, env))))
      }
      state.rows = rows.sort((a, b) => a.name.localeCompare(b.name))
      state.checkedAt = now()
      store?.setLastCheck(now())
    } catch (error) {
      state.error = errorCode(error)
      log('warn', 'check failed:', errorCode(error))
    } finally {
      state.checking = false
      notify()
    }
    return state.rows
  }

  function availableRows() {
    return state.rows.filter((r) => r.available === true)
  }

  async function waitIdle() {
    const deadline = now() + WAIT_IDLE_DEADLINE_MS
    for (;;) {
      const act = await activity()
      if (!act.known || !act.busy) return
      if (now() > deadline) return
      await sleep(WAIT_IDLE_POLL_MS)
    }
  }

  async function update(names, { auto = false } = {}) {
    if (!supported) return { ok: false, reason: 'unsupported' }
    if (state.job && !state.job.finishedAt) return { ok: false, reason: 'job-running' }

    const picked = availableRows().filter((r) => names === undefined || names.includes(r.name))
    if (picked.length === 0) return { ok: false, reason: 'nothing-to-update' }

    if (auto) {
      const act = await activity()
      if (act.known && act.busy) return { ok: false, reason: 'busy' }
    }
    void runJob(picked, { auto })
    return { ok: true, total: picked.length }
  }

  async function createSnapshot(job) {
    if (!profileDir || !snapshotDir) return null
    const dir = join(snapshotDir, String(job.startedAt))
    await mkdir(dir, { recursive: true })
    let copied = 0
    for (const file of SNAPSHOT_FILES) {
      try { await copyFile(join(profileDir, file), join(dir, file)); copied += 1 } catch { /* 文件不存在跳过 */ }
    }
    if (copied === 0) {
      await rm(dir, { recursive: true, force: true })
      log('warn', 'profile 快照不可用：继续更新，失败回滚以 registry 旧版本为准')
      return null
    }
    await pruneSnapshots()
    return dir
  }

  async function pruneSnapshots() {
    if (!snapshotDir) return
    try {
      const entries = (await readdir(snapshotDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
      entries.sort().reverse()
      for (const old of entries.slice(SNAPSHOT_KEEP)) {
        await rm(join(snapshotDir, old), { recursive: true, force: true })
      }
    } catch { /* 清理失败不影响更新 */ }
  }

  async function verify(name, version, enabled) {
    const bundles = await listBundles()
    const b = bundles.find((x) => x?.name === name)
    if (!b || b.installed !== true) return { ok: false, reason: 'bundle-missing' }
    if (b.version !== version) return { ok: false, reason: 'version-mismatch' }
    if (b.enabled !== enabled) return { ok: false, reason: 'enabled-mismatch' }
    if (b.error !== undefined) return { ok: false, reason: 'bundle-error' }
    return { ok: true }
  }

  async function updateOne(row) {
    const fresh = await registry.release(row.name, undefined, { version: row.latest })
    if (fresh.version !== row.latest) throw coded('release-changed')

    const previous = await registry.manifest(row.name, row.version, undefined, row.registry).catch(() => null)
    if (!previous || previous.manifest?.dsh?.bundle === undefined) throw coded('rollback-unavailable')

    const options = {
      enabled: row.enabled,
      saveExact: true,
      ...(row.registry ? { registry: row.registry } : {}),
      requestId: `dsh-go-updater:${row.name}`,
    }

    const removal = await manager.removeBundle(row.name)
    if (removal?.error) throw coded(removal.error.code ?? 'remove-failed')

    const result = await manager.installBundle(`${row.name}@${row.latest}`, options)
    if (!successful(result)) throw coded(result?.error?.code ?? 'install-failed')

    const verified = await verify(row.name, row.latest, row.enabled)
    if (!verified.ok) throw coded(verified.reason)
  }

  async function rollback(row) {
    const bundles = await listBundles().catch(() => [])
    const b = bundles.find((x) => x?.name === row.name)
    if (b && b.installed === true && b.version === row.version && b.enabled === row.enabled && b.error === undefined) {
      return { ok: true, action: 'intact' }
    }
    const result = await manager.installBundle(`${row.name}@${row.version}`, {
      enabled: row.enabled,
      saveExact: true,
      ...(row.registry ? { registry: row.registry } : {}),
      requestId: `rollback:${row.name}`,
    })
    if (!successful(result)) return { ok: false, error: result?.error?.code ?? 'rollback-failed' }
    const verified = await verify(row.name, row.version, row.enabled)
    return verified.ok ? { ok: true, action: 'reinstalled' } : { ok: false, error: 'rollback-verification-failed' }
  }

  async function runJob(rows, { auto }) {
    const job = {
      id: randomUUID(),
      total: rows.length,
      done: 0,
      current: null,
      items: rows.map((r) => ({ name: r.name, from: r.version, to: r.latest, status: 'waiting', error: null })),
      startedAt: now(),
      finishedAt: null,
      failures: 0,
      restartRequired: false,
    }
    state.job = job
    notify()

    try {
      await createSnapshot(job)
      for (const row of rows) {
        if (disposed) break
        const item = job.items.find((i) => i.name === row.name)
        if (auto) await waitIdle()
        job.current = row.name
        item.status = 'working'
        notify()
        try {
          await updateOne(row)
          item.status = 'done'
          job.restartRequired = true
        } catch (error) {
          const code = errorCode(error)
          item.status = 'failed'
          item.error = code
          const recon = await rollback(row)
          if (recon.ok) item.status = recon.action === 'intact' ? 'failed' : 'rolled-back'
          else { item.status = 'failed'; item.error = recon.error ?? code }
          job.failures += 1
          log('warn', `update ${row.name} failed: ${code}`)
        }
        job.done += 1
        notify()
      }
    } catch (error) {
      state.error = errorCode(error)
      log('warn', 'update job failed:', errorCode(error))
    } finally {
      job.finishedAt = now()
      job.current = null
      const successes = job.items.filter((i) => i.status === 'done' || i.status === 'rolled-back')
      if (successes.length > 0) state.restart = { pending: true, names: successes.map((s) => s.name) }
      store?.record({ at: now(), total: job.total, done: job.done, failures: job.failures })
      notify()
    }
  }

  async function autoTick() {
    if (disposed) return
    const mode = store?.state?.mode ?? 'auto'
    if (mode !== 'off') await check({ force: true })
    if (mode !== 'auto') { scheduleNext(); return }
    const act = await activity()
    if (!(act.known && act.busy) && availableRows().length > 0) await update(undefined, { auto: true })
    scheduleNext()
  }

  function scheduleNext() {
    if (disposed) return
    const hours = Math.max(1, Number(store?.state?.intervalHours) || 6)
    timer = setTimeout(() => { void autoTick() }, hours * 3600_000)
    timer.unref?.()
  }

  function startAuto() {
    if (timer || disposed) return
    timer = setTimeout(() => { void autoTick() }, 90_000)
    timer.unref?.()
  }

  function dispose() {
    disposed = true
    if (timer) clearTimeout(timer)
    listeners.clear()
  }

  return { snapshot, subscribe, check, update, setMode, setNotify, startAuto, dispose, state }
}
