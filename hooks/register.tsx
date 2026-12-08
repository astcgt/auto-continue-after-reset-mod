import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Config, Effort, Lang, Panel, Rec, Row, Stop } from '../types'
import {
  DEFAULT_CONFIG,
  EFFORTS,
  MAX_BOUNCES,
  MODEL_CHOICES,
  NAME,
  VERSION,
  bounceDue,
  clip,
  describeCount,
  describeModel,
  describeState,
  describeWhen,
  findStop,
  findTitle,
  firstDue,
  getLang,
  langFromLocale,
  lastReplyText,
  limitName,
  normalizeConfig,
  normalizeMode,
  parseHhmm,
  pendingFor,
  setLang,
  shortPath,
  tr,
} from './core'

// What this mod does
// ──────────────────
// Every session has a row above the prompt: a switch, the state, settings, a list.
// While the switch is on and the session stops at a usage limit (5-hour / weekly / model-specific),
// the mod reads from the transcript which limit it was and when it resets, schedules a time,
// and sends the configured prompt when that time comes.
//
// State is kept in <state dir>/sessions/<session id>.json, one file per session
// (<state dir> is ~/.local/state/auto-continue unless AUTO_CONTINUE_STATE_DIR says otherwise):
//   - every session of every project can read it, which is where the list and its count come from;
//   - when the session's process is gone (window closed, the editor's remote host disposed after a
//     long disconnect, machine restarted), the background runner daemon/auto_continue_daemon.py
//     reads the same file and takes over with `claude --resume <session id> -p`.
// While the process lives the mod sends by itself; beats/<session id>.json is the heartbeat that
// tells the two apart.

type Engine = EngineInterface

type Ctx = { home: string; claudeDir: string; dir: string; sid: string; tzMin: number; localeLang: Lang }

const TICK_MS = 15_000
const TAIL_BYTES = 768 * 1024
const PERSON_KINDS: readonly string[] = ['composer', 'bridge', 'sdk', 'unclassified']

const recAtom = atom({ plugin: 'auto-continue', key: 'rec' } as const, null, { shape: 'rec-1' })
const rowsAtom = atom({ plugin: 'auto-continue', key: 'rows' } as const, [], { shape: 'rows-1' })
const panelAtom = atom({ plugin: 'auto-continue', key: 'panel' } as const, {
  isOpen: false,
  isListOpen: false,
})
const minuteAtom = atom({ plugin: 'auto-continue', key: 'minute' } as const, 0)
const langAtom = atom({ plugin: 'auto-continue', key: 'lang' } as const, 'en')
const modeRef = { plugin: 'engine', key: 'mode' } as const

// This module's own memory. A hot reload starts it over, so everything that matters is in files.
let ctx: Ctx | null = null
let isPassive = false
let timer: Timer | null = null
let ticks = 0
let isTicking = false
let isFiring = false
let lastMinute = 0
let hasWarnedDaemon = false
let chain: Promise<unknown> = Promise.resolve()

// The turn in progress (main conversation only).
let turnStartedAt = 0
let steps = 0
let isTurnOpen = false
let isExpectingTurn = false
let activeTurn: string | null = null
let override: { model: string; effort: Effort } | null = null
let lastFailureAt = 0
let lastTurnEndAt = 0
let scannedTranscript = ''
let guessedTranscript: { sid: string; path: string } | null = null
// A limit hit while the switch was off: turning it on afterwards schedules that stop at once.
let memoStop: Stop | null = null

// Text typed into the inputs and not saved yet. Not in $.state: a redraw per keystroke moves the caret.
const drafts: { prompt?: string; whenText?: string; modelText?: string } = {}

// ── environment ─────────────────────────────────────────────────────────────

// An environment variable's value; unset and empty are the same thing.
const set = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value)

