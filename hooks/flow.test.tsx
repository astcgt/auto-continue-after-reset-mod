import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Rec } from '../types'
import {
  RESET_BUFFER_MS,
  bounceDue,
  canSwitchAround,
  findStop,
  firstDue,
  jitterMs,
  limitName,
  nextOccurrence,
  normalizeConfig,
  parseHhmm,
  setLang,
} from './core'

const SID = '11111111-2222-3333-4444-555555555555'
const DIR = '/state'
const TRANSCRIPT = '/t/session.jsonl'
const REC = `${DIR}/sessions/${SID}.json`
// 2026-12-07T03:00:00Z
const T0 = Date.UTC(2026, 11, 7, 3, 0, 0)
const TZ = 480

// These rows have the shape of real transcript rows (the text, quotaLimits, apiErrorParams present or not).
const limitRow = (at: number, text: string, type: string, resetsAt: number, withParams = true): string =>
  JSON.stringify({
    isSidechain: false,
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] },
    ...(withParams ? { apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resetsAt / 1000, rateLimitType: type } } } : {}),
    quotaLimits: { status: 'rejected', resetsAt: resetsAt / 1000, rateLimitType: type },
    error: 'rate_limit',
    isApiErrorMessage: true,
    apiErrorStatus: 429,
  })

const replyRow = (at: number): string =>
  JSON.stringify({
    isSidechain: false,
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  })

test('findStop reads the limit, its reset and its name from the row', () => {
  const reset = T0 + 3 * 3600_000
  const five = findStop(limitRow(T0, "You've hit your 5-hour limit · resets 2:50pm (Asia/Singapore)", 'five_hour', reset), 0)
  expect(five?.label).toBe('5-hour limit')
  expect(five?.type).toBe('five_hour')
  expect(five?.resetsAt).toBe(reset)
  expect(five?.isModelOnly).toBe(false)

  const weekly = findStop(limitRow(T0, "You've hit your weekly limit · resets Dec 13, 1am (Asia/Singapore)", 'seven_day', reset, false), 0)
  expect(weekly?.label).toBe('weekly limit')

  const fable = findStop(
    limitRow(T0, "You've hit your Fable limit · resets Dec 13, 1am (Asia/Singapore). Switch to another model to continue.", 'seven_day_overage_included', reset),
    0,
  )
  expect(fable?.label).toBe('Fable limit')
  expect(fable?.isModelOnly).toBe(true)
})

test('findStop ignores a stop already handled, and one the conversation moved past', () => {
  const row = limitRow(T0, "You've hit your 5-hour limit · resets 2:50pm", 'five_hour', T0 + 3600_000)
  expect(findStop(row, T0)).toBe(null)
  expect(findStop(row, T0 - 1)?.at).toBe(T0)
  const moved = `${row}\n${replyRow(T0 + 60_000)}\n`
  expect(findStop(moved, 0, true)).toBe(null)
  expect(findStop(moved, 0, false)?.at).toBe(T0)
  expect(findStop('not json\n{"type":"user"}\n', 0)).toBe(null)
})

test('the first send is after the reset; a bounce never comes sooner than its back-off', () => {
  const config = normalizeConfig({})
  const stop = { at: T0, type: 'five_hour', label: '5-hour limit', resetsAt: T0 + 3600_000, isModelOnly: false }
  expect(firstDue(stop, config, T0, SID, TZ)).toBe(T0 + 3600_000 + RESET_BUFFER_MS + jitterMs(SID))
  // The reset is already past: still wait a little, never fire at once in a loop.
  expect(firstDue({ ...stop, resetsAt: T0 - 10 }, config, T0, SID, TZ)).toBeGreaterThan(T0)
  expect(firstDue(stop, normalizeConfig({ when: { kind: 'delay', minutes: 10 } }), T0, SID, TZ)).toBe(T0 + 600_000)
  // 03:00Z is 11:00 at UTC+8; the reset is at 12:00; the first 08:00 after it is the next day.
  const at8 = firstDue(stop, normalizeConfig({ when: { kind: 'time', hhmm: '08:00' } }), T0, SID, TZ)
  expect(at8).toBe(Date.UTC(2026, 11, 8, 0, 0, 0))
  expect(nextOccurrence(parseHhmm('12:30') ?? 0, T0, TZ)).toBe(T0 + 90 * 60_000)

  expect(bounceDue({ ...stop, resetsAt: T0 - 10 }, 1, T0, SID)).toBe(T0 + 120_000)
  expect(bounceDue(stop, 1, T0, SID)).toBe(T0 + 3600_000 + RESET_BUFFER_MS + jitterMs(SID))
  expect(bounceDue(null, 7, T0, SID)).toBe(T0 + 30 * 60_000)
})

