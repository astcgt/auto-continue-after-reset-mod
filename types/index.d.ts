// The type contract of auto-continue.
// Rec is also the on-disk format of <state dir>/sessions/<session id>.json. The background runner
// (daemon/auto_continue_daemon.py) reads and writes the same file: change a field in both places.

/** When the "continue" is sent. */
export type When =
  | { kind: 'reset' } // when the limit that stopped the session resets (the default)
  | { kind: 'time'; hhmm: string } // the first HH:MM (local time) after that reset
  | { kind: 'delay'; minutes: number } // N minutes after the stop

export type Effort = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** The interface language. */
export type Lang = 'en' | 'zh'

export type Config = {
  /** The text sent to continue. */
  prompt: string
  /** The model of the continued turn; '' = the session's own. */
  model: string
  /** The effort of the continued turn; '' = the session's own. */
  effort: Effort
  /** How many times to continue: 1–5; 0 = unlimited. */
  count: number
  when: When
}

/** One stop at a usage limit, read from the rejection row in the transcript. */
export type Stop = {
  /** That row's time (ms). */
  at: number
  /** The API's rateLimitType, kept opaque (five_hour, seven_day, seven_day_overage_included…). */
  type: string
  /** The name shown to people: '5-hour limit', 'weekly limit', 'Fable limit'. */
  label: string
  /** When the limit resets (ms); absent when the API did not say. */
  resetsAt?: number
  /** A model-specific limit: switching to another model continues at once. */
  isModelOnly: boolean
}

export type Pending = {
  /** When to send (ms). */
  dueAt: number
  label: string
  type: string
  resetsAt?: number
  /** A model-specific limit. */
  isModelOnly?: boolean
  /** How many times in a row the continue bounced straight off a limit. */
  attempts: number
  /** A one-off test send: ignores the switch and is not counted. */
  isTest?: boolean
  /** A rerun of an auto-continue whose process was taken away mid-run: not counted. */
  isRecovery?: boolean
}

export type LogEntry = { at: number; via: 'session' | 'headless'; what: string }

export type Rec = {
  v: 1
  sid: string
  cwd: string
  transcript: string
  title: string
  enabled: boolean
  config: Config
  /** Continues left; null = unlimited. */
  left: number | null
  /** The session's permission mode when it was armed; a headless continue runs in it. */
  mode: string
  /** The session's model at that time. */
  model: string
  /** The process that owns the session. */
  owner?: { pid?: number; at: number }
  pending?: Pending
  /** The continued turn is running. */
  inflight?: { at: number; via: 'session' | 'headless' }
  /** The background runner is continuing the session headless. */
  runner?: { pid: number; at: number }
  /** The last limit stop already dealt with (its row's time). */
  handledStopAt?: number
  note?: string
  log: LogEntry[]
  updatedAt: number
}

/** One row of the list. */
export type Row = {
  sid: string
  title: string
  cwd: string
  isSelf: boolean
  isLive: boolean
  left: number | null
  config: Config
  pending?: Pending
  isRunning: boolean
  note?: string
}

export type Panel = {
  isOpen: boolean
  isListOpen: boolean
  /** The "custom model ID" input is open although no custom model is saved yet. */
  isModelOpen?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'auto-continue': {
      rec: Shaped<Rec | null>
      rows: Shaped<Row[]>
      panel: Panel
      minute: number
      lang: Lang
    }
  }
}