async function context($: Engine): Promise<Ctx> {
  const sid = await $.session.id()
  if (ctx !== null && ctx.sid === sid) {
    return ctx
  }
  const home = ctx?.home ?? set(await $.env.get('HOME')) ?? set(await $.env.get('USERPROFILE')) ?? ''
  const claudeDir = ctx?.claudeDir ?? set(await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`
  const dir = ctx?.dir ?? set(await $.env.get('AUTO_CONTINUE_STATE_DIR')) ?? `${home}/.local/state/auto-continue`
  const tzMin = ctx?.tzMin ?? (await readTz($))
  const localeLang =
    ctx?.localeLang ??
    langFromLocale(await $.env.get('LC_ALL'), await $.env.get('LC_MESSAGES'), await $.env.get('LANG'))
  ctx = { home, claudeDir, dir, sid, tzMin, localeLang }

  return ctx
}

// The module's own environment need not be in the host's time zone, so ask the host.
async function readTz($: Engine): Promise<number> {
  try {
    const { stdout } = await $.process.run(['date', '+%z'], { timeoutMs: 5_000 })
    const m = /([+-])(\d{2})(\d{2})/.exec(stdout)
    if (m !== null) {
      return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
    }
  } catch {
    // No answer: use the module's own.
  }

  return -new Date().getTimezoneOffset()
}

// The interface language: the one chosen in <state dir>/settings.json (shared by every session and
// the background runner), else the locale's.
async function loadLang($: Engine, c: Ctx): Promise<Lang> {
  let chosen: unknown
  try {
    chosen = (JSON.parse((await readText($, `${c.dir}/settings.json`)) ?? '{}') as { lang?: unknown }).lang
  } catch {
    chosen = undefined
  }
  const next: Lang = chosen === 'zh' || chosen === 'en' ? chosen : c.localeLang
  if (next !== getLang()) {
    setLang(next)
  }
  if ((await read($, langAtom)) !== next) {
    await update($, langAtom, () => next)
  }

  return next
}

async function setLanguage($: Engine, next: Lang): Promise<void> {
  const c = await context($)
  await $.fs.write(`${c.dir}/settings.json`, `${JSON.stringify({ lang: next }, null, 1)}\n`)
  await loadLang($, c)
}

// Older engines have neither $.session.info nor $.fs.remove. These let the same mod run on both:
// the transcript is found by its path, <config dir>/projects/<cwd with dashes>/<session id>.jsonl,
// and whether the session is busy is taken from the turn events.
async function sessionInfo($: Engine, c: Ctx): Promise<{ transcriptPath: string; isIdle: boolean }> {
  try {
    const info = await $.session.info()

    return { transcriptPath: info.transcriptPath, isIdle: info.state === undefined || info.state.status === 'idle' }
  } catch {
    return { transcriptPath: await guessTranscript($, c), isIdle: !isTurnOpen }
  }
}

async function guessTranscript($: Engine, c: Ctx): Promise<string> {
  if (guessedTranscript !== null && guessedTranscript.sid === c.sid) {
    return guessedTranscript.path
  }
  const root = `${c.claudeDir}/projects`
  const cwd = await $.session.cwd()
  let path = `${root}/${cwd.replace(/[^A-Za-z0-9]/g, '-')}/${c.sid}.jsonl`
  try {
    if (!(await $.fs.exists(path))) {
      // The working directory changed on the way: look for this session's file in every project folder.
      for (const entry of await $.fs.list(root)) {
        const candidate = `${root}/${entry.name}/${c.sid}.jsonl`
        if (await $.fs.exists(candidate)) {
          path = candidate
          break
        }
      }
    }
    if (await $.fs.exists(path)) {
      guessedTranscript = { sid: c.sid, path }
    }
  } catch {
    // Not found: go with the derived path.
  }

  return path
}

async function removeFile($: Engine, path: string): Promise<void> {
  try {
    await $.fs.remove(path)
  } catch {
    await $.process.run(['rm', '-f', '--', path], { timeoutMs: 5_000 }).catch(() => undefined)
  }
}

const recPath = (c: Ctx, sid: string): string => `${c.dir}/sessions/${sid}.json`

async function readText($: Engine, path: string): Promise<string | null> {
  try {
    return (await $.fs.exists(path)) ? await $.fs.read(path) : null
  } catch {
    return null
  }
}

async function loadRec($: Engine, c: Ctx, sid: string = c.sid): Promise<Rec | null> {
  const text = await readText($, recPath(c, sid))
  if (text === null || text.trim() === '') {
    return null
  }
  try {
    const x = JSON.parse(text) as Partial<Rec>
    // The file's name is the session id; a record that says otherwise is not one of ours.
    if (x.v !== 1 || x.sid !== sid || !/^[A-Za-z0-9][\w-]{0,127}$/.test(sid)) {
      return null
    }

    return {
      v: 1,
      sid: x.sid,
      cwd: x.cwd ?? '',
      transcript: x.transcript ?? '',
      title: x.title ?? '',
      enabled: x.enabled === true,
      config: normalizeConfig(x.config),
      left: typeof x.left === 'number' ? x.left : null,
      mode: normalizeMode(x.mode),
      model: x.model ?? '',
      ...(x.owner === undefined ? {} : { owner: x.owner }),
      ...(x.pending === undefined ? {} : { pending: x.pending }),
      ...(x.inflight === undefined ? {} : { inflight: x.inflight }),
      ...(x.runner === undefined ? {} : { runner: x.runner }),
      ...(x.handledStopAt === undefined ? {} : { handledStopAt: x.handledStopAt }),
      ...(x.note === undefined ? {} : { note: x.note }),
      log: Array.isArray(x.log) ? x.log : [],
      updatedAt: x.updatedAt ?? 0,
    }
  } catch {
    return null
  }
}

async function loadDefaults($: Engine, c: Ctx): Promise<Config> {
  const text = await readText($, `${c.dir}/defaults.json`)
  if (text === null) {
    return { ...DEFAULT_CONFIG }
  }
  try {
    return normalizeConfig(JSON.parse(text))
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

async function blankRec($: Engine, c: Ctx): Promise<Rec> {
  const config = await loadDefaults($, c)
  const info = await sessionInfo($, c)

  return {
    v: 1,
    sid: c.sid,
    cwd: await $.session.cwd(),
    transcript: info.transcriptPath,
    title: '',
    enabled: false,
    config,
    left: config.count === 0 ? null : config.count,
    mode: 'default',
    model: '',
    log: [],
    updatedAt: 0,
  }
}

// Every change to a record is: read the file → change → write back, one at a time (events and the
// timer interleave). Another session may have changed this record from its list ("cancel"), so a
// value held in memory must never be written back over the file.
function mutate($: Engine, change: (rec: Rec, now: number) => void, sid?: string): Promise<Rec | null> {
  const run = async (): Promise<Rec | null> => {
    const c = await context($)
    const target = sid ?? c.sid
    const rec = (await loadRec($, c, target)) ?? (target === c.sid ? await blankRec($, c) : null)
    if (rec === null) {
      return null
    }
    const now = await $.clock.now()
    change(rec, now)
    rec.updatedAt = now
    rec.log = rec.log.slice(-12)
    await $.fs.write(recPath(c, target), `${JSON.stringify(rec, null, 1)}\n`)
    await syncMarker($, c, rec)
    if (target === c.sid) {
      await update($, recAtom, () => rec)
    }

    return rec
  }
  const next = chain.then(run, run)
  chain = next.catch(() => undefined)

  return next
}

// pending/<session id>.json exists only while a continue is really scheduled or running.
// A host that shuts down when idle can watch this folder to know that something is still waiting.
async function syncMarker($: Engine, c: Ctx, rec: Rec): Promise<void> {
  const path = `${c.dir}/pending/${rec.sid}.json`
  const isWaiting = rec.pending !== undefined || rec.inflight !== undefined || rec.runner !== undefined
  try {
    if (isWaiting) {
      await $.fs.write(path, `${JSON.stringify({ sid: rec.sid, dueAt: rec.pending?.dueAt ?? 0 })}\n`)
    } else if (await $.fs.exists(path)) {
      await removeFile($, path)
    }
  } catch {
    // The marker only matters to such a host; a broken one must not stop the real work.
  }
}

async function beat($: Engine, c: Ctx): Promise<void> {
  try {
    await $.fs.write(`${c.dir}/beats/${c.sid}.json`, `${JSON.stringify({ at: await $.clock.now() })}\n`)
  } catch {
    // The next beat will do.
  }
}

async function readTail($: Engine, path: string): Promise<string> {
  if (path === '') {
    return ''
  }
  try {
    const { size } = await $.fs.stat(path)

    return await $.fs.read(path, { offset: Math.max(0, size - TAIL_BYTES), length: TAIL_BYTES })
  } catch {
    return ''
  }
}

// The row is not always on disk yet when the turn ends, so look a few times.
async function detectStop($: Engine, since: number, mustBeLast: boolean): Promise<Stop | null> {
  const { transcriptPath } = await sessionInfo($, await context($))
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const stop = findStop(await readTail($, transcriptPath), since, mustBeLast)
    if (stop !== null || mustBeLast) {
      return stop
    }
    await $.clock.sleep(400)
  }

  return null
}

// The session's permission mode right now; undefined when the engine does not say.
async function readMode($: Engine): Promise<string | undefined> {
  try {
    return normalizeMode((await $.state.get(modeRef)).value)
  } catch {
    return undefined
  }
}

// The facts written down when the session is armed: the background runner reopens the same session from them.
async function sessionFacts($: Engine, c: Ctx): Promise<Partial<Rec>> {
  const info = await sessionInfo($, c)
  const cwd = await $.session.cwd()
  const tail = await readTail($, info.transcriptPath)
  const facts: Partial<Rec> = {
    cwd,
    transcript: info.transcriptPath,
    title: findTitle(tail) ?? cwd.split('/').pop() ?? '',
    model: await $.session.model().catch(() => ''),
  }
  facts.mode = (await readMode($)) ?? 'default'
  const pid = await ownPid($, c)
  facts.owner = { ...(pid === undefined ? {} : { pid }), at: await $.clock.now() }

  return facts
}

// Claude Code itself registers every live session in <config dir>/sessions/<pid>.json.
async function ownPid($: Engine, c: Ctx): Promise<number | undefined> {
  try {
    const dir = `${c.claudeDir}/sessions`
    for (const entry of await $.fs.list(dir)) {
      if (!entry.name.endsWith('.json')) {
        continue
      }
      const text = await readText($, `${dir}/${entry.name}`)
      const row = text === null ? null : (JSON.parse(text) as { pid?: number; sessionId?: string })
      if (row !== null && row.sessionId === c.sid && typeof row.pid === 'number') {
        return row.pid
      }
    }
  } catch {
    // That folder is internal to Claude Code; when it cannot be read the heartbeat alone has to do.
  }

  return undefined
}

// ── the background runner ───────────────────────────────────────────────────

function warnDaemon($: Engine, why: string): void {
  if (hasWarnedDaemon) {
    return
  }
  hasWarnedDaemon = true
  $.ui.toast(
    tr(
      `Auto-continue: the background runner did not start (${clip(why, 80)}). Sessions continue only while their window is open.`,
      `Auto-continue：背景程式沒有起來（${clip(why, 80)}），視窗關掉後不會接手`,
    ),
  )
}

// Whether the runner of this version is running: its pid file names a process that is really it
// (after a restart of the machine the same pid may belong to something else).
async function isDaemonAlive($: Engine, c: Ctx): Promise<boolean> {
  try {
    const [pid, version] = ((await readText($, `${c.dir}/daemon.pid`)) ?? '').trim().split(/\s+/)
    if (pid === undefined || !/^\d+$/.test(pid) || version !== VERSION) {
      return false
    }
    const cmdline = `/proc/${pid}/cmdline`

    return (await $.fs.exists(cmdline)) && (await $.fs.read(cmdline)).includes('auto_continue_daemon')
  } catch {
    return false
  }
}

async function ensureDaemon($: Engine, c: Ctx): Promise<void> {
  try {
    if (await isDaemonAlive($, c)) {
      return
    }
    const script = `${$.plugin.root}/daemon/auto_continue_daemon.py`
    // --detach: the runner leaves this session's process group and outlives the session.
    // A second instance for the same state folder exits at once, so asking again is harmless.
    const { exitCode, stderr } = await $.process.run(
      [
        '/bin/sh',
        '-c',
        'mkdir -p "$2" && chmod 700 "$2" && PY=$(command -v python3 || echo /usr/bin/python3) && exec "$PY" -I "$1" --state "$2" --detach',
        'sh',
        script,
        c.dir,
      ],
      { timeoutMs: 15_000 },
    )
    if (exitCode !== 0) {
      warnDaemon($, stderr.trim() === '' ? `exit ${exitCode}` : stderr)
    }
  } catch (error) {
    warnDaemon($, String(error))
  }
}

// ── the list ────────────────────────────────────────────────────────────────

async function refreshRows($: Engine, c: Ctx): Promise<Row[]> {
  const now = await $.clock.now()
  const rows: Row[] = []
  let entries: { name: string }[] = []
  try {
    entries = await $.fs.list(`${c.dir}/sessions`)
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) {
      continue
    }
    const rec = await loadRec($, c, entry.name.slice(0, -5))
    if (rec === null || !rec.enabled) {
      continue
    }
    let isLive = rec.sid === c.sid
    if (!isLive) {
      try {
        const beatPath = `${c.dir}/beats/${rec.sid}.json`
        isLive = (await $.fs.exists(beatPath)) && now - (await $.fs.stat(beatPath)).mtimeMs < 100_000
      } catch {
        isLive = false
      }
    }
    rows.push({
      sid: rec.sid,
      title: rec.title,
      cwd: rec.cwd,
      isSelf: rec.sid === c.sid,
      isLive,
      left: rec.left,
      config: rec.config,
      ...(rec.pending === undefined ? {} : { pending: rec.pending }),
      isRunning: rec.inflight !== undefined || rec.runner !== undefined,
      ...(rec.note === undefined ? {} : { note: rec.note }),
    })
  }
  rows.sort((a, b) => (a.pending?.dueAt ?? Infinity) - (b.pending?.dueAt ?? Infinity))
  if (JSON.stringify(rows) !== JSON.stringify(await read($, rowsAtom))) {
    await update($, rowsAtom, () => rows)
  }

  return rows
}

// ── sending ─────────────────────────────────────────────────────────────────

async function fire($: Engine, c: Ctx, rec: Rec): Promise<void> {
  const pending = rec.pending
  if (isFiring || pending === undefined || (!rec.enabled && pending.isTest !== true)) {
    return
  }
  // Someone is using the session (a turn is running, an approval is waiting): not now, look again next tick.
  if (!(await sessionInfo($, c)).isIdle) {
    return
  }
  isFiring = true
  try {
    const text = rec.config.prompt
    override = { model: rec.config.model, effort: rec.config.effort }
    await mutate($, (r, now) => {
      r.inflight = { at: now, via: 'session' }
    })
    const slash = /^\/([\w:-]+)\s*([\s\S]*)$/.exec(text.trim())
    if (slash !== null) {
      // prompt.submit takes no text that starts with a slash: a slash command goes through command.run.
      // One that starts a turn is settled when that turn ends, like a prompt; one that only shows
      // something has run by now and is settled after a moment.
      isExpectingTurn = true
      await $.command.run({ command: slash[1] ?? '', args: slash[2] ?? '' })
      $.clock.after(5_000, () => {
        guard($, () => settleCommand($, c))
      })

      return
    }
    isExpectingTurn = true
    const sent = await $.prompt.submit({ text, asUser: true })
    if (sent.drop !== undefined) {
      isExpectingTurn = false
      const why = clip(sent.drop, 60)
      await mutate($, (r, now) => {
        r.inflight = undefined
        settleBounce(r, now, c, null, tr(`not accepted: ${why}`, `沒送進去：${why}`))
      })
    }
  } catch (error) {
    isExpectingTurn = false
    const why = clip(String(error), 60)
    await mutate($, (r, now) => {
      r.inflight = undefined
      settleBounce(r, now, c, null, tr(`send failed: ${why}`, `送出失敗：${why}`))
    })
  } finally {
    isFiring = false
  }
}

async function settleCommand($: Engine, c: Ctx): Promise<void> {
  if (!isExpectingTurn) {
    return
  }
  isExpectingTurn = false
  await mutate($, (r, now) => {
    if (r.inflight?.via === 'session') {
      settleRan(r, now, c, null, 'session')
    }
  })
}

// The continued turn really ran: take one off the count and, while some are left, see about the next.
function settleRan(rec: Rec, now: number, c: Ctx, stop: Stop | null, via: 'session' | 'headless'): void {
  const was = rec.pending
  const isFree = was?.isTest === true || was?.isRecovery === true
  const label = was?.label ?? '?'
  rec.inflight = undefined
  rec.pending = undefined
  if (!isFree && rec.left !== null) {
    rec.left = Math.max(rec.left - 1, 0)
  }
  rec.log.push({
    at: now,
    via,
    what: was?.isTest === true ? tr('test sent', '測試送出') : tr(`auto-continued (${label})`, `自動繼續（${limitName(label)}）`),
  })
  if (stop !== null) {
    rec.handledStopAt = stop.at
  }
  if (!rec.enabled) {
    return
  }
  if (rec.left === 0) {
    rec.enabled = false
    rec.note =
      stop === null
        ? tr('count used up, switched off', '次數用完，已關閉')
        : tr(`count used up, switched off (then hit the ${stop.label} again)`, `次數用完，已關閉（最後又撞到 ${limitName(stop.label)}）`)

    return
  }
  if (stop !== null) {
    rec.pending = pendingFor(stop, firstDue(stop, rec.config, now, c.sid, c.tzMin), 0)
  }
}

// The send came straight back off a limit (or never went in): not counted, tried again later.
function settleBounce(rec: Rec, now: number, c: Ctx, stop: Stop | null, why: string): void {
  const was = rec.pending
  rec.inflight = undefined
  if (stop !== null) {
    rec.handledStopAt = stop.at
  }
  if (was?.isTest === true) {
    rec.pending = undefined
    rec.note = tr(`the test did not work: ${why}`, `測試沒有成功：${why}`)

    return
  }
  if (!rec.enabled) {
    // Switched off while the continue was on its way: nothing is tried again.
    rec.pending = undefined

    return
  }
  const attempts = (was?.attempts ?? 0) + 1
  if (attempts >= MAX_BOUNCES) {
    rec.pending = undefined
    rec.enabled = false
    rec.note = tr(`failed ${attempts} times in a row (${why}), switched off`, `連續 ${attempts} 次沒成功（${why}），已關閉`)

    return
  }
  const basis: Stop = stop ?? {
    at: now,
    type: was?.type ?? 'rate_limit',
    label: was?.label ?? 'rate limit',
    ...(was?.resetsAt === undefined ? {} : { resetsAt: was.resetsAt }),
    isModelOnly: false,
  }
  rec.pending = {
    ...pendingFor(basis, bounceDue(stop, attempts, now, c.sid), attempts),
    ...(was?.isRecovery === true ? { isRecovery: true } : {}),
  }
  rec.log.push({ at: now, via: 'session', what: tr(`bounced (${why})`, `彈回（${why}）`) })
}

type TurnEnd = { turnId: string; reason: string; answer: string; startedAt: number; steps: number; wasOurs: boolean }

async function onTurnEnd($: Engine, t: TurnEnd): Promise<void> {
  const c = await context($)
  const existing = await loadRec($, c)
  const wasOurs = t.wasOurs || existing?.inflight?.via === 'session'
  const looksLimited =
    t.reason === 'error' || lastFailureAt >= t.startedAt || /hit your .{1,40} limit/i.test(t.answer)
  let stop: Stop | null = null
  if (looksLimited) {
    stop = await detectStop($, Math.max(t.startedAt - 5_000, existing?.handledStopAt ?? 0), false)
    if (stop === null && lastFailureAt >= t.startedAt) {
      // A rate-limit error, but the transcript has no row with a reset time for it.
      stop = { at: await $.clock.now(), type: 'rate_limit', label: 'rate limit', isModelOnly: false }
    }
  }
  if (!wasOurs && (existing === null || !existing.enabled)) {
    // Not armed: only remember it, so that turning the switch on schedules it at once.
    memoStop = stop

    return
  }
  // "There's an issue with the selected model": said in the turn's answer, or (older engines) only in
  // the reply row the engine wrote to the transcript.
  const REFUSED = /issue with the selected model/i
  let isModelRefused = REFUSED.test(t.answer)
  if (wasOurs && !isModelRefused && stop === null && (existing?.config.model ?? '') !== '') {
    const { transcriptPath } = await sessionInfo($, c)
    isModelRefused = REFUSED.test(lastReplyText(await readTail($, transcriptPath), t.startedAt - 5_000))
  }
  // The permission mode may have changed since the session was armed: a headless continue of this
  // stop runs in the mode the session has now.
  const mode = stop === null ? undefined : await readMode($)
  const after = await mutate($, (rec, now) => {
    if (wasOurs) {
      const ranFor = now - (rec.inflight?.at ?? now)
      const isAtOnce = t.steps <= 1 && ranFor < 120_000
      if (rec.config.model !== '' && isModelRefused && isAtOnce) {
        // The chosen model is not usable for this account (or this engine version): not counted,
        // sent once more on the session's own model. Only a turn that ended at once is read this
        // way: a long reply that happens to quote the message is a reply.
        const refused = clip(rec.config.model, 40)
        rec.config = { ...rec.config, model: '' }
        settleBounce(
          rec,
          now,
          c,
          null,
          tr(`model "${refused}" is not usable, back to the session's model`, `模型「${refused}」不能用，改回沿用 session 的模型`),
        )

        return
      }
      if (stop !== null && isAtOnce) {
        settleBounce(rec, now, c, stop, tr(`hit the ${stop.label} again`, `又撞到 ${limitName(stop.label)}`))
      } else if (stop === null && t.reason === 'error' && isAtOnce) {
        // Failed at once for another reason (the API was overloaded, the network was down): not counted.
        settleBounce(rec, now, c, null, tr('the turn failed at once', '那一回合一開始就失敗了'))
      } else {
        settleRan(rec, now, c, stop, 'session')
      }
      if (mode !== undefined && rec.pending !== undefined) {
        rec.mode = mode
      }

      return
    }
    if (stop !== null) {
      // A stop made up for want of its row (no reset time) marks nothing as handled and replaces
      // nothing: when the row does reach the transcript, the tick schedules it properly.
      const hasRow = stop.resetsAt !== undefined
      if (hasRow) {
        rec.handledStopAt = stop.at
      }
      if (mode !== undefined) {
        rec.mode = mode
      }
      if ((rec.left === null || rec.left > 0) && (hasRow || rec.pending === undefined)) {
        rec.pending = pendingFor(stop, firstDue(stop, rec.config, now, c.sid, c.tzMin), 0)
        rec.note = undefined
      }
    }
  })
  if (after?.pending !== undefined && stop !== null) {
    $.ui.toast(`Auto-continue: ${describeState(after, await $.clock.now(), c.tzMin)}`)
    await ensureDaemon($, c)
  } else if (after !== null && after !== undefined && !after.enabled && after.note !== undefined) {
    $.ui.toast(`Auto-continue: ${after.note}`)
  }
  await refreshRows($, c)
}

