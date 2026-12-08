// Pure logic: nothing here touches `$`, so it is easy to test.
// The scheduling rules must stay the same as in daemon/auto_continue_daemon.py.
import type { Config, Effort, Lang, Pending, Rec, Stop, When } from '../types'

export const VERSION = '0.1.0'
export const NAME = 'auto-continue'

/** Wait this long after the reset before sending, so the send is not refused in the very second of the reset. */
export const RESET_BUFFER_MS = 60_000
/** When the API gave no reset time, try again after this long. */
export const UNKNOWN_RESET_MS = 30 * 60_000
/** After this many bounces in a row, give up and switch off. */
export const MAX_BOUNCES = 8

export const EFFORTS: readonly Effort[] = ['', 'low', 'medium', 'high', 'xhigh', 'max']
export const MODEL_CHOICES: readonly string[] = ['', 'fable', 'opus', 'sonnet', 'haiku']
const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']

export const DEFAULT_CONFIG: Config = {
  prompt: 'continue',
  model: '',
  effort: '',
  count: 1,
  when: { kind: 'reset' },
}

// ── language ────────────────────────────────────────────────────────────────

let lang: Lang = 'en'

export function setLang(next: Lang): void {
  lang = next
}

export const getLang = (): Lang => lang

/** One string in the interface language: English, or Traditional Chinese. */
export const tr = (en: string, zh: string): string => (lang === 'zh' ? zh : en)

/** A limit's name in the interface language. Kept as the transcript wrote it ("5-hour limit") in English. */
export const limitName = (label: string): string =>
  lang !== 'zh'
    ? label
    : label
        .replace(/\b5-hour\b/gi, '5 小時')
        .replace(/\bweekly\b/gi, '每週')
        .replace(/\brate limit\b/gi, '速率限制')
        .replace(/\s*\blimit\b/gi, '限額')

/** The language when none was chosen: from the first locale variable that is set (LC_ALL, LC_MESSAGES, LANG). */
export function langFromLocale(...values: (string | undefined)[]): Lang {
  const first = values.find(value => value !== undefined && value !== '') ?? ''

  return /^zh/i.test(first) ? 'zh' : 'en'
}

// ── settings ────────────────────────────────────────────────────────────────

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

export function normalizeWhen(x: unknown): When {
  if (isRecord(x)) {
    if (x.kind === 'time' && typeof x.hhmm === 'string' && parseHhmm(x.hhmm) !== null) {
      return { kind: 'time', hhmm: formatHhmm(parseHhmm(x.hhmm) ?? 0) }
    }
    if (x.kind === 'delay' && typeof x.minutes === 'number' && x.minutes > 0) {
      return { kind: 'delay', minutes: Math.min(Math.round(x.minutes), 7 * 24 * 60) }
    }
  }

  return { kind: 'reset' }
}

/** Turn what is on disk (or what an older version left) into a valid Config. */
export function normalizeConfig(x: unknown): Config {
  const c = isRecord(x) ? x : {}
  const count = typeof c.count === 'number' ? Math.round(c.count) : 1
  const effort = EFFORTS.find(one => one === c.effort) ?? ''

  return {
    prompt: typeof c.prompt === 'string' && c.prompt.trim() !== '' ? c.prompt : DEFAULT_CONFIG.prompt,
    model: typeof c.model === 'string' ? c.model.trim() : '',
    effort,
    count: count >= 0 && count <= 5 ? count : 1,
    when: normalizeWhen(c.when),
  }
}

export function normalizeMode(mode: unknown): string {
  return typeof mode === 'string' && PERMISSION_MODES.includes(mode) ? mode : 'default'
}

/** 'HH:MM' (or 'H:MM', 'HHMM') → minute of the day; null when it is not a time. */
export function parseHhmm(text: string): number | null {
  const m = /^\s*(\d{1,2})\s*[:：]?\s*(\d{2})\s*$/.exec(text)
  if (m === null) {
    return null
  }
  const hh = Number(m[1])
  const mm = Number(m[2])

  return hh <= 23 && mm <= 59 ? hh * 60 + mm : null
}

