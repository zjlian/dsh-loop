/* dsh-loop browser half: the New Session row's context-budget controls.
 *
 * Two controls in `conversation.hero.options`, the compact options area of the
 * New Session row: a budget chip that is a quiet dashed outline until a budget
 * is chosen and then a primary-colored tag with an inline clear button,
 * opening a ten-step slider popover; and a "reset each turn" checkbox.
 *
 * Settings live on the Host. This half reads and writes them through an
 * owner-only HTTP route the Host half registers on the WebServer
 * (`GET`/`POST /__dsh_loop/context`), the channel dsh-tailnet uses for its
 * own settings panel: no generated Remote client, no `command/run` row in the
 * Session log for a UI click. The registration's inject face hands each
 * occurrence a runner bound to its Session.
 *
 * Slider popovers render through the host's document portal. The composer dock
 * pill shows the limit at a glance, and a "session limits" section is portalled
 * into the host's context-usage panel: that panel exposes no extension slot,
 * and the user asked for the limit status to appear inside it.
 */

const NS = 'dsh-loop'

/** Owner-only route the Host half registers on the WebServer. */
const ROUTE = '/__dsh_loop/context'

const COPY = {
  zh: {
    'budget.unset': '上下文长度',
    'budget.title': '会话上下文长度',
    'budget.clear': '取消限制',
    'budget.clearTitle': '取消上下文限制，恢复模型默认',
    'budget.modelDefault': '模型默认 {window}',
    'budget.hint': '下一次请求的预测占用达到预算的 90% 时提前压缩；低于模型默认值会更早压缩，减少后续请求的上下文与输入量。DSH 自身阈值也可能更早触发。',
    'budget.above': '高于模型默认 {window}',
    'reset.label': '每轮重置',
    'reset.title': '每个新回合开始前丢弃上一回合；模型只看到系统提示和当前消息，不会收到“被重置”的提示。回合内的上下文长度限制仍然生效。',
    'status.title': '会话限制',
    'status.limit': '上下文上限',
    'status.trigger': '触发压缩',
    'status.default': '模型默认',
    'status.on': '开',
    'status.off': '关',
    'status.pillPrefix': '上限',
    'status.tooltip': '会话上下文上限 {limit} · 压缩阈值 {trigger} · 每轮重置：{reset}',
    'failed': '保存失败：{message}',
    'failed.short': '保存失败',
  },
  en: {
    'budget.unset': 'Context length',
    'budget.title': 'Session context budget',
    'budget.clear': 'Clear',
    'budget.clearTitle': 'Clear the budget and use the model default',
    'budget.modelDefault': 'model default {window}',
    'budget.hint': 'Compacts once the projected next-request occupancy reaches 90% of the budget; a budget below the model default compacts earlier and reduces later request context and input. DSH\'s own threshold can also trigger first.',
    'budget.above': 'above the model default {window}',
    'reset.label': 'Reset each turn',
    'reset.title': 'Drop the previous turn before each new one; the model sees only the system prompt and the current message, with no reset notice. The context budget still applies inside a turn.',
    'status.title': 'Session limits',
    'status.limit': 'Context limit',
    'status.trigger': 'Compacts at',
    'status.default': 'Model default',
    'status.on': 'On',
    'status.off': 'Off',
    'status.pillPrefix': 'Limit',
    'status.tooltip': 'Session context limit {limit} · compacts at {trigger} · reset each turn: {reset}',
    'failed': 'Could not save: {message}',
    'failed.short': 'Could not save',
  },
}

const STEPS = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]

/** Reads retry while the Host half is still coming up; the backoff covers a slow storage open. */
const READ_RETRY_LIMIT = 8

function labelOf(tokens) {
  return tokens >= 1000000 ? `${tokens / 1000000}M` : `${Math.round(tokens / 1000)}K`
}

const TOKEN = (name, fallback) => `var(${name}, ${fallback})`

/** Row geometry shared by both controls so they sit on one baseline. */
const CONTROL_HEIGHT = 28

