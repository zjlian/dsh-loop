/* dsh-loop browser half: the New Session row's context-budget controls.
 *
 * Two controls in `conversation.hero.options`, the compact options area after
 * the workspace and preset chips: a budget chip that is a quiet dashed outline
 * until a budget is chosen and then a primary-colored tag with an inline clear
 * button, opening a ten-step slider popover; and a "reset each turn" checkbox.
 *
 * Settings live on the Host. This half reads them with `/context --json` and
 * writes them with `/context budget …` and `/context reset …` through the
 * built-in `commands` Remote (`ctx.remote.commands.execute`), which returns
 * the handler's full result; the Session face's own `command()` only reports
 * whether the line matched a command. Each call is a real command execution,
 * so it leaves the same `command/run` row a user typing the line would, which
 * keeps the UI and the composer on one auditable path. The registration's
 * inject face hands each occurrence a runner bound to its Session.
 */

const NS = 'dsh-loop'

const COPY = {
  zh: {
    'budget.unset': '上下文长度',
    'budget.title': '会话上下文长度',
    'budget.clear': '取消限制',
    'budget.clearTitle': '取消上下文限制，恢复模型默认',
    'budget.modelDefault': '模型默认 {window}',
    'budget.hint': '到达预算的 90% 时提前压缩；低于模型默认值可节省缓存与输入费用。',
    'budget.above': '高于模型默认 {window}',
    'reset.label': '每轮重置',
    'reset.title': '每个新回合开始前丢弃上一回合；模型只看到系统提示和当前消息。重置时上下文长度不生效。',
    'failed': '保存失败：{message}',
  },
  en: {
    'budget.unset': 'Context length',
    'budget.title': 'Session context budget',
    'budget.clear': 'Clear',
    'budget.clearTitle': 'Clear the budget and use the model default',
    'budget.modelDefault': 'model default {window}',
    'budget.hint': 'Compacts once the conversation reaches 90% of the budget; a budget below the model default saves cache and input cost.',
    'budget.above': 'above the model default {window}',
    'reset.label': 'Reset each turn',
    'reset.title': 'Drop the previous turn before each new one; the model sees only the system prompt and the current message. The budget does not apply while reset is on.',
    'failed': 'Could not save: {message}',
  },
}

const STEPS = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]

function labelOf(tokens) {
  return tokens >= 1000000 ? `${tokens / 1000000}M` : `${Math.round(tokens / 1000)}K`
}

const TOKEN = (name, fallback) => `var(${name}, ${fallback})`

const styles = {
  chip: {
    display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 10px',
    borderRadius: 8, fontSize: 13, lineHeight: '20px', fontFamily: 'inherit', cursor: 'pointer',
    whiteSpace: 'nowrap', border: '1px dashed ' + TOKEN('--dsw-alias-border-l3', 'rgba(128,128,128,.45)'),
    background: 'transparent', color: TOKEN('--dsw-alias-label-caption', '#8a8f98'),
  },
  chipSet: {
    borderStyle: 'solid',
    borderColor: TOKEN('--dsw-alias-state-business-primary', '#4176e6'),
    background: TOKEN('--dsw-alias-state-business-primary-bg', 'rgba(65,118,230,.10)'),
    color: TOKEN('--dsw-alias-state-business-primary', '#4176e6'),
  },
  chipDisabled: { opacity: 0.55, cursor: 'default' },
  clear: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18,
    padding: 0, border: 0, borderRadius: 5, background: 'transparent', color: 'inherit',
    fontSize: 15, lineHeight: 1, cursor: 'pointer',
  },
  checkbox: {
    display: 'inline-flex', alignItems: 'center', gap: 6, height: 28, fontSize: 13,
    color: TOKEN('--dsw-alias-label-primary', 'inherit'), cursor: 'pointer', userSelect: 'none',
  },
  box: {
    appearance: 'none', width: 15, height: 15, margin: 0, display: 'grid', placeContent: 'center',
    border: '0.5px solid ' + TOKEN('--dsw-alias-border-l4', 'rgba(128,128,128,.5)'), borderRadius: 4,
    background: TOKEN('--dsw-alias-bg-layer-1', 'transparent'), cursor: 'inherit',
  },
  boxChecked: {
    borderColor: TOKEN('--dsw-alias-button-primary-fill', '#222'),
    background: TOKEN('--dsw-alias-button-primary-fill', '#222'),
  },
  check: { width: 10, height: 10, visibility: 'hidden', color: TOKEN('--dsw-alias-label-primary-foreground', '#fff') },
  popover: {
    position: 'fixed', zIndex: 1000, width: 320, padding: '14px 16px 12px', borderRadius: 12,
    border: '0.5px solid ' + TOKEN('--dsw-alias-border-l3', 'rgba(128,128,128,.35)'),
    background: TOKEN('--dsw-alias-bg-layer-2', '#fff'), boxShadow: '0 8px 28px rgba(0,0,0,.18)',
    color: TOKEN('--dsw-alias-label-primary', 'inherit'), fontFamily: 'inherit',
  },
  title: { margin: '0 0 2px', fontSize: 13, fontWeight: 500 },
  sub: { margin: '0 0 12px', fontSize: 12, color: TOKEN('--dsw-alias-label-caption', '#8a8f98') },
  value: { fontSize: 20, fontWeight: 500, margin: '0 0 8px', display: 'flex', alignItems: 'baseline', gap: 8 },
  track: { position: 'relative', height: 28, display: 'flex', alignItems: 'center' },
  rail: {
    position: 'absolute', left: 0, right: 0, top: 11, height: 6, borderRadius: 3,
    background: TOKEN('--dsw-alias-bg-layer-3', 'rgba(128,128,128,.25)'), pointerEvents: 'none',
  },
  fill: {
    position: 'absolute', left: 0, top: 11, height: 6, borderRadius: 3,
    background: TOKEN('--dsw-alias-state-business-primary', '#4176e6'), pointerEvents: 'none',
  },
  range: {
    position: 'relative', width: '100%', height: 28, margin: 0, appearance: 'none',
    background: 'transparent', cursor: 'pointer',
  },
  thumb: {
    appearance: 'none', width: 18, height: 18, borderRadius: '50%',
    background: TOKEN('--dsw-alias-bg-layer-2', '#fff'),
    border: '1px solid ' + TOKEN('--dsw-alias-border-l3', 'rgba(128,128,128,.35)'),
    boxShadow: '0 1px 4px rgba(0,0,0,.2)',
  },
  ticks: {
    display: 'flex', justifyContent: 'space-between', margin: '4px 0 10px', fontSize: 11,
    color: TOKEN('--dsw-alias-label-caption', '#8a8f98'),
  },
  footer: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  link: {
    border: 0, padding: '4px 6px', borderRadius: 6, background: 'transparent',
    color: TOKEN('--dsw-alias-state-business-primary', '#4176e6'), fontSize: 12, cursor: 'pointer', fontFamily: 'inherit',
  },
}

