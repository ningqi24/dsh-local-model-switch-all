import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { apply, name } from '../lib/index.js'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

// 1. Manifest names the package consistently and declares the dshGo native UI.
assert.equal(name, 'dsh-local-model-switch-all')
assert.equal(manifest.name, 'dsh-local-model-switch-all')
assert.equal(manifest.dshGo.v, 1)
assert.equal(manifest.dshGo.contributes['composer.actions'][0].id, 'open-unified')
assert.equal(manifest.dshGo.contributes.panels[0].id, 'unified')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')

function makeCtx(extra = {}) {
  const panels = new Map()
  const services = new Map([['dshGo', {
    panel(id, def) { panels.set(id, def); return () => {} },
    storage: {
      async get() { return undefined },
      async set() {},
    },
  }], ...Object.entries(extra)])
  const ctx = {
    get: n => services.get(n),
    inject(deps, fn) { if (deps.every(d => services.has(d))) fn({ get: n => services.get(n), dshGo: services.get('dshGo'), on() {} }) },
    effect() {},
    on() {},
  }
  return { ctx, panels }
}

// 2. apply registers one panel with view, data and the expected actions when dshGo exists.
{
  const { ctx, panels } = makeCtx()
  apply(ctx)
  assert.equal(panels.size, 1)
  const def = panels.get('unified')
  assert.equal(typeof def.view, 'function')
  assert.equal(typeof def.data, 'function')
  for (const a of ['choose', 'setEffort', 'openChannel', 'backChannels', 'toggleArchived', 'toggleOngoing', 'refresh', 'clear', 'apply']) {
    assert.equal(typeof def.actions[a], 'function', 'missing action ' + a)
  }
  const view = def.view({}, { locale: 'zh-CN' })
  assert.equal(view.type, 'stack')
  assert.ok(Array.isArray(view.children))
  const enView = def.view({}, { locale: 'en-US' })
  assert.equal(enView.title, 'Unified model')
}

// 3. Standalone: with only dshGo and no llm / agentDefaultModel / agents / workspaceRegistry
// services, the panel still builds and the toggles work without throwing.
{
  const { ctx, panels } = makeCtx()
  apply(ctx)
  const def = panels.get('unified')
  const data = def.view({}, { locale: 'zh-CN' })
  assert.equal(data.type, 'stack')

  const toggled = def.actions.toggleArchived({}, { locale: 'zh-CN' })
  assert.equal(toggled.type, 'patch')
  assert.equal(toggled.id, 'unified')
  assert.ok(toggled.data.toggles.some(t => t.trailing === '开'))

  const cleared = def.actions.clear({}, { locale: 'zh-CN' })
  assert.equal(cleared.type, 'patch')
}

// 4. Apply with a staged selection and no services must not crash: it returns a toast.
{
  const { ctx, panels } = makeCtx()
  apply(ctx)
  const def = panels.get('unified')
  const chosen = def.actions.choose({}, { locale: 'zh-CN', args: { p: 'p1', m: 'm1' } })
  assert.equal(chosen.type, 'patch')
  const applied = def.actions.apply({}, { locale: 'zh-CN' })
  assert.equal(typeof applied.result, 'function')
  const effects = await applied.result()
  assert.ok(Array.isArray(effects))
  assert.ok(effects.some(e => e.toast !== undefined))
}

// 5. Without a dshGo service the plugin simply does nothing (never throws).
{
  const ctx = { get: () => undefined, inject() {}, effect() {}, on() {} }
  apply(ctx)
}

// 6. "Switch all chats": idle chats (not running) get queued as pending when applied.
{
  const selections = []
  const agentsMap = new Map()
  const makeAgent = (id) => ({ id, model: { select: (s) => selections.push([id, s.provider + '/' + s.model]) } })
  const running = makeAgent('session-running')
  const idle = makeAgent('session-idle')
  agentsMap.set('session-running', running)
  agentsMap.set('session-idle', idle)
  const { ctx, panels } = makeCtx({
    llm: {
      async resolveCallConfig() {},
      listProviders: () => [{ id: 'p1', name: 'Provider One' }],
      async listModels() { return [{ id: 'm1', name: 'Model One' }] },
      async resolveModelInfo() { return { reasoning: { efforts: [] } } },
    },
    agentDefaultModel: { async saveSelection() { return { status: 'saved' } } },
    sessionController: {
      async list() {
        return { items: [
          { sessionId: 'session-running', running: true },
          { sessionId: 'session-idle', running: false },
        ] }
      },
    },
    agents: {
      get: id => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
  })
  apply(ctx)
  const def = panels.get('unified')
  // Real panel flow: view/data mount first (loads catalog), then user picks.
  const stop = def.data({}, () => {}, { locale: 'zh-CN' })
  await new Promise(r => setTimeout(r, 30))
  def.actions.toggleOngoing({}, { locale: 'zh-CN' })
  def.actions.choose({}, { locale: 'zh-CN', args: { p: 'p1', m: 'm1' } })
  await new Promise(r => setTimeout(r, 30))
  const applied = def.actions.apply({}, { locale: 'zh-CN' })
  const effects = await applied.result()
  assert.ok(selections.some(([id, route]) => id === 'session-running' && route === 'p1/m1'))
  assert.ok(effects.some(e => e.toast !== undefined))
  stop()
}

console.log('dsh-local-model-switch-all: all tests passed')
