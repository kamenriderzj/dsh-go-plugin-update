/**
 * 本地小状态：通知开关、更新方式、检查间隔、上次检查时间与最近更新历史。
 * 存放在 $DSH_HOME/dsh-go-plugin-updater/state.json；目录不可写时只留在内存。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const MODES = Object.freeze(['off', 'notify', 'auto'])

const DEFAULTS = Object.freeze({
  mode: 'auto',
  notify: false,
  intervalHours: 6,
  lastCheckAt: 0,
  history: [],
})

export function createStore(dir) {
  let state = { ...DEFAULTS, history: [] }

  if (dir) {
    try {
      mkdirSync(dir, { recursive: true })
      const raw = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      if (raw && typeof raw === 'object') state = { ...DEFAULTS, ...raw, history: Array.isArray(raw.history) ? raw.history : [] }
      if (!MODES.includes(state.mode)) state.mode = DEFAULTS.mode
      const hours = Number(state.intervalHours)
      if (!Number.isFinite(hours) || hours < 1) state.intervalHours = DEFAULTS.intervalHours
    } catch {
      // 缺失或损坏：使用默认值
    }
  }

  function persist() {
    if (!dir) return
    try {
      mkdirSync(dir, { recursive: true })
      const tmp = join(dir, 'state.json.tmp')
      writeFileSync(tmp, JSON.stringify(state, null, 2))
      renameSync(tmp, join(dir, 'state.json'))
    } catch {
      //  best effort：写失败不影响本次运行
    }
  }

  return {
    get state() {
      return state
    },
    setMode(mode) {
      if (MODES.includes(mode)) {
        state.mode = mode
        persist()
      }
    },
    setNotify(notify) {
      state.notify = notify === true
      persist()
    },
    setLastCheck(at) {
      state.lastCheckAt = at
      persist()
    },
    record(entry) {
      state.history = [entry, ...state.history].slice(0, 20)
      persist()
    },
  }
}
