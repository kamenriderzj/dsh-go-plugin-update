/**
 * dsh-go-plugin-updater 宿主半侧：
 * - 连接主机 pluginManager，检查并更新已安装的 DSH 插件；
 * - 通过 dsh-go 桥接暴露状态条与原生面板（仅装了桥接的主机生效）。
 *
 * 没有 dsh-go 桥接时，本插件只在后台运行检查与自动更新，不显示原生界面。
 */

import { dirname, join } from 'node:path'
import { createEngine } from './engine.js'
import { createRegistry } from './registry.js'
import { createStore } from './store.js'
import { panelData, stripData, updaterView, words } from './view.js'

export const name = 'dsh-go-plugin-updater'

function getService(ctx, key) {
  try {
    return ctx.get?.(key)
  } catch {
    return undefined
  }
}

/** 读取当前会话/后台任务是否在运行；未知时返回 known:false，自动更新会等待。 */
function readActivity(ctx) {
  try {
    const agents = getService(ctx, 'agents')
    const jobs = getService(ctx, 'jobs')
    const agentList = Array.isArray(agents?.list) ? agents.list() : []
    const jobList = Array.isArray(jobs?.list) ? jobs.list() : []
    const known = agentList.every((a) => a?.status === 'idle' || a?.status === 'running')
      && jobList.every((j) => typeof j?.status === 'string')
    if (!known) return { known: false, busy: false }
    const busy = agentList.some((a) => a.status === 'running')
      || jobList.some((j) => j.status === 'running' || j.status === 'stopping')
    return { known: true, busy }
  } catch {
    return { known: false, busy: false }
  }
}

function actionResult(result, locale) {
  const w = words(locale)
  if (result.ok) return { toast: result.total > 1 ? w.startingAll : w.startingOne }
  switch (result.reason) {
    case 'busy': return { toast: w.busy }
    case 'job-running': return { toast: w.jobRunning }
    case 'nothing-to-update': return { toast: w.nothing }
    default: return { toast: w.unsupported }
  }
}

/** @param {import('cordis').Context} ctx */
export function apply(ctx, options = {}) {
  const manager = getService(ctx, 'pluginManager')
  const profile = getService(ctx, 'profileContext')
  const profileDir = typeof profile?.dir === 'string' && profile.dir !== '' ? profile.dir : undefined
  const homeDir = options.homeDir ?? process.env.DSH_HOME ?? (profileDir ? dirname(dirname(profileDir)) : undefined)
  const stateDir = options.stateDir ?? (homeDir ? join(homeDir, 'dsh-go-plugin-updater') : undefined)

  const store = createStore(stateDir)
  const registry = createRegistry({ registries: options.registries })
  const engine = createEngine({
    manager,
    registry,
    store,
    profileDir,
    snapshotDir: stateDir ? join(stateDir, 'snapshots') : undefined,
    activity: () => readActivity(ctx),
    logger: ctx.logger,
  })

  engine.startAuto()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => engine.dispose(), 'dsh-go-plugin-updater: dispose')
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['dshGo'], (bridge) => {
      const updateAll = (scope, event) => actionResult(engine.update(undefined, { auto: false }), event?.locale)

      bridge.dshGo.panel('updater', {
        view: (scope, caps) => updaterView(scope, caps),
        data: (scope, emit, caps) => engine.subscribe((snap) => emit(panelData(snap, caps?.locale))),
        actions: {
          check: (scope, event) => {
            void engine.check({ force: true })
            return { toast: words(event?.locale).checking }
          },
          'update-all': updateAll,
          'update-one': (scope, event) => {
            const name = event?.value?.name
            return actionResult(engine.update([name], { auto: false }), event?.locale)
          },
          'open-plugins': () => ({ type: 'open', page: 'plugins' }),
          mode: (scope, event) => {
            const value = event?.value?.value
            engine.setMode(value)
            return [
              { toast: words(event?.locale).modeDone },
              { type: 'patch', data: { mode: value } },
            ]
          },
          notify: (scope, event) => {
            const on = event?.value?.value === 'on'
            engine.setNotify(on)
            return [
              { toast: words(event?.locale).notifyDone },
              { type: 'patch', data: { notify: on, notifyValue: on ? 'on' : 'off' } },
            ]
          },
        },
      })

      bridge.dshGo.strip('updates', (scope, emit, caps) => engine.subscribe((snap) => emit(stripData(snap, caps?.locale))))
    })
  }
}
