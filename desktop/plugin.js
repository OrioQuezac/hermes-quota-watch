/**
 * Quota Watch — live subscription quota for every AI provider Hermes can
 * route to, per profile, in the Hermes desktop.
 *
 * Scope (deliberately narrow): subscription quota windows only — provider,
 * plan, window, % remaining, reset countdown. No token counting, no cost
 * estimates, no time-window filters.
 *
 * Backend: ~/.hermes/plugins/quota-watch/dashboard/plugin_api.py
 * Read-only. No secrets ever reach the UI.
 */
import {
  Button,
  Codicon,
  EmptyState,
  ErrorState,
  ROUTES_AREA,
  STATUSBAR_AREAS,
  SIDEBAR_NAV_AREA,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  atom,
  cn,
  haptic,
  host,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState } from 'react'

const ID = 'quota-watch'
const ROUTE = '/quota-watch'
const REFRESH_PAGE_MS = 120_000
const REFRESH_CHIP_MS = 300_000

let rest = null
let storage = null

// Per-profile pending refresh flags. A single global boolean would be consumed
// by whichever profile's query ran first, so a refresh of two profiles would
// only refresh one of them (and could leak refresh=1 onto an unrelated query).
const pendingRefreshes = new Set()

// At most two `/usage` reads in flight at once; extra profiles wait in FIFO order.
const MAX_CONCURRENT_USAGE = 2
let activeUsageReads = 0
const queuedUsageReads = []
const inflightUsage = new Map()

// Providers the user has hidden — plugin-scoped, shared by page and chip.
const HIDDEN_KEY = 'hidden-providers-v1'
const $hidden = atom([])

// Selected profile — plugin-scoped, shared by page and chip. Empty means
// "whatever this backend runs as".
const PROFILE_KEY = 'selected-profile-v1'
const $profile = atom('')

// "All profiles" view. In-memory only: a fresh session always starts on the
// single-profile view. The picker value is a sentinel that cannot be a profile.
const ALL_PROFILES = '__all__'
const $allProfiles = atom(false)

// Which provider the status-bar chip watches. Empty = AUTO: the worst remaining
// window across every visible provider (the historical default). A provider id
// pins the chip to that provider's first window with a numeric value, which is
// the session window for Claude and Codex (backend order); the page writes it.
const CHIP_KEY = 'chip-provider-v1'
const $chipProvider = atom('')

function selectChipProvider(id) {
  const value = String(id || '')
  $chipProvider.set(value)
  try {
    storage?.set(CHIP_KEY, value)
  } catch {
    /* in-memory selection still works for this session */
  }
}

function persistHidden(ids) {
  $hidden.set(ids)
  try {
    storage?.set(HIDDEN_KEY, ids)
  } catch {
    /* keep the in-memory list when storage is unavailable */
  }
}

function hideProvider(id) {
  const current = $hidden.get()
  if (!current.includes(id)) persistHidden([...current, id])
}

function unhideProvider(id) {
  persistHidden($hidden.get().filter(value => value !== id))
}

function unhideAll() {
  persistHidden([])
}

function selectProfile(name) {
  const value = String(name || '')
  $profile.set(value)
  try {
    storage?.set(PROFILE_KEY, value)
  } catch {
    /* in-memory selection still works for this session */
  }
}

function selectAllProfiles(on) {
  $allProfiles.set(Boolean(on))
}

// Picker selection: "All profiles" only flips the view; the last single profile
// ($profile) stays untouched so the status-bar chip keeps following it.
function selectFromPicker(value) {
  if (value === ALL_PROFILES) {
    selectAllProfiles(true)
    return
  }
  selectAllProfiles(false)
  selectProfile(value)
}

function profileQueryFor(row, selected) {
  // The server profile follows the same `/usage` vs `/usage?profile=<name>` key
  // its single view / chip already uses, so the shared query is not duplicated.
  return row?.is_server && !selected ? '' : String(row?.name || '')
}

function usageKey(profile) {
  return profile || 'server'
}

function markUsageRefresh(key) {
  pendingRefreshes.add(key)
}

function consumeUsageRefresh(key) {
  const had = pendingRefreshes.has(key)
  pendingRefreshes.delete(key)
  return had
}

// ---------------------------------------------------------------- formatters

// Timestamps render in the profile's Hermes timezone (the backend's `timezone`
// field), never a hardcoded one. An empty/missing zone means "this machine's own
// zone", which is what a browser left to its defaults already gives us.
const _stampFormats = new Map()