test('a model-only limit can be continued at once with another model', () => {
  const stop = { at: T0, type: 'seven_day_overage_included', label: 'Fable limit', resetsAt: T0 + 5 * 86400_000, isModelOnly: true }
  expect(canSwitchAround(stop, normalizeConfig({ model: 'opus' }))).toBe(true)
  expect(canSwitchAround(stop, normalizeConfig({ model: 'claude-fable-5-2' }))).toBe(false)
  expect(canSwitchAround(stop, normalizeConfig({}))).toBe(false)
  expect(firstDue(stop, normalizeConfig({ model: 'opus' }), T0, SID, TZ)).toBeLessThan(T0 + 3 * 60_000)
})

// ── the whole flow: everything beneath the engine is held in memory ────────

function world(on: On, env: Record<string, string> = {}, isOldEngine = false, lang: 'en' | 'zh' | null = 'zh') {
  const files = new Map<string, string>()
  const mtimes = new Map<string, number>()
  const submitted: string[] = []
  const spawned: string[][] = []
  const commands: string[] = []
  const steps: { model: string; effort: unknown }[] = []
  const state = { status: 'idle' as 'idle' | 'busy' }
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME: '/home/u', AUTO_CONTINUE_STATE_DIR: DIR, ...env })

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: SID }))
  on('session.cwd', () => ({ value: '/work/proj' }))
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.info', () => {
    if (isOldEngine) {
      throw new Error('"session.info" is not an event')
    }

    return { value: { transcriptPath: TRANSCRIPT, state: { status: state.status } } }
  })
  on('command.register', () => ({ value: { command: 'auto-continue' } }))
  on('command.run', (_, e) => {
    commands.push(`${e.command} ${e.args}`)

    return { text: '' }
  })
  on('process.run', (_, e) => {
    if (e.argv[0] === 'rm') {
      files.delete(e.argv[e.argv.length - 1] ?? '')
    } else if (e.argv[0] !== 'date') {
      spawned.push([...e.argv])
    }

    return {
    value: {
      exitCode: 0,
      stdout: e.argv[0] === 'date' ? '+0800\n' : '',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
    }
  })
  on('fs.read', (_, e) => {
    const text = files.get(e.path)
    if (text === undefined) {
      throw new Error(`ENOENT ${e.path}`)
    }

    return { value: text }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    mtimes.set(e.path, clock.now())

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.remove', (_, e) => {
    if (isOldEngine) {
      throw new Error('"fs.remove" is not an event')
    }
    files.delete(e.path)

    return { value: undefined }
  })
  on('fs.list', (_, e) => ({
    value: [...files.keys()]
      .filter(path => path.startsWith(`${e.path}/`) && !path.slice(e.path.length + 1).includes('/'))
      .map(path => ({ name: path.slice(e.path.length + 1), kind: 'file' as const, size: 0, mtimeMs: 0, isLink: false })),
  }))
  on('fs.stat', (_, e) => {
    const text = files.get(e.path)
    if (text === undefined) {
      throw new Error(`ENOENT ${e.path}`)
    }

    return { value: { kind: 'file' as const, size: text.length, mtimeMs: mtimes.get(e.path) ?? 0, isLink: false } }
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)

    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('turn.step', async function* (_, e) {
    steps.push({ model: e.model, effort: e.effort })

    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('classic.StopFailure', () => ({}))
  files.set(TRANSCRIPT, '')
  if (lang !== null) {
    files.set(`${DIR}/settings.json`, JSON.stringify({ lang }))
  }

  const rec = (): Rec => JSON.parse(files.get(REC) ?? 'null') as Rec

  return { files, submitted, spawned, commands, steps, state, clock, rec }
}

type World = ReturnType<typeof world>
type TestEngine = Engine

const command = ($: TestEngine, args: string) =>
  $.command.run({
    command: 'auto-continue',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })

// A turn that ends at a usage limit.
async function limitedTurn($: TestEngine, w: World, turnId: string, resetsAt: number): Promise<void> {
  await $.turn.start({ text: 'work', turnId })
  w.files.set(
    TRANSCRIPT,
    `${w.files.get(TRANSCRIPT) ?? ''}${limitRow(w.clock.now(), "You've hit your 5-hour limit · resets 2:50pm (Asia/Singapore)", 'five_hour', resetsAt)}\n`,
  )
  await $.classic.StopFailure({ error: 'rate_limit' })
  await $.turn.complete({ answer: "You've hit your 5-hour limit", durationMs: 10, isAborted: false, turnId, reason: 'error' })
  await w.clock.advance(1_000)
}

test('armed: a limit stop is scheduled for the reset, sent once, then switched off', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  await command($, 'on')
  expect(w.rec().enabled).toBe(true)
  expect(w.rec().left).toBe(1)
  expect(w.rec().pending).toBeUndefined()

  const reset = T0 + 2 * 3600_000
  await limitedTurn($, w, 't1', reset)
  const pending = w.rec().pending
  expect(pending?.label).toBe('5-hour limit')
  expect(pending?.dueAt).toBe(reset + RESET_BUFFER_MS + jitterMs(SID))
  expect(w.files.has(`${DIR}/pending/${SID}.json`)).toBe(true)
  expect(w.submitted).toEqual([])

  // Not due yet: nothing is sent.
  await w.clock.advance(3600_000)
  expect(w.submitted).toEqual([])
  // Due: the configured prompt is sent.
  await w.clock.set(reset + RESET_BUFFER_MS + jitterMs(SID) + 20_000)
  expect(w.submitted).toEqual(['continue'])
  expect(w.rec().inflight?.via).toBe('session')

  // That turn ran normally: one off the count, and with none left the switch goes off.
  await $.turn.start({ text: 'continue', turnId: 't2' })
  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.advance(1_000)
  expect(w.rec().left).toBe(0)
  expect(w.rec().enabled).toBe(false)
  expect(w.rec().pending).toBeUndefined()
  expect(w.rec().inflight).toBeUndefined()
  expect(w.files.has(`${DIR}/pending/${SID}.json`)).toBe(false)
  await w.clock.advance(4 * 3600_000)
  expect(w.submitted).toEqual(['continue'])
})

test('a continue that bounces off the limit keeps its count and waits for the new reset', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  await command($, 'on')
  const reset = T0 + 3600_000
  await limitedTurn($, w, 't1', reset)
  await w.clock.set(reset + RESET_BUFFER_MS + jitterMs(SID) + 20_000)
  expect(w.submitted.length).toBe(1)

  // Sent and refused at once: the new reset is an hour away.
  const reset2 = w.clock.now() + 3600_000
  await limitedTurn($, w, 't2', reset2)
  expect(w.rec().left).toBe(1)
  expect(w.rec().enabled).toBe(true)
  expect(w.rec().pending?.attempts).toBe(1)
  expect(w.rec().pending?.dueAt).toBe(reset2 + RESET_BUFFER_MS + jitterMs(SID))
  expect(w.rec().inflight).toBeUndefined()

  await w.clock.set(reset2 + RESET_BUFFER_MS + jitterMs(SID) + 20_000)
  expect(w.submitted.length).toBe(2)
})

test('the continued turn runs on the chosen model and effort, other turns do not', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  w.files.set(REC, JSON.stringify({
    v: 1, sid: SID, cwd: '/work/proj', transcript: TRANSCRIPT, title: 't', enabled: true,
    config: { prompt: 'keep going', model: 'opus', effort: 'high', count: 0, when: { kind: 'reset' } },
    left: null, mode: 'default', model: '', log: [], updatedAt: 1,
    pending: { dueAt: T0 + 30_000, label: '5-hour limit', type: 'five_hour', attempts: 0 },
  }))
  await command($, 'status')
  await w.clock.advance(60_000)
  expect(w.submitted).toEqual(['keep going'])

  await $.turn.start({ text: 'keep going', turnId: 'ours' })
  for await (const _ of $.turn.step({ turnId: 'ours', index: 0, model: 'claude-fable-5-2', effort: 'xhigh', messageCount: 3 })) {
    // Only has to run through.
  }
  expect(w.steps).toEqual([{ model: 'opus', effort: 'high' }])
  await $.turn.complete({ answer: 'ok', durationMs: 10, isAborted: false, turnId: 'ours', reason: 'answer' })
  await w.clock.advance(1_000)
  // Unlimited: still on.
  expect(w.rec().enabled).toBe(true)
  expect(w.rec().left).toBe(null)

  await $.turn.start({ text: 'mine', turnId: 'person' })
  for await (const _ of $.turn.step({ turnId: 'person', index: 0, model: 'claude-fable-5-2', effort: 'xhigh', messageCount: 5 })) {
    // Only has to run through.
  }
  expect(w.steps[1]).toEqual({ model: 'claude-fable-5-2', effort: 'xhigh' })
})

