import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Exercise the registered chip with SDK/React stubs, not provider credentials or
// the Python backend. These are rendering tests, not polling/lifecycle tests.
async function chipHarness(initialQuery, saved = {}, profilesQuery = { data: undefined }) {
  let query = initialQuery
  let queryOptions = null
  const contributions = []
  const navigations = []
  const storageSets = []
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
    useQuery: options => {
      if (options.queryKey?.[1] === 'profiles') return profilesQuery
      queryOptions = options
      return query
    },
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
    react: { useState: initial => [initial, () => {}], useEffect: fn => { fn() } }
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
    storage: {
      get: (key, fallback) => saved[key] ?? fallback,
      set: (key, value) => { storageSets.push([key, value]); saved[key] = value }
    }
  })
  const chip = contributions.find(c => c.area === 'statusBar.right')
  assert.ok(chip, 'Plugin must register a status-bar chip')
  const page = contributions.find(c => c.area === 'routes')
  assert.ok(page, 'Plugin must register the page')
  return {
    render: () => chip.render(), renderPage: () => page.render(), queryOptions: () => queryOptions,
    setQuery: next => { query = next }, navigations, storageSets
  }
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

// ------------------------------------------------------------ tone + page

test('chip dot colour follows the displayed remaining percentage (0 red, 1-30 orange, >30 green)', async () => {
  const cases = [[0, 'red'], [0.4, 'red'], [1, 'orange'], [30, 'orange'], [30.6, 'green'], [31, 'green'], [100, 'green']]
  for (const [remaining, tone] of cases) {
    const harness = await chipHarness({ data: payload(provider('anthropic', remaining)) })
    assert.equal(dotColor(harness.render()), `var(--ui-${tone})`, `${remaining}% -> ${tone}`)
  }
  const stale = await chipHarness({ data: payload(provider('anthropic', 0)), error: new Error('offline') })
  assert.equal(dotColor(stale.render()), 'var(--ui-text-quaternary)')
})

const walk = (node, visit) => {
  if (Array.isArray(node)) return node.forEach(child => walk(child, visit))
  if (!node || typeof node !== 'object') return
  visit(node)
  walk(node.props?.children, visit)
}
const findAll = (tree, predicate) => { const found = []; walk(tree, n => predicate(n) && found.push(n)); return found }
const textOf = tree => { const parts = []; walk(tree, n => { const c = n.props?.children; if (typeof c === 'string') parts.push(c) }); return parts.join(' | ') }

const pageData = () => ({
  timezone: 'UTC', generated_at: '2030-01-15T08:48:00Z', profile: 'default', profiles: [{ name: 'default' }],
  providers: [
    { id: 'anthropic', label: 'Claude Code', quota: { available: true, plan: 'subscription', details: ['Extra usage: off'], windows: [
      { label: 'Current session', remaining_percent: 79, reset_at: '2030-01-15T12:50:00Z' },
      { label: 'Current week', remaining_percent: 0 }
    ] } },
    { id: 'deepseek', label: 'DeepSeek', quota: { available: true, windows: [], details: ['USD 5 balance'] } },
    { id: 'xai', label: 'xAI', quota: { available: false, windows: [], unavailable_reason: 'No public quota API.' } }
  ]
})

test('page: tracked provider is a card with a hero percent; providers without windows go to "No live quota"', async () => {
  const harness = await chipHarness({ data: pageData() })
  const tree = harness.renderPage()
  const text = textOf(tree)
  assert.match(text, /default · 1 tracked · updated 08:48/)
  assert.doesNotMatch(text, /probed|fetched|Status Bar/)
  const hero = findAll(tree, n => n.props?.style?.fontSize === 30)
  assert.equal(hero.length, 1)
  assert.equal(hero[0].props.children, '79%')
  assert.equal(hero[0].props.style.color, 'var(--ui-green)')
  assert.match(text, /left · Current session/)
  const bars = findAll(tree, n => n.props?.style?.width)
  assert.deepEqual(bars.map(n => [n.props.style.width, n.props.style.background]),
    [['79%', 'var(--ui-green)'], ['0%', 'var(--ui-red)']])
  const resets = findAll(tree, n => n.type === 'span' && n.props.title)
  assert.equal(resets.length, 1)
  assert.match(resets[0].props.title, /12:50\s?PM.*UTC/i)
  assert.match(resets[0].props.children, /^Resets in /)
  assert.ok(findAll(tree, n => n.type === 'details').length === 1)
  const heading = text.indexOf('No live quota')
  assert.ok(heading > text.indexOf('Claude Code'))
  assert.ok(text.indexOf('DeepSeek') > heading && text.indexOf('xAI') > heading)
  assert.match(text, /USD 5 balance/)
  assert.match(text, /No public quota API\./)
})