// The second way a stop is noticed, independent of the turn events: an armed, idle session whose
// transcript ends at a limit row that nothing has dealt with. It covers a stop whose turn event was
// missed or said nothing of a limit, a row that reached the file late, and an engine that reports
// such a stop in another way. The background runner makes the same check for sessions without a process.
async function catchStop($: Engine, c: Ctx, rec: Rec): Promise<void> {
  const info = await sessionInfo($, c)
  if (!info.isIdle || info.transcriptPath === '') {
    return
  }
  let seen = ''
  try {
    const { size, mtimeMs } = await $.fs.stat(info.transcriptPath)
    seen = `${c.sid}:${size}:${mtimeMs}:${rec.handledStopAt ?? 0}:${rec.pending?.dueAt ?? 0}`
  } catch {
    return
  }
  if (seen === scannedTranscript) {
    return
  }
  scannedTranscript = seen
  const stop = findStop(await readTail($, info.transcriptPath), rec.handledStopAt ?? 0, true)
  if (stop === null) {
    return
  }
  const mode = await readMode($)
  const after = await mutate($, (r, now) => {
    const isOpen = r.pending === undefined || isPlaceholder(r.pending)
    if (!r.enabled || !isOpen || r.inflight !== undefined || r.runner !== undefined) {
      return
    }
    if ((r.left !== null && r.left <= 0) || stop.at <= (r.handledStopAt ?? 0)) {
      return
    }
    r.handledStopAt = stop.at
    r.pending = pendingFor(stop, firstDue(stop, r.config, now, c.sid, c.tzMin), 0)
    r.note = undefined
    if (mode !== undefined) {
      r.mode = mode
    }
  })
  if (after?.pending !== undefined && after.handledStopAt === stop.at) {
    $.ui.toast(`Auto-continue: ${describeState(after, await $.clock.now(), c.tzMin)}`)
    await ensureDaemon($, c)
    await refreshRows($, c)
  }
}