test('a model the account cannot use does not cost a continue: it is sent again on the session model', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  w.files.set(REC, JSON.stringify({
    v: 1, sid: SID, cwd: '/work/proj', transcript: TRANSCRIPT, title: 't', enabled: true,
    config: { prompt: 'continue', model: 'no-such-model', effort: '', count: 1, when: { kind: 'reset' } },
    left: 1, mode: 'default', model: '', log: [], updatedAt: 1,
    pending: { dueAt: T0 + 30_000, label: '5-hour limit', type: 'five_hour', attempts: 0 },
  }))
  await command($, 'status')
  await w.clock.advance(60_000)
  expect(w.submitted.length).toBe(1)
  await $.turn.start({ text: 'continue', turnId: 'bad' })
  await $.turn.complete({
    answer: "There's an issue with the selected model (no-such-model). It may not exist or you may not have access to it.",
    durationMs: 10, isAborted: false, turnId: 'bad', reason: 'answer',
  })
  await w.clock.advance(1_000)
  expect(w.rec().left).toBe(1)
  expect(w.rec().enabled).toBe(true)
  expect(w.rec().config.model).toBe('')
  expect(w.rec().pending?.attempts).toBe(1)
  await w.clock.advance(3 * 60_000)
  expect(w.submitted.length).toBe(2)
})