// Borders are spelled as long-hand properties so the dashed (unset) and solid
// (set) looks switch cleanly: React diffs inline styles per property name, and
// a `border` shorthand would not re-expand over a previously set long-hand on
// the way back, leaving the chip with no border at all after a clear.
const styles = {
  // The host row pads 20px on the left and 16px on the right, and pushes this
  // slot to the right edge; the 4px margin restores the left side's clearance
  // so the controls sit as far from the card as the workspace chip does.
  wrap: {
    display: 'inline-flex', alignItems: 'center', gap: 10, height: CONTROL_HEIGHT,
    marginRight: 4,
  },
  chip: {
    display: 'inline-flex', alignItems: 'center', gap: 4, height: 26, padding: '0 9px',
    borderRadius: 7, fontSize: 12.5, lineHeight: '26px', fontFamily: 'inherit', cursor: 'pointer',
    whiteSpace: 'nowrap',
    borderWidth: 1, borderStyle: 'dashed',
    borderColor: TOKEN('--dsw-alias-border-l3', 'rgba(128,128,128,.45)'),
    background: 'transparent', color: TOKEN('--dsw-alias-label-caption', '#8a8f98'),
    boxSizing: 'border-box',
  },
  chipSet: {
    borderStyle: 'solid',
    borderColor: TOKEN('--dsw-alias-state-business-primary', '#4176e6'),
    background: TOKEN('--dsw-alias-state-business-primary-bg', 'rgba(65,118,230,.10)'),
    color: TOKEN('--dsw-alias-state-business-primary', '#4176e6'),
  },
  chipDisabled: { opacity: 0.5, cursor: 'default' },
  clear: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18,
    padding: 0, border: 0, borderRadius: 4, background: 'transparent', color: 'inherit',
    fontSize: 14, lineHeight: 1, cursor: 'pointer', fontFamily: 'inherit',
  },
  checkbox: {
    display: 'inline-flex', alignItems: 'center', gap: 6, height: 26, fontSize: 12.5,
    color: TOKEN('--dsw-alias-label-primary', 'inherit'), cursor: 'pointer', userSelect: 'none',
    lineHeight: '26px',
  },
  box: {
    appearance: 'none', WebkitAppearance: 'none', width: 14, height: 14, margin: 0, flex: 'none',
    display: 'grid', placeContent: 'center', boxSizing: 'border-box',
    borderWidth: 1, borderStyle: 'solid',
    borderColor: TOKEN('--dsw-alias-border-l4', 'rgba(128,128,128,.5)'), borderRadius: 4,
    background: TOKEN('--dsw-alias-bg-layer-1', 'transparent'), cursor: 'inherit',
  },
  boxChecked: {
    borderColor: TOKEN('--dsw-alias-button-primary-fill', '#222'),
    background: TOKEN('--dsw-alias-button-primary-fill', '#222'),
  },
  check: { width: 10, height: 10, visibility: 'hidden', color: TOKEN('--dsw-alias-label-primary-foreground', '#fff'), display: 'block' },
  popover: {
    position: 'fixed', zIndex: 1000, width: 316, padding: '14px 16px 10px', borderRadius: 12,
    border: '0.5px solid ' + TOKEN('--dsw-alias-border-l3', 'rgba(128,128,128,.35)'),
    background: TOKEN('--dsw-alias-bg-layer-2', '#fff'), boxShadow: '0 8px 28px rgba(0,0,0,.18)',
    color: TOKEN('--dsw-alias-label-primary', 'inherit'), fontFamily: 'inherit',
  },
  title: { margin: '0 0 2px', fontSize: 13, fontWeight: 500, lineHeight: '18px' },
  sub: { margin: '0 0 10px', fontSize: 12, color: TOKEN('--dsw-alias-label-caption', '#8a8f98'), lineHeight: '16px' },
  value: { fontSize: 20, fontWeight: 500, margin: '0 0 6px', lineHeight: '26px', display: 'flex', alignItems: 'baseline', gap: 8 },
  track: { position: 'relative', height: 24, display: 'flex', alignItems: 'center' },
  rail: {
    position: 'absolute', left: 9, right: 9, top: 9, height: 6, borderRadius: 3,
    background: TOKEN('--dsw-alias-bg-layer-3', 'rgba(128,128,128,.25)'), pointerEvents: 'none',
  },
  fill: {
    position: 'absolute', left: 9, top: 9, height: 6, borderRadius: 3,
    background: TOKEN('--dsw-alias-state-business-primary', '#4176e6'), pointerEvents: 'none',
    transition: 'width 60ms ease-out',
  },
  range: {
    position: 'relative', width: '100%', height: 24, margin: 0, padding: 0,
    appearance: 'none', WebkitAppearance: 'none', background: 'transparent', cursor: 'pointer',
  },
  ticks: {
    display: 'flex', justifyContent: 'space-between', padding: '0 2px', margin: '2px 0 10px', fontSize: 11,
    color: TOKEN('--dsw-alias-label-caption', '#8a8f98'), lineHeight: '14px',
  },
  footer: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  link: {
    border: 0, padding: '4px 6px', borderRadius: 6, background: 'transparent',
    color: TOKEN('--dsw-alias-state-business-primary', '#4176e6'), fontSize: 12, cursor: 'pointer', fontFamily: 'inherit',
  },
  // A sibling reading in the composer dock, deliberately matching the host's
  // ContextMeter trigger (transparent, tertiary, same 20px row) so the session
  // limit reads as part of the same statistics row rather than a new toolbar.
  statusPill: {
    display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none', padding: '1px 8px',
    borderRadius: TOKEN('--dsw-radius-sm', '6px'), background: 'transparent',
    color: TOKEN('--dsw-alias-label-tertiary', '#8a8f98'), fontFamily: 'inherit',
    fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
    lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
    fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', cursor: 'default',
  },
  statusDot: {
    width: 5, height: 5, borderRadius: '50%', flex: 'none',
    background: TOKEN('--dsw-alias-state-business-primary', '#4176e6'),
  },
  statusSep: { opacity: 0.45, margin: '0 1px' },
  error: {
    maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    fontSize: 12, color: TOKEN('--dsw-alias-state-error-primary', '#c62828'),
  },
  panelSection: {
    marginTop: 10, paddingTop: 8,
    borderTopWidth: 1, borderTopStyle: 'solid',
    borderTopColor: TOKEN('--dsw-alias-border-l1', 'rgba(128,128,128,.18)'),
    color: TOKEN('--dsw-alias-label-secondary', 'inherit'),
  },
  panelTitle: {
    margin: '0 0 2px', fontSize: 11, fontWeight: 400, lineHeight: '18px',
    color: TOKEN('--dsw-alias-label-tertiary', '#8a8f98'),
  },
  panelRows: { margin: 0 },
  panelRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '2px 0' },
  panelLabel: { color: TOKEN('--dsw-alias-label-secondary', 'inherit') },
  panelValue: {
    margin: 0, color: TOKEN('--dsw-alias-label-primary', 'inherit'), fontVariantNumeric: 'tabular-nums',
  },
}