function stampFormat(tz) {
  const key = typeof tz === 'string' ? tz.trim() : ''
  const cached = _stampFormats.get(key)
  if (cached) return cached
  const options = {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short'
  }
  let formatter
  try {
    formatter = new Intl.DateTimeFormat(undefined, key ? { ...options, timeZone: key } : options)
  } catch {
    // A stale or unsupported IANA name must not sink the page — use the local zone.
    formatter = new Intl.DateTimeFormat(undefined, options)
  }
  _stampFormats.set(key, formatter)
  return formatter
}

/** `08 Nov, 02:49 pm AEDT` — the locale's own date/time order plus the zone
 *  abbreviation, so the label never claims a zone it isn't showing. */
function fmtWhen(iso, tz) {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const parts = stampFormat(tz).formatToParts(d)
  const zone = parts.find(part => part.type === 'timeZoneName')?.value || ''
  const stamp = parts
    .filter(part => part.type !== 'timeZoneName')
    .map(part => part.value)
    .join('')
    .trim()
    .replace(/[,\s]+$/, '')
  return zone ? `${stamp} ${zone}` : stamp
}

function resetLabel(iso, tz) {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const seconds = Math.round((d.getTime() - Date.now()) / 1000)
  if (seconds <= 0) return 'resets now'
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rel = days ? `in ${days}d ${hours}h` : hours ? `in ${hours}h ${minutes}m` : `in ${minutes}m`
  return `resets ${rel} · ${fmtWhen(iso, tz)}`
}

function pct(value) {
  if (value === null || value === undefined) return '—'
  return `${Math.round(Number(value))}%`
}

/** Tone by REMAINING quota, on the displayed (rounded) percentage so colour and
 *  label always agree: 0% red, 1–30% orange, above 30% green. */
function toneFor(remaining) {
  if (remaining === null || remaining === undefined || Number.isNaN(Number(remaining))) return 'muted'
  const shown = Math.round(Number(remaining))
  if (shown <= 0) return 'red'
  if (shown <= 30) return 'orange'
  return 'green'
}

const TONE_COLOR = {
  red: 'var(--ui-red)',
  orange: 'var(--ui-orange)',
  green: 'var(--ui-green)',
  muted: 'var(--ui-text-tertiary)'
}

function profileLabel(row) {
  if (!row) return 'profile'
  return `${row.name}${row.is_default ? ' · default' : ''}${row.gateway_running ? ' · up' : ''}`
}

/** Worst (lowest) remaining percent across visible providers' windows — drives the chip. */
/** One provider's tightest numeric window, or null when it reports none. */
function worstWindowOf(provider) {
  let worst = null
  for (const window of provider?.quota?.windows || []) {
    const remaining = window.remaining_percent
    if (remaining === null || remaining === undefined) continue
    if (worst === null || remaining < worst.remaining) {
      worst = {
        remaining,
        provider: provider.label,
        window: window.label,
        reset_at: window.reset_at || null
      }
    }
  }
  return worst
}

/** One provider's first numeric window (backend order = session window first). */
function firstWindowOf(provider) {
  for (const window of provider?.quota?.windows || []) {
    const remaining = window.remaining_percent
    if (remaining === null || remaining === undefined) continue
    return {
      remaining,
      provider: provider.label,
      window: window.label,
      reset_at: window.reset_at || null
    }
  }
  return null
}

/** AUTO pick: the tightest window across every provider that isn't hidden. */
function worstRemaining(payload, hiddenIds) {
  const hidden = hiddenIds || []
  let worst = null
  for (const provider of payload?.providers || []) {
    if (hidden.includes(provider.id)) continue
    const candidate = worstWindowOf(provider)
    if (candidate && (worst === null || candidate.remaining < worst.remaining)) worst = candidate
  }
  return worst
}

// ---------------------------------------------------------------- data hooks

function usagePath(profile, refresh) {
  const params = []
  if (profile) params.push(`profile=${encodeURIComponent(profile)}`)
  if (refresh) params.push('refresh=1')
  return params.length ? `/usage?${params.join('&')}` : '/usage'
}

/** The profile list comes from the server's own backend (no `?profile=`), so it survives a failing selected profile. */
function useProfiles() {
  return useQuery({
    queryKey: ['quota-watch', 'profiles'],
    queryFn: () => rest('/profiles'),
    refetchOnMount: 'always',
    staleTime: 30_000,
    retry: 1
  })
}

/**
 * Selected profile resolved against the enabled list: a stored profile that is missing or
 * disabled falls back to the server profile ('') and the stored value is cleared.
 */