// A pending made up for a limit error whose row was not in the transcript: it has no reset time.
const isPlaceholder = (p: NonNullable<Rec['pending']>): boolean =>
  p.type === 'rate_limit' && p.resetsAt === undefined && p.attempts === 0 && p.isTest !== true && p.isRecovery !== true

// ── the timer ───────────────────────────────────────────────────────────────

async function onTick($: Engine): Promise<void> {
  if (isTicking || isPassive) {
    return
  }
  isTicking = true
  try {
    ticks += 1
    const c = await context($)
    const now = await $.clock.now()
    const rec = await loadRec($, c)
    const shown = await read($, recAtom)
    if ((rec?.updatedAt ?? -1) !== (shown?.updatedAt ?? -1) || (rec?.sid ?? '') !== (shown?.sid ?? '')) {
      await update($, recAtom, () => rec)
    }
    if (ticks % 240 === 0) {
      // Daylight saving time may have begun or ended since the session started.
      c.tzMin = await readTz($)
    }
    if (rec !== null && (rec.enabled || rec.pending !== undefined || rec.runner !== undefined)) {
      if (ticks % 2 === 1) {
        await beat($, c)
      }
      // A headless run left in the record is the runner's to finish or to clear: keep the runner up.
      const isRunnersTurn = rec.runner !== undefined || rec.inflight?.via === 'headless'
      if (ticks % 20 === 1 || (isRunnersTurn && ticks % 4 === 1)) {
        await ensureDaemon($, c)
      }
      const isDue = rec.pending !== undefined && rec.pending.dueAt <= now
      if (isDue && rec.inflight === undefined && rec.runner === undefined) {
        await fire($, c, rec)
      } else if (
        rec.enabled &&
        (rec.pending === undefined || isPlaceholder(rec.pending)) &&
        rec.inflight === undefined &&
        rec.runner === undefined &&
        (rec.left === null || rec.left > 0) &&
        !isTurnOpen &&
        now - lastTurnEndAt > 8_000
      ) {
        await catchStop($, c, rec)
      }
    }
    const minute = Math.floor(now / 60_000)
    if (minute !== lastMinute && rec?.pending !== undefined) {
      lastMinute = minute
      await update($, minuteAtom, () => minute)
    }
    if (ticks % 4 === 1) {
      await loadLang($, c)
      await refreshRows($, c)
    }
    if (ticks % 20 === 0 && (await read($, rowsAtom)).some(row => !row.isSelf)) {
      // Another session is armed and its process may be gone: make sure the runner is alive.
      await ensureDaemon($, c)
    }
  } catch {
    // One bad tick does not matter; the next one comes.
  } finally {
    isTicking = false
  }
}