test('armed again while still standing at a limit: that stop is scheduled, though it was dealt with before', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  await command($, 'on')
  const reset = T0 + 3600_000
  await limitedTurn($, w, 't1', reset)
  await w.clock.set(reset + RESET_BUFFER_MS + jitterMs(SID) + 20_000)
  expect(w.submitted.length).toBe(1)

  // The continue works for three minutes and then stops at the limit again: the one continue is used up.
  await $.turn.start({ text: 'continue', turnId: 't2' })
  await w.clock.advance(180_000)
  const reset2 = w.clock.now() + 3600_000
  w.files.set(TRANSCRIPT, `${w.files.get(TRANSCRIPT) ?? ''}${limitRow(w.clock.now(), "You've hit your 5-hour limit", 'five_hour', reset2)}\n`)
  await $.classic.StopFailure({ error: 'rate_limit' })
  await $.turn.complete({ answer: "You've hit your 5-hour limit", durationMs: 10, isAborted: false, turnId: 't2', reason: 'error' })
  await w.clock.advance(1_000)
  expect(w.rec().enabled).toBe(false)
  expect(w.rec().left).toBe(0)
  expect(w.rec().pending).toBeUndefined()

  await command($, 'on')
  expect(w.rec().left).toBe(1)
  expect(w.rec().pending?.dueAt).toBe(reset2 + RESET_BUFFER_MS + jitterMs(SID))
  await w.clock.set(reset2 + RESET_BUFFER_MS + jitterMs(SID) + 20_000)
  expect(w.submitted.length).toBe(2)
})

test('a continue that fails at once for another reason is not counted either', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  await command($, 'on')
  const reset = T0 + 3600_000
  await limitedTurn($, w, 't1', reset)
  await w.clock.set(reset + RESET_BUFFER_MS + jitterMs(SID) + 20_000)
  expect(w.submitted.length).toBe(1)

  await $.turn.start({ text: 'continue', turnId: 't2' })
  await $.turn.complete({ answer: 'API Error: 529 Overloaded', durationMs: 10, isAborted: false, turnId: 't2', reason: 'error' })
  await w.clock.advance(3_000)
  expect(w.rec().left).toBe(1)
  expect(w.rec().enabled).toBe(true)
  expect(w.rec().pending?.attempts).toBe(1)
  await w.clock.advance(3 * 60_000)
  expect(w.submitted.length).toBe(2)

  // Switched off while that second try is on its way, and it fails too: nothing is tried again.
  await $.turn.start({ text: 'continue', turnId: 't3' })
  await command($, 'off')
  await $.turn.complete({ answer: 'API Error: 529 Overloaded', durationMs: 10, isAborted: false, turnId: 't3', reason: 'error' })
  await w.clock.advance(3_000)
  expect(w.rec().pending).toBeUndefined()
  expect(w.rec().inflight).toBeUndefined()
  expect(w.files.has(`${DIR}/pending/${SID}.json`)).toBe(false)
  await w.clock.advance(3600_000)
  expect(w.submitted.length).toBe(2)
})