function useProfileSelection() {
  const stored = useValue($profile)
  const allRequested = useValue($allProfiles)
  const { data } = useProfiles()
  const rows = Array.isArray(data?.profiles) ? data.profiles : null
  const enabled = rows ? rows.filter(row => row.plugin_enabled !== false) : []
  const server = rows ? rows.find(row => row.is_server) || null : null
  const invalid = Boolean(stored && rows && !enabled.some(row => row.name === stored))
  useEffect(() => {
    if (invalid) selectProfile('')
  }, [invalid])
  // The All view needs at least two enabled profiles; with fewer, fall back to
  // the normal single-profile view (and never query anything disabled).
  useEffect(() => {
    if (allRequested && rows && enabled.length < 2) selectAllProfiles(false)
  }, [allRequested, rows, enabled.length])
  const allActive = Boolean(allRequested && enabled.length >= 2)
  return { selected: invalid ? '' : stored, enabled, server, allActive }
}

function runUsageRead(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeUsageReads += 1
      let pending
      try {
        pending = Promise.resolve(task())
      } catch (error) {
        pending = Promise.reject(error)
      }
      const release = () => {
        activeUsageReads -= 1
        const next = queuedUsageReads.shift()
        if (next) next()
      }
      pending.then(
        value => {
          release()
          resolve(value)
        },
        error => {
          release()
          reject(error)
        }
      )
    }
    if (activeUsageReads < MAX_CONCURRENT_USAGE) start()
    else queuedUsageReads.push(start)
  })
}

/** One `/usage` read per profile at a time: identical concurrent reads share the
 *  in-flight promise, the refresh flag is consumed only by that profile, and the
 *  queue caps concurrent backend reads at MAX_CONCURRENT_USAGE. */
function fetchUsage(profile) {
  const key = usageKey(profile)
  const inflight = inflightUsage.get(key)
  if (inflight) return inflight
  const refresh = consumeUsageRefresh(key)
  let request
  request = runUsageRead(() => rest(usagePath(profile, refresh))).finally(() => {
    if (inflightUsage.get(key) === request) inflightUsage.delete(key)
  })
  inflightUsage.set(key, request)
  return request
}

function useUsage(profile, intervalMs) {
  const key = usageKey(profile)
  return useQuery({
    queryKey: ['quota-watch', 'usage', key],
    queryFn: () => fetchUsage(profile),
    refetchInterval: intervalMs,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    staleTime: 30_000,
    retry: 1,
    // Keep the last data across a refetch of the SAME profile; after a profile switch show the
    // loading state rather than the previous profile's quota under the new name (TanStack v5
    // passes the previous query as the second argument).
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey?.[2] === key ? previous : undefined
  })
}

// ---------------------------------------------------------------- components

/** `HH:MM` (24h) in the profile's timezone; falls back to the local zone. */
function fmtClock(iso, tz) {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const options = { hour: '2-digit', minute: '2-digit', hour12: false }
  const key = typeof tz === 'string' ? tz.trim() : ''
  try {
    return new Intl.DateTimeFormat(undefined, key ? { ...options, timeZone: key } : options).format(d)
  } catch {
    return new Intl.DateTimeFormat(undefined, options).format(d)
  }
}

/** `Resets in 4h 1m` (the absolute time goes in a tooltip), or null without a reset. */
function resetIn(iso) {
  const label = resetLabel(iso, '')
  if (!label) return null
  const rel = label.split(' · ')[0]
  return rel.charAt(0).toUpperCase() + rel.slice(1)
}

/** Providers with at least one numeric window are "tracked" (rendered as cards). */
function isTracked(provider) {
  return firstWindowOf(provider) !== null
}

/** Why a provider has no live quota: its reason, else its details, else a plain note. */
function noQuotaReason(provider) {
  const reason = provider.quota?.unavailable_reason
  if (reason) return reason
  const details = provider.quota?.details || []
  return details.length ? details.join(' · ') : 'No quota windows reported.'
}

// Action buttons are subtle and fully visible on card hover or keyboard focus.
const ACTION_CLASS =
  'flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100'
// Hidden items dim their content only; the actions stay fully visible so Unhide is easy to find.
const ACTION_CLASS_HIDDEN = 'flex shrink-0 items-center gap-0.5'
const DIM_STYLE = { opacity: 0.6 }

/** Real pushpin (the app's `pin` Codicon is swapped for a map marker). */
function PinIcon() {
  return jsx('svg', {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'currentColor',
    'aria-hidden': true,
    children: jsx('path', { d: 'M9.8 1.5 14.5 6.2l-1.1 1.1-.9-.3-2.4 2.4.3 2.9-1.1 1.1L6.7 10.8 3 14.5l-1-.1L1.9 13l3.7-3.7L3 6.7l1.1-1.1 2.9.3 2.4-2.4-.3-.9z' })
  })
}