/** Pseudo-elements cannot be styled inline; this is the one stylesheet the popover needs.
 * The thumb is 18px and the track 24px tall, so the thumb's top margin centers it on the rail. */
const RANGE_CSS = [
  '[data-dsh-loop-range]{-webkit-appearance:none;appearance:none;background:transparent;margin:0;padding:0}',
  '[data-dsh-loop-range]:focus{outline:none}',
  '[data-dsh-loop-range]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:4px;border-radius:6px}',
  '[data-dsh-loop-range]::-webkit-slider-runnable-track{-webkit-appearance:none;appearance:none;height:24px;background:transparent}',
  '[data-dsh-loop-range]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:18px;height:18px;margin-top:3px;border-radius:50%;',
  'background:var(--dsw-alias-bg-layer-2,#fff);border:1.5px solid var(--dsw-alias-state-business-primary,#4176e6);',
  'box-shadow:0 1px 4px rgba(0,0,0,.2);cursor:grab;transition:transform 60ms ease-out}',
  '[data-dsh-loop-range]:active::-webkit-slider-thumb{cursor:grabbing;transform:scale(1.1)}',
  '[data-dsh-loop-range]::-moz-range-track{height:6px;border-radius:3px;background:transparent}',
  '[data-dsh-loop-range]::-moz-range-thumb{width:18px;height:18px;border:1.5px solid var(--dsw-alias-state-business-primary,#4176e6);',
  'border-radius:50%;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 1px 4px rgba(0,0,0,.2);cursor:grab}',
].join('\n')

