import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'local-grill-first'

const PAGE_SIZE = 6
const NONE = '__none__'
const NEW = '__new__'
const FALLBACK_CONFIG = {
  enabled: true,
  gateMode: 'warn',
  maxQuestionsPerRound: 3,
  maxRounds: 3,
  intensity: 'standard',
  bypassKeywords: ['直接做', '跳过提问', '不用问', 'skip'],
  memoryEnabled: true,
  memoryScope: 'project',
  researchMode: 'auto',
  researchDepth: 'quick',
}

const PROTOCOL_ADDENDUM = `【dsh-go 提问卡适配】
- 本轮运行在 dsh-go 手机端。需要向用户提问时，一律调用 ask_user_question 让问题以原生提问卡出现在对话流；需求清单确认一律调用 grill_confirm 的原生确认卡，不要把选项或确认清单只写在正文里让用户打字。
- grill_start 返回 needs-clarification 时，把 focus_hints 转成 1–3 张带选项的 ask_user_question 提问卡；用户回答后调用 grill_start(mode:"continue") 记录。
- grill_confirm 的 question 只写 60 字内的短标题，完整四段清单放进 detail；用户选「要改」后按反馈修订并再次调用 grill_confirm。`

const OLD_CONFIRM_HINT = '确认后我才会开工；选择"要改"时请在最下面的输入框里写清要改哪里。'
const NEW_CONFIRM_HINT = '确认后我才会开工；选择「要改」时请点「其他回答」填写要改哪里。'

function dshHome() {
  const env = process.env.DSH_HOME
  return env && env.trim() ? path.resolve(env) : path.join(homedir(), '.dsh')
}

function findGrillDir() {
  const base = dshHome()
  const candidates = []
  const profiles = path.join(base, 'profiles')
  try {
    if (existsSync(profiles)) {
      for (const profile of readdirSync(profiles)) {
        candidates.push(path.join(profiles, profile, 'node_modules', 'dsh-grill-first'))
      }
    }
  } catch {
    // 目录不可读时继续尝试下面的候选路径。
  }
  candidates.push(path.join(base, 'profiles', 'web', 'node_modules', 'dsh-grill-first'))
  return candidates.find((dir) => existsSync(path.join(dir, 'dist', 'memory', 'store.js'))) ?? null
}

let modulesPromise
async function loadGrillModules() {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      const dir = findGrillDir()
      if (!dir) throw new Error('未找到 dsh-grill-first')
      const [store, config] = await Promise.all([
        import(pathToFileURL(path.join(dir, 'dist', 'memory', 'store.js')).href),
        import(pathToFileURL(path.join(dir, 'dist', 'config.js')).href),
      ])
      return { store, normalizeConfig: config.normalizeConfig, dir }
    })()
    modulesPromise.catch(() => { modulesPromise = undefined })
  }
  return modulesPromise
}

function look(value, fallback = '') {
  return typeof value === 'string' ? value : value == null ? fallback : String(value)
}