const ICON_BUTTON_CLASS =
  'grid size-6 place-items-center rounded-[5px] text-(--ui-text-tertiary) hover:bg-(--ui-bg-tertiary) hover:text-(--ui-text-primary) focus-visible:opacity-100'

function IconButton({ title, label, icon, glyph, onClick, active }) {
  return jsx('button', {
    type: 'button',
    title,
    'aria-label': label,
    className: ICON_BUTTON_CLASS,
    style: active ? { color: 'var(--ui-accent)' } : undefined,
    onClick: () => {
      haptic('tap')
      onClick()
    },
    children: glyph || jsx(Codicon, { name: icon })
  })
}

function HideButton({ provider, isHidden }) {
  return jsx(IconButton, {
    title: isHidden ? 'Show this provider again' : 'Hide this provider',
    label: isHidden ? `Unhide ${provider.label}` : `Hide ${provider.label}`,
    icon: isHidden ? 'eye' : 'close',
    onClick: () => (isHidden ? unhideProvider(provider.id) : hideProvider(provider.id))
  })
}

function QuotaWindow({ window, tz }) {
  const remaining = window.remaining_percent
  if (remaining === null || remaining === undefined) {
    return jsxs('div', {
      className: 'flex items-baseline justify-between gap-2 text-xs',
      children: [
        jsx('span', { className: 'text-(--ui-text-secondary)', children: window.label }),
        jsx('span', { className: 'text-(--ui-text-quaternary)', children: window.detail || 'unlimited' })
      ]
    })
  }
  const color = TONE_COLOR[toneFor(remaining)]
  const reset = resetIn(window.reset_at)
  const when = fmtWhen(window.reset_at, tz)
  return jsxs('div', {
    className: 'flex flex-col gap-1.5 text-xs',
    children: [
      jsxs('div', {
        className: 'flex items-baseline justify-between gap-2',
        children: [
          jsx('span', { className: 'text-(--ui-text-secondary)', children: window.label }),
          jsx('span', {
            className: 'font-semibold tabular-nums',
            style: { color },
            children: pct(remaining)
          })
        ]
      }),
      jsx('div', {
        className: 'h-1.5 w-full overflow-hidden rounded-[3px]',
        style: { background: 'var(--ui-stroke-secondary)' },
        children: jsx('div', {
          className: 'h-full rounded-[3px]',
          style: { width: `${Math.max(0, Math.min(100, Math.round(Number(remaining))))}%`, background: color }
        })
      }),
      reset || window.detail
        ? jsxs('div', {
            className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
            children: [
              reset ? jsx('span', { title: when || undefined, children: reset }, 'reset') : null,
              reset && window.detail ? ' · ' : null,
              window.detail ? jsx('span', { children: window.detail }, 'detail') : null
            ]
          })
        : null
    ]
  })
}

function ProviderCard({ provider, isHidden, pinned, tz }) {
  const windows = provider.quota?.windows || []
  const details = provider.quota?.details || []
  const hero = firstWindowOf(provider)
  const plan = provider.quota?.plan

  return jsxs('div', {
    className: 'group flex flex-col gap-3.5 rounded-[10px] border border-(--ui-stroke-secondary) p-4',
    style: { background: 'var(--ui-bg-card)' },
    children: [
      jsxs('div', {
        className: 'flex items-center gap-2',
        children: [
          jsx('span', { className: 'text-[0.8125rem] font-semibold', style: isHidden ? DIM_STYLE : undefined, children: provider.label }),
          plan ? jsx('span', { className: 'text-[0.6875rem] text-(--ui-text-tertiary)', style: isHidden ? DIM_STYLE : undefined, children: plan }) : null,
          jsx('span', { className: 'flex-1' }),
          jsxs('span', {
            className: isHidden ? ACTION_CLASS_HIDDEN : ACTION_CLASS,
            children: [
              isHidden
                ? null
                : jsx(IconButton, {
                    title: pinned ? 'Shown in the status bar — click for Auto' : 'Show in the status bar',
                    label: pinned ? `Stop pinning ${provider.label} to the status bar` : `Show ${provider.label} in the status bar`,
                    glyph: jsx(PinIcon, {}),
                    active: pinned,
                    onClick: () => selectChipProvider(pinned ? '' : provider.id)
                  }, 'pin'),
              jsx(HideButton, { provider, isHidden }, 'hide')
            ]
          })
        ]
      }),
      hero
        ? jsxs('div', {
            className: 'flex items-baseline gap-2.5',
            style: isHidden ? DIM_STYLE : undefined,
            children: [
              jsx('span', {
                className: 'font-semibold leading-none tabular-nums',
                style: { fontSize: 30, color: TONE_COLOR[toneFor(hero.remaining)] },
                children: pct(hero.remaining)
              }),
              jsx('span', { className: 'text-xs text-(--ui-text-tertiary)', children: `left · ${hero.window}` })
            ]
          })
        : null,
      jsx('div', {
        className: 'flex flex-col gap-3.5',
        style: isHidden ? DIM_STYLE : undefined,
        children: windows.map((window, index) => jsx(QuotaWindow, { window, tz }, index))
      }),
      details.length
        ? jsxs('details', {
            style: isHidden ? DIM_STYLE : undefined,
            className: 'border-t border-(--ui-stroke-secondary) pt-2 text-xs text-(--ui-text-tertiary)',
            children: [
              jsx('summary', { className: 'cursor-pointer text-(--ui-text-quaternary)', children: 'Details' }),
              jsx('ul', {
                className: 'mt-2 flex list-none flex-col gap-1 p-0',
                children: details.map((detail, index) => jsx('li', { children: detail }, index))
              })
            ]
          })
        : null
    ]
  })
}