export function formatHhmm(minuteOfDay: number): string {
  const hh = Math.floor(minuteOfDay / 60)
  const mm = minuteOfDay % 60

  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

// ── when ────────────────────────────────────────────────────────────────────

/** The first local HH:MM after `after` (ms). tzMin is how many minutes local time is ahead of UTC. */
export function nextOccurrence(minuteOfDay: number, after: number, tzMin: number): number {
  const DAY = 24 * 60 * 60_000
  const local = after + tzMin * 60_000
  const dayStart = Math.floor(local / DAY) * DAY
  let due = dayStart + minuteOfDay * 60_000
  if (due <= local) {
    due += DAY
  }

  return due - tzMin * 60_000
}

/** An offset of 0–45 s that is always the same for one session, so several sessions do not send in the same second. */
export function jitterMs(sid: string): number {
  let h = 0
  for (let i = 0; i < sid.length; i += 1) {
    h = (h * 31 + sid.charCodeAt(i)) >>> 0
  }

  return h % 45_000
}

const FAMILIES = ['fable', 'mythos', 'opus', 'sonnet', 'haiku']
const familyOf = (text: string): string | undefined => {
  const lower = text.toLowerCase()

  return FAMILIES.find(f => lower.includes(f))
}

/**
 * A model-specific limit ("Switch to another model to continue") with another model family chosen
 * for the continue: no need to wait for the reset.
 */
export function canSwitchAround(stop: Stop, config: Config): boolean {
  if (!stop.isModelOnly || config.model === '') {
    return false
  }
  const limited = familyOf(stop.label)
  const chosen = familyOf(config.model)

  return limited !== undefined && chosen !== undefined && limited !== chosen
}

/** When the first send after a stop is due. */
export function firstDue(stop: Stop, config: Config, now: number, sid: string, tzMin: number): number {
  const buffer = RESET_BUFFER_MS + jitterMs(sid)
  const reset = canSwitchAround(stop, config) ? now : (stop.resetsAt ?? stop.at + UNKNOWN_RESET_MS)
  const earliest = Math.max(reset + buffer, now + 5_000)

  switch (config.when.kind) {
    case 'delay':
      // Counted from the stop, not from now: saving a setting later must not push the send back.
      return Math.max(stop.at + config.when.minutes * 60_000, now + 5_000)
    case 'time':
      return nextOccurrence(parseHhmm(config.when.hhmm) ?? 0, Math.max(now, reset), tzMin)
    default:
      return earliest
  }
}

/** The next try after a bounce: not before the new reset, and not before a back-off that grows each time. */
export function bounceDue(stop: Stop | null, attempts: number, now: number, sid: string): number {
  const backoff = Math.min(2 ** Math.max(attempts, 1) * 60_000, 30 * 60_000)
  const reset = stop?.resetsAt === undefined ? 0 : stop.resetsAt + RESET_BUFFER_MS + jitterMs(sid)

  return Math.max(reset, now + backoff)
}

export function pendingFor(stop: Stop, dueAt: number, attempts: number): Pending {
  return {
    dueAt,
    label: stop.label,
    type: stop.type,
    ...(stop.resetsAt === undefined ? {} : { resetsAt: stop.resetsAt }),
    ...(stop.isModelOnly ? { isModelOnly: true } : {}),
    attempts,
  }
}

// ── the transcript ──────────────────────────────────────────────────────────

/**
 * The last "hit a usage limit" row at the end of a transcript (the main conversation's, not a subagent's).
 * Only one later than `since`; otherwise null.
 * `mustBeLast`: also null when a normal reply of the model follows that row (the conversation has moved on).
 */
export function findStop(tail: string, since: number, mustBeLast = false): Stop | null {
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? ''
    const isError = line.includes('isApiErrorMessage')
    if (!isError && !(mustBeLast && line.includes('"type":"assistant"'))) {
      continue
    }
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row) || row.isSidechain === true) {
      continue
    }
    if (row.isApiErrorMessage !== true) {
      if (mustBeLast && row.type === 'assistant') {
        return null
      }
      continue
    }
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
    if (!Number.isFinite(at)) {
      continue
    }
    if (at <= since) {
      return null
    }
    if (row.error !== 'rate_limit' && row.apiErrorStatus !== 429) {
      // The last API error is not a usage limit: this stop was something else.
      return null
    }
    const params = isRecord(row.apiErrorParams) ? row.apiErrorParams.rate_limit_info : undefined
    const quota = isRecord(row.quotaLimits) ? row.quotaLimits : isRecord(params) ? params : {}
    const text = textOf(row.message)
    const named = /hit your (.+?) limit/i.exec(text)
    const type = typeof quota.rateLimitType === 'string' ? quota.rateLimitType : 'rate_limit'
    const resetsAt = typeof quota.resetsAt === 'number' && quota.resetsAt > 0 ? quota.resetsAt * 1000 : undefined

    return {
      at,
      type,
      label: named === null ? type : `${named[1]} limit`,
      ...(resetsAt === undefined ? {} : { resetsAt }),
      isModelOnly: /switch to another model/i.test(text),
    }
  }

  return null
}

