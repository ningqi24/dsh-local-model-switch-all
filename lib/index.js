// dsh-local-model-switch-all: pick one model in the dsh-go native panel and let
// every conversation use it. Runs inside the DSH engine. Every engine service
// it needs is looked up defensively, so a host without them still loads and
// only shows an 'unavailable' hint instead of crashing the engine.

export const name = 'dsh-local-model-switch-all'

const CONFIG_KEY = 'config'
const PENDING_KEY = 'pending'
const MAX_MODELS = 60

function isEn(locale) {
  return String(locale || '').toLowerCase().startsWith('en')
}

function routeOf(sel) {
  return sel && sel.provider && sel.model ? sel.provider + '/' + sel.model : ''
}

function describeSel(sel) {
  if (!sel) return ''
  let text = routeOf(sel)
  if (sel.reasoningEffort) text += ' · ' + sel.reasoningEffort
  return text
}

function toSel(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const provider = typeof raw.provider === 'string' ? raw.provider : (typeof raw.p === 'string' ? raw.p : '')
  const model = typeof raw.model === 'string' ? raw.model : (typeof raw.m === 'string' ? raw.m : '')
  if (provider === '' || model === '') return null
  const effort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort !== '' ? raw.reasoningEffort : undefined
  return effort === undefined ? { provider, model } : { provider, model, reasoningEffort: effort }
}

function selArg(sel) {
  if (!sel) return null
  return sel.reasoningEffort === undefined
    ? { provider: sel.provider, model: sel.model }
    : { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort }
}