function NoQuotaRow({ provider, isHidden }) {
  return jsxs('div', {
    className: 'group flex items-baseline gap-3 border-t border-(--ui-stroke-secondary) py-2 text-xs',
    children: [
      jsx('span', { className: 'w-40 shrink-0 font-medium text-(--ui-text-secondary)', style: isHidden ? DIM_STYLE : undefined, children: provider.label }),
      jsx('span', { className: 'min-w-0 flex-1 text-(--ui-text-quaternary)', style: isHidden ? DIM_STYLE : undefined, children: noQuotaReason(provider) }),
      jsx('span', { className: isHidden ? ACTION_CLASS_HIDDEN : ACTION_CLASS, children: jsx(HideButton, { provider, isHidden }) })
    ]
  })
}

function ProfilePicker({ profiles, value, onSelect }) {
  // Nothing to choose between with a single enabled profile.
  if (profiles.length < 2) return null
  return jsxs(Select, {
    value: value || undefined,
    onValueChange: onSelect,
    children: [
      jsx(SelectTrigger, {
        className: 'h-6 w-44 text-[0.6875rem]',
        'aria-label': 'Hermes profile',
        children: jsx(SelectValue, { placeholder: 'profile…' })
      }),
      jsx(SelectContent, {
        children: [
          // Only offered when there are two or more enabled profiles (picker hidden otherwise).
          jsx(SelectItem, { value: ALL_PROFILES, children: 'All profiles' }, ALL_PROFILES),
          ...profiles.map(row => jsx(SelectItem, { value: row.name, children: profileLabel(row) }, row.name))
        ]
      })
    ]
  })
}

function PageHeader({ profiles, profile, setProfile, isFetching, onRefresh, status, hiddenCount, showHidden, setShowHidden }) {
  return jsxs('div', {
    className: 'flex flex-wrap items-center gap-3',
    // Windows/Linux: Hermes draws the window buttons over the top-right corner of the page.
    style: { marginTop: 'calc(var(--window-native-top, 0px) + 0.25rem)' },
    children: [
      jsx('span', { className: 'text-[0.9375rem] font-semibold', children: 'Quota Watch' }),
      jsx('span', { className: 'text-xs text-(--ui-text-tertiary)', children: status || '' }),
      jsx('span', { className: 'flex-1' }),
      hiddenCount > 0
        ? jsxs(Button, {
            variant: 'ghost',
            title: showHidden ? 'Hide the hidden providers again' : `Show ${hiddenCount} hidden provider(s)`,
            onClick: () => {
              haptic('tap')
              setShowHidden(!showHidden)
            },
            children: [
              jsx(Codicon, { name: 'eye' }),
              jsx('span', { children: showHidden ? `Showing hidden ${hiddenCount}` : `Hidden ${hiddenCount}` })
            ]
          })
        : null,
      showHidden && hiddenCount > 0
        ? jsx(Button, {
            variant: 'text',
            onClick: () => {
              haptic('tap')
              unhideAll()
            },
            children: 'Unhide all'
          })
        : null,
      jsx(ProfilePicker, { profiles, value: profile, onSelect: setProfile }),
      jsxs(Button, {
        variant: 'secondary',
        onClick: () => {
          haptic('tap')
          onRefresh()
        },
        disabled: isFetching,
        children: [jsx(Codicon, { name: 'refresh' }), jsx('span', { children: isFetching ? 'Refreshing…' : 'Refresh' })]
      })
    ]
  })
}