test('page: pin button pins the provider for the chip and a second click returns to Auto', async () => {
  const harness = await chipHarness({ data: pageData() })
  const pinButton = () => findAll(harness.renderPage(), n => n.props?.title === 'Show in the status bar' || n.props?.title?.startsWith('Shown in the status bar'))
  assert.equal(pinButton().length, 1)
  pinButton()[0].props.onClick()
  assert.deepEqual(harness.storageSets.at(-1), ['chip-provider-v1', 'anthropic'])
  assert.match(pinButton()[0].props.title, /click for Auto/)
  assert.equal(pinButton()[0].props.style.color, 'var(--ui-accent)')
  assert.equal(findAll(pinButton()[0], n => n.props?.name === 'pin' || n.props?.name === 'pinned').length, 0)
  pinButton()[0].props.onClick()
  assert.deepEqual(harness.storageSets.at(-1), ['chip-provider-v1', ''])
  assert.equal(pinButton()[0].props.title, 'Show in the status bar')
})

// ------------------------------------------------------------ profiles

const profileRows = () => [
  { name: 'default', is_default: true, is_server: true, plugin_enabled: true },
  { name: 'work', is_server: false, plugin_enabled: true },
  { name: 'coach', is_server: false, plugin_enabled: false },
  { name: 'sparky', is_server: false, plugin_enabled: false }
]
const pickerOf = tree => findAll(tree, n => n.type === 'Select')

test('page: picker lists only profiles where the plugin is enabled', async () => {
  const harness = await chipHarness({ data: pageData() }, {}, { data: { profiles: profileRows() } })
  const picker = pickerOf(harness.renderPage())
  assert.equal(picker.length, 1)
  const items = findAll(picker[0], n => n.type === 'SelectItem')
  assert.deepEqual(items.map(n => n.props.value), ['default', 'work'])
})

test('page: picker is hidden when only one profile is enabled', async () => {
  const rows = profileRows().filter(row => row.name !== 'work')
  const harness = await chipHarness({ data: pageData() }, {}, { data: { profiles: rows } })
  assert.equal(pickerOf(harness.renderPage()).length, 0)
})

test('a stored disabled profile falls back to the server profile and clears the stored value', async () => {
  const saved = { 'selected-profile-v1': 'coach' }
  const harness = await chipHarness({ data: pageData() }, saved, { data: { profiles: profileRows() } })
  harness.renderPage()
  assert.deepEqual(harness.storageSets.at(-1), ['selected-profile-v1', ''])
  assert.equal(harness.queryOptions().queryKey[2], 'server')
})

test('a stored enabled profile is kept', async () => {
  const saved = { 'selected-profile-v1': 'work' }
  const harness = await chipHarness({ data: pageData() }, saved, { data: { profiles: profileRows() } })
  harness.renderPage()
  assert.equal(harness.storageSets.length, 0)
  assert.equal(harness.queryOptions().queryKey[2], 'work')
})

test('a profile row without plugin_enabled (older backend) stays listed and the stored profile is kept', async () => {
  const rows = [{ name: 'default', is_default: true, is_server: true }, { name: 'work', is_server: false }]
  const saved = { 'selected-profile-v1': 'work' }
  const harness = await chipHarness({ data: pageData() }, saved, { data: { profiles: rows } })
  const picker = pickerOf(harness.renderPage())
  assert.equal(picker.length, 1)
  assert.deepEqual(findAll(picker[0], n => n.type === 'SelectItem').map(n => n.props.value), ['default', 'work'])
  assert.equal(harness.storageSets.length, 0)
  assert.equal(harness.queryOptions().queryKey[2], 'work')
})

test('error state for a non-server profile offers Back to the server profile', async () => {
  const saved = { 'selected-profile-v1': 'work' }
  const harness = await chipHarness({ data: undefined, error: new Error('404') }, saved, { data: { profiles: profileRows() } })
  const tree = harness.renderPage()
  const description = findAll(tree, n => n.type === 'ErrorState')[0].props.description
  assert.match(description, /hermes --profile work plugins enable quota-watch/)
  assert.doesNotMatch(description, /404/)
  assert.equal(pickerOf(tree).length, 1, 'picker stays populated in the error state')
  const back = findAll(tree, n => n.type === 'Button' && n.props.children === 'Back to default')
  assert.equal(back.length, 1)
  back[0].props.onClick()
  assert.deepEqual(harness.storageSets.at(-1), ['selected-profile-v1', ''])
})

test('error state for the server profile has no Back button', async () => {
  const harness = await chipHarness({ data: undefined, error: new Error('x') }, {}, { data: { profiles: profileRows() } })
  const tree = harness.renderPage()
  assert.equal(findAll(tree, n => typeof n.props?.children === 'string' && n.props.children.startsWith('Back to')).length, 0)
})