function textOf(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return ''
  }

  return message.content
    .map(block => (isRecord(block) && typeof block.text === 'string' ? block.text : ''))
    .join(' ')
}

/** The text of the last reply in the main conversation, when that reply is later than `since`; else ''. */
export function lastReplyText(tail: string, since: number): string {
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? ''
    if (!line.includes('"type":"assistant"')) {
      continue
    }
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row) || row.isSidechain === true || row.type !== 'assistant') {
      continue
    }
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN

    return Number.isFinite(at) && at > since ? textOf(row.message) : ''
  }

  return ''
}

/** The last ai-title at the end of a transcript. */
export function findTitle(tail: string): string | undefined {
  const at = tail.lastIndexOf('"aiTitle"')
  if (at < 0) {
    return undefined
  }
  const start = tail.lastIndexOf('\n', at) + 1
  const end = tail.indexOf('\n', at)
  try {
    const row: unknown = JSON.parse(tail.slice(start, end < 0 ? undefined : end))

    return isRecord(row) && typeof row.aiTitle === 'string' ? row.aiTitle : undefined
  } catch {
    return undefined
  }
}

// ── what is shown ───────────────────────────────────────────────────────────

const pad = (n: number): string => String(n).padStart(2, '0')

/** Local 'HH:MM'; with 'M/D ' in front when it is not today. */
export function formatClock(ms: number, now: number, tzMin: number): string {
  const shift = tzMin * 60_000
  const d = new Date(ms + shift)
  const today = new Date(now + shift)
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
  const isSameDay =
    d.getUTCFullYear() === today.getUTCFullYear() &&
    d.getUTCMonth() === today.getUTCMonth() &&
    d.getUTCDate() === today.getUTCDate()

  return isSameDay ? time : `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${time}`
}

export function formatLeft(ms: number): string {
  if (ms <= 0) {
    return tr('now', '馬上')
  }
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) {
    return tr(`in ${minutes} min`, `${minutes} 分後`)
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 48) {
    return tr(`in ${hours} h ${minutes % 60} min`, `${hours} 小時 ${minutes % 60} 分後`)
  }

  return tr(`in ${Math.floor(hours / 24)} d ${hours % 24} h`, `${Math.floor(hours / 24)} 天 ${hours % 24} 小時後`)
}

export function describeWhen(when: When): string {
  switch (when.kind) {
    case 'time':
      return tr(`first ${when.hhmm} after the reset`, `重置後第一個 ${when.hhmm}`)
    case 'delay':
      return tr(`${when.minutes} min after the stop`, `停止後 ${when.minutes} 分鐘`)
    default:
      return tr('at the limit reset', '限額重置時')
  }
}

export const describeCount = (left: number | null): string =>
  left === null ? tr('unlimited', '不限次數') : tr(`${left} left`, `剩 ${left} 次`)

export function describeModel(config: Config): string {
  const model = config.model === '' ? tr('session model', '沿用模型') : config.model
  const effort = config.effort === '' ? '' : `/${config.effort}`

  return `${model}${effort}`
}

/** The one-line state the row and the list share. */
export function describeState(
  rec: Pick<Rec, 'enabled' | 'pending' | 'inflight' | 'runner' | 'note'>,
  now: number,
  tzMin: number,
): string {
  if (rec.runner !== undefined) {
    return tr(`continuing in the background (pid ${rec.runner.pid})`, `背景續跑中（pid ${rec.runner.pid}）`)
  }
  if (rec.inflight !== undefined) {
    return tr('auto-continue running', '自動繼續執行中')
  }
  if (rec.pending !== undefined) {
    const p = rec.pending
    const what = p.isTest === true ? tr('test', '測試') : p.isRecovery === true ? tr('rerun', '中斷補跑') : limitName(p.label)
    const clock = formatClock(p.dueAt, now, tzMin)
    const left = formatLeft(p.dueAt - now)

    return tr(
      `${what} → sends ${clock} (${left}${p.attempts > 0 ? `, bounced ${p.attempts}×` : ''})`,
      `${what} → ${clock} 送出（${left}${p.attempts > 0 ? `，已彈回 ${p.attempts} 次` : ''}）`,
    )
  }
  if (!rec.enabled) {
    return rec.note ?? tr('off', '關閉')
  }

  return tr('standing by (schedules when a limit is hit)', '待命（撞到限額才會排程）')
}

export function shortPath(cwd: string, home: string): string {
  const path = home !== '' && cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd

  return path.length > 42 ? `…${path.slice(-41)}` : path
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()

  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