function providerListNodes({ providers, hiddenIds, chipProvider, tz, showHidden }) {
  const visible = providers.filter(provider => !hiddenIds.includes(provider.id))
  const hiddenProviders = providers.filter(provider => hiddenIds.includes(provider.id))
  // Hidden providers keep their normal place (dimmed) while the toggle is on.
  const listed = showHidden ? providers : visible
  const tracked = listed.filter(isTracked)
  const untracked = listed.filter(provider => !isTracked(provider))
  const isHiddenId = provider => hiddenIds.includes(provider.id)
  return [
    tracked.length
      ? jsx('div', {
          className: 'grid gap-3',
          style: { gridTemplateColumns: 'repeat(auto-fill, minmax(min(340px, 100%), 1fr))' },
          children: tracked.map(provider =>
            jsx(ProviderCard, {
              provider,
              isHidden: isHiddenId(provider),
              pinned: !isHiddenId(provider) && chipProvider === provider.id,
              tz
            }, provider.id)
          )
        }, 'tracked')
      : null,
    untracked.length
      ? jsxs('div', {
          className: 'flex flex-col',
          children: [
            jsx('div', {
              className: 'mb-2 text-[0.6875rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
              children: 'No live quota'
            }),
            untracked.map(provider =>
              jsx(NoQuotaRow, { provider, isHidden: isHiddenId(provider) }, provider.id)
            )
          ]
        }, 'untracked')
      : null,
    listed.length === 0
      ? jsx(EmptyState, {
          title: providers.length ? 'Every provider is hidden' : 'No providers to show',
          description: providers.length
            ? `Use "Hidden ${hiddenProviders.length}" above to bring them back.`
            : 'This profile has no provider credentials and no recent usage.'
        }, 'empty')
      : null
  ].filter(Boolean)
}

function SingleUsagePage({ selected, profiles, server, hiddenIds, showHidden, setShowHidden, chipProvider }) {
  const queryProfile = selected
  const { data, error, isFetching, refetch } = useUsage(queryProfile, REFRESH_PAGE_MS)
  const tz = data?.timezone || ''
  const shownProfile = selected || server?.name || data?.profile || ''
  const allProviders = data?.providers || []
  const trackedCount = allProviders.filter(provider => !hiddenIds.includes(provider.id) && isTracked(provider)).length
  const updated = fmtClock(data?.generated_at, tz)
  const status = data
    ? [
        shownProfile,
        `${trackedCount} tracked`,
        updated ? `updated ${updated}` : null,
        error ? 'refresh failed' : null
      ]
        .filter(Boolean)
        .join(' · ')
    : null
  const header = jsx(PageHeader, {
    profiles,
    profile: shownProfile,
    setProfile: selectFromPicker,
    isFetching,
    onRefresh: () => {
      markUsageRefresh(usageKey(queryProfile))
      refetch()
    },
    hiddenCount: hiddenIds.length,
    showHidden,
    setShowHidden,
    status
  })

  // The header (profile picker + refresh) renders in EVERY state.
  if (error && !data) {
    return jsxs('div', {
      className: 'flex flex-col gap-3 p-4',
      children: [
        header,
        jsx(ErrorState, {
          title: 'Could not load usage',
          description: selected && server && selected !== server.name
            ? `Could not load quota data for "${selected}". If the plugin was just disabled there, re-enable it with \`hermes --profile ${selected} plugins enable quota-watch\`.`
            : 'Could not load quota data. Check that the Hermes backend is running, then retry.',
          children: jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx(Button, { variant: 'secondary', onClick: () => refetch(), children: 'Retry' }),
              selected && server && selected !== server.name
                ? jsx(Button, { variant: 'secondary', onClick: () => selectProfile(''), children: `Back to ${server.name}` })
                : null
            ]
          })
        })
      ]
    })
  }
  if (!data) {
    return jsxs('div', {
      className: 'flex flex-col gap-3 p-4',
      children: [
        header,
        jsx(Skeleton, { className: 'h-6 w-48' }),
        jsx(Skeleton, { className: 'h-24 w-full' }),
        jsx(Skeleton, { className: 'h-24 w-full' })
      ]
    })
  }

  const providers = allProviders
  return jsxs(ScrollArea, {
    className: 'h-full',
    children: jsxs('div', {
      className: 'flex flex-col gap-4 p-4',
      children: [
        header,
        error && data
          ? jsx('div', {
              className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
              children: `Showing the last good response — refresh failed.`
            })
          : null,
        // A backend started before this plugin version still serves the old
        // payload shape (no per-profile data) — say so instead of silently
        // rendering a page with no picker.
        data.profiles
          ? null
          : jsx('div', {
              className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
              children: 'This backend is running an older copy of the plugin (no per-profile data), so the profile picker is hidden — quit and relaunch the Hermes desktop app to load the current backend.'
            }),
        ...providerListNodes({ providers, hiddenIds, chipProvider, tz, showHidden }),
        jsx('div', {
          className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
          children: 'Pin a card to choose the status-bar provider; ✕ hides a provider.'
        })
      ]
    })
  })
}