test('a slash command as the prompt runs through command.run and is counted once it has run', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  w.files.set(REC, JSON.stringify({
    v: 1, sid: SID, cwd: '/work/proj', transcript: TRANSCRIPT, title: 't', enabled: true,
    config: { prompt: '/resume-work the rest', model: '', effort: '', count: 2, when: { kind: 'reset' } },
    left: 2, mode: 'default', model: '', log: [], updatedAt: 1,
    pending: { dueAt: T0 + 30_000, label: '5-hour limit', type: 'five_hour', attempts: 0 },
  }))
  await command($, 'status')
  await w.clock.advance(60_000)
  expect(w.commands).toEqual(['resume-work the rest'])
  expect(w.submitted).toEqual([])
  await w.clock.advance(10_000)
  expect(w.rec().left).toBe(1)
  expect(w.rec().inflight).toBeUndefined()
  expect(w.rec().pending).toBeUndefined()
})

test('a refused model is also recognised from the transcript, where an older engine leaves the message', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  w.files.set(REC, JSON.stringify({
    v: 1, sid: SID, cwd: '/work/proj', transcript: TRANSCRIPT, title: 't', enabled: true,
    config: { prompt: 'continue', model: 'sonnet', effort: '', count: 1, when: { kind: 'reset' } },
    left: 1, mode: 'default', model: '', log: [], updatedAt: 1,
    pending: { dueAt: T0 + 30_000, label: '5-hour limit', type: 'five_hour', attempts: 0 },
  }))
  await command($, 'status')
  await w.clock.advance(60_000)
  expect(w.submitted.length).toBe(1)
  await $.turn.start({ text: 'continue', turnId: 'bad' })
  w.files.set(TRANSCRIPT, `${JSON.stringify({
    isSidechain: false, type: 'assistant', timestamp: new Date(w.clock.now()).toISOString(),
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "There's an issue with the selected model (sonnet). It may not exist or you may not have access to it." }] },
  })}\n`)
  await $.turn.complete({ answer: '', durationMs: 10, isAborted: false, turnId: 'bad', reason: 'error' })
  await w.clock.advance(3_000)
  expect(w.rec().config.model).toBe('')
  expect(w.rec().left).toBe(1)
  expect(w.rec().pending?.attempts).toBe(1)
})

test('a limit row that appears in the transcript is caught by the tick alone, with no turn event at all', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  await command($, 'on')
  await w.clock.advance(60_000)
  expect(w.rec().pending).toBeUndefined()

  const reset = w.clock.now() + 3600_000
  w.files.set(TRANSCRIPT, `${limitRow(w.clock.now(), "You've hit your weekly limit · resets Dec 13, 1am", 'seven_day', reset)}\n`)
  await w.clock.advance(40_000)
  expect(w.rec().pending?.label).toBe('weekly limit')
  expect(w.rec().pending?.dueAt).toBe(reset + RESET_BUFFER_MS + jitterMs(SID))
  expect(w.spawned.length).toBeGreaterThan(0)

  // A test would replace it, so there is none while it waits.
  const due = w.rec().pending?.dueAt
  expect((await command($, 'test')).text).toContain('現在不能測試')
  expect(w.rec().pending?.dueAt).toBe(due)
  expect(w.rec().pending?.isTest).toBeUndefined()

  // A prompt of the person's own voids it, and the same row is not scheduled a second time.
  await $.prompt.submit({ text: 'never mind', wait: false, origin: { kind: 'composer' } })
  expect(w.rec().pending).toBeUndefined()
  await w.clock.advance(120_000)
  expect(w.rec().pending).toBeUndefined()
})