export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const readService = (serviceName) => {
      try {
        if (typeof ctx.get === 'function') {
          const viaGet = ctx.get(serviceName)
          if (viaGet !== undefined && viaGet !== null) return viaGet
        }
      } catch { /* ignore */ }
      try {
        const direct = ctx[serviceName]
        if (direct !== undefined && direct !== null) return direct
      } catch { /* ignore */ }
      return undefined
    }

    let storage
    try {
      storage = ctx.dshGo && ctx.dshGo.storage
    } catch { storage = undefined }

    const sGet = async (key) => {
      try {
        if (storage && typeof storage.get === 'function') return await storage.get(key)
      } catch { /* ignore */ }
      return undefined
    }
    const sSet = async (key, value) => {
      try {
        if (storage && typeof storage.set === 'function') await storage.set(key, value)
      } catch { /* ignore */ }
    }

    const state = {
      loaded: false,
      loadedPromise: null,
      committed: null,
      staged: null,
      applyArchived: false,
      applyLive: false,
      page: 'channels',
      openProvider: null,
      effortSel: null,
      reasoning: {},
      models: [],
      providerNames: {},
      modelsNote: '',
      status: '',
    }
    const pending = {}

    const ensureLoaded = () => {
      if (state.loaded) return Promise.resolve()
      if (state.loadedPromise !== null) return state.loadedPromise
      state.loadedPromise = (async () => {
        const cfg = await sGet(CONFIG_KEY)
        if (cfg !== null && typeof cfg === 'object') {
          state.committed = toSel(cfg.selection)
          state.applyArchived = cfg.applyArchived === true
          state.applyLive = cfg.applyLive === true
        }
        state.staged = state.committed
        const saved = await sGet(PENDING_KEY)
        if (saved !== null && typeof saved === 'object') {
          for (const key of Object.keys(saved)) {
            const sel = toSel(saved[key])
            if (sel !== null) pending[key] = sel
          }
        }
        state.loaded = true
      })().catch(() => { state.loaded = true }).then(() => { state.loadedPromise = null })
      return state.loadedPromise
    }

    const persistConfig = () => sSet(CONFIG_KEY, {
      selection: state.committed,
      applyArchived: state.applyArchived,
      applyLive: state.applyLive,
    })
    const persistPending = () => sSet(PENDING_KEY, { ...pending })

    async function loadCatalog() {
      const llm = readService('llm')
      if (llm === undefined || typeof llm.listProviders !== 'function') {
        state.models = []
        state.modelsNote = '模型服务不可用'
        return
      }
      let providers
      try { providers = llm.listProviders() || [] } catch { providers = [] }
      const providerNames = {}
      for (const provider of providers) providerNames[String(provider.id)] = String(provider.name || provider.id)
      state.providerNames = providerNames
      const rows = []
      for (const provider of providers) {
        if (rows.length >= MAX_MODELS) break
        let list = []
        try { list = (await llm.listModels(provider.id)) || [] } catch { list = [] }
        for (const model of list) {
          if (rows.length >= MAX_MODELS) break
          rows.push({
            provider: String(provider.id),
            providerName: String(provider.name || provider.id),
            model: String(model.id),
            modelName: String(model.name || model.id),
          })
        }
      }
      rows.sort((left, right) => (left.providerName + '/' + left.modelName).localeCompare(right.providerName + '/' + right.modelName))
      state.models = rows.slice(0, MAX_MODELS)
      state.modelsNote = rows.length === 0 ? '没有可用模型' : ''
    }

    async function ensureReasoning(provider, model) {
      const key = provider + '/' + model
      const cached = state.reasoning[key]
      if (cached !== undefined) return cached
      const llm = readService('llm')
      let info = null
      if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
        try { info = await llm.resolveModelInfo(provider, model) } catch { info = null }
      }
      const raw = info && info.reasoning
      if (raw && Array.isArray(raw.efforts) && raw.efforts.length > 0) {
        state.reasoning[key] = {
          efforts: raw.efforts.map((e) => ({ id: String(e.id), name: String(e.name || e.id), description: e.description === undefined ? '' : String(e.description) })),
          defaultEffort: raw.defaultEffort === undefined ? undefined : String(raw.defaultEffort),
        }
      } else {
        state.reasoning[key] = { efforts: [], defaultEffort: undefined }
      }
      return state.reasoning[key]
    }

    function cleanModelName(name) {
      let text = String(name || '')
      const dot = text.indexOf(' · ')
      if (dot !== -1) text = text.slice(0, dot)
      text = text.replace(/\s*\(modlens vision\)\s*/gi, ' ')
      text = text.replace(/\s+/g, ' ').trim()
      return text
    }

    function cleanChannelName(name) {
      let text = String(name || '')
      text = text.replace(/\s*\(modlens vision\)\s*/gi, ' ')
      text = text.replace(/\s*·\s*region-limited\s*/gi, ' ')
      text = text.replace(/\s+/g, ' ').trim()
      return text
    }

    function routeRank(row) {
      const id = String(row.provider || '').toLowerCase()
      const name = String(row.providerName || '').toLowerCase()
      if (name.indexOf('modlens') !== -1) return 90
      if (id === 'deepseek-official' || id === 'deepseek-account') return 10
      if (name.indexOf('official') !== -1 || name.indexOf('account') !== -1) return 20
      return 50
    }

    function collectChannels() {
      const byChannel = new Map()
      const order = []
      const addRow = (row) => {
        const name = cleanChannelName(row.providerName || row.provider)
        const key = name.toLowerCase()
        let channel = byChannel.get(key)
        if (channel === undefined) {
          channel = { key, name, routes: [], models: new Map() }
          byChannel.set(key, channel)
          order.push(key)
        }
        channel.routes.push(row)
      }
      for (const row of state.models) addRow(row)
      if (state.staged !== null && !state.models.some((row) => row.provider === state.staged.provider && row.model === state.staged.model)) {
        addRow({ provider: state.staged.provider, providerName: state.providerNames[state.staged.provider] || state.staged.provider, model: state.staged.model, modelName: state.staged.model })
      }
      for (const key of order) {
        const channel = byChannel.get(key)
        channel.routes.sort((left, right) => routeRank(left) - routeRank(right)
          || String(left.providerName).localeCompare(String(right.providerName))
          || String(left.modelName).localeCompare(String(right.modelName)))
        for (const row of channel.routes) {
          const isVision = String(row.providerName || '').toLowerCase().indexOf('modlens') !== -1
          const entry = channel.models.get(row.model)
          if (entry === undefined) {
            channel.models.set(row.model, { primary: row, vision: null })
          } else if (isVision && entry.vision === null && row.provider !== entry.primary.provider) {
            entry.vision = row
          } else if (!isVision && String(entry.primary.providerName || '').toLowerCase().indexOf('modlens') !== -1) {
            entry.vision = entry.primary
            entry.primary = row
          }
        }
      }
      order.sort((left, right) => byChannel.get(left).name.localeCompare(byChannel.get(right).name))
      return { byChannel, order }
    }

    const isChosen = (row) => state.staged !== null && state.staged.provider === row.provider && state.staged.model === row.model

    function buildData(en) {
      const groups = collectChannels()
      const byChannel = groups.byChannel
      const order = groups.order
      let heading = ''
      let modelArea = []
      let toggles = []

      if (state.page === 'effort' && state.effortSel !== null) {
        const sel = state.effortSel
        const info = state.reasoning[sel.provider + '/' + sel.model]
        heading = (en ? 'Thinking level · ' : '思考等级 · ') + sel.modelName
        modelArea = [{ title: en ? '← Back' : '← 返回', action: { id: 'backModels' } }]
        if (info === undefined) {
          modelArea.push({ title: en ? 'Loading…' : '正在读取思考等级…' })
        } else if (info.efforts.length === 0) {
          modelArea.push({ title: en ? 'No thinking levels for this model' : '该模型没有思考等级选项' })
        } else {
          modelArea.push({
            title: en ? 'Default' : '默认',
            subtitle: info.defaultEffort ? String(info.defaultEffort) : '',
            trailing: state.staged !== null && state.staged.reasoningEffort === undefined ? (en ? 'Selected' : '已选') : '',
            action: { id: 'setEffort', args: { e: '' } },
          })
          for (const effort of info.efforts) {
            const chosen = state.staged !== null && state.staged.reasoningEffort === effort.id
            modelArea.push({
              title: effort.name,
              subtitle: effort.description,
              trailing: chosen ? (en ? 'Selected' : '已选') : '',
              action: { id: 'setEffort', args: { e: effort.id } },
            })
          }
        }
      } else if (state.page === 'models' && state.openProvider !== null && byChannel.has(state.openProvider)) {
        const channel = byChannel.get(state.openProvider)
        heading = (en ? 'Models · ' : '模型 · ') + channel.name
        modelArea = [{ title: en ? '← Channels' : '← 返回渠道', action: { id: 'backChannels' } }]
        for (const entry of channel.models.values()) {
          const primary = entry.primary
          const vision = entry.vision
          const primaryVision = String(primary.providerName || '').toLowerCase().indexOf('modlens') !== -1
          modelArea.push({
            title: cleanModelName(primary.modelName || primary.model),
            subtitle: primaryVision ? primary.providerName : '',
            trailing: isChosen(primary) ? (en ? 'Selected' : '已选') : '',
            action: { id: 'choose', args: { p: primary.provider, m: primary.model } },
          })
          if (vision !== null && vision !== primary) {
            modelArea.push({
              title: en ? '↳ vision route' : '↳ vision 线路',
              subtitle: en ? 'see images' : '可看图',
              trailing: isChosen(vision) ? (en ? 'Selected' : '已选') : '',
              action: { id: 'choose', args: { p: vision.provider, m: vision.model } },
            })
          }
        }
      } else {
        state.page = 'channels'
        state.openProvider = null
        heading = state.modelsNote !== '' ? state.modelsNote : (en ? 'Choose a channel' : '选择渠道')
        modelArea = order.map((channelKey) => {
          const channel = byChannel.get(channelKey)
          const entries = [...channel.models.values()]
          const chosen = entries.some((entry) => isChosen(entry.primary) || (entry.vision !== null && isChosen(entry.vision)))
          const only = entries.length === 1 ? entries[0] : null
          const direct = only !== null && only.vision === null ? only.primary : null
          return {
            title: channel.name,
            subtitle: entries.length + (en ? ' models' : ' 个模型'),
            trailing: chosen ? (en ? 'Selected' : '已选') : '',
            action: direct !== null
              ? { id: 'choose', args: { p: direct.provider, m: direct.model } }
              : { id: 'openChannel', args: { c: channelKey } },
          }
        })
        toggles = [
          {
            title: en ? 'Switch older chats when opened' : '旧对话打开时也切换',
            subtitle: en ? 'Any older chat switches to this model when opened' : '打开之前的任何对话时都改成这个模型',
            trailing: state.applyArchived ? (en ? 'On' : '开') : (en ? 'Off' : '关'),
            action: { id: 'toggleArchived' },
          },
          {
            title: en ? 'Switch all chats' : '所有对话都切换',
            subtitle: en ? 'Every chat (running or not) switches to this model; idle chats switch when opened' : '所有对话（无论是否在运行）都切换到这个模型；未打开的对话在打开时切换',
            trailing: state.applyLive ? (en ? 'On' : '开') : (en ? 'Off' : '关'),
            action: { id: 'toggleOngoing' },
          },
        ]
      }

      let status
      if (state.status !== '') status = state.status
      else if (state.committed !== null) {
        const offline = state.models.length > 0 && !state.models.some((row) => row.provider === state.committed.provider && row.model === state.committed.model)
        status = (en ? 'Default model: ' : '当前默认：') + describeSel(state.committed) + (offline ? (en ? ' (unavailable)' : '（已下线）') : '')
      }
      else status = en ? 'No model chosen yet' : '尚未选择模型'
      if (state.status === '' && state.staged !== null && (state.committed === null || describeSel(state.staged) !== describeSel(state.committed))) {
        status += (en ? ' · will apply: ' : ' · 待应用：') + describeSel(state.staged)
      }
      return { status, heading, modelArea, toggles }
    }
    async function doApply(en) {
      const sel = state.staged
      if (sel === null) return en ? 'Pick a model first' : '请先选择一个模型'
      const chosen = selArg(sel)
      const llm = readService('llm')
      if (llm !== undefined && typeof llm.resolveCallConfig === 'function') {
        try {
          await llm.resolveCallConfig(chosen)
        } catch (error) {
          return (en ? 'Model unavailable: ' : '该模型当前不可用：') + String(error && error.message ? error.message : error)
        }
      }
      const parts = []
      const defaults = readService('agentDefaultModel')
      const agents = readService('agents')
      const controller = readService('sessionController')
      const selectLive = (sessionId) => {
        try {
          const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
          if (agent && agent.model && typeof agent.model.select === 'function') {
            agent.model.select(chosen)
            return true
          }
        } catch { /* ignore */ }
        return false
      }
      const nextPending = {}
      const queued = new Set()
      const queuePending = (sessionId) => {
        if (typeof sessionId !== 'string' || sessionId === '' || queued.has(sessionId)) return false
        queued.add(sessionId)
        nextPending[sessionId] = { ...chosen }
        return true
      }
      if (state.applyLive) {
        // 所有对话（运行中或未运行）：能立即切换的就地切换，其余登记待切换，打开时生效。
        const ids = []
        const seen = new Set()
        const addId = (id) => {
          if (typeof id !== 'string' || id === '' || seen.has(id)) return
          seen.add(id)
          ids.push(id)
        }
        if (controller !== undefined && typeof controller.list === 'function') {
          try {
            const listed = await controller.list()
            const items = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.items) ? listed.items : [])
            for (const item of items) {
              if (!item || typeof item.sessionId !== 'string') continue
              if (item.origin === 'subagent') continue
              addId(item.sessionId)
            }
          } catch { /* fall through to agents.list() */ }
        }
        if (agents !== undefined && typeof agents.list === 'function') {
          try {
            for (const agent of agents.list() || []) {
              if (agent && agent.id !== undefined && agent.id !== null) addId(String(agent.id))
            }
          } catch { /* ignore */ }
        }
        let liveCount = 0
        let coldCount = 0
        for (const id of ids) {
          if (selectLive(id)) liveCount += 1
          else if (queuePending(id)) coldCount += 1
        }
        parts.push((en ? 'switched ' : '已切换 ') + liveCount + (en ? ' chats now, ' : ' 个对话，') + coldCount + (en ? ' queued to switch when opened' : ' 个将在打开时切换'))
      }
      if (state.applyArchived) {
        const workspace = readService('workspaceRegistry')
        let ids = []
        try { if (workspace && Array.isArray(workspace.archivedSessionIds)) ids = workspace.archivedSessionIds.slice() } catch { ids = [] }
        let liveCount = 0
        let marked = 0
        for (const rawId of ids) {
          const sessionId = String(rawId)
          if (selectLive(sessionId)) { liveCount += 1; continue }
          if (queuePending(sessionId)) marked += 1
        }
        parts.push((en ? 'old chats ' : '旧对话 ') + (marked + liveCount) + (en ? '' : ' 个将在打开时切换'))
      }
      for (const key of Object.keys(pending)) delete pending[key]
      for (const key of Object.keys(nextPending)) pending[key] = nextPending[key]
      try { await persistPending() } catch { /* ignore */ }
      state.committed = { ...sel }
      try { await persistConfig() } catch { /* ignore */ }
      // Save the app default last: the config edit reconciles loader entries, so our own writes already landed.
      let saveNote
      if (defaults !== undefined && typeof defaults.saveSelection === 'function') {
        try {
          const receipt = await defaults.saveSelection(chosen)
          const saveStatus = receipt && receipt.status
          if (saveStatus === 'saved') saveNote = en ? 'default saved' : '已设为默认模型'
          else if (saveStatus === 'skipped') saveNote = (en ? 'default kept (' : '默认模型未改（') + String(receipt && receipt.code ? receipt.code : 'skipped') + (en ? ')' : '）')
          else saveNote = en ? 'default saved' : '已设为默认模型'
        } catch (error) {
          saveNote = (en ? 'default save failed: ' : '默认模型保存失败：') + String(error && error.message ? error.message : error)
        }
      } else {
        saveNote = en ? 'no default-model service' : '无默认模型服务'
      }
      state.status = (en ? 'Done: ' : '完成：') + [saveNote, ...parts].join(en ? ' · ' : '，')
      return null
    }

    const panelEmitters = new Set()
    const pushAll = () => {
      for (const fn of panelEmitters) { try { fn() } catch { /* ignore */ } }
    }

    function readChoice(event) {
      const source = event && event.value !== undefined ? event.value : (event && event.args !== undefined ? event.args : event)
      return source && typeof source === 'object' ? { p: source.p, m: source.m, n: source.n, e: source.e } : {}
    }

    const panelDef = {
      view: (scope, caps) => {
        const en = isEn(caps && caps.locale)
        return {
          type: 'stack',
          title: en ? 'Unified model' : '统一模型',
          children: [
            { type: 'text', text: { $: 'data.status' }, tone: 'muted' },
            { type: 'text', text: { $: 'data.heading' } },
            { type: 'list', items: { $: 'data.modelArea' } },
            { type: 'list', items: { $: 'data.toggles' } },
            { type: 'actions', items: [
              { label: en ? 'Apply' : '应用', action: 'apply', icon: 'check', style: 'primary' },
              { label: en ? 'Refresh' : '刷新', action: 'refresh', icon: 'refresh', style: 'plain' },
              { label: en ? 'Clear' : '清除', action: 'clear', icon: 'remove', style: 'plain' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const en = isEn(caps && caps.locale)
        let stopped = false
        const push = () => {
          if (stopped) return
          try { emit(buildData(en)) } catch { /* ignore */ }
        }
        panelEmitters.add(push)
        push()
        ensureLoaded()
          .then(() => { push(); return loadCatalog() })
          .then(() => {
            if (state.staged !== null && state.models.length > 0 && !state.models.some((row) => row.provider === state.staged.provider && row.model === state.staged.model)) {
              state.staged = null
            }
            push()
          })
          .catch(() => push())
        return () => { stopped = true; panelEmitters.delete(push) }
      },
      actions: {
        choose: (scope, event) => {
          const en = isEn(event && event.locale)
          const choice = readChoice(event)
          if (typeof choice.p !== 'string' || typeof choice.m !== 'string' || choice.p === '' || choice.m === '') {
            return { toast: en ? 'That model is not selectable' : '这个模型不可选' }
          }
          state.staged = { provider: choice.p, model: choice.m }
          state.status = ''
          const row = state.models.find((r) => r.provider === choice.p && r.model === choice.m)
          const modelName = row ? cleanModelName(row.modelName) : choice.m
          state.effortSel = { provider: choice.p, model: choice.m, modelName }
          state.page = 'effort'
          pushAll()
          const p = choice.p
          const m = choice.m
          ensureReasoning(p, m).then((info) => {
            try {
              const picked = state.effortSel
              if (picked === null || picked.provider !== p || picked.model !== m) return
              if (!info || info.efforts.length === 0) {
                state.effortSel = null
                state.page = state.openProvider !== null ? 'models' : 'channels'
              }
              pushAll()
            } catch { /* ignore */ }
          }, () => {
            try {
              const picked = state.effortSel
              if (picked !== null && picked.provider === p && picked.model === m) {
                state.effortSel = null
                state.page = state.openProvider !== null ? 'models' : 'channels'
                pushAll()
              }
            } catch { /* ignore */ }
          })
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        setEffort: (scope, event) => {
          const en = isEn(event && event.locale)
          const choice = readChoice(event)
          const effort = typeof choice.e === 'string' ? choice.e : ''
          if (state.staged !== null) {
            if (effort === '') delete state.staged.reasoningEffort
            else state.staged.reasoningEffort = effort
          }
          state.page = 'models'
          state.effortSel = null
          state.status = ''
          pushAll()
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        backModels: (scope, event) => {
          const en = isEn(event && event.locale)
          state.page = state.openProvider !== null ? 'models' : 'channels'
          state.effortSel = null
          pushAll()
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        openChannel: (scope, event) => {
          const en = isEn(event && event.locale)
          const source = event && event.value !== undefined ? event.value : (event && event.args !== undefined ? event.args : event)
          const key = source && typeof source === 'object'
            ? (typeof source.c === 'string' ? source.c : (typeof source.k === 'string' ? source.k : (typeof source.p === 'string' ? source.p : '')))
            : ''
          if (key !== '') {
            state.openProvider = key
            state.page = 'models'
            state.status = ''
          }
          pushAll()
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        backChannels: (scope, event) => {
          const en = isEn(event && event.locale)
          state.openProvider = null
          state.page = 'channels'
          state.status = ''
          pushAll()
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        toggleArchived: (scope, event) => {
          const en = isEn(event && event.locale)
          state.applyArchived = !state.applyArchived
          state.status = ''
          persistConfig().catch(() => {})
          pushAll()
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        toggleOngoing: (scope, event) => {
          const en = isEn(event && event.locale)
          state.applyLive = !state.applyLive
          state.status = ''
          persistConfig().catch(() => {})
          pushAll()
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        refresh: (scope, event) => {
          const en = isEn(event && event.locale)
          return {
            pending: { label: en ? 'Refreshing' : '正在刷新', timeoutMs: 60000 },
            result: async () => {
              try { await ensureLoaded(); await loadCatalog() } catch { /* ignore */ }
              pushAll()
              return { type: 'patch', id: 'unified', data: buildData(en) }
            },
          }
        },
        clear: (scope, event) => {
          const en = isEn(event && event.locale)
          state.committed = null
          state.staged = null
          state.effortSel = null
          state.page = 'channels'
          for (const key of Object.keys(pending)) delete pending[key]
          persistConfig().catch(() => {})
          persistPending().catch(() => {})
          state.status = en ? 'Cleared. Switched chats keep their model.' : '已清除。已经切换过的对话保持当前模型。'
          pushAll()
          return { type: 'patch', id: 'unified', data: buildData(en) }
        },
        apply: (scope, event) => {
          const en = isEn(event && event.locale)
          return {
            pending: { label: en ? 'Applying' : '正在应用', timeoutMs: 60000 },
            result: async () => {
              let toast
              try {
                await ensureLoaded()
                if (state.staged === null) state.staged = state.committed
                if (state.staged === null) {
                  toast = en ? 'Pick a model first' : '请先选择一个模型'
                } else {
                  const failure = await doApply(en)
                  toast = failure !== null && failure !== undefined ? String(failure) : (state.status || (en ? 'Applied' : '已应用'))
                }
              } catch (error) {
                toast = en ? 'Apply failed' : '应用失败'
              }
              pushAll()
              return [
                { type: 'patch', id: 'unified', data: buildData(en) },
                { toast: String(toast).slice(0, 40) },
              ]
            },
          }
        },
      },
    }
    ctx.dshGo.panel('unified', panelDef)


    try {
      if (typeof ctx.on === 'function') {
        ctx.on('agent/created', (payload) => {
          try {
            const agent = payload && payload.agent
            const source = payload && payload.source
            if (!agent || !agent.model || typeof agent.model.select !== 'function') return
            const sessionId = String(agent.id)
            const queued = pending[sessionId]
            if (queued) {
              try { agent.model.select(selArg(queued)) } catch { /* ignore */ }
              delete pending[sessionId]
              persistPending().catch(() => {})
              return
            }
            // Unify older conversations as they are opened, unless the app has a newer default.
            if (!state.applyArchived || state.committed === null) return
            if (source !== undefined && source !== 'resume' && source !== 'startup') return
            const defaults = readService('agentDefaultModel')
            if (defaults !== undefined && typeof defaults.currentSelection === 'function') {
              try {
                const current = toSel(defaults.currentSelection())
                if (current !== null && describeSel(current) !== describeSel(state.committed)) {
                  const wasCommitted = state.committed
                  state.committed = current
                  if (state.staged === null || describeSel(state.staged) === describeSel(wasCommitted)) state.staged = { ...current }
                  persistConfig().catch(() => {})
                  return
                }
              } catch { /* ignore */ }
            }
            try { agent.model.select(selArg(state.committed)) } catch { /* ignore */ }
          } catch { /* never let a lifecycle hook break the engine */ }
        }, { global: true })
      }
    } catch { /* host without this event surface still works */ }
  })
}