function ProfileUsagePane({ row, selected, hiddenIds, showHidden, chipProvider, refetchers }) {
  const queryProfile = profileQueryFor(row, selected)
  const { data, error, isFetching, refetch } = useUsage(queryProfile, REFRESH_PAGE_MS)
  useEffect(() => {
    refetchers.set(row.name, refetch)
    return () => {
      if (refetchers.get(row.name) === refetch) refetchers.delete(row.name)
    }
  }, [row.name, refetchers, refetch])

  const tz = data?.timezone || ''
  const allProviders = data?.providers || []
  const trackedCount = allProviders.filter(provider => !hiddenIds.includes(provider.id) && isTracked(provider)).length
  const updated = fmtClock(data?.generated_at, tz)
  const name = profileLabel(row)
  const status = data
    ? [
        name,
        `${trackedCount} tracked`,
        updated ? `updated ${updated}` : null,
        error ? 'refresh failed' : isFetching ? 'refreshing…' : null
      ]
        .filter(Boolean)
        .join(' · ')
    : [name, error ? 'could not load' : 'loading…'].join(' · ')

  const body = []
  if (error && !data) {
    body.push(jsx(ErrorState, {
      title: `Could not load ${row.name}`,
      description: row.is_server
        ? 'Could not load quota data. Check that the Hermes backend is running, then retry.'
        : `Could not load quota data for "${row.name}". If the plugin was just disabled there, re-enable it with \`hermes --profile ${row.name} plugins enable quota-watch\`.`,
      children: jsx(Button, { variant: 'secondary', onClick: () => refetch(), children: 'Retry' })
    }, 'error'))
  } else if (!data) {
    body.push(jsx(Skeleton, { className: 'h-6 w-48' }, 's1'))
    body.push(jsx(Skeleton, { className: 'h-24 w-full' }, 's2'))
  } else {
    if (error) {
      body.push(jsx('div', {
        className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
        children: `Showing the last good response for ${row.name} — refresh failed.`
      }, 'stale'))
    }
    body.push(...providerListNodes({ providers: allProviders, hiddenIds, chipProvider, tz, showHidden }))
  }

  return jsxs('section', {
    'data-profile': row.name,
    'aria-label': `${row.name} quota`,
    className: 'flex flex-col gap-3 rounded-[10px] border border-(--ui-stroke-secondary) p-3',
    style: { background: 'var(--ui-bg-card)' },
    children: [
      jsx('div', {
        className: 'text-xs font-medium text-(--ui-text-tertiary)',
        children: status
      }),
      ...body
    ]
  })
}

function AllProfilesPage({ profiles, server, selected, hiddenIds, showHidden, setShowHidden, chipProvider }) {
  const refetchers = new Map()
  const refreshAll = () => {
    for (const row of profiles) markUsageRefresh(usageKey(profileQueryFor(row, selected)))
    refetchers.forEach(refetch => refetch())
  }
  const header = jsx(PageHeader, {
    profiles,
    profile: ALL_PROFILES,
    setProfile: selectFromPicker,
    isFetching: false,
    onRefresh: refreshAll,
    hiddenCount: hiddenIds.length,
    showHidden,
    setShowHidden,
    status: `All profiles · ${profiles.length} profiles`
  })
  const lastSingle = selected || server?.name || ''
  return jsxs(ScrollArea, {
    className: 'h-full',
    children: jsxs('div', {
      className: 'flex flex-col gap-4 p-4',
      children: [
        header,
        ...profiles.map(row =>
          jsx(ProfileUsagePane, {
            row,
            selected,
            hiddenIds,
            showHidden,
            chipProvider,
            refetchers
          }, row.name)
        ),
        jsx('div', {
          className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
          children: `Pin a card to choose the status-bar provider; ✕ hides a provider.${lastSingle ? ` Status bar follows ${lastSingle}.` : ''}`
        })
      ]
    })
  })
}