test('a limit error whose row is not in the transcript yet is scheduled blind, then properly once the row is there', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  await command($, 'on')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await $.classic.StopFailure({ error: 'rate_limit' })
  await $.turn.complete({ answer: '', durationMs: 10, isAborted: false, turnId: 't1', reason: 'error' })
  await w.clock.advance(3_000)
  const blind = w.rec().pending
  expect(blind?.label).toBe('rate limit')
  expect(blind?.resetsAt).toBeUndefined()

  const reset = w.clock.now() + 2 * 3600_000
  w.files.set(TRANSCRIPT, `${limitRow(w.clock.now(), "You've hit your 5-hour limit · resets 2:50pm", 'five_hour', reset)}\n`)
  await w.clock.advance(40_000)
  expect(w.rec().pending?.label).toBe('5-hour limit')
  expect(w.rec().pending?.dueAt).toBe(reset + RESET_BUFFER_MS + jitterMs(SID))
  expect(w.submitted).toEqual([])
})

test('limit names are shown in the interface language', () => {
  setLang('zh')
  expect(limitName('5-hour limit')).toBe('5 小時限額')
  expect(limitName('weekly limit')).toBe('每週限額')
  expect(limitName('Opus weekly limit')).toBe('Opus 每週限額')
  expect(limitName('rate limit')).toBe('速率限制')
  setLang('en')
  expect(limitName('5-hour limit')).toBe('5-hour limit')
})

test('nothing is sent while the session is busy, or when it is not armed', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  // Not armed: a limit stop schedules nothing.
  await limitedTurn($, w, 't0', T0 + 60_000)
  expect(w.files.has(REC)).toBe(false)
  await w.clock.advance(3600_000)
  expect(w.submitted).toEqual([])

  // Armed after the stop: that stop is scheduled at once.
  const reset = w.clock.now() + 3600_000
  w.files.set(TRANSCRIPT, `${limitRow(w.clock.now(), "You've hit your weekly limit · resets Dec 13, 1am", 'seven_day', reset)}\n`)
  await command($, 'on')
  expect(w.rec().pending?.label).toBe('weekly limit')

  w.state.status = 'busy'
  await w.clock.set(reset + 5 * 60_000)
  expect(w.submitted).toEqual([])
  w.state.status = 'idle'
  await w.clock.advance(20_000)
  expect(w.submitted).toEqual(['continue'])
})

test('the headless run of the background runner leaves everything alone', async ($, on) => {
  const w = world(on, { AUTO_CONTINUE_HEADLESS: '1' })
  await $.session.start({ cwd: '/work/proj', surface: null, isInteractive: false })
  await limitedTurn($, w, 't1', T0 + 60_000)
  await w.clock.advance(3600_000)
  expect(w.files.has(REC)).toBe(false)
  expect(w.submitted).toEqual([])
})

test('a session that is not armed still wakes the background runner for the sessions that are', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  expect(w.spawned).toEqual([])

  // After a machine restart: another session's record is still there, the runner is not.
  w.files.set(`${DIR}/sessions/other.json`, JSON.stringify({
    v: 1, sid: 'other', cwd: '/work/else', transcript: '/t/other.jsonl', title: 'other', enabled: true,
    config: { prompt: 'continue', model: '', effort: '', count: 1, when: { kind: 'reset' } },
    left: 1, mode: 'default', model: '', log: [], updatedAt: 1,
    pending: { dueAt: T0 - 60_000, label: 'weekly limit', type: 'seven_day', attempts: 0 },
  }))
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  expect(w.spawned.length).toBe(1)
  expect(w.spawned[0]?.join(' ')).toContain('daemon/auto_continue_daemon.py')
  // This session itself is not armed and sends nothing.
  await w.clock.advance(120_000)
  expect(w.submitted).toEqual([])
  expect(w.files.has(REC)).toBe(false)
})

