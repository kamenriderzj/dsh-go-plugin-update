/**
 * dsh-go 原生视图：面板结构（绑定到数据模型）、状态条文案与多语言文案。
 * 只使用 v1 通用组件：stack / row / metric / callout / progress / list /
 * actions / options / text，老版本 App 也能降级显示。
 */

const WORDS = {
  zh: {
    installed: '已装插件',
    available: '个可更新',
    check: '检查更新',
    updateAll: '一键更新',
    progress: '更新进度',
    notifyLabel: '通知设置',
    notifyOn: '开',
    notifyOff: '关',
    modeLabel: '更新方式',
    modeOff: '不更新',
    modeNotify: '仅检查提醒',
    modeAuto: '空闲时自动更新',
    openPlugins: '前往插件列表',
    stripNotify: '插件更新',
    upToDate: '插件已是最新',
    checking: '正在检查插件更新',
    restartHint: '更新完成，重启引擎后生效',
    unsupported: '当前主机不支持插件管理',
    nothing: '没有可更新的插件',
    startingOne: '已开始更新插件',
    startingAll: '已开始更新全部插件',
    busy: '任务进行中，稍后再试',
    jobRunning: '已有更新任务在运行',
    statusError: '检查失败，请稍后重试',
    modeDone: '已切换更新方式',
    notifyDone: '通知设置已保存',
    footnote: '更新后需在「引擎」页重启引擎生效；本插件自身不在自动更新范围内。',
  },
  en: {
    installed: 'Installed',
    available: 'updates',
    check: 'Check now',
    updateAll: 'Update all',
    progress: 'Progress',
    notifyLabel: 'Notifications',
    notifyOn: 'On',
    notifyOff: 'Off',
    modeLabel: 'Update mode',
    modeOff: 'Off',
    modeNotify: 'Check only',
    modeAuto: 'Auto when idle',
    openPlugins: 'Open plugin list',
    stripNotify: 'Updates',
    upToDate: 'All up to date',
    checking: 'Checking plugin updates',
    restartHint: 'Restart engine to apply',
    unsupported: 'Unavailable on this host',
    nothing: 'Nothing to update',
    startingOne: 'Updating plugin',
    startingAll: 'Updating all plugins',
    busy: 'Busy, try again later',
    jobRunning: 'An update job is already running',
    statusError: 'Check failed, please retry',
    modeDone: 'Update mode saved',
    notifyDone: 'Notification setting saved',
    footnote: 'Restart the engine after updating. This plugin does not auto-update itself.',
  },
}

export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh
}

export function statusLine(data, w) {
  if (!data.supported) return { text: w.unsupported, tone: 'warn' }
  if (data.checking) return { text: w.checking, tone: 'info' }
  if (data.error) return { text: w.statusError, tone: 'bad' }
  if (data.job.running) return { text: `${w.progress} ${data.job.done}/${data.job.total}`, tone: 'info' }
  if (data.restart.pending) return { text: w.restartHint, tone: 'warn' }
  if (data.available > 0) return { text: `${data.available} ${w.available}`, tone: 'warn' }
  return { text: w.upToDate, tone: 'good' }
}

/** 面板数据模型：在引擎快照上补出状态条文字、进度说明与条件按钮。 */
export function panelData(data, locale) {
  const w = words(locale)
  const status = statusLine(data, w)
  const jobCaption = data.job.running
    ? `${data.job.done}/${data.job.total}`
    : data.available > 0
      ? `${data.available} ${w.available}`
      : w.nothing
  // 只有确有可更新插件时才显示「一键更新」按钮。
  const updateActions = data.available > 0
    ? [{ label: w.updateAll, icon: 'download', action: 'update-all', style: 'primary' }]
    : []
  return {
    ...data,
    notifyValue: data.notify === true ? 'on' : 'off',
    statusText: status.text,
    statusTone: status.tone,
    jobCaption,
    updateActions,
  }
}

function notifyOptions(w) {
  return [
    { value: 'on', label: w.notifyOn },
    { value: 'off', label: w.notifyOff },
  ]
}

function modeOptions(w) {
  return [
    { value: 'off', label: w.modeOff },
    { value: 'notify', label: w.modeNotify },
    { value: 'auto', label: w.modeAuto },
  ]
}

/** 面板视图：结构固定，数字与列表通过绑定取数据模型。 */
export function updaterView(scope, caps) {
  const w = words(caps?.locale)
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.installed, value: { $: 'data.installed' } },
          { type: 'metric', label: w.available, value: { $: 'data.available' }, tone: 'warn' },
        ],
      },
      { type: 'callout', text: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
      { type: 'text', text: w.notifyLabel, tone: 'muted' },
      { type: 'options', id: 'notify', options: notifyOptions(w), selected: { $: 'data.notifyValue' } },
      { type: 'text', text: w.modeLabel, tone: 'muted' },
      { type: 'options', id: 'mode', options: modeOptions(w), selected: { $: 'data.mode' } },
      // 一键更新：紧跟更新方式下方，仅在有可更新插件时出现。
      { type: 'actions', items: { $: 'data.updateActions' } },
      {
        type: 'progress',
        value: { $: 'data.job.percent' },
        max: 100,
        label: w.progress,
        caption: { $: 'data.jobCaption' },
      },
      { type: 'list', items: { $: 'data.rows' } },
      {
        type: 'actions',
        items: [
          { label: w.check, icon: 'retry', action: 'check' },
          { label: w.openPlugins, icon: 'list', action: 'open-plugins' },
        ],
      },
      { type: 'text', text: w.footnote, tone: 'muted' },
    ],
  }
}

/**
 * 输入框上方状态条：仅在「通知设置」开启且确有可更新插件时出现，
 * 其余情况返回 null，宿主半侧会把这条隐藏。
 */
export function stripData(data, locale) {
  const w = words(locale)
  if (data.notificationVisible !== true) return null
  return { text: `${w.stripNotify} ${data.available}`, icon: 'notification', tone: 'warn' }
}