function UsagePage() {
  const [showHidden, setShowHidden] = useState(false)
  const hiddenIds = useValue($hidden)
  const { selected, enabled: profiles, server, allActive } = useProfileSelection()
  const chipProvider = useValue($chipProvider)

  if (allActive) {
    return jsx(AllProfilesPage, {
      profiles,
      server,
      selected,
      hiddenIds,
      showHidden,
      setShowHidden,
      chipProvider
    })
  }
  return jsx(SingleUsagePage, {
    selected,
    profiles,
    server,
    hiddenIds,
    showHidden,
    setShowHidden,
    chipProvider
  })
}

function UsageChip() {
  const hiddenIds = useValue($hidden)
  const { selected } = useProfileSelection()
  const pinnedId = useValue($chipProvider)
  // The chip always follows the last single profile ($profile); selecting the
  // All view leaves it on that profile instead of aggregating everything.
  const queryProfile = selected
  const { data, error } = useUsage(queryProfile, REFRESH_CHIP_MS)

  // A pin only wins while it resolves to a visible provider with a numeric
  // window; hidden, absent for this profile, or quota-less falls back to AUTO
  // instead of blanking the chip.
  const visible = (data?.providers || []).filter(provider => !(hiddenIds || []).includes(provider.id))
  const pinned = pinnedId ? visible.find(provider => provider.id === pinnedId) : null
  const pinnedWindow = pinned ? firstWindowOf(pinned) : null
  const shown = pinnedWindow || worstRemaining(data, hiddenIds)
  // React Query retains the last successful data after a failed refetch. Keep
  // that value useful, but do not present it as a current quota reading.
  const tone = toneFor(!error && shown ? shown.remaining : null)
  const quotaDetail = shown
    ? [shown.provider, shown.window ? `${shown.window} window` : null, resetLabel(shown.reset_at, data?.timezone)]
        .filter(Boolean)
        .join(' · ')
    : 'Quota Watch'
  const detail = error
    ? `${quotaDetail} · ${shown ? 'stale' : 'unavailable'} — refresh failed`
    : quotaDetail
  const label = shown
    ? `${pct(shown.remaining)} · ${shown.provider}${error ? ' (stale)' : ''}`
    : error ? 'Quota Watch unavailable' : data ? 'Quota Watch' : 'Quota Watch…'

  return jsx('button', {
    type: 'button',
    title: `${detail}${pinnedWindow ? ' (pinned on the Quota Watch page)' : ''}`,
    'aria-label': `Quota Watch: ${detail}`,
    className: 'px-1.5 text-[0.6875rem] text-(--ui-text-tertiary) hover:text-(--ui-text-secondary)',
    onClick: () => {
      haptic('tap')
      host.navigate(ROUTE)
    },
    children: jsxs('span', {
      className: 'inline-flex items-center gap-1.5',
      children: [
        jsx('span', {
          'aria-hidden': true,
          className: 'inline-block size-1.5 rounded-full',
          style: { background: error || !shown ? 'var(--ui-text-quaternary)' : TONE_COLOR[tone] }
        }),
        jsx('span', { children: label })
      ]
    })
  })
}

export default {
  id: ID,
  name: 'Quota Watch',
  register(ctx) {
    rest = ctx.rest
    storage = ctx.storage
    try {
      const saved = storage?.get(HIDDEN_KEY, [])
      if (Array.isArray(saved)) $hidden.set(saved.filter(value => typeof value === 'string'))
    } catch {
      /* a malformed stored list must not block the plugin from loading */
    }
    try {
      const savedChip = storage?.get(CHIP_KEY, '')
      if (typeof savedChip === 'string') $chipProvider.set(savedChip)
    } catch {
      /* fall through to AUTO */
    }
    try {
      const savedProfile = storage?.get(PROFILE_KEY, '')
      if (typeof savedProfile === 'string' && savedProfile) {
        $profile.set(savedProfile)
      } else {
        // First run: default to the profile the app itself is on.
        const active = host.state.profile?.get?.()
        if (typeof active === 'string' && active) $profile.set(active)
      }
    } catch {
      /* fall through to the backend's own profile */
    }

    ctx.register({
      id: 'page',
      area: ROUTES_AREA,
      data: { path: ROUTE },
      render: () => jsx(UsagePage, {})
    })

    ctx.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      data: { path: ROUTE, label: 'Quota Watch', codicon: 'graph' }
    })

    ctx.register({
      id: 'chip',
      area: STATUSBAR_AREAS.right,
      order: 125,
      render: () => jsx(UsageChip, {})
    })
  }
}
