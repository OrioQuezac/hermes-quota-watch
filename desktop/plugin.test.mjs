import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Exercise the registered chip with SDK/React stubs, not provider credentials or
// the Python backend. These are rendering tests, not polling/lifecycle tests.
async function chipHarness(initialQuery, saved = {}) {
  let query = initialQuery
  let queryOptions = null
  const contributions = []
  const navigations = []
  const context = vm.createContext({ Date, Math, Number, String, encodeURIComponent })
  const source = readFileSync(new URL('./plugin.js', import.meta.url), 'utf8')
  const module = new vm.SourceTextModule(source, { context })
  const atom = initial => {
    let value = initial
    return { get: () => value, set: next => { value = next } }
  }
  const sdk = {
    atom,
    cn: (...values) => values.filter(Boolean).join(' '),
    haptic() {},
    host: { state: { profile: atom('default') }, navigate: route => navigations.push(route) },
    useQuery: options => { queryOptions = options; return query },
    useValue: value => value.get(),
    ROUTES_AREA: 'routes',
    SIDEBAR_NAV_AREA: 'sidebar.nav',
    STATUSBAR_AREAS: { right: 'statusBar.right' }
  }
  for (const name of ['Badge', 'Button', 'Codicon', 'EmptyState', 'ErrorState', 'ScrollArea', 'Select',
    'SelectContent', 'SelectItem', 'SelectTrigger', 'SelectValue', 'Separator', 'Skeleton']) {
    sdk[name] = name
  }
  const jsx = (type, props) => typeof type === 'function' ? type(props) : { type, props }
  const imports = {
    '@hermes/plugin-sdk': sdk,
    'react/jsx-runtime': { jsx, jsxs: jsx },
    react: { useState: initial => [initial, () => {}] }
  }
  await module.link(specifier => {
    assert.ok(Object.hasOwn(imports, specifier), `Unexpected import: ${specifier}`)
    const values = imports[specifier]
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value)
    }, { context })
  })
  await module.evaluate()
  module.namespace.default.register({
    register: contribution => contributions.push(contribution),
    rest: async () => { throw new Error('The rendering harness must not call a backend') },
    storage: { get: (key, fallback) => saved[key] ?? fallback }
  })
  const chip = contributions.find(c => c.area === 'statusBar.right')
  assert.ok(chip, 'Plugin must register a status-bar chip')
  return { render: () => chip.render(), queryOptions: () => queryOptions, setQuery: next => { query = next }, navigations }
}

const provider = (id, remaining) => ({
  id, label: id === 'anthropic' ? 'Claude' : 'Codex',
  quota: { available: true, windows: [{ label: 'Weekly', remaining_percent: remaining }] }
})
const payload = (...providers) => ({ providers })
const labelOf = tree => tree.props.children.props.children[1].props.children
const dotColor = tree => tree.props.children.props.children[0].props.style.background

test('successful chip retains numeric allowance, including a reached limit', async () => {
  const harness = await chipHarness({ data: payload(provider('anthropic', 25)) })
  assert.equal(labelOf(harness.render()), '25% · Claude')
  harness.setQuery({ data: payload(provider('anthropic', 0)) })
  assert.equal(labelOf(harness.render()), '0% · Claude')
})

test('initial loading keeps its existing label', async () => {
  const harness = await chipHarness({ data: undefined, error: null })
  assert.equal(labelOf(harness.render()), 'Quota Watch…')
})

test('failed initial read reports unavailable rather than loading indefinitely', async () => {
  const harness = await chipHarness({ data: undefined, error: new Error('offline') })
  const tree = harness.render()
  assert.equal(labelOf(tree), 'Quota Watch unavailable')
  assert.match(tree.props.title, /refresh failed/i)
  assert.match(tree.props['aria-label'], /unavailable/i)
})

test('failed refresh labels retained percentages stale in text, tooltip and accessibility label', async () => {
  const harness = await chipHarness({ data: payload(provider('anthropic', 25)), error: new Error('offline') })
  const tree = harness.render()
  assert.equal(labelOf(tree), '25% · Claude (stale)')
  assert.match(tree.props.title, /stale.*refresh failed/i)
  assert.match(tree.props['aria-label'], /stale.*refresh failed/i)
  assert.equal(dotColor(tree), 'var(--ui-text-quaternary)')
})