function clip(value, max) {
  const text = look(value)
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function oneLine(value, max) {
  return clip(look(value).replace(/\s+/g, ' ').trim(), max)
}

function toastText(value) {
  return clip(value, 40)
}

function errorText(error) {
  const code = error?.code ?? error?.name
  if (code === 'REVISION_CONFLICT') return '偏好已被其他页面修改，请刷新后重试'
  if (code === 'MEMORY_READ_ERROR') return '记忆文件损坏，已拒绝覆盖'
  return oneLine(error?.message ?? error, 80)
}

function supportsV2(caps) {
  const components = caps?.components
  if (!components) return true
  const names = Array.isArray(components) ? components : Object.keys(components)
  return ['form', 'textField', 'select', 'chips'].every((key) => names.includes(key))
}

function parseTags(raw) {
  const seen = new Set()
  const tags = []
  for (const part of look(raw).split(/[,，]/)) {
    const tag = part.trim()
    if (!tag || seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
  }
  return tags
}

function readRawConfig(ctx) {
  try {
    const editor = ctx.get('configEditor')
    const rows = (editor?.configuration?.() ?? []).filter(
      (row) => row?.entry?.options?.name === 'dsh-grill-first',
    )
    if (rows.length === 1) {
      const row = rows[0]
      const fromFiber = row.entry?.fiber?.config
      if (fromFiber && typeof fromFiber === 'object') return fromFiber
      return { ...(row.inherited ?? {}), ...(row.override ?? {}) }
    }
  } catch {
    // 配置服务不可用时退回 loader。
  }
  try {
    const loader = ctx.get('loader')
    const all = typeof loader?.entries === 'function' ? [...loader.entries()] : []
    const entries = all.filter((entry) => entry?.options?.name === 'dsh-grill-first')
    if (entries.length === 1) {
      const entry = entries[0]
      return entry?.fiber?.config ?? entry?.options?.config ?? {}
    }
  } catch {
    // 交给默认值。
  }
  return {}
}

function normalizeQuestionRequest(request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.questions)) return request
  let changed = false
  const questions = request.questions.map((question) => {
    if (!question || question.id !== 'grill-confirm') return question
    let detail = typeof question.detail === 'string' ? question.detail : ''
    if (detail.includes(OLD_CONFIRM_HINT)) {
      detail = detail.split(OLD_CONFIRM_HINT).join(NEW_CONFIRM_HINT)
    } else if (!detail.includes('其他回答') && detail.includes('最下面的输入框')) {
      detail = detail.replace(/选择["“]?要改["”]?时请在最下面的输入框里写清要改哪里。?/, NEW_CONFIRM_HINT)
    }
    const options = Array.isArray(question.options)
      ? question.options.map((option) => {
          if (option?.label !== '要改' || option.description === '点「其他回答」填写要改哪里') return option
          return { ...option, description: '点「其他回答」填写要改哪里' }
        })
      : question.options
    const header = question.header || '需求确认'
    if (detail === (question.detail ?? '') && options === question.options && header === question.header) {
      return question
    }
    changed = true
    return { ...question, header, detail, options }
  })
  return changed ? { ...request, questions } : request
}

export function apply(ctx) {
  ctx.inject(['systemPrompt'], (scoped) => {
    const service = scoped.systemPrompt
    if (!service || typeof service.section !== 'function') return
    scoped.effect(
      () =>
        service.section({
          name: 'local-grill-first:dsh-go-questions',
          order: 61,
          interpolate: false,
          text: PROTOCOL_ADDENDUM,
        }),
      'local-grill-first: dsh-go question protocol',
    )
  })

  ctx.on(
    'user-questions/request',
    async (request, next) => next(normalizeQuestionRequest(request)),
    { prepend: true },
  )

  ctx.inject(['dshGo'], (scoped) => {
    registerPanel(ctx, scoped)
  })
}

