import assert from 'node:assert/strict'
import { test } from 'node:test'
import { panelData, stripData, updaterView, words } from '../lib/view.js'

const base = {
  supported: true,
  mode: 'auto',
  notify: false,
  notificationVisible: false,
  checking: false,
  checkedAt: 0,
  installed: 4,
  available: 1,
  rows: [{ title: 'foo', subtitle: '1.0.0 → 1.2.0', trailing: '更新', icon: 'plugin', action: { id: 'update-one', args: { name: 'foo' } } }],
  allRows: 4,
  job: { running: false, total: 0, done: 0, percent: 0, current: null, failures: 0, items: [] },
  restart: { pending: false, names: [] },
  error: null,
}

const states = {
  checking: { ...base, checking: true, available: 0 },
  running: { ...base, job: { ...base.job, running: true, total: 2, done: 1, percent: 50 } },
  restart: { ...base, available: 0, restart: { pending: true, names: ['foo'] } },
  available: { ...base },
  latest: { ...base, available: 0, rows: [] },
  unsupported: { ...base, supported: false },
  notified: { ...base, notify: true, notificationVisible: true },
}

test('words 按语言取值', () => {
  assert.equal(words('en-US').upToDate, 'All up to date')
  assert.equal(words('zh-CN').upToDate, '插件已是最新')
  assert.equal(words(undefined).upToDate, '插件已是最新')
})

test('panelData 生成状态文案、色调与条件一键更新按钮', () => {
  for (const locale of ['zh', 'en']) {
    for (const [key, data] of Object.entries(states)) {
      const out = panelData(data, locale)
      assert.equal(typeof out.statusText, 'string')
      assert.ok(['info', 'good', 'warn', 'bad'].includes(out.statusTone), `${key} 色调合法`)
      assert.equal(out.statusText.length > 0, true)
      assert.equal(out.notifyValue, data.notify === true ? 'on' : 'off')
      if (data.available > 0) {
        assert.equal(out.updateActions.length, 1)
        assert.equal(out.updateActions[0].action, 'update-all')
        assert.equal(out.updateActions[0].style, 'primary')
      } else {
        assert.deepEqual(out.updateActions, [])
      }
    }
  }
})

test('updaterView 两组选项；一键更新按钮绑定数据，底部留检查与前往列表', () => {
  for (const locale of ['zh', 'en']) {
    const view = updaterView({}, { locale })
    assert.equal(view.type, 'stack')
    const options = view.children.filter((c) => c.type === 'options')
    assert.equal(options.length, 2)
    const notify = options.find((c) => c.id === 'notify')
    const mode = options.find((c) => c.id === 'mode')
    assert.equal(notify.options.length, 2)
    assert.deepEqual(notify.selected, { $: 'data.notifyValue' })
    assert.equal(mode.options.length, 3)
    assert.deepEqual(mode.selected, { $: 'data.mode' })

    const actions = view.children.filter((c) => c.type === 'actions')
    assert.equal(actions.length, 2)
    // 第一个：紧跟更新方式，一键更新，内容由数据决定（无更新时为空）。
    assert.deepEqual(actions[0].items, { $: 'data.updateActions' })
    // 第二个：底部固定动作。
    assert.equal(actions[1].items.length, 2)
    assert.deepEqual(actions[1].items.map((i) => i.action), ['check', 'open-plugins'])

    const list = view.children.find((c) => c.type === 'list')
    assert.deepEqual(list.items, { $: 'data.rows' })

    // 一键更新按钮排在更新方式选项之后、进度条之前。
    const order = view.children.map((c) => c.type)
    assert.ok(order.indexOf('actions') < order.indexOf('progress'))
  }
})

test('状态条仅在通知开启且有更新时出现，其余情况隐藏', () => {
  for (const locale of ['zh', 'en']) {
    for (const [key, data] of Object.entries(states)) {
      const strip = stripData(data, locale)
      if (data.notificationVisible === true) {
        assert.ok([...strip.text].length <= 24, `状态条超长：${strip.text}`)
        assert.equal(typeof strip.icon, 'string')
        assert.ok(strip.text.includes(String(data.available)))
      } else {
        assert.equal(strip, null)
      }
    }
  }
})