function Chip({ set, label, title, disabled, onOpen, onClear, clearLabel }) {
  const open = () => { if (!disabled) onOpen() }
  const showsClear = set && !disabled
  return h('span', {
    role: 'button',
    tabIndex: disabled ? -1 : 0,
    title,
    'aria-disabled': disabled || undefined,
    // With a clear button the right padding tightens so the glyph sits about as
    // far from the right edge as the label sits from the left; without one the
    // padding is even on both sides.
    style: {
      ...styles.chip,
      padding: showsClear ? '0 3px 0 9px' : '0 9px',
      ...(set ? styles.chipSet : {}),
      ...(disabled ? styles.chipDisabled : {}),
    },
    onClick: event => { event.stopPropagation(); open() },
    onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open() } },
  },
    label,
    showsClear
      ? h('button', {
          type: 'button', style: styles.clear, 'aria-label': clearLabel, title: clearLabel,
          onClick: event => { event.stopPropagation(); onClear() },
        }, '×')
      : null)
}

function ResetCheckbox({ checked, disabled, label, title, onChange }) {
  return h('label', {
    style: { ...styles.checkbox, ...(disabled ? { opacity: 0.55, cursor: 'default' } : {}) },
    title,
  },
    h('span', {
      style: { ...styles.box, ...(checked ? styles.boxChecked : {}) },
      'aria-hidden': 'true',
    }, h('svg', {
      style: { ...styles.check, ...(checked ? { visibility: 'visible' } : {}) },
      viewBox: '0 0 12 12', 'aria-hidden': 'true',
    }, h('path', {
      d: 'M2.5 6.5l2.5 2.5 4.5-5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
      strokeLinecap: 'round', strokeLinejoin: 'round',
    }))),
    h('input', {
      type: 'checkbox', checked, disabled,
      style: { position: 'absolute', opacity: 0, width: 1, height: 1, margin: 0, pointerEvents: 'none' },
      onChange: event => onChange(event.target.checked),
    }),
    label)
}

function initialStepIndex(settings) {
  const current = settings && settings.budgetTokens
  if (current !== null && current !== undefined) {
    const exact = STEPS.findIndex(step => step * 1000 === current)
    if (exact >= 0) return exact
  }
  const modelWindow = settings && settings.contextWindow
  if (modelWindow === null || modelWindow === undefined) return STEPS.length - 1
  const firstFitting = STEPS.findIndex(step => step * 1000 >= modelWindow)
  return firstFitting < 0 ? STEPS.length - 1 : firstFitting
}

/**
 * Position a fixed popover against its anchor and dismiss it on Escape or an
 * outside pointer. Placement flips when the preferred side lacks room, and the
 * listeners are installed only while the popover is open.
 */
function useAnchoredPopover(anchor, placement, onClose, estimatedWidth) {
  const ref = React.useRef(null)
  const [position, setPosition] = React.useState({ left: -9999, top: -9999 })
  const closeRef = React.useRef(onClose)
  React.useLayoutEffect(() => { closeRef.current = onClose })

  React.useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.current && anchor.current.getBoundingClientRect()
      if (!rect) return
      const width = ref.current ? ref.current.offsetWidth : estimatedWidth
      const height = ref.current ? ref.current.offsetHeight : 0
      let top = placement === 'above' ? rect.top - height - 6 : rect.bottom + 6
      if (placement === 'above' && top < 8) top = rect.bottom + 6
      if (placement === 'below' && top + height > window.innerHeight - 8) top = rect.top - height - 6
      setPosition({
        left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)),
        top: Math.max(8, Math.min(window.innerHeight - height - 8, top)),
      })
    }
    place()
    // A document portal may attach its layer just after the child commits;
    // re-measure once on the next frame so an above-anchored popover uses its
    // real height instead of the initial estimate.
    const frame = window.requestAnimationFrame(place)
    const onPointer = event => {
      const inside = ref.current && ref.current.contains(event.target)
      const onAnchor = anchor.current && anchor.current.contains(event.target)
      if (!inside && !onAnchor) closeRef.current()
    }
    const onKey = event => { if (event.key === 'Escape') closeRef.current() }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [anchor, estimatedWidth, placement])

  return { ref, style: position }
}

