import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEngine, evaluateManifest, selectCandidates } from '../lib/engine.js'
import { createStore } from '../lib/store.js'

function fakeManager(bundles) {
  const state = bundles.map((b) => ({ ...b }))
  const calls = { remove: [], install: [] }
  return {
    calls,
    async listBundles() { return state.map((b) => ({ ...b })) },
    async removeBundle(name) {
      calls.remove.push(name)
      const i = state.findIndex((b) => b.name === name)
      if (i >= 0) state.splice(i, 1)
      return {}
    },
    async installBundle(spec, opts) {
      calls.install.push({ spec, opts })
      const [name, version] = spec.split('@')
      const i = state.findIndex((b) => b.name === name)
      const row = { name, version, installed: true, availability: 'profile', removable: true, enabled: opts?.enabled !== false, error: undefined }
      if (i >= 0) state[i] = { ...state[i], ...row }
      else state.push(row)
      if (this.failOnce) { this.failOnce = false; return { error: { code: 'install-failed' } } }
      return { application: 'applied' }
    },
  }
}

function fakeRegistry(versions) {
  const manifest = (name, version) => ({
    name,
    version,
    dsh: { bundle: {} },
    dist: { integrity: 'sha512-abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789==', publishedAt: '2026-12-13T00:00:00Z' },
    engines: {},
  })
  return {
    async release(name, _signal, opts) {
      const version = opts?.version ?? versions[name]
      return { version, registry: 'https://registry.example', manifest: manifest(name, version) }
    },
    async manifest(name, version) { return { manifest: manifest(name, version) } },
    async latest(name) { return { version: versions[name], registry: 'https://registry.example' } },
  }
}

const BUNDLE = (over) => ({
  installed: true, availability: 'profile', removable: true, enabled: true,
  source: `${over.name ?? 'pkg'}@^1.0.0`, error: undefined, ...over,
})

test('selectCandidates 过滤自身、非 npm 来源与异常插件', () => {
  const bundles = [
    BUNDLE({ name: 'foo', version: '1.0.0' }),
    BUNDLE({ name: 'dsh-go-plugin-updater', version: '0.1.0' }),
    BUNDLE({ name: 'git-plugin', version: '1.0.0', source: 'github.com/owner/plugin' }),
    BUNDLE({ name: 'bad-plugin', version: '1.0.0', error: { code: 'load-failed' } }),
    BUNDLE({ name: 'core-plugin', version: '1.0.0', removable: false }),
  ]
  const names = selectCandidates(bundles, 'dsh-go-plugin-updater').map((b) => b.name)
  assert.deepEqual(names, ['foo'])
})

test('evaluateManifest 拒绝预发布、废弃、非 bundle 与版本不兼容', () => {
  const base = { dsh: { bundle: {} }, dist: { integrity: 'sha512-x' }, engines: {} }
  assert.equal(evaluateManifest('1.2.0', base, {}).compatible, true)
  assert.equal(evaluateManifest('1.2.0-rc.1', base, {}).reason, 'prerelease')
  assert.equal(evaluateManifest('1.2.0', { ...base, deprecated: true }, {}).reason, 'deprecated')
  assert.equal(evaluateManifest('1.2.0', { ...base, dsh: {} }, {}).reason, 'not-bundle')
  assert.equal(evaluateManifest('1.2.0', { ...base, engines: { dsh: '>=0.3.0-0' } }, { runtimeVersion: '0.2.2-rc.1' }).reason, 'engine-range')
})

test('检查后可更新列表正确，一键更新走 remove → install 并通过校验', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-updater-'))
  const manager = fakeManager([
    BUNDLE({ name: 'foo', version: '1.0.0' }),
    BUNDLE({ name: 'bar', version: '2.0.0' }),
  ])
  const registry = fakeRegistry({ foo: '1.2.0', bar: '2.0.0' })
  const store = createStore(dir)
  const engine = createEngine({ manager, registry, store, profileDir: dir, snapshotDir: join(dir, 'snapshots') })

  await engine.check({ force: true })
  let snap = engine.snapshot()
  assert.equal(snap.available, 1)
  assert.equal(snap.rows[0].title, 'foo')

  const result = await engine.update(undefined, { auto: false })
  assert.equal(result.ok, true)

  await waitUntil(() => !engine.snapshot().job.running)
  snap = engine.snapshot()
  assert.equal(snap.job.failures, 0)
  assert.equal(manager.calls.install[0].spec, 'foo@1.2.0')
  assert.equal(manager.calls.remove[0], 'foo')
  engine.dispose()
})

test('安装失败时回滚到旧版本并记录失败', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-updater-'))
  const manager = fakeManager([BUNDLE({ name: 'foo', version: '1.0.0' })])
  manager.failOnce = true
  const registry = fakeRegistry({ foo: '1.2.0' })
  const engine = createEngine({ manager, registry, profileDir: dir, snapshotDir: join(dir, 'snapshots') })

  await engine.check({ force: true })
  await engine.update(undefined, { auto: false })
  await waitUntil(() => !engine.snapshot().job.running)

  const snap = engine.snapshot()
  assert.equal(snap.job.failures, 1)
  assert.equal(snap.job.items[0].status, 'rolled-back')
  const after = await manager.listBundles()
  assert.equal(after.find((b) => b.name === 'foo').version, '1.0.0')
  engine.dispose()
})

test('无 pluginManager 的主机进入只读提示态，不抛错', async () => {
  const engine = createEngine({ manager: null, registry: fakeRegistry({}) })
  const snap = engine.snapshot()
  assert.equal(snap.supported, false)
  assert.deepEqual(await engine.check({ force: true }), [])
  assert.equal((await engine.update(undefined)).reason, 'unsupported')
  engine.dispose()
})

test('store 持久化自动更新方式', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-updater-'))
  const first = createStore(dir)
  first.setMode('notify')
  const second = createStore(dir)
  assert.equal(second.state.mode, 'notify')
  second.setMode('bogus')
  assert.equal(second.state.mode, 'notify')
})

test('store 持久化通知开关，默认关闭，非法值按关处理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-updater-'))
  const first = createStore(dir)
  assert.equal(first.state.notify, false)
  first.setNotify(true)
  const second = createStore(dir)
  assert.equal(second.state.notify, true)
  second.setNotify('not-a-boolean')
  assert.equal(second.state.notify, false)
})

test('快照暴露通知开关与可见性，setNotify 生效', () => {
  const engine = createEngine({ manager: null, registry: fakeRegistry({}) })
  let snap = engine.snapshot()
  assert.equal(snap.notify, false)
  assert.equal(snap.notificationVisible, false)
  engine.setNotify(true)
  assert.equal(engine.snapshot().notify, true)
  engine.dispose()
})

function waitUntil(condition, timeoutMs = 5000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      let ok = false
      try { ok = condition() } catch (error) { reject(error); return }
      if (ok) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('waitUntil timeout'))
      setTimeout(tick, 20)
    }
    tick()
  })
}