function ensureTick($: Engine): void {
  if (timer !== null || isPassive) {
    return
  }
  timer = $.clock.every(TICK_MS, () => {
    void onTick($)
  })
  void onTick($)
}

// ── what a person presses ───────────────────────────────────────────────────

const guard = ($: Engine, work: () => Promise<unknown>): void => {
  void work().catch((error: unknown) => {
    $.ui.toast(`Auto-continue: ${clip(String(error), 100)}`)
  })
}

async function setEnabled($: Engine, isOn: boolean): Promise<Rec | null> {
  const c = await context($)
  const facts = isOn ? await sessionFacts($, c) : {}
  // Armed after the limit was already hit: find that row (no successful reply may follow it).
  // The transcript decides; what was remembered is used only for "a limit, but no row for it".
  const remembered = memoStop?.resetsAt === undefined ? memoStop : null
  const stop = isOn ? ((await detectStop($, 0, true)) ?? remembered) : null
  const rec = await mutate($, (r, now) => {
    const wasOn = r.enabled
    Object.assign(r, facts)
    r.enabled = isOn
    r.note = undefined
    if (isOn && !wasOn) {
      // Armed anew: a stop the session is still standing at counts again, even one dealt with before
      // (the count ran out on it, or its continue was cancelled).
      r.handledStopAt = undefined
    }
    if (!isOn) {
      if (r.inflight === undefined) {
        r.pending = undefined
      }

      return
    }
    r.left = r.config.count === 0 ? null : r.config.count
    if (stop !== null && r.pending === undefined && stop.at > (r.handledStopAt ?? 0)) {
      r.pending = pendingFor(stop, firstDue(stop, r.config, now, c.sid, c.tzMin), 0)
      r.handledStopAt = stop.at
    }
  })
  memoStop = null
  if (isOn) {
    await beat($, c)
    await ensureDaemon($, c)
  }
  await refreshRows($, c)

  return rec
}

async function setConfig($: Engine, patch: Partial<Config>): Promise<void> {
  const c = await context($)
  await mutate($, (r, now) => {
    r.config = normalizeConfig({ ...r.config, ...patch })
    if (patch.count !== undefined) {
      r.left = r.config.count === 0 ? null : r.config.count
    }
    const p = r.pending
    if (p !== undefined && p.isTest !== true && p.isRecovery !== true && p.attempts === 0) {
      // The time or the model changed: the send already scheduled is worked out again.
      const stop: Stop = {
        at: r.handledStopAt ?? now,
        type: p.type,
        label: p.label,
        ...(p.resetsAt === undefined ? {} : { resetsAt: p.resetsAt }),
        isModelOnly: p.isModelOnly === true,
      }
      r.pending = pendingFor(stop, firstDue(stop, r.config, now, c.sid, c.tzMin), 0)
    }
  })
  await refreshRows($, c)
}