function registerPanel(ctx, dshCtx) {
  const states = new Map()

  function workspaceEntities() {
    try {
      const registry = ctx.get('workspaceRegistry')
      return Array.from(registry?.list?.() ?? [])
    } catch {
      return []
    }
  }

  function makeWorkspaceList() {
    return workspaceEntities().map((entity) => ({
      id: look(entity?.id),
      title: oneLine(entity?.title ?? entity?.path ?? entity?.id ?? '工作区', 40),
      path: look(entity?.path),
      entity,
    }))
  }

  function scopeKey(scope) {
    return look(scope?.sessionId ?? scope?.turnId ?? scope?.callId ?? 'default')
  }

  function currentWorkspaceFor(scope, workspaces) {
    if (!workspaces.length) return null
    const sessionId = scope?.sessionId
    if (sessionId) {
      const found = workspaces.find((ws) => {
        try {
          return Array.from(ws.entity?.sessionIds ?? []).includes(sessionId)
        } catch {
          return false
        }
      })
      if (found) return found
    }
    return workspaces[0]
  }

  function ensureState(scope) {
    const key = scopeKey(scope)
    let state = states.get(key)
    if (state) return state
    const workspaces = makeWorkspaceList()
    const current = currentWorkspaceFor(scope, workspaces)
    const workspaceId = current?.id || NONE
    state = {
      key,
      workspaces,
      prefScope: 'global',
      workspaceId,
      revision: '',
      prefs: [],
      config: { ...FALLBACK_CONFIG },
      memory: { globalCount: 0, projectCount: 0, context: [], history: [] },
      page: 0,
      subscribers: 0,
      loading: false,
      error: '',
      form: {
        scope: 'global',
        workspaceId,
        editId: NEW,
        text: '',
        tags: '',
        enabled: true,
        batchIds: [],
      },
    }
    states.set(key, state)
    return state
  }

  async function effectiveConfig() {
    const modules = await loadGrillModules()
    try {
      return modules.normalizeConfig(readRawConfig(ctx))
    } catch {
      const raw = readRawConfig(ctx)
      return { ...FALLBACK_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) }
    }
  }

  function refreshWorkspaceList(scope, state) {
    state.workspaces = makeWorkspaceList()
    let valid = state.workspaces.some((ws) => ws.id === state.workspaceId)
    if (!valid) {
      const current = currentWorkspaceFor(scope, state.workspaces)
      state.workspaceId = current?.id || NONE
      valid = Boolean(current)
    }
    if (!state.workspaces.some((ws) => ws.id === state.form.workspaceId)) {
      state.form.workspaceId = state.workspaceId
    }
    return valid
  }

  function workspaceById(state, id) {
    return state.workspaces.find((ws) => ws.id === id) ?? null
  }

  async function validWorkspaceStatus(ws) {
    if (!ws) return false
    try {
      const status = await ws.entity?.status?.()
      return status === undefined || status === 'ok'
    } catch {
      return false
    }
  }

  function currentRoot(state) {
    const ws = workspaceById(state, state.workspaceId)
    return ws?.path || process.cwd()
  }

  function pageCount(state) {
    return Math.max(1, Math.ceil(state.prefs.length / PAGE_SIZE))
  }

  function currentPagePrefs(state) {
    const maxPage = pageCount(state) - 1
    if (state.page > maxPage) state.page = maxPage
    if (state.page < 0) state.page = 0
    const start = state.page * PAGE_SIZE
    return state.prefs.slice(start, start + PAGE_SIZE)
  }

  function pruneForm(state) {
    const ids = new Set(currentPagePrefs(state).map((item) => item.id))
    let changed = false
    if (state.form.editId !== NEW && !ids.has(state.form.editId)) {
      state.form.editId = NEW
      state.form.text = ''
      state.form.tags = ''
      state.form.enabled = true
      changed = true
    }
    const nextBatch = state.form.batchIds.filter((id) => ids.has(id))
    if (nextBatch.length !== state.form.batchIds.length) {
      state.form.batchIds = nextBatch
      changed = true
    }
    return changed
  }

  async function loadSnapshot(scope, state) {
    const modules = await loadGrillModules()
    state.config = await effectiveConfig()
    const hasWorkspace = refreshWorkspaceList(scope, state)
    state.error = ''
    const memoryScope = state.config.memoryScope === 'global' ? 'global' : 'project'
    let root = currentRoot(state)
    if (state.prefScope === 'project') {
      const ws = workspaceById(state, state.workspaceId)
      if (!hasWorkspace || !ws) {
        state.prefs = []
        state.revision = ''
        state.error = '没有可用工作区'
      } else if (!(await validWorkspaceStatus(ws))) {
        state.prefs = []
        state.revision = ''
        state.error = '工作区不可用'
      } else {
        root = ws.path
      }
    }
    if (!state.error) {
      try {
        const listed = await modules.store.listPreferences(root, state.prefScope, memoryScope)
        state.revision = listed.revision
        state.prefs = [...listed.preferences].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
      } catch (error) {
        state.prefs = []
        state.revision = ''
        state.error = errorText(error)
      }
    }
    try {
      const memory = await modules.store.loadMemory(root, memoryScope)
      state.memory = {
        globalCount: memory?.global?.preferences?.length ?? 0,
        projectCount: memory?.project?.preferences?.length ?? 0,
        context: Array.isArray(memory?.project?.project_context)
          ? memory.project.project_context
          : [],
        history: Array.isArray(memory?.project?.history) ? memory.project.history : [],
      }
    } catch {
      state.memory = { globalCount: 0, projectCount: 0, context: [], history: [] }
    }
    return pruneForm(state)
  }

  function editModeText(state) {
    if (state.form.editId === NEW) return '正在新增偏好（填好下方表单后点保存）'
    const editing = state.prefs.find((item) => item.id === state.form.editId)
    return editing ? `正在编辑：${oneLine(editing.text, 60)}` : '正在编辑偏好'
  }

  function buildPickActions(state) {
    const items = currentPagePrefs(state).map((item) => ({
      label: `${state.form.batchIds.includes(item.id) ? '☑ ' : '☐ '}${oneLine(item.text, 16)}`,
      action: { id: 'pickBatch', args: { id: item.id } },
    }))
    if (!items.length) items.push({ label: '刷新', action: 'refresh' })
    return items
  }

  function formPatch(state) {
    return {
      form: {
        text: state.form.text,
        tags: state.form.tags,
        enabled: state.form.enabled,
      },
      editModeText: editModeText(state),
    }
  }

  function buildPrefNodes(state) {
    const pagePrefs = currentPagePrefs(state)
    if (!pagePrefs.length) {
      return [{ type: 'text', text: '暂无偏好，新增一条吧。', tone: 'muted' }]
    }
    return pagePrefs.map((preference) => {
      const text = clip(preference.text, 360)
      const tags = preference.tags?.length ? preference.tags.join('、') : '无标签'
      const source = preference.source || 'manual'
      return {
        type: 'stack',
        children: [
          { type: 'text', text: `${preference.enabled ? '●' : '○'} ${text}` },
          {
            type: 'text',
            text: `${preference.enabled ? '已启用' : '已停用'} · ${source} · ${tags}`,
            tone: 'muted',
          },
          {
            type: 'actions',
            items: [
              { label: preference.enabled ? '停用' : '启用', action: { id: 'togglePref', args: { id: preference.id } } },
              { label: '编辑', action: { id: 'editPref', args: { id: preference.id } } },
              { label: '删除', action: { id: 'deletePref', args: { id: preference.id } } },
            ],
          },
        ],
      }
    })
  }

  function buildConfigText(config) {
    const gate = { off: '关闭', warn: '提醒', strict: '强制', ask: '逐次询问' }[config.gateMode] ?? config.gateMode
    const intensity = { gentle: '温和', standard: '标准', grill: '严格' }[config.intensity] ?? config.intensity
    const research = { off: '关闭', auto: '自动', always: '总是' }[config.researchMode] ?? config.researchMode
    return clip(
      `配置：${config.enabled ? '启用' : '停用'} · 门禁 ${gate} · 力度 ${intensity} · 每轮 ${config.maxQuestionsPerRound} 问 / 最多 ${config.maxRounds} 轮 · 记忆 ${config.memoryEnabled ? '开' : '关'}（${config.memoryScope === 'global' ? '全局' : '项目'}） · 调研 ${research}/${config.researchDepth}。完整配置在插件配置页修改。`,
      600,
    )
  }

  function buildMemoryText(state) {
    const context = state.memory.context ?? []
    const history = state.memory.history ?? []
    let text = `记忆：全局偏好 ${state.memory.globalCount ?? 0} 条 · 项目偏好 ${state.memory.projectCount ?? 0} 条 · 项目背景 ${context.length} 条 · 任务历史 ${history.length} 条`
    if (context.length) {
      text += `\n项目背景摘录：${context.slice(-3).map((line) => oneLine(line, 120)).join(' / ')}`
    }
    if (history.length) {
      text += `\n最近任务：${history.slice(-2).map((item) => oneLine(item?.task ?? item?.requirements ?? '', 120)).join(' / ')}`
    }
    return clip(text, 1200)
  }

  function buildData(state) {
    const pageTotal = pageCount(state)
    const ws = workspaceById(state, state.workspaceId)
    const scopeLabel = state.prefScope === 'global' ? '全局偏好' : `项目偏好 · ${ws?.title || '未选工作区'}`
    const enabledCount = state.prefs.filter((item) => item.enabled).length
    const scopeActions = [
      {
        label: state.prefScope === 'global' ? '✓ 全局偏好' : '全局偏好',
        action: { id: 'pickScope', args: { scope: 'global' } },
      },
      {
        label: state.prefScope === 'project' ? '✓ 项目偏好' : '项目偏好',
        action: { id: 'pickScope', args: { scope: 'project' } },
      },
    ]
    const workspaceActions = state.workspaces.slice(0, 8).map((item) => ({
      label: `${item.id === state.workspaceId ? '✓ ' : ''}${oneLine(item.title, 18)}`,
      action: { id: 'pickWorkspace', args: { id: item.id } },
    }))
    if (!workspaceActions.length) {
      workspaceActions.push({ label: '刷新工作区', action: 'refresh' })
    }
    const scopeHint = `当前管理：${scopeLabel}。点下面按钮切换范围或工作区，切换后会自动读取。`
    const statusLine = state.error
      ? `读取失败：${clip(state.error, 140)}`
      : state.loading
        ? '正在读取偏好…'
        : `${scopeLabel} · 共 ${state.prefs.length} 条 · 已启用 ${enabledCount} 条`
    return {
      statusLine: clip(statusLine, 300),
      scopeHint: clip(scopeHint, 200),
      scopeActions,
      workspaceActions,
      prefNodes: buildPrefNodes(state),
      pagerText: `第 ${state.page + 1} / ${pageTotal} 页 · 每页 ${PAGE_SIZE} 条`,
      editModeText: editModeText(state),
      pickActions: buildPickActions(state),
      batchCountText: `已选 ${state.form.batchIds.length} 项`,
      configText: buildConfigText(state.config),
      memoryText: buildMemoryText(state),
      form: {
        text: state.form.text,
        tags: state.form.tags,
        enabled: state.form.enabled,
      },
    }
  }

  function listPatch(state) {
    const data = buildData(state)
    return {
      statusLine: data.statusLine,
      scopeHint: data.scopeHint,
      scopeActions: data.scopeActions,
      workspaceActions: data.workspaceActions,
      prefNodes: data.prefNodes,
      pagerText: data.pagerText,
      editModeText: data.editModeText,
      pickActions: data.pickActions,
      batchCountText: data.batchCountText,
      configText: data.configText,
      memoryText: data.memoryText,
    }
  }

  async function latestFor(state) {
    const modules = await loadGrillModules()
    const memoryScope = state.config.memoryScope === 'global' ? 'global' : 'project'
    const root = currentRoot(state)
    const listed = await modules.store.listPreferences(root, state.prefScope, memoryScope)
    return { modules, listed, root, memoryScope }
  }

  function requireProjectWorkspace(state) {
    if (state.prefScope !== 'project') return null
    const ws = workspaceById(state, state.workspaceId)
    return ws ? null : toastText('请先选择可用的项目工作区')
  }

  const actions = {
    async pickScope(scope, event) {
      const state = ensureState(scope)
      const wantedScope = event?.value?.scope === 'project' ? 'project' : 'global'
      refreshWorkspaceList(scope, state)
      if (wantedScope === 'project') {
        const ws = workspaceById(state, state.workspaceId)
        if (!ws) return { toast: toastText('没有可用工作区，请先登记项目') }
        if (!(await validWorkspaceStatus(ws))) return { toast: toastText('这个工作区目录不可用') }
      }
      state.prefScope = wantedScope
      state.form.scope = wantedScope
      state.page = 0
      state.form.editId = NEW
      state.form.text = ''
      state.form.tags = ''
      state.form.enabled = true
      state.form.batchIds = []
      state.loading = true
      try {
        await loadSnapshot(scope, state)
      } catch (error) {
        state.error = errorText(error)
      }
      state.loading = false
      return { patch: { ...listPatch(state), ...formPatch(state) } }
    },

    async pickWorkspace(scope, event) {
      const state = ensureState(scope)
      const id = look(event?.value?.id)
      refreshWorkspaceList(scope, state)
      const ws = workspaceById(state, id)
      if (!ws) return { toast: toastText('工作区不存在，请刷新') }
      if (state.prefScope === 'project' && !(await validWorkspaceStatus(ws))) {
        return { toast: toastText('这个工作区目录不可用') }
      }
      state.workspaceId = id
      state.form.workspaceId = id
      state.page = 0
      state.loading = true
      try {
        await loadSnapshot(scope, state)
      } catch (error) {
        state.error = errorText(error)
      }
      state.loading = false
      return { patch: { ...listPatch(state), ...formPatch(state) }, toast: toastText('已切换工作区') }
    },

    async newPref(scope) {
      const state = ensureState(scope)
      state.form.editId = NEW
      state.form.text = ''
      state.form.tags = ''
      state.form.enabled = true
      return { patch: formPatch(state) }
    },

    async refresh(scope) {
      const state = ensureState(scope)
      state.loading = true
      let pruned = false
      try {
        pruned = await loadSnapshot(scope, state)
      } catch (error) {
        state.error = errorText(error)
      }
      state.loading = false
      return { patch: { ...listPatch(state), ...(pruned ? formPatch(state) : {}) }, toast: toastText('已刷新') }
    },

    async prevPage(scope) {
      const state = ensureState(scope)
      if (state.page > 0) state.page -= 1
      const pruned = pruneForm(state)
      return { patch: { ...listPatch(state), ...(pruned ? formPatch(state) : {}) } }
    },

    async nextPage(scope) {
      const state = ensureState(scope)
      if (state.page + 1 < pageCount(state)) state.page += 1
      const pruned = pruneForm(state)
      return { patch: { ...listPatch(state), ...(pruned ? formPatch(state) : {}) } }
    },

    async pickEdit(scope, event) {
      const state = ensureState(scope)
      const id = look(event?.value?.value ?? NEW)
      if (id === NEW) {
        state.form.editId = NEW
        state.form.text = ''
        state.form.tags = ''
        state.form.enabled = true
        return { patch: formPatch(state) }
      }
      const preference = state.prefs.find((item) => item.id === id)
      if (!preference) return { toast: toastText('这条偏好已不在当前页') }
      state.form.editId = preference.id
      state.form.text = preference.text
      state.form.tags = (preference.tags ?? []).join('，')
      state.form.enabled = preference.enabled !== false
      return { patch: formPatch(state), toast: toastText('已填入编辑表单') }
    },

    async editPref(scope, event) {
      const state = ensureState(scope)
      const id = look(event?.value?.id ?? event?.value?.prefId)
      const preference = state.prefs.find((item) => item.id === id)
      if (!preference) return { toast: toastText('偏好不存在，请刷新') }
      state.form.editId = preference.id
      state.form.text = preference.text
      state.form.tags = (preference.tags ?? []).join('，')
      state.form.enabled = preference.enabled !== false
      return { patch: formPatch(state), toast: toastText('已填入编辑表单') }
    },

    async savePref(scope, event) {
      const state = ensureState(scope)
      const values = event?.value?.values ?? {}
      const editId = state.form.editId
      const text = look(values['data.form.text']).trim()
      const tags = parseTags(values['data.form.tags'])
      const enabled = values['data.form.enabled'] !== false
      const modules = await loadGrillModules()
      const maxLength = modules.store.MAX_PREFERENCE_LENGTH ?? 2000
      if (!text) return { toast: toastText('请先填写偏好内容') }
      if (text.length > maxLength) return { toast: toastText(`偏好最多 ${maxLength} 字`) }
      if (tags.length > 50) return { toast: toastText('标签最多 50 个') }
      if (tags.some((tag) => tag.length > 200)) return { toast: toastText('单个标签最多 200 字') }
      const workspaceError = requireProjectWorkspace(state)
      if (workspaceError) return { toast: workspaceError }
      try {
        const { listed, root, memoryScope } = await latestFor(state)
        let result
        if (editId === NEW) {
          result = await modules.store.mutatePreference(
            root,
            state.prefScope,
            { action: 'add', text, tags, enabled, source: 'user', revision: listed.revision },
            memoryScope,
          )
        } else {
          const existing = listed.preferences.find((item) => item.id === editId)
          if (!existing) return { toast: toastText('偏好不存在，请刷新') }
          result = await modules.store.mutatePreference(
            root,
            state.prefScope,
            { action: 'update', id: editId, text, tags, revision: listed.revision },
            memoryScope,
          )
          if (enabled !== existing.enabled) {
            result = await modules.store.mutatePreference(
              root,
              state.prefScope,
              { action: 'toggle', id: editId, enabled, revision: result.revision },
              memoryScope,
            )
          }
        }
        state.form.editId = NEW
        state.form.text = ''
        state.form.tags = ''
        state.form.enabled = true
        await loadSnapshot(scope, state)
        void result
        return {
          toast: toastText(editId === NEW ? '已新增偏好' : '已保存修改'),
          patch: { ...listPatch(state), ...formPatch(state) },
        }
      } catch (error) {
        return { toast: toastText(`保存失败：${errorText(error)}`) }
      }
    },

    async togglePref(scope, event) {
      const state = ensureState(scope)
      const id = look(event?.value?.id ?? event?.value?.prefId)
      const target = state.prefs.find((item) => item.id === id)
      if (!target) return { toast: toastText('偏好不存在，请刷新') }
      const workspaceError = requireProjectWorkspace(state)
      if (workspaceError) return { toast: workspaceError }
      try {
        const { modules, listed, root, memoryScope } = await latestFor(state)
        const current = listed.preferences.find((item) => item.id === id)
        if (!current) return { toast: toastText('偏好不存在，请刷新') }
        const nextEnabled = !current.enabled
        await modules.store.mutatePreference(
          root,
          state.prefScope,
          { action: 'toggle', id, enabled: nextEnabled, revision: listed.revision },
          memoryScope,
        )
        if (state.form.editId === id) state.form.enabled = nextEnabled
        await loadSnapshot(scope, state)
        const patch = { ...listPatch(state) }
        if (state.form.editId === id) patch.form = { enabled: state.form.enabled }
        return { toast: toastText(nextEnabled ? '已启用' : '已停用'), patch }
      } catch (error) {
        return { toast: toastText(`操作失败：${errorText(error)}`) }
      }
    },

    async deletePref(scope, event) {
      const state = ensureState(scope)
      const id = look(event?.value?.id ?? event?.value?.prefId)
      if (state.pendingDeleteId !== id) {
        state.pendingDeleteId = id
        return { toast: toastText('再点一次确认删除') }
      }
      state.pendingDeleteId = ''
      const workspaceError = requireProjectWorkspace(state)
      if (workspaceError) return { toast: workspaceError }
      try {
        const { modules, listed, root, memoryScope } = await latestFor(state)
        const current = listed.preferences.find((item) => item.id === id)
        if (!current) return { toast: toastText('偏好不存在，请刷新') }
        await modules.store.mutatePreference(
          root,
          state.prefScope,
          { action: 'delete', id, revision: listed.revision },
          memoryScope,
        )
        let formChanged = false
        if (state.form.editId === id) {
          state.form.editId = NEW
          state.form.text = ''
          state.form.tags = ''
          state.form.enabled = true
          formChanged = true
        }
        state.form.batchIds = state.form.batchIds.filter((item) => item !== id)
        if (await loadSnapshot(scope, state)) formChanged = true
        return {
          toast: toastText('已删除'),
          patch: { ...listPatch(state), ...(formChanged ? formPatch(state) : {}) },
        }
      } catch (error) {
        return { toast: toastText(`删除失败：${errorText(error)}`) }
      }
    },

    async pickBatch(scope, event) {
      const state = ensureState(scope)
      const id = look(event?.value?.id)
      const ids = new Set(state.form.batchIds)
      if (ids.has(id)) ids.delete(id)
      else if (id) ids.add(id)
      const visible = new Set(currentPagePrefs(state).map((item) => item.id))
      state.form.batchIds = [...ids].filter((item) => visible.has(item))
      return {
        patch: {
          pickActions: buildPickActions(state),
          batchCountText: `已选 ${state.form.batchIds.length} 项`,
        },
      }
    },

    async batchEnable(scope) {
      return batchSetEnabled(scope, true)
    },

    async batchDisable(scope) {
      return batchSetEnabled(scope, false)
    },

    async batchDelete(scope, event) {
      if (!event?.value?.confirmed) return
      return batchRemove(scope)
    },
  }

  async function batchSetEnabled(scope, enabled) {
    const state = ensureState(scope)
    const ids = state.form.batchIds.filter((id) => id !== NONE)
    if (!ids.length) return { toast: toastText('先选择要操作的偏好') }
    const workspaceError = requireProjectWorkspace(state)
    if (workspaceError) return { toast: workspaceError }
    let done = 0
    let failure = ''
    try {
      const { modules, root, memoryScope } = await latestFor(state)
      let listed = await modules.store.listPreferences(root, state.prefScope, memoryScope)
      for (const id of ids) {
        const current = listed.preferences.find((item) => item.id === id)
        if (!current) continue
        if (current.enabled === enabled) {
          done += 1
          continue
        }
        try {
          listed = await modules.store.mutatePreference(
            root,
            state.prefScope,
            { action: 'toggle', id, enabled, revision: listed.revision },
            memoryScope,
          )
          done += 1
        } catch (error) {
          failure = errorText(error)
          break
        }
      }
      state.form.batchIds = []
      const pruned = await loadSnapshot(scope, state)
      return {
        toast: toastText(failure ? `已处理 ${done} 项，部分失败` : `已${enabled ? '启用' : '停用'} ${done} 项`),
        patch: { ...listPatch(state), ...(pruned ? formPatch(state) : {}) },
      }
    } catch (error) {
      return { toast: toastText(`操作失败：${errorText(error)}`) }
    }
  }

  async function batchRemove(scope) {
    const state = ensureState(scope)
    const ids = state.form.batchIds.filter((id) => id !== NONE)
    if (!ids.length) return { toast: toastText('先选择要操作的偏好') }
    const workspaceError = requireProjectWorkspace(state)
    if (workspaceError) return { toast: workspaceError }
    let done = 0
    let failure = ''
    try {
      const { modules, root, memoryScope } = await latestFor(state)
      let listed = await modules.store.listPreferences(root, state.prefScope, memoryScope)
      for (const id of ids) {
        const current = listed.preferences.find((item) => item.id === id)
        if (!current) continue
        try {
          listed = await modules.store.mutatePreference(
            root,
            state.prefScope,
            { action: 'delete', id, revision: listed.revision },
            memoryScope,
          )
          done += 1
        } catch (error) {
          failure = errorText(error)
          break
        }
      }
      state.form.batchIds = []
      let formChanged = false
      if (state.form.editId !== NEW && ids.includes(state.form.editId)) {
        state.form.editId = NEW
        state.form.text = ''
        state.form.tags = ''
        state.form.enabled = true
        formChanged = true
      }
      if (await loadSnapshot(scope, state)) formChanged = true
      return {
        toast: toastText(failure ? `已删除 ${done} 项，部分失败` : `已删除 ${done} 项`),
        patch: { ...listPatch(state), ...(formChanged ? formPatch(state) : {}) },
      }
    } catch (error) {
      return { toast: toastText(`操作失败：${errorText(error)}`) }
    }
  }

  function buildView(scope, caps) {
    const preview = {
      statusLine: { $: 'data.statusLine' },
      configText: { $: 'data.configText' },
      memoryText: { $: 'data.memoryText' },
      scopeHint: { $: 'data.scopeHint' },
      pagerText: { $: 'data.pagerText' },
      batchCountText: { $: 'data.batchCountText' },
      editModeText: { $: 'data.editModeText' },
    }
    if (!supportsV2(caps)) {
      return {
        type: 'stack',
        title: '需求澄清',
        children: [
          { type: 'text', text: preview.statusLine, tone: 'muted' },
          { type: 'text', text: preview.scopeHint, tone: 'muted' },
          { type: 'text', text: preview.configText, tone: 'muted' },
          { type: 'text', text: preview.memoryText, tone: 'muted' },
          { type: 'text', text: '当前 dsh-go 版本不支持偏好编辑表单，请升级 dsh-go 后使用完整面板。' },
          { type: 'actions', items: [{ label: '刷新', action: 'refresh' }] },
        ],
      }
    }
    return {
      v: 2,
      type: 'stack',
      title: '需求澄清',
      children: [
        { type: 'text', text: preview.statusLine, tone: 'muted' },
        { type: 'actions', items: { $: 'data.scopeActions' } },
        { type: 'actions', items: { $: 'data.workspaceActions' } },
        { type: 'text', text: preview.scopeHint, tone: 'muted' },
        { type: 'stack', children: { $: 'data.prefNodes' } },
        {
          type: 'actions',
          items: [
            { label: '上一页', action: 'prevPage' },
            { label: '下一页', action: 'nextPage' },
            { label: '刷新', action: 'refresh' },
          ],
        },
        { type: 'text', text: preview.pagerText, tone: 'muted' },
        { type: 'text', text: preview.editModeText, tone: 'muted' },
        {
          type: 'form',
          label: '新增或编辑偏好',
          submit: 'savePref',
          submitLabel: '保存偏好',
          children: [
            {
              type: 'textField',
              label: '偏好内容',
              bind: 'data.form.text',
              multiline: true,
              maxLines: 6,
              maxLength: 2000,
              required: true,
              placeholder: '写清楚希望 AI 以后怎么配合你',
            },
            {
              type: 'textField',
              label: '标签（逗号分隔）',
              bind: 'data.form.tags',
              maxLength: 1000,
              placeholder: '例如：中文，简洁',
            },
            { type: 'toggle', label: '启用', bind: 'data.form.enabled' },
          ],
        },
        { type: 'actions', items: [{ label: '新增偏好', action: 'newPref' }] },
        { type: 'text', text: preview.configText, tone: 'muted' },
        { type: 'text', text: preview.memoryText, tone: 'muted' },
        { type: 'text', text: preview.batchCountText, tone: 'muted' },
        { type: 'actions', items: { $: 'data.pickActions' } },
        {
          type: 'actions',
          items: [
            { label: '启用所选', action: 'batchEnable' },
            { label: '停用所选', action: 'batchDisable' },
            { label: '删除所选', action: 'batchDelete' },
          ],
        },
        { type: 'confirm', id: 'batchDelete', confirmLabel: '确认删除', cancelLabel: '取消' },
      ],
    }
  }

  dshCtx.dshGo.panel('grill-first', {
    view: (scope, caps) => buildView(scope, caps),
    data(scope, emit) {
      const state = ensureState(scope)
      state.subscribers += 1
      let active = true
      const push = () => {
        if (active) emit(buildData(state))
      }
      push()
      if (state.subscribers === 1) {
        state.loading = true
        Promise.resolve()
          .then(async () => {
            try {
              await loadSnapshot(scope, state)
            } catch (error) {
              state.error = errorText(error)
            } finally {
              state.loading = false
              if (active && state.subscribers > 0) push()
            }
          })
          .catch(() => {})
      }
      return () => {
        active = false
        state.subscribers = Math.max(0, state.subscribers - 1)
      }
    },
    actions,
  })
}