test('failed refresh with retained empty data has no fabricated percentage', async () => {
  const harness = await chipHarness({ data: payload(), error: new Error('offline') })
  const tree = harness.render()
  assert.equal(labelOf(tree), 'Quota Watch unavailable')
  assert.doesNotMatch(labelOf(tree), /\d+%/)
  assert.match(tree.props.title, /refresh failed/i)
})

test('a later successful read removes stale state without re-registering', async () => {
  const data = payload(provider('anthropic', 25))
  const harness = await chipHarness({ data })
  assert.equal(labelOf(harness.render()), '25% · Claude')
  harness.setQuery({ data, error: new Error('offline') })
  assert.match(labelOf(harness.render()), /stale/)
  harness.setQuery({ data: payload(provider('anthropic', 60)), error: null })
  const recovered = harness.render()
  assert.equal(labelOf(recovered), '60% · Claude')
  assert.doesNotMatch(recovered.props.title, /stale|refresh failed/i)
  assert.doesNotMatch(recovered.props['aria-label'], /stale|refresh failed/i)
})

test('stale display preserves pin, hidden providers and navigation', async () => {
  const data = payload(provider('anthropic', 5), provider('openai-codex', 80))
  const harness = await chipHarness({ data, error: new Error('offline') }, {
    'chip-provider-v1': 'openai-codex',
    'hidden-providers-v1': ['anthropic']
  })
  const tree = harness.render()
  assert.equal(labelOf(tree), '80% · Codex (stale)')
  assert.match(tree.props.title, /pinned/i)
  tree.props.onClick()
  assert.deepEqual(harness.navigations, ['/quota-watch'])
})

test('a pinned provider shows its first window, not its worst', async () => {
  const claude = {
    id: 'anthropic', label: 'Claude',
    quota: { available: true, windows: [
      { label: 'Current session', remaining_percent: 80 },
      { label: 'Current week', remaining_percent: 40 }
    ] }
  }
  const harness = await chipHarness({ data: payload(claude) }, { 'chip-provider-v1': 'anthropic' })
  assert.equal(labelOf(harness.render()), '80% · Claude')
  assert.match(harness.render().props.title, /Current session window/)
})

test('a pinned provider without a window falls back to auto and is not called pinned', async () => {
  const deepseek = { id: 'deepseek', label: 'DeepSeek', quota: { available: true, windows: [] } }
  const harness = await chipHarness({ data: payload(deepseek, provider('anthropic', 60)) }, { 'chip-provider-v1': 'deepseek' })
  const tree = harness.render()
  assert.equal(labelOf(tree), '60% · Claude')
  assert.doesNotMatch(tree.props.title, /pinned/)
  assert.doesNotMatch(tree.props['aria-label'], /pinned/)
})

test('placeholder data survives a refetch of the same profile but not a profile switch', async () => {
  const harness = await chipHarness({ data: payload(provider('anthropic', 25)) })
  harness.render()
  const options = harness.queryOptions()
  const previous = payload(provider('anthropic', 25))
  const sameProfile = { queryKey: options.queryKey }
  assert.equal(options.placeholderData(previous, sameProfile), previous)
  const otherProfile = { queryKey: ['quota-watch', 'usage', 'work'] }
  assert.equal(options.placeholderData(previous, otherProfile), undefined)
  assert.equal(options.placeholderData(undefined, undefined), undefined)
})

test('reset time renders in the payload timezone; empty or invalid zone falls back without throwing', async () => {
  const win = { label: 'Weekly', remaining_percent: 50, reset_at: '2030-01-15T12:00:00Z' }
  const data = timezone => ({ timezone, providers: [{ id: 'anthropic', label: 'Claude', quota: { available: true, windows: [win] } }] })
  const tokyo = await chipHarness({ data: data('Asia/Tokyo') })
  assert.match(tokyo.render().props.title, /09:00\s?pm.*(JST|GMT\+9|UTC\+9)/i)
  assert.doesNotMatch(tokyo.render().props.title, /IST/)
  for (const tz of ['', 'Not/AZone']) {
    const harness = await chipHarness({ data: data(tz) })
    assert.match(harness.render().props.title, /resets in .* · /)
  }
})