// Save, with the rest, what was typed into the inputs without pressing Enter.
// Resolves to a message when something typed is not valid, else null.
async function saveDrafts($: Engine): Promise<string | null> {
  const patch: Partial<Config> = {}
  const current = (await read($, recAtom))?.config ?? DEFAULT_CONFIG
  if (drafts.prompt !== undefined && drafts.prompt.trim() !== '') {
    patch.prompt = drafts.prompt
  }
  if (drafts.modelText !== undefined && drafts.modelText.trim() !== '') {
    patch.model = drafts.modelText.trim()
  }
  if (drafts.whenText !== undefined) {
    if (current.when.kind === 'time') {
      if (parseHhmm(drafts.whenText) === null) {
        return tr(
          `The time must be HH:MM (for example 03:05); got "${drafts.whenText}"`,
          `時刻要寫成 HH:MM（例如 03:05），收到的是「${drafts.whenText}」`,
        )
      }
      patch.when = { kind: 'time', hhmm: drafts.whenText }
    } else if (current.when.kind === 'delay') {
      const minutes = Number(drafts.whenText)
      if (!Number.isFinite(minutes) || minutes <= 0) {
        return tr(
          `The delay must be a number of minutes (for example 10); got "${drafts.whenText}"`,
          `延遲要寫分鐘數（例如 10），收到的是「${drafts.whenText}」`,
        )
      }
      patch.when = { kind: 'delay', minutes }
    }
  }
  delete drafts.prompt
  delete drafts.modelText
  delete drafts.whenText
  await setConfig($, patch)

  return null
}

// A test never takes the place of a continue that is scheduled or running: that one would be lost.
// Returns what to tell the person.
async function scheduleTest($: Engine): Promise<string> {
  const c = await context($)
  const facts = await sessionFacts($, c)
  let busy: Rec | null = null
  const after = await mutate($, (r, now) => {
    const isReal = r.pending !== undefined && r.pending.isTest !== true
    if (isReal || r.inflight !== undefined || r.runner !== undefined) {
      busy = { ...r }
      return
    }
    Object.assign(r, facts)
    r.pending = { dueAt: now + 10_000, label: 'test', type: 'test', attempts: 0, isTest: true }
    r.note = undefined
  })
  const text =
    busy !== null && after !== null
      ? tr(
          `No test now: ${describeState(after, await $.clock.now(), c.tzMin)}. A test would replace it.`,
          `現在不能測試：${describeState(after, await $.clock.now(), c.tzMin)}，測試會把它蓋掉。`,
        )
      : tr(
          'A test is sent in 10 seconds (once the session is idle). It is not counted.',
          '10 秒後（session 閒置時）會送出一次測試，不扣次數。',
        )
  $.ui.toast(`Auto-continue: ${text}`)

  return text
}

async function cancelOther($: Engine, sid: string): Promise<void> {
  const c = await context($)
  if (sid === c.sid) {
    await setEnabled($, false)

    return
  }
  await mutate(
    $,
    r => {
      r.enabled = false
      if (r.inflight === undefined && r.runner === undefined) {
        r.pending = undefined
      }
      r.note = tr("cancelled from another session's list", '從別的 session 的清單取消')
    },
    sid,
  )
  await refreshRows($, c)
}

const setPanel = ($: Engine, change: (panel: Panel) => Panel): void => {
  guard($, async () => {
    const panel = await update($, panelAtom, change)
    if (panel.isListOpen) {
      await refreshRows($, await context($))
    }
  })
}

const pickState = (row: Row): Pick<Rec, 'pending' | 'inflight' | 'note'> => ({
  ...(row.pending === undefined ? {} : { pending: row.pending }),
  ...(row.isRunning ? { inflight: { at: 0, via: 'session' as const } } : {}),
  ...(row.note === undefined ? {} : { note: row.note }),
})

const liveness = (row: Row): string =>
  row.isLive ? tr('window alive', '視窗在線') : tr('process gone (the runner takes over)', '程序不在（背景接手）')