/** Native slider thumbs cannot be styled inline; install the one stylesheet the popover needs. */
function mountThumbStyle() {
  if (typeof document === 'undefined' || document.getElementById('dsh-loop-range-style') !== null) return
  const rules = Object.entries(styles.thumb)
    .map(([key, value]) => `${key.replace(/[A-Z]/g, match => `-${match.toLowerCase()}`)}:${value}`).join(';')
  const style = document.createElement('style')
  style.id = 'dsh-loop-range-style'
  style.textContent = `[data-dsh-loop-range]::-webkit-slider-thumb{${rules};appearance:none}[data-dsh-loop-range]::-moz-range-thumb{${rules}}`
  document.head.appendChild(style)
}

function Chip({ set, label, title, disabled, onOpen, onClear, clearLabel }) {
  const open = () => { if (!disabled) onOpen() }
  return h('span', {
    role: 'button',
    tabIndex: disabled ? -1 : 0,
    title,
    'aria-disabled': disabled || undefined,
    style: { ...styles.chip, ...(set ? styles.chipSet : {}), ...(disabled ? styles.chipDisabled : {}) },
    onClick: event => { event.stopPropagation(); open() },
    onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open() } },
  },
    label,
    set && !disabled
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
    h('input', {
      type: 'checkbox', checked, disabled,
      style: { ...styles.box, ...(checked ? styles.boxChecked : {}) },
      onChange: event => onChange(event.target.checked),
    }),
    h('svg', {
      style: { ...styles.check, ...(checked ? { visibility: 'visible' } : {}) },
      viewBox: '0 0 12 12', 'aria-hidden': 'true',
    }, h('path', {
      d: 'M2.5 6.5l2.5 2.5 4.5-5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
      strokeLinecap: 'round', strokeLinejoin: 'round',
    })),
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