function BudgetPopover({ anchor, settings, t, onPick, onClear, onClose, useDocumentPortal }) {
  const [index, setIndex] = React.useState(() => initialStepIndex(settings))
  const { ref, style: position } = useAnchoredPopover(anchor, 'below', onClose, 316)
  const Portal = useDocumentPortal()

  const tokens = STEPS[index] * 1000
  const modelWindow = settings ? settings.contextWindow : null
  const note = modelWindow === null || modelWindow === undefined
    ? ''
    : tokens > modelWindow
      ? t('budget.above', { window: labelOf(modelWindow) })
      : t('budget.modelDefault', { window: labelOf(modelWindow) })

  // The thumb position is the index over nine steps; the rail is inset by the
  // thumb radius on both sides so the thumb center tracks the fill end.
  const percent = (index / (STEPS.length - 1)) * 100

  return h(Portal, null,
    h('div', { ref, role: 'dialog', 'aria-label': t('budget.title'), style: { ...styles.popover, ...position } },
      // Pseudo-elements cannot be styled inline; the style element lives with
      // the popover and disappears when the popover unmounts.
      h('style', null, RANGE_CSS),
      h('p', { style: styles.title }, t('budget.title')),
      h('p', { style: styles.sub }, note),
      h('div', { style: styles.value }, h('span', null, labelOf(tokens))),
      h('div', { style: styles.track },
        h('div', { style: styles.rail }),
        h('div', { style: { ...styles.fill, width: `calc((100% - 18px) * ${percent / 100})` } }),
        h('input', {
          type: 'range', min: 0, max: STEPS.length - 1, step: 1, value: index,
          'data-dsh-loop-range': '', 'aria-valuetext': labelOf(tokens), style: styles.range,
          // Every step change commits at once, the way the host's own controls do;
          // a drag therefore saves as it passes each stop instead of on release.
          onChange: event => {
            const next = Number(event.target.value)
            setIndex(next)
            onPick(STEPS[next] * 1000)
          },
        })),
      h('div', { style: styles.ticks },
        h('span', null, '100K'), h('span', null, '300K'), h('span', null, '500K'), h('span', null, '700K'), h('span', null, '1M')),
      h('p', { style: { ...styles.sub, margin: '0 0 8px' } }, t('budget.hint')),
      h('div', { style: styles.footer },
        h('button', { type: 'button', style: styles.link, onClick: onClear }, t('budget.clear')),
        h('button', { type: 'button', style: styles.link, onClick: onClose }, 'OK'))))
}