// ── events ──────────────────────────────────────────────────────────────────

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    try {
      // A headless continue of the background runner loads this mod too: that run is accounted for
      // by the runner itself, so here the mod does nothing at all.
      isPassive = (await $.env.get('AUTO_CONTINUE_HEADLESS')) === '1'
      if (isPassive) {
        return started
      }
      const c = await context($)
      await loadLang($, c)
      await $.command.register({
        name: 'auto-continue',
        description: tr(
          'Auto continue after a usage limit resets: on / off / status / list / test / lang (no argument = status)',
          'Auto continue：on / off / status / list / test / lang（不帶參數＝status）',
        ),
        argumentHint: '[on|off|status|list|test|lang en|lang zh]',
        immediate: true,
      })
      const rec = await loadRec($, c)
      const isReload = (await read($, recAtom)) !== null
      if (rec !== null) {
        if (rec.inflight?.via === 'session' && !isReload) {
          // A new process finds "the previous process's auto-continue still running": that turn went
          // away with the old process.
          await mutate($, r => {
            r.inflight = undefined
            if (r.pending !== undefined && r.pending.isRecovery !== true) {
              r.pending = undefined
            }
            r.note = tr(
              'the last auto-continue was cut off when its process ended (window reloaded or closed)',
              '上一次自動繼續跑到一半時程序結束了（視窗重載或關閉）',
            )
          })
        } else {
          await update($, recAtom, () => rec)
        }
        if (rec.enabled) {
          const facts = await sessionFacts($, c)
          await mutate($, r => {
            r.owner = facts.owner
          })
          ensureTick($)
        }
      }
      if (e.surface !== null) {
        ensureTick($)
      }
      // After a machine restart the runner is gone: while any session at all is armed, whichever
      // session starts next wakes it, and it catches up.
      if ((await refreshRows($, c)).length > 0) {
        await ensureDaemon($, c)
      }
    } catch (error) {
      const why = clip(String(error), 100)
      $.ui.toast(tr(`Auto-continue failed to start: ${why}`, `Auto-continue 啟動時出錯：${why}`))
    }

    return started
  })

  on('session.end', async ($, e, next) => {
    try {
      if (!isPassive && ctx !== null) {
        const c = { ...ctx, sid: e.sessionId }
        const rec = await loadRec($, c)
        const isOver = e.reason === 'clear'
        if (rec !== null && (isOver || (!rec.enabled && rec.pending === undefined))) {
          // After /clear that conversation does not come back; a record that is not armed need not stay either.
          await removeFile($, recPath(c, e.sessionId))
          await removeFile($, `${c.dir}/pending/${e.sessionId}.json`)
          await removeFile($, `${c.dir}/beats/${e.sessionId}.json`)
        }
        if (isOver) {
          await update($, recAtom, () => null)
          memoStop = null
        }
      }
    } catch {
      // A failed clean-up must not hold up the end; the runner removes records nobody wants.
    }

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const sent = await next(e)
    try {
      const isPerson = PERSON_KINDS.includes(e.origin.kind) && e.command === undefined && e.isMeta !== true
      if (!isPassive && isPerson && sent.drop === undefined) {
        const shown = await read($, recAtom)
        if (shown?.pending !== undefined && shown.pending.isTest !== true && shown.inflight === undefined) {
          // The person took over: the scheduled send is void. If this turn hits a limit it is scheduled anew.
          await mutate($, r => {
            if (r.pending !== undefined && r.pending.isTest !== true && r.inflight === undefined) {
              r.pending = undefined
            }
          })
        }
      }
    } catch {
      // Only listening.
    }

    return sent
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && !isPassive) {
      turnStartedAt = await $.clock.now()
      isTurnOpen = true
      steps = 0
      activeTurn = isExpectingTurn ? e.turnId : null
      isExpectingTurn = false
    }

    return next(e)
  })

  // Every step of the continued turn runs on the configured model / effort
  // (a rewrite covers one step only, so each step is rewritten).
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && activeTurn !== null && e.turnId === activeTurn) {
      steps += 1
      const model = override?.model ?? ''
      const effort = override?.effort ?? ''
      if (model !== '' || effort !== '') {
        return yield* next({
          ...e,
          ...(model === '' ? {} : { model }),
          ...(effort === '' ? {} : { effort }),
        })
      }
    }

    return yield* next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    if (e.error === 'rate_limit' && !isPassive) {
      lastFailureAt = await $.clock.now()
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && !isPassive) {
      const t: TurnEnd = {
        turnId: e.turnId,
        reason: e.reason,
        answer: e.answer.slice(0, 400),
        startedAt: turnStartedAt,
        steps,
        wasOurs: activeTurn !== null && activeTurn === e.turnId,
      }
      activeTurn = null
      isTurnOpen = false
      lastTurnEndAt = await $.clock.now()
      // Done after this event: the transcript has to reach the disk, and this hook's time is not ours to spend.
      $.clock.after(300, () => {
        guard($, () => onTurnEnd($, t))
      })
    }

    return done
  })

  on('command.run', { command: 'auto-continue' }, async ($, e) => {
    const c = await context($)
    await loadLang($, c)
    const arg = e.args.trim().toLowerCase().replace(/\s+/g, ' ')
    const now = await $.clock.now()
    if (arg === 'on' || arg === 'off') {
      const rec = await setEnabled($, arg === 'on')
      ensureTick($)
      const state = rec === null ? '' : describeState(rec, now, c.tzMin)

      return {
        text:
          arg === 'on'
            ? tr(`Auto-continue is on. ${state}`, `Auto-continue 已開啟。${state}`)
            : tr('Auto-continue is off.', 'Auto-continue 已關閉。'),
      }
    }
    if (arg === 'test') {
      const text = await scheduleTest($)
      ensureTick($)

      return { text }
    }
    if (arg === 'lang en' || arg === 'lang zh') {
      await setLanguage($, arg === 'lang zh' ? 'zh' : 'en')

      return { text: tr('Language: English', '語言：繁體中文') }
    }
    if (arg === 'list') {
      const rows = await refreshRows($, c)
      const lines = rows.map(
        row =>
          `- ${row.isSelf ? tr('(this session) ', '（本 session）') : ''}${row.title || row.sid.slice(0, 8)} · ${shortPath(row.cwd, c.home)}\n` +
          `  ${describeWhen(row.config.when)} · ${describeCount(row.left)} · ${describeModel(row.config)} · ` +
          `${describeState({ enabled: true, ...pickState(row) }, now, c.tzMin)} · ${liveness(row)}`,
      )
      const heading = tr(`Sessions with auto continue armed: ${rows.length}`, `掛著 auto continue 的 session：${rows.length} 個`)

      return { text: `${heading}\n${lines.join('\n')}` }
    }
    const rec = (await loadRec($, c)) ?? (await blankRec($, c))
    const isQuiet = !rec.enabled && rec.pending === undefined && rec.inflight === undefined && rec.note === undefined

    return {
      text:
        `Auto-continue: ${rec.enabled ? tr('on', '開') : tr('off', '關')}${isQuiet ? '' : ` · ${describeState(rec, now, c.tzMin)}`}\n` +
        `prompt "${clip(rec.config.prompt, 60)}" · ${describeModel(rec.config)} · ${describeWhen(rec.config.when)} · ${describeCount(rec.left)}\n` +
        `${tr('Usage', '用法')}: /${NAME} on | off | status | list | test | lang en | lang zh`,
    }
  })

  // ── the row above the prompt ──────────────────────────────────────────────

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (isPassive || e.props.hasSurvey) {
      return next(e)
    }
    ensureTick($)
    const { Box, Button, Input, Select, Text } = $.ui.resolve(e)
    const lang = await read($, langAtom)
    if (lang !== getLang()) {
      setLang(lang)
    }
    const rec = await read($, recAtom)
    const rows = await read($, rowsAtom)
    const panel = await read($, panelAtom)
    await read($, minuteAtom)
    const now = await $.clock.now()
    const tzMin = ctx?.tzMin ?? 0
    const config = rec?.config ?? DEFAULT_CONFIG
    const isOn = rec?.enabled === true
    const left = rec?.left ?? (config.count === 0 ? null : config.count)
    const hasSomething = isOn || rec?.pending !== undefined || rec?.inflight !== undefined
    const summary = hasSomething
      ? `${describeState(rec ?? { enabled: false }, now, tzMin)} · ${describeWhen(config.when)} · ${describeCount(left)} · ${describeModel(config)}`
      : (rec?.note ?? '')

    const head = (
      <Box>
        <Button
          key="toggle"
          label={isOn ? tr('● Auto-continue on', '● Auto-continue 開') : tr('○ Auto-continue off', '○ Auto-continue 關')}
          variant={isOn ? 'primary' : 'secondary'}
          onPress={() => guard($, () => setEnabled($, !isOn))}
        />
        <Text> </Text>
        <Button
          key="settings"
          label={panel.isOpen ? tr('Hide settings', '收起設定') : tr('Settings', '設定')}
          dimColor={!panel.isOpen}
          onPress={() => setPanel($, p => ({ ...p, isOpen: !p.isOpen }))}
        />
        <Button
          key="list"
          label={
            panel.isListOpen
              ? tr(`Hide list (${rows.length})`, `收起清單（${rows.length}）`)
              : tr(`List (${rows.length})`, `清單（${rows.length}）`)
          }
          dimColor={!panel.isListOpen}
          onPress={() => setPanel($, p => ({ ...p, isListOpen: !p.isListOpen }))}
        />
        {summary !== '' && <Text dimColor>  {summary}</Text>}
      </Box>
    )
    if (!panel.isOpen && !panel.isListOpen) {
      return head
    }

    const isCustomModel = !MODEL_CHOICES.includes(config.model) || panel.isModelOpen === true
    const whenText =
      drafts.whenText ??
      (config.when.kind === 'time' ? config.when.hhmm : config.when.kind === 'delay' ? String(config.when.minutes) : '')
    const save = (): void =>
      guard($, async () => {
        const problem = await saveDrafts($)
        if (problem === null) {
          await update($, panelAtom, p => ({ ...p, isModelOpen: false }))
        }
        $.ui.toast(problem ?? tr('Auto-continue: settings saved', 'Auto-continue：設定已儲存'))
      })
    const saveLabel = tr('Save', '儲存')

    const settings = panel.isOpen && (
      <Box flexDirection="column" marginTop={1}>
        <Input
          key="prompt"
          label={tr('Prompt sent to continue', '繼續時送出的 prompt')}
          value={drafts.prompt ?? config.prompt}
          rows={2}
          submitLabel={saveLabel}
          onInput={value => {
            drafts.prompt = value
          }}
          onSubmit={value => {
            drafts.prompt = value
            save()
          }}
        />
        <Box>
          <Select
            key="model"
            label={tr('Model', '模型')}
            value={isCustomModel ? 'custom' : config.model}
            options={[
              {
                value: '',
                label: rec?.model
                  ? tr(`same as the session (${rec.model})`, `沿用 session（${rec.model}）`)
                  : tr('same as the session', '沿用 session'),
              },
              ...MODEL_CHOICES.filter(m => m !== '').map(m => ({ value: m })),
              { value: 'custom', label: tr('custom…', '自訂…') },
            ]}
            onSelect={value => {
              if (value === 'custom') {
                // Only opens the input: nothing is saved until an ID is typed and saved.
                setPanel($, p => ({ ...p, isModelOpen: true }))

                return
              }
              delete drafts.modelText
              guard($, async () => {
                await update($, panelAtom, p => ({ ...p, isModelOpen: false }))
                await setConfig($, { model: value })
              })
            }}
          />
          <Text> </Text>
          <Select
            key="effort"
            label="Effort"
            value={config.effort}
            options={EFFORTS.map(level => ({ value: level, label: level === '' ? tr('same', '沿用') : level }))}
            onSelect={value => guard($, () => setConfig($, { effort: EFFORTS.find(level => level === value) ?? '' }))}
          />
          <Text> </Text>
          <Select
            key="count"
            label={tr('Count', '次數')}
            value={String(config.count)}
            options={[
              ...[1, 2, 3, 4, 5].map(n => ({ value: String(n), label: tr(`${n}×`, `${n} 次`) })),
              { value: '0', label: tr('unlimited (keep continuing)', '不限（一直繼續）') },
            ]}
            onSelect={value => guard($, () => setConfig($, { count: Number(value) }))}
          />
        </Box>
        {isCustomModel && (
          <Input
            key="modelText"
            label={tr('Custom model ID', '自訂模型 ID')}
            value={drafts.modelText ?? (MODEL_CHOICES.includes(config.model) ? '' : config.model)}
            submitLabel={saveLabel}
            onInput={value => {
              drafts.modelText = value
            }}
            onSubmit={value => {
              drafts.modelText = value
              save()
            }}
          />
        )}
        <Box>
          <Select
            key="when"
            label={tr('When to continue', '什麼時候繼續')}
            value={config.when.kind}
            options={[
              { value: 'reset', label: tr('when the limit resets (which limit is detected)', '限額重置時（自動偵測是哪一種限額）') },
              { value: 'time', label: tr('at the first given time after the reset', '重置後的第一個指定時刻') },
              { value: 'delay', label: tr('some minutes after the stop', '停止後延遲幾分鐘') },
            ]}
            onSelect={value => {
              delete drafts.whenText
              guard($, () =>
                setConfig($, {
                  when:
                    value === 'time'
                      ? { kind: 'time', hhmm: '08:00' }
                      : value === 'delay'
                        ? { kind: 'delay', minutes: 10 }
                        : { kind: 'reset' },
                }),
              )
            }}
          />
          <Text> </Text>
          <Select
            key="lang"
            label={tr('Language', '語言')}
            value={lang}
            options={[
              { value: 'en', label: 'English' },
              { value: 'zh', label: '繁體中文' },
            ]}
            onSelect={value => guard($, () => setLanguage($, value === 'zh' ? 'zh' : 'en'))}
          />
        </Box>
        {config.when.kind !== 'reset' && (
          <Input
            key="whenText"
            label={config.when.kind === 'time' ? tr('Time (HH:MM)', '時刻（HH:MM）') : tr('Delay (minutes)', '延遲（分鐘）')}
            value={whenText}
            submitLabel={saveLabel}
            onInput={value => {
              drafts.whenText = value
            }}
            onSubmit={value => {
              drafts.whenText = value
              save()
            }}
          />
        )}
        <Box>
          <Button key="save" label={tr('Save settings', '儲存設定')} variant="primary" onPress={save} />
          <Text> </Text>
          <Button
            key="test"
            label={tr('Test: send once in 10 s', '測試：10 秒後送一次')}
            onPress={() => guard($, () => scheduleTest($))}
          />
          <Text> </Text>
          <Button
            key="defaults"
            label={tr('Save as the default for new sessions', '存成新 session 的預設')}
            onPress={() =>
              guard($, async () => {
                const problem = await saveDrafts($)
                if (problem !== null) {
                  $.ui.toast(problem)

                  return
                }
                const c = await context($)
                const saved = (await loadRec($, c))?.config ?? config
                await $.fs.write(`${c.dir}/defaults.json`, `${JSON.stringify(saved, null, 1)}\n`)
                $.ui.toast(
                  tr(
                    'Auto-continue: sessions armed from now on start with these settings',
                    'Auto-continue：之後新開的 session 會用這組設定當預設',
                  ),
                )
              })
            }
          />
        </Box>
        <Text dimColor>
          {tr('Model and effort apply to the continued turn only.', '模型／effort 只套用在自動繼續的那一回合。')}
          {rec === null || rec.mode === ''
            ? ''
            : tr(
                ` After the window is closed the background runner takes over, in the permission mode "${rec.mode}".`,
                `視窗關掉後由背景程式接手，權限模式沿用「${rec.mode}」。`,
              )}
        </Text>
      </Box>
    )

    const heading = tr(`Sessions with auto continue armed: ${rows.length}`, `掛著 auto continue 的 session：${rows.length} 個`)
    const list = panel.isListOpen && (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{heading}</Text>
        {rows.length === 0 && <Text dimColor>{tr('None right now.', '目前沒有。')}</Text>}
        {rows.map(row => (
          <Box key={`row-${row.sid}`} flexDirection="column">
            <Box>
              <Text>
                {row.isLive ? '●' : '○'} {row.isSelf ? tr('(this session) ', '（本 session）') : ''}
                {clip(row.title || row.sid.slice(0, 8), 40)}
              </Text>
              <Text dimColor>
                {'  '}
                {shortPath(row.cwd, ctx?.home ?? '')} · {row.sid.slice(0, 8)}{' '}
              </Text>
              <Button
                key={`cancel-${row.sid}`}
                label={tr('Cancel', '取消')}
                dimColor
                onPress={() => guard($, () => cancelOther($, row.sid))}
              />
            </Box>
            <Text dimColor>
              {'   '}
              {describeState({ enabled: true, ...pickState(row) }, now, tzMin)} · {describeWhen(row.config.when)}
            </Text>
            <Text dimColor>
              {'   '}
              {describeCount(row.left)} · {describeModel(row.config)} · prompt "{clip(row.config.prompt, 30)}" ·{' '}
              {liveness(row)}
            </Text>
          </Box>
        ))}
        <Box>
          <Button
            key="refresh"
            label={tr('Refresh', '重新整理')}
            dimColor
            onPress={() => guard($, async () => refreshRows($, await context($)))}
          />
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column">
        {head}
        {settings}
        {list}
      </Box>
    )
  })
}