test('an older engine without session.info and fs.remove: same flow, transcript found by its path', async ($, on) => {
  const w = world(on, {}, true)
  const guessed = `/home/u/.claude/projects/-work-proj/${SID}.jsonl`
  await $.session.start({ cwd: '/work/proj', surface: 'terminal', isInteractive: true })
  await command($, 'on')
  expect(w.rec().transcript).toBe(guessed)

  const reset = T0 + 3600_000
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.files.set(guessed, `${limitRow(w.clock.now(), "You've hit your 5-hour limit · resets 2:50pm", 'five_hour', reset)}\n`)
  await $.classic.StopFailure({ error: 'rate_limit' })
  await $.turn.complete({ answer: "You've hit your 5-hour limit", durationMs: 10, isAborted: false, turnId: 't1', reason: 'error' })
  await w.clock.advance(1_000)
  expect(w.rec().pending?.dueAt).toBe(reset + RESET_BUFFER_MS + jitterMs(SID))
  expect(w.files.has(`${DIR}/pending/${SID}.json`)).toBe(true)

  // Nothing is sent while a turn is open; it is sent once the turn has ended.
  await $.turn.start({ text: 'mine', turnId: 't2' })
  await w.clock.set(reset + 5 * 60_000)
  expect(w.submitted).toEqual([])
  await $.turn.complete({ answer: 'ok', durationMs: 10, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.advance(20_000)
  expect(w.submitted).toEqual(['continue'])

  await $.turn.start({ text: 'continue', turnId: 't3' })
  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't3', reason: 'answer' })
  await w.clock.advance(1_000)
  expect(w.rec().enabled).toBe(false)
  expect(w.files.has(`${DIR}/pending/${SID}.json`)).toBe(false)
})

test('English by default, Traditional Chinese on request, and the choice is kept for every session', async ($, on) => {
  const w = world(on, { LANG: 'en_US.UTF-8' }, false, null)
  await $.session.start({ cwd: '/work/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('○ Auto-continue off')
  expect((await ui.find({ key: 'list' }))?.props.label).toBe('List (0)')
  expect((await command($, 'status')).text).toContain('Auto-continue: off')

  await command($, 'lang zh')
  expect(JSON.parse(w.files.get(`${DIR}/settings.json`) ?? '{}')).toEqual({ lang: 'zh' })
  expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('○ Auto-continue 關')

  await ui.press({ key: 'settings' })
  await ui.select({ key: 'lang', value: 'en' })
  expect((await ui.find({ key: 'settings' }))?.props.label).toBe('Hide settings')

  // "custom…" only opens the input; a model is saved when one is typed.
  await ui.select({ key: 'model', value: 'custom' })
  expect(w.files.has(REC)).toBe(false)
  await ui.input({ key: 'modelText', text: 'my-model-1' })
  expect(w.rec().config.model).toBe('my-model-1')
  await ui.select({ key: 'model', value: 'opus' })
  expect(w.rec().config.model).toBe('opus')
  expect(await ui.find({ key: 'modelText' })).toBeUndefined()
  await ui.unmount()
})

test('with no choice made, a Chinese locale gives the Chinese interface', async ($, on) => {
  world(on, { LANG: 'zh_TW.UTF-8' }, false, null)
  await $.session.start({ cwd: '/work/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('○ Auto-continue 關')
  await ui.unmount()
})

const BAND = {
  plugin: 'auto-continue',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 20,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('the band: switch, settings and list, on every surface that takes input', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: '/work/proj', surface: 'vscode', isInteractive: false })
  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('○ Auto-continue 關')
    await ui.press({ key: 'toggle' })
    expect(w.rec().enabled).toBe(true)
    expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('● Auto-continue 開')
    expect((await ui.find({ key: 'list' }))?.props.label).toBe('清單（1）')

    await ui.press({ key: 'settings' })
    await ui.select({ key: 'count', value: '0' })
    expect(w.rec().config.count).toBe(0)
    expect(w.rec().left).toBe(null)
    await ui.select({ key: 'model', value: 'opus' })
    await ui.select({ key: 'effort', value: 'max' })
    await ui.select({ key: 'when', value: 'time' })
    await ui.input({ key: 'whenText', text: '03:05' })
    await ui.input({ key: 'prompt', text: '繼續剛剛的工作' })
    const saved = w.rec().config
    expect(saved).toEqual({ prompt: '繼續剛剛的工作', model: 'opus', effort: 'max', count: 0, when: { kind: 'time', hhmm: '03:05' } })

    await ui.press({ key: 'list' })
    expect(await ui.find({ type: 'Text', text: /掛著 auto continue 的 session：1 個/ })).toBeDefined()
    await ui.press({ key: `cancel-${SID}` })
    expect(w.rec().enabled).toBe(false)
    await ui.press({ key: 'list' })
    await ui.press({ key: 'settings' })
    await ui.unmount()
    w.files.delete(REC)
    await command($, 'off')
    w.files.delete(REC)
    await w.clock.advance(20_000)
  }
})