/** The two controls, one New Session row occurrence. */
function ContextControls({ sessionId, t, run, useDocumentPortal }) {
  const [settings, setSettings] = React.useState(undefined)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(null)
  const anchor = React.useRef(null)
  const retryTimer = React.useRef(null)
  const busyRef = React.useRef(false)
  const pendingRef = React.useRef(null)
  // Responses are keyed to the Session they were read for. A slot occurrence can
  // be rebound to another Session without remounting, so an older read must not
  // paint its settings (including a previous Session's reset checkbox) over the
  // new one.
  const requestSeq = React.useRef(0)

  // The Host half registers its route through an optional `webServer` inject and
  // opens its storage domain asynchronously, so a control mounted right after the
  // plugin is re-enabled can race ahead of both and read a 404 or 503. Retry with
  // a growing delay instead of giving up: the first successful read mounts the
  // controls, and a component that stays mounted keeps the retry alive.
  const refresh = React.useCallback(async (attempt, token) => {
    try {
      const view = await run('read')
      if (token !== requestSeq.current) return
      setSettings(view)
    } catch (error) {
      if (token !== requestSeq.current) return
      if (attempt >= READ_RETRY_LIMIT) {
        // Without the Host component the controls stay inert instead of failing the row.
        console.error('[dsh-loop] context controls could not read settings:', error)
        setSettings(null)
        return
      }
      const delay = Math.min(4000, 150 * 2 ** attempt)
      const timer = setTimeout(() => {
        if (token === requestSeq.current) void refresh(attempt + 1, token)
      }, delay)
      retryTimer.current = timer
    }
  }, [run])

  React.useEffect(() => {
    const token = ++requestSeq.current
    // Do not show the previous Session's values while this one is being read.
    setSettings(undefined)
    setOpen(false)
    setError(null)
    pendingRef.current = null
    void refresh(0, token)
    return () => {
      requestSeq.current += 1
      if (retryTimer.current !== null) clearTimeout(retryTimer.current)
      retryTimer.current = null
    }
  }, [refresh, sessionId])

  const apply = React.useCallback(async change => {
    // Slider drags fire faster than a save round-trip. Serialize the writes and
    // remember only the latest pending change so the stored budget always ends
    // at the value the control now shows.
    if (busyRef.current) {
      pendingRef.current = change
      return
    }
    busyRef.current = true
    setBusy(true)
    setError(null)
    let next = change
    try {
      while (next !== null) {
        const token = requestSeq.current
        try {
          const view = await run('write', next)
          if (token === requestSeq.current) setSettings(view)
        } catch (error) {
          console.error('[dsh-loop] context controls could not save settings:', error)
          pendingRef.current = null
          if (token === requestSeq.current) {
            setError(t('failed', { message: error instanceof Error ? error.message : String(error) }))
          }
          break
        }
        next = pendingRef.current
        pendingRef.current = null
      }
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [run, t])

  // `undefined` is "not read yet": render nothing but stay mounted so the retry
  // in flight can still land; `null` is "the Host is not there", also nothing.
  if (settings === undefined || settings === null) return null
  const budget = settings.budgetTokens
  const reset = settings.reset === true

  return React.createElement(React.Fragment, null,
    h('div', { ref: anchor, style: styles.wrap },
      h(Chip, {
        set: budget !== null,
        // The budget is independent of the reset policy: reset acts between
        // turns, the budget caps pressure inside one, so both can be on.
        disabled: busy,
        label: budget === null ? t('budget.unset') : labelOf(budget),
        title: t('budget.title'),
        clearLabel: t('budget.clearTitle'),
        onOpen: () => setOpen(true),
        onClear: () => { void apply({ budgetTokens: null }) },
      }),
      h(ResetCheckbox, {
        checked: reset,
        disabled: busy,
        label: t('reset.label'),
        title: t('reset.title'),
        onChange: next => { void apply({ reset: next }) },
      }),
      error === null
        ? null
        : h('span', { role: 'alert', title: error, style: styles.error }, t('failed.short'))),
    open
      ? h(BudgetPopover, {
          anchor, settings, t, useDocumentPortal,
          onPick: tokens => { void apply({ budgetTokens: tokens }) },
          onClear: () => { setOpen(false); void apply({ budgetTokens: null }) },
          onClose: () => setOpen(false),
        })
      : null)
}

/** One summary of the effective limits, shared by the pill and its popover. */
function limitSummary(settings, t) {
  const budget = settings.budgetTokens
  const reset = settings.reset === true
  const limitText = budget === null
    ? (settings.contextWindow === null
        ? t('status.default')
        : `${t('status.default')} (${labelOf(settings.contextWindow)})`)
    : labelOf(budget)
  const triggerText = settings.triggerTokens === null ? '—' : labelOf(settings.triggerTokens)
  const resetText = reset ? t('status.on') : t('status.off')
  return {
    budget,
    reset,
    limitText,
    triggerText,
    resetText,
    tooltip: t('status.tooltip', { limit: limitText, trigger: triggerText, reset: resetText }),
  }
}

/**
 * A reading in the composer's statistics dock plus a section in the host's
 * context-usage panel. The host's ContextMeter exposes no slot for that panel,
 * and the user asked for the session limits to appear inside it, so the
 * section is portalled into the dialog identified by its stable
 * position-anchor marker (`--dsh-context-…`). The pill alone still makes the
 * configured limit visible when the panel is closed. Streaming updates mutate
 * the subtree constantly, so scans are coalesced to one per animation frame.
 */
function SessionContextBadge({ sessionId, t, run }) {
  const [settings, setSettings] = React.useState(undefined)
  const [panelEl, setPanelEl] = React.useState(null)

  // Read on mount, on focus, and slowly while visible so a `/context` command
  // run inside the conversation updates the reading without a remount.
  React.useEffect(() => {
    let active = true
    let reading = false
    setSettings(undefined)
    const read = async () => {
      if (!active || reading) return
      reading = true
      try {
        const next = await run('read')
        if (active) setSettings(next)
      } catch {
        if (active) setSettings(null)
      } finally {
        reading = false
      }
    }
    void read()
    const refreshIfVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') void read()
    }
    window.addEventListener('focus', refreshIfVisible)
    document.addEventListener('visibilitychange', refreshIfVisible)
    const timer = setInterval(refreshIfVisible, 10000)
    return () => {
      active = false
      window.removeEventListener('focus', refreshIfVisible)
      document.removeEventListener('visibilitychange', refreshIfVisible)
      clearInterval(timer)
    }
  }, [run, sessionId])

  // The context panel is a portal owned by the conversation package. Its
  // position-anchor name distinguishes it from the statistics pills' dialogs.
  React.useEffect(() => {
    if (typeof document === 'undefined' || document.body === null) return
    const find = () => {
      let found = null
      for (const dialog of document.querySelectorAll('[role="dialog"]')) {
        if ((dialog.getAttribute('style') || '').includes('--dsh-context-')) {
          found = dialog
          break
        }
      }
      setPanelEl(previous => (previous === found ? previous : found))
    }
    find()
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        find()
      })
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      if (frame !== 0) window.cancelAnimationFrame(frame)
    }
  }, [])

  if (settings === undefined || settings === null) return null
  const summary = limitSummary(settings, t)
  // Keep default sessions uncluttered in the dock; the panel section still
  // reports "model default" when the user opens the host's context panel.
  const pill = summary.budget === null && !summary.reset
    ? null
    : h('span', {
        'data-dsh-loop-context-badge': '',
        title: summary.tooltip,
        style: styles.statusPill,
      },
      summary.budget === null ? null : h('span', { style: styles.statusDot, 'aria-hidden': true }),
      h('span', null, `${t('status.pillPrefix')} ${summary.limitText}`),
      summary.reset
        ? h(React.Fragment, null,
            h('span', { style: styles.statusSep, 'aria-hidden': true }, '·'),
            h('span', null, t('reset.label')))
        : null)

  const section = panelEl === null
    ? null
    : ReactDOM.createPortal(
        h('div', { 'data-dsh-loop-context-section': '', style: styles.panelSection },
          h('div', { style: styles.panelTitle }, t('status.title')),
          h('dl', { style: styles.panelRows },
            h('div', { style: styles.panelRow },
              h('dt', { style: styles.panelLabel }, t('status.limit')),
              h('dd', { style: styles.panelValue }, summary.limitText)),
            h('div', { style: styles.panelRow },
              h('dt', { style: styles.panelLabel }, t('status.trigger')),
              h('dd', { style: styles.panelValue }, summary.triggerText)),
            h('div', { style: styles.panelRow },
              h('dt', { style: styles.panelLabel }, t('reset.label')),
              h('dd', { style: styles.panelValue }, summary.resetText)))),
        panelEl)

  return React.createElement(React.Fragment, null, pill, section)
}

/** One session-bound runner shared by the hero controls and the dock reading. */
function createRunner(sessionId) {
  return async (op, change) => {
    if (op === 'read') {
      const response = await fetch(`${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store',
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error((body.error && body.error.message) || `HTTP ${response.status}`)
      return body
    }
    const response = await fetch(ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, ...change }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error((body.error && body.error.message) || `HTTP ${response.status}`)
    return body.view
  }
}

/** Client plugin entry: register the dictionaries, the hero controls and the dock reading. */
const inject = ['slots', 'locale']

function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, COPY), 'dsh-loop: dictionaries')
  const injectRunner = sessionId => ({ run: createRunner(sessionId) })
  ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
    name: 'conversation.hero.options',
    id: 'dsh-loop-context',
    order: 100,
    locale: NS,
    inject: injectRunner,
  }, ContextControls))
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'dsh-loop-context-budget',
    order: 2,
    locale: NS,
    inject: injectRunner,
  }, SessionContextBadge))
}

function __dshLoopEntry() {
  return { inject, apply }
}