function BudgetPopover({ anchor, settings, t, onPick, onClear, onClose }) {
  const [index, setIndex] = React.useState(() => initialStepIndex(settings))
  const ref = React.useRef(null)
  const [position, setPosition] = React.useState({ left: -9999, top: -9999 })

  React.useLayoutEffect(() => {
    mountThumbStyle()
    const place = () => {
      const rect = anchor.current && anchor.current.getBoundingClientRect()
      if (!rect) return
      const width = ref.current ? ref.current.offsetWidth : 320
      setPosition({
        left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)),
        top: rect.bottom + 6,
      })
    }
    place()
    const onPointer = event => {
      const inside = ref.current && ref.current.contains(event.target)
      const onAnchor = anchor.current && anchor.current.contains(event.target)
      if (!inside && !onAnchor) onClose()
    }
    const onKey = event => { if (event.key === 'Escape') onClose() }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [])

  const tokens = STEPS[index] * 1000
  const modelWindow = settings ? settings.contextWindow : null
  const note = modelWindow === null || modelWindow === undefined
    ? ''
    : tokens > modelWindow
      ? t('budget.above', { window: labelOf(modelWindow) })
      : t('budget.modelDefault', { window: labelOf(modelWindow) })
  const commit = next => onPick(STEPS[next] * 1000)

  return h('div', { ref, role: 'dialog', 'aria-label': t('budget.title'), style: { ...styles.popover, ...position } },
    h('p', { style: styles.title }, t('budget.title')),
    h('p', { style: styles.sub }, note),
    h('div', { style: styles.value }, h('span', null, labelOf(tokens))),
    h('div', { style: styles.track },
      h('div', { style: styles.rail }),
      h('div', { style: { ...styles.fill, width: `${(index / (STEPS.length - 1)) * 100}%` } }),
      h('input', {
        type: 'range', min: 0, max: STEPS.length - 1, step: 1, value: index,
        'data-dsh-loop-range': '', 'aria-valuetext': labelOf(tokens), style: styles.range,
        onChange: event => setIndex(Number(event.target.value)),
        onMouseUp: () => commit(index),
        onTouchEnd: () => commit(index),
        onKeyUp: event => {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) commit(index)
        },
      })),
    h('div', { style: styles.ticks },
      h('span', null, '100K'), h('span', null, '300K'), h('span', null, '500K'), h('span', null, '700K'), h('span', null, '1M')),
    h('p', { style: { ...styles.sub, margin: '0 0 10px' } }, t('budget.hint')),
    h('div', { style: styles.footer },
      h('button', { type: 'button', style: styles.link, onClick: onClear }, t('budget.clear')),
      h('button', { type: 'button', style: styles.link, onClick: onClose }, 'OK')))
}

/** Shape the `/context --json` payload into the fields the controls read. */
function parseSettings(text) {
  const parsed = JSON.parse(text)
  return {
    budgetTokens: typeof parsed.budgetTokens === 'number' ? parsed.budgetTokens : null,
    reset: parsed.reset === true,
    contextWindow: typeof parsed.contextWindow === 'number' ? parsed.contextWindow : null,
  }
}

/** The two controls, one New Session row occurrence. */
function ContextControls({ sessionId, t, run, reportFailure }) {
  const [settings, setSettings] = React.useState(null)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const anchor = React.useRef(null)

  const refresh = React.useCallback(async () => {
    try {
      setSettings(parseSettings(await run('/context --json')))
    } catch (error) {
      // Without the Host component the controls stay inert instead of failing the row.
      setSettings(null)
    }
  }, [run])

  React.useEffect(() => { void refresh() }, [refresh, sessionId])

  const apply = React.useCallback(async line => {
    if (busy) return
    setBusy(true)
    try {
      await run(line)
      await refresh()
    } catch (error) {
      if (reportFailure) reportFailure(t('failed', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setBusy(false)
    }
  }, [busy, refresh, reportFailure, run, t])

  if (settings === null) return null
  const budget = settings.budgetTokens
  const reset = settings.reset === true

  return React.createElement(React.Fragment, null,
    h('span', { ref: anchor, style: { display: 'inline-flex' } },
      h(Chip, {
        set: budget !== null,
        disabled: busy || reset,
        label: budget === null ? t('budget.unset') : labelOf(budget),
        title: reset ? t('reset.title') : t('budget.title'),
        clearLabel: t('budget.clearTitle'),
        onOpen: () => setOpen(true),
        onClear: () => { void apply('/context budget off') },
      })),
    h(ResetCheckbox, {
      checked: reset,
      disabled: busy,
      label: t('reset.label'),
      title: t('reset.title'),
      onChange: next => { void apply(`/context reset ${next ? 'on' : 'off'}`) },
    }),
    open
      ? h(BudgetPopover, {
          anchor, settings, t,
          onPick: tokens => { setOpen(false); void apply(`/context budget ${labelOf(tokens)}`) },
          onClear: () => { setOpen(false); void apply('/context budget off') },
          onClose: () => setOpen(false),
        })
      : null)
}

/** Client plugin entry: register the dictionaries and the controls. */
const inject = ['slots', 'locale']

function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, COPY), 'dsh-loop: dictionaries')
  // The built-in `commands` Remote is a traced `remote:commands` service; inject it
  // lazily so this plugin stays inactive in compositions that carry no commands.
  ctx.inject(['remote:commands'], (scope) => {
    scope.slots.inject('conversation.hero.options', () => scope.slots.register({
      name: 'conversation.hero.options',
      id: 'dsh-loop-context',
      order: 100,
      locale: NS,
      inject: (sessionId) => ({
        run: async (line) => {
          const response = await scope.remote.commands.execute(sessionId, line, [])
          if (!response.ok) throw new Error((response.error && response.error.message) || 'command failed')
          const execution = response.value
          if (execution === undefined) throw new Error('the /context command is not registered on the Host')
          if (execution.result.kind === 'error') throw new Error(execution.result.text)
          return execution.result.text || ''
        },
        reportFailure: (message) => { scope.logger.warn(`dsh-loop: ${message}`) },
      }),
    }, ContextControls))
  })
}

function __dshLoopEntry() {
  return { inject, apply }
}
