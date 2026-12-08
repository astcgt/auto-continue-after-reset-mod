#!/usr/bin/env python3
"""auto-continue background runner.

The mod (hooks/register.tsx) continues a session itself while the session's process is alive.
This daemon covers the case where it is not: the window was closed, the editor's remote host was
disposed after a long disconnect, or the machine restarted. It reads the same per-session records
(<state>/sessions/<session id>.json) and, for an armed session whose process is gone, resumes the
conversation headless when its continue comes due:

    claude --resume <session id> -p  (prompt on stdin, the session's permission mode, model, effort)

Rules it keeps, the same ones the mod keeps (hooks/core.ts):
  * a continue that bounces straight off a limit does not use up one of the N times; it is
    rescheduled no earlier than the new reset and no sooner than a growing back-off;
  * a session with a live process is never touched (two writers on one transcript);
  * a record nobody owns and nobody armed is removed.

Standard library only. One instance per state directory (flock). Exits by itself after a while
with nothing armed; the mod starts it again when something is.

Environment:
  AUTO_CONTINUE_STATE_DIR   the state directory (default ~/.local/state/auto-continue)
  AUTO_CONTINUE_CLAUDE_BIN  the claude binary to run (default: the newest one found on this machine)
"""
import argparse
import calendar
import fcntl
import glob
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time

VERSION = '0.1.0'

FAST = os.environ.get('AUTO_CONTINUE_TEST_FAST') == '1'  # the tests' switch: no waiting
POLL_S = 1 if FAST else 20
START_GRACE_S = 0 if FAST else 180      # after the daemon starts, sessions may still be reopening: launch nothing yet
DEAD_GRACE_S = 0 if FAST else 120       # a process must have been seen gone this long before we take over
INTERRUPT_GRACE_S = 0 if FAST else 600  # an auto-continue cut off mid-run waits this long for its window to come back
BEAT_FRESH_S = 100
MAX_PARALLEL = 2
RUN_TIMEOUT_S = 12 * 3600
IDLE_EXIT_S = 15 * 60
RESET_BUFFER_MS = 60_000
UNKNOWN_RESET_MS = 30 * 60_000
MAX_BOUNCES = 8
STALE_ARMED_MS = 30 * 24 * 3600_000     # an armed record nobody owns and with nothing scheduled is dropped after this
TAIL_BYTES = 768 * 1024
PERMISSION_MODES = ('default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto')
EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max')
FAMILIES = ('fable', 'mythos', 'opus', 'sonnet', 'haiku')

HOME = os.path.expanduser('~')
CLAUDE_DIR = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude')
SID_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}')
LANG = 'en'


def tr(en, zh):
    """One string in the interface language (the notes and log lines the mod shows)."""
    return zh if LANG == 'zh' else en


def limit_name(label):
    """A limit's name in the interface language (the same rule as limitName in hooks/core.ts)."""
    if LANG != 'zh':
        return label
    label = re.sub(r'\b5-hour\b', '5 小時', label, flags=re.I)
    label = re.sub(r'\bweekly\b', '每週', label, flags=re.I)
    label = re.sub(r'\brate limit\b', '速率限制', label, flags=re.I)
    return re.sub(r'\s*\blimit\b', '限額', label, flags=re.I)


def load_lang(state):
    """The language chosen in <state>/settings.json, else the locale's: the same rule as the mod."""
    global LANG
    chosen = None
    try:
        with open(os.path.join(state, 'settings.json'), encoding='utf-8') as f:
            chosen = json.load(f).get('lang')
    except (OSError, ValueError, AttributeError):
        pass
    if chosen not in ('en', 'zh'):
        locale = next((os.environ[k] for k in ('LC_ALL', 'LC_MESSAGES', 'LANG') if os.environ.get(k)), '')
        chosen = 'zh' if locale.lower().startswith('zh') else 'en'
    LANG = chosen


def now_ms():
    return int(time.time() * 1000)


def log(state, text):
    line = time.strftime('%Y-%m-%d %H:%M:%S ') + text
    try:
        with open(os.path.join(state, 'daemon.log'), 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except OSError:
        pass


# ── records ─────────────────────────────────────────────────────────────────

def load_rec(path):
    try:
        with open(path, encoding='utf-8') as f:
            rec = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(rec, dict) or rec.get('v') != 1 or not isinstance(rec.get('sid'), str):
        return None
    # the file's name is the session id: the id goes into paths and onto a command line, so it is held to that
    if rec['sid'] != os.path.basename(path)[:-5] or not SID_RE.fullmatch(rec['sid']):
        return None
    if not isinstance(rec.get('config'), dict):
        rec['config'] = {}
    rec.setdefault('config', {})
    rec.setdefault('log', [])
    return rec


def save_rec(state, rec):
    rec['updatedAt'] = now_ms()
    rec['log'] = rec.get('log', [])[-12:]
    for key in ('pending', 'inflight', 'runner', 'note'):
        if rec.get(key) is None:
            rec.pop(key, None)
    path = os.path.join(state, 'sessions', rec['sid'] + '.json')
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(rec, f, ensure_ascii=False, indent=1)
        f.write('\n')
    os.replace(tmp, path)
    sync_marker(state, rec)


def sync_marker(state, rec):
    """pending/<sid>.json exists only while a continue is scheduled or running: a host's idle-shutdown guard can watch it."""
    path = os.path.join(state, 'pending', rec['sid'] + '.json')
    waiting = any(rec.get(k) for k in ('pending', 'inflight', 'runner'))
    try:
        if waiting:
            if not os.path.exists(path):
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, 'w', encoding='utf-8') as f:
                    json.dump({'sid': rec['sid'], 'dueAt': (rec.get('pending') or {}).get('dueAt', 0)}, f)
        elif os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def remove_rec(state, sid):
    for sub in ('sessions', 'pending', 'beats'):
        try:
            os.remove(os.path.join(state, sub, sid + '.json'))
        except OSError:
            pass


# ── who is alive ────────────────────────────────────────────────────────────

def pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.path.isdir('/proc'):
        return os.path.exists('/proc/%d' % pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def parent_of(pid):
    try:
        with open('/proc/%d/stat' % pid) as f:
            return int(f.read().rsplit(')', 1)[1].split()[1])
    except (OSError, ValueError, IndexError):
        return None


def proc_start(pid):
    """When the process started, as /proc counts it (clock ticks since boot); None where there is no /proc."""
    try:
        with open('/proc/%d/stat' % pid) as f:
            return f.read().rsplit(')', 1)[1].split()[19]
    except (OSError, ValueError, IndexError):
        return None


def cmdline_of(pid):
    """The process's command line as bytes; None where it cannot be read (no /proc, or not ours to read)."""
    try:
        with open('/proc/%d/cmdline' % pid, 'rb') as f:
            return f.read()
    except OSError:
        return None


def live_sessions():
    """session id -> pid, from Claude Code's own registry of running sessions (<config dir>/sessions/<pid>.json)."""
    live = {}
    for path in glob.glob(os.path.join(CLAUDE_DIR, 'sessions', '*.json')):
        try:
            with open(path, encoding='utf-8') as f:
                row = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(row, dict):
            continue
        pid, sid = row.get('pid'), row.get('sessionId')
        if not isinstance(sid, str) or not pid_alive(pid):
            continue
        started = row.get('procStart')
        if started is not None and proc_start(pid) not in (None, str(started)):
            continue  # a stale entry whose pid now belongs to another process
        live[sid] = pid
    return live


def runner_alive(runner, sid):
    """Whether the headless run a record names is still going (and its pid is not someone else's by now)."""
    pid = (runner or {}).get('pid')
    if not pid_alive(pid):
        return False
    cmdline = cmdline_of(pid)
    return True if cmdline is None else sid.encode() in cmdline


EDITOR_HOSTS = (b'extensionhost', b'extension-host', b'vscode', b'cursor', b'windsurf', b'code-server')


def host_of(pid):
    """(parent pid, whether that parent is an editor's extension host) for a session's process."""
    parent = parent_of(pid)
    if parent is None:
        return None
    cmdline = (cmdline_of(parent) or b'').lower()
    return parent, any(mark in cmdline for mark in EDITOR_HOSTS)


def owner_pid(state, rec, live):
    """The pid of a live process that owns the session, or None when nothing does."""
    sid = rec['sid']
    if sid in live:
        return live[sid]
    pid = (rec.get('owner') or {}).get('pid')
    if pid_alive(pid) and b'claude' in (cmdline_of(pid) or b''):
        return pid
    try:
        if time.time() - os.path.getmtime(os.path.join(state, 'beats', sid + '.json')) < BEAT_FRESH_S:
            return -1  # alive by heartbeat, pid unknown
    except OSError:
        pass
    return None


# ── the limit row in the transcript (the same reading as hooks/core.ts) ─────

def read_tail(path):
    try:
        size = os.path.getsize(path)
        with open(path, 'rb') as f:
            f.seek(max(0, size - TAIL_BYTES))
            return f.read().decode('utf-8', errors='replace')
    except OSError:
        return ''


def parse_ts(text):
    m = re.match(r'(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?Z$', text or '')
    if not m:
        return None
    secs = calendar.timegm(tuple(int(x) for x in m.groups()[:6]) + (0, 0, 0))
    return secs * 1000 + int((m.group(7) or '0')[:3].ljust(3, '0'))


def find_stop(tail, since, must_be_last=False):
    for line in reversed(tail.split('\n')):
        is_error = 'isApiErrorMessage' in line
        if not is_error and not (must_be_last and '"type":"assistant"' in line):
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get('isSidechain') is True:
            continue
        if row.get('isApiErrorMessage') is not True:
            if must_be_last and row.get('type') == 'assistant':
                return None
            continue
        at = parse_ts(row.get('timestamp'))
        if at is None:
            continue
        if at <= since:
            return None
        if row.get('error') != 'rate_limit' and row.get('apiErrorStatus') != 429:
            return None
        quota = row.get('quotaLimits')
        if not isinstance(quota, dict):
            quota = (row.get('apiErrorParams') or {}).get('rate_limit_info') or {}
        content = (row.get('message') or {}).get('content') or []
        text = ' '.join(b.get('text', '') for b in content if isinstance(b, dict))
        named = re.search(r'hit your (.+?) limit', text, re.I)
        kind = quota.get('rateLimitType') if isinstance(quota.get('rateLimitType'), str) else 'rate_limit'
        stop = {'at': at, 'type': kind, 'label': (named.group(1) + ' limit') if named else kind,
                'isModelOnly': bool(re.search(r'switch to another model', text, re.I))}
        if isinstance(quota.get('resetsAt'), (int, float)) and quota['resetsAt'] > 0:
            stop['resetsAt'] = int(quota['resetsAt'] * 1000)
        return stop
    return None


# ── when (the same rules as hooks/core.ts) ──────────────────────────────────

def jitter_ms(sid):
    h = 0
    for ch in sid:
        h = (h * 31 + ord(ch)) & 0xFFFFFFFF
    return h % 45_000


def family_of(text):
    lower = (text or '').lower()
    for name in FAMILIES:
        if name in lower:
            return name
    return None


def parse_hhmm(text):
    m = re.match(r'\s*(\d{1,2})\s*[:：]?\s*(\d{2})\s*$', text or '')
    if not m:
        return None
    hh, mm = int(m.group(1)), int(m.group(2))
    return hh * 60 + mm if hh <= 23 and mm <= 59 else None


def next_occurrence(minute_of_day, after, tz_min):
    day = 24 * 60 * 60_000
    local = after + tz_min * 60_000
    due = (local // day) * day + minute_of_day * 60_000
    if due <= local:
        due += day
    return due - tz_min * 60_000


def first_due(stop, config, now, sid):
    tz_min = time.localtime().tm_gmtoff // 60
    limited, chosen = family_of(stop.get('label')), family_of(config.get('model'))
    around = stop.get('isModelOnly') and config.get('model') and limited and chosen and limited != chosen
    reset = now if around else stop.get('resetsAt', stop['at'] + UNKNOWN_RESET_MS)
    when = config.get('when') or {}
    if when.get('kind') == 'delay' and isinstance(when.get('minutes'), (int, float)):
        return int(max(stop['at'] + when['minutes'] * 60_000, now + 5_000))  # from the stop, not from now
    if when.get('kind') == 'time' and parse_hhmm(when.get('hhmm')) is not None:
        return next_occurrence(parse_hhmm(when['hhmm']), max(now, reset), tz_min)
    return max(reset + RESET_BUFFER_MS + jitter_ms(sid), now + 5_000)


def bounce_due(stop, attempts, now, sid):
    backoff = min(2 ** max(attempts, 1) * 60_000, 30 * 60_000)
    reset = (stop['resetsAt'] + RESET_BUFFER_MS + jitter_ms(sid)) if stop and 'resetsAt' in stop else 0
    return max(reset, now + backoff)


def pending_for(stop, due_at, attempts):
    pending = {'dueAt': due_at, 'label': stop['label'], 'type': stop['type'], 'attempts': attempts}
    if 'resetsAt' in stop:
        pending['resetsAt'] = stop['resetsAt']
    if stop.get('isModelOnly'):
        pending['isModelOnly'] = True
    return pending


def settle_ran(rec, now, stop):
    was = rec.get('pending') or {}
    free = was.get('isTest') or was.get('isRecovery')
    rec['inflight'] = None
    rec['pending'] = None
    rec['runner'] = None
    if not free and rec.get('left') is not None:
        rec['left'] = max(rec['left'] - 1, 0)
    rec['log'].append({'at': now, 'via': 'headless',
                       'what': tr('test sent', '測試送出') if was.get('isTest')
                       else tr('auto-continued (%s)', '自動繼續（%s）') % limit_name(was.get('label', '?'))})
    if stop:
        rec['handledStopAt'] = stop['at']
    if not rec.get('enabled'):
        return
    if rec.get('left') == 0:
        rec['enabled'] = False
        rec['note'] = (tr('count used up, switched off', '次數用完，已關閉') if not stop else
                       tr('count used up, switched off (then hit the %s again)', '次數用完，已關閉（最後又撞到 %s）')
                       % limit_name(stop['label']))
        return
    if stop:
        rec['pending'] = pending_for(stop, first_due(stop, rec['config'], now, rec['sid']), 0)


def settle_bounce(rec, now, stop, why):
    was = rec.get('pending') or {}
    rec['inflight'] = None
    rec['runner'] = None
    if stop:
        rec['handledStopAt'] = stop['at']
    if was.get('isTest'):
        rec['pending'] = None
        rec['note'] = tr('the test did not work: ', '測試沒有成功：') + why
        return
    if not rec.get('enabled'):
        rec['pending'] = None  # switched off while the continue was on its way: nothing is tried again
        return
    attempts = was.get('attempts', 0) + 1
    if attempts >= MAX_BOUNCES:
        rec['pending'] = None
        rec['enabled'] = False
        rec['note'] = tr('failed %d times in a row (%s), switched off', '連續 %d 次沒成功（%s），已關閉') % (attempts, why)
        return
    basis = stop or {'at': now, 'type': was.get('type', 'rate_limit'), 'label': was.get('label', 'rate limit'),
                     **({'resetsAt': was['resetsAt']} if 'resetsAt' in was else {})}
    rec['pending'] = pending_for(basis, bounce_due(stop, attempts, now, rec['sid']), attempts)
    if was.get('isRecovery'):
        rec['pending']['isRecovery'] = True
    rec['log'].append({'at': now, 'via': 'headless', 'what': tr('bounced (%s)', '彈回（%s）') % why})


# ── the headless run ────────────────────────────────────────────────────────

_BIN_CACHE = {}  # path -> (mtime, version tuple)


def binary_version(path):
    """(major, minor, patch) that `<path> --version` reports; (0, 0, 0) when it cannot be asked."""
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return (0, 0, 0)
    cached = _BIN_CACHE.get(path)
    if cached and cached[0] == mtime:
        return cached[1]
    version = (0, 0, 0)
    try:
        out = subprocess.run([path, '--version'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, timeout=30, env=clean_env()).stdout
        m = re.search(r'(\d+)\.(\d+)\.(\d+)', out.decode('utf-8', errors='replace'))
        if m:
            version = tuple(int(x) for x in m.groups())
    except (OSError, subprocess.SubprocessError):
        pass
    _BIN_CACHE[path] = (mtime, version)
    return version


def claude_bin():
    """The claude binary a headless continue runs: AUTO_CONTINUE_CLAUDE_BIN when set, else the newest
    version among the one on PATH, the usual install places, and those bundled with editor extensions."""
    override = os.environ.get('AUTO_CONTINUE_CLAUDE_BIN')
    if override and os.access(override, os.X_OK):
        return override
    found = [shutil.which('claude'), os.path.join(HOME, '.local', 'bin', 'claude'),
             os.path.join(HOME, '.claude', 'local', 'claude')]
    for root in ('.vscode-server', '.vscode', '.vscode-insiders', '.vscode-server-insiders',
                 '.cursor-server', '.cursor', '.windsurf-server', '.windsurf'):
        found += glob.glob(os.path.join(HOME, root, 'extensions', 'anthropic.claude-code-*',
                                        'resources', 'native-binary', 'claude'))
    best, best_version = None, None
    seen = set()
    for path in found:
        if not path or not os.access(path, os.X_OK):
            continue
        real = os.path.realpath(path)
        if real in seen:
            continue
        seen.add(real)
        version = binary_version(path)
        if best is None or version > best_version:  # a tie keeps the earlier one: PATH comes first
            best, best_version = path, version
    return best


# What a session's host sets for that one session is dropped; how the person signs in and has set things up is kept.
DROP_ENV = ('CLAUDE_CODE_', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_AGENT_SDK_', 'VSCODE_', 'ELECTRON_',
            'AUTO_CONTINUE_')
KEEP_ENV = re.compile(r'CLAUDE_CODE_(OAUTH_TOKEN|USE_[A-Z0-9_]+|SKIP_[A-Z0-9_]+_AUTH|API_KEY_HELPER_TTL_MS|'
                      r'CLIENT_[A-Z0-9_]+|MAX_OUTPUT_TOKENS|DISABLE_[A-Z0-9_]+|PLUGIN_DIRS)')


def clean_env():
    """The daemon inherits an editor session's environment; a headless run must not think it is that session."""
    env = {k: v for k, v in os.environ.items() if KEEP_ENV.fullmatch(k) or not k.startswith(DROP_ENV)}
    env['AUTO_CONTINUE_HEADLESS'] = '1'  # tells the mod, loaded inside that run, to stand by
    return env


def build_argv(binary, rec):
    config = rec.get('config') or {}
    mode = rec.get('mode') if rec.get('mode') in PERMISSION_MODES else 'default'
    argv = [binary, '--resume', rec['sid'], '--print', '--output-format', 'json', '--permission-mode', mode]
    model = config.get('model') or rec.get('model') or ''
    if re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:\[\]-]*', model):
        argv += ['--model', model]
    if config.get('effort') in EFFORTS:
        argv += ['--effort', config['effort']]
    return argv


def slug_of(path):
    return re.sub(r'[^A-Za-z0-9]', '-', path)


def resume_cwd(rec):
    """The folder to resume the session in. `claude --resume` looks a session up under the project its
    transcript is filed in, which is the folder the session started in: not always the one it was in last."""
    transcript = rec.get('transcript') or ''
    project = os.path.basename(os.path.dirname(transcript))
    candidates = [rec.get('cwd')]
    try:
        with open(transcript, encoding='utf-8', errors='replace') as f:
            for _, line in zip(range(60), f):
                m = re.search(r'"cwd":\s*("(?:[^"\\]|\\.)*")', line)
                if m:
                    candidates.append(json.loads(m.group(1)))
                    break
    except (OSError, ValueError):
        pass
    usable = [path for path in candidates if isinstance(path, str) and path and os.path.isdir(path)]
    for path in usable:
        if slug_of(path) == project:
            return path
    return usable[0] if usable else None


class Runner:
    def __init__(self, state):
        self.state = state
        self.started = time.time()
        self.running = {}      # sid -> thread
        self.dead_since = {}   # sid -> time first seen without a process
        self.hosts = {}        # sid -> host_of(owner), noted while the owner lived
        self.checked = {}      # sid -> what the transcript looked like when it was last searched for a stop
        self.idle_since = time.time()
        self.stopping = False
        self.lock = threading.Lock()

    def rec_path(self, sid):
        return os.path.join(self.state, 'sessions', sid + '.json')

    def run_headless(self, sid):
        try:
            self._run_headless(sid)
        except Exception as error:  # a broken run must not take the daemon down
            log(self.state, '%s: run failed: %r' % (sid[:8], error))
            rec = load_rec(self.rec_path(sid))
            if rec:
                settle_bounce(rec, now_ms(), None,
                              tr('the background run failed: %s', '背景續跑出錯：%s') % str(error)[:60])
                save_rec(self.state, rec)
        finally:
            with self.lock:
                self.running.pop(sid, None)

    def _run_headless(self, sid):
        rec = load_rec(self.rec_path(sid))
        if not rec or not rec.get('pending'):
            return
        binary = claude_bin()
        cwd = resume_cwd(rec)
        if binary is None or cwd is None:
            settle_bounce(rec, now_ms(), None,
                          tr('no claude binary found', '找不到 claude 執行檔') if binary is None
                          else tr('the working directory is gone', '工作目錄不見了'))
            save_rec(self.state, rec)
            return
        argv = build_argv(binary, rec)
        started = now_ms()
        os.makedirs(os.path.join(self.state, 'runs'), exist_ok=True)
        out_path = os.path.join(self.state, 'runs', '%s-%s.json' % (sid[:8], time.strftime('%Y%m%d-%H%M%S')))
        with open(out_path, 'wb') as out:
            child = subprocess.Popen(argv, cwd=cwd, env=clean_env(), stdin=subprocess.PIPE, stdout=out,
                                     stderr=subprocess.STDOUT, start_new_session=True)
            rec['runner'] = {'pid': child.pid, 'at': started}
            rec['inflight'] = {'at': started, 'via': 'headless'}
            save_rec(self.state, rec)
            log(self.state, '%s: headless continue started (pid %d, %s): %s' % (
                sid[:8], child.pid, rec['pending'].get('label'), ' '.join(argv[1:])))
            try:
                child.stdin.write((rec['config'].get('prompt') or 'continue').encode('utf-8'))
                child.stdin.close()
            except OSError:
                pass
            try:
                code = child.wait(timeout=RUN_TIMEOUT_S)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGTERM)
                code = child.wait()
        self.settle(sid, started, code, out_path)

    def settle(self, sid, started, code, out_path):
        """Decide what a finished headless run was: real work, or a bounce off a limit."""
        rec = load_rec(self.rec_path(sid))
        if not rec or (rec.get('runner') or {}).get('at') != started:
            return  # settled already, or not this run: a run is never settled twice
        now = now_ms()
        turns = 0
        output = ''
        try:
            with open(out_path, encoding='utf-8', errors='replace') as f:
                output = f.read()
            result = json.loads(output.strip().splitlines()[-1])
            turns = int(result.get('num_turns') or 0)
        except (OSError, ValueError, IndexError, AttributeError):
            pass
        stop = find_stop(read_tail(rec.get('transcript', '')), max(started - 5_000, rec.get('handledStopAt') or 0))
        elapsed = now - started
        refused = (rec.get('config') or {}).get('model')
        if refused and turns <= 1 and elapsed < 120_000 and re.search(r'issue with the selected model', output, re.I):
            # the chosen model is not usable here: keep the count, go back to the session's own model
            rec['config']['model'] = ''
            settle_bounce(rec, now, None,
                          tr('model "%s" is not usable, back to the session\'s model',
                             '模型「%s」不能用，改回沿用 session 的模型') % refused[:40])
            outcome = 'model %s refused' % refused
        elif stop and turns <= 1 and elapsed < 120_000:
            settle_bounce(rec, now, stop, tr('hit the %s again', '又撞到 %s') % limit_name(stop['label']))
            outcome = 'bounced off ' + stop['label']
        elif code not in (0, None) and not stop and elapsed < 120_000:
            settle_bounce(rec, now, None,
                          tr('claude exited with %s, output in %s', 'claude 結束碼 %s，輸出在 %s') % (code, out_path))
            outcome = 'failed (exit %s)' % code
        else:
            settle_ran(rec, now, stop)
            outcome = 'ran %ds, %d turns%s' % (elapsed // 1000, turns, (', then hit ' + stop['label']) if stop else '')
        save_rec(self.state, rec)
        log(self.state, '%s: headless continue %s' % (sid[:8], outcome))

    def step(self):
        load_lang(self.state)
        now = now_ms()
        live = live_sessions()
        armed = 0
        paths = glob.glob(os.path.join(self.state, 'sessions', '*.json'))
        known = set()
        for path in paths:
            stem = os.path.basename(path)[:-5]
            with self.lock:
                if stem in self.running:  # our own run of it is going: its thread settles it
                    known.add(stem)
                    armed += 1
                    continue
            rec = load_rec(path)
            if rec is None:
                continue
            sid = rec['sid']
            known.add(sid)
            runner = rec.get('runner')
            if runner and not runner_alive(runner, sid):
                # a run an earlier daemon started and never settled (that daemon died mid-run). Cleared even
                # when a window owns the session again, or the record would say "running" for ever.
                self.settle(sid, runner.get('at'), None, os.devnull)
                rec = load_rec(path)
                if rec is None:
                    continue
            elif runner:
                armed += 1
                continue
            owner = owner_pid(self.state, rec, live)
            if owner is not None:
                self.dead_since.pop(sid, None)
                if owner > 0:
                    self.hosts[sid] = host_of(owner)
                armed += 1 if rec.get('enabled') or rec.get('pending') else 0
                continue
            # nothing owns this session now
            first_dead = self.dead_since.setdefault(sid, time.time())
            dead_for = time.time() - first_dead
            test = (rec.get('pending') or {}).get('isTest')
            if not rec.get('enabled') and not test:
                if now - rec.get('updatedAt', 0) > 24 * 3600_000:
                    remove_rec(self.state, sid)
                elif rec.get('pending') or rec.get('inflight'):
                    # switched off, and its process is gone: what was scheduled or marked as running is void
                    rec['pending'] = None
                    rec['inflight'] = None
                    save_rec(self.state, rec)
                else:
                    sync_marker(self.state, rec)
                continue
            if not os.path.exists(rec.get('transcript', '')):
                log(self.state, '%s: transcript is gone, record removed' % sid[:8])
                remove_rec(self.state, sid)
                continue
            changed = False
            if (rec.get('inflight') or {}).get('via') == 'session':
                # the session's own auto-continue was cut off with its process
                if dead_for < INTERRUPT_GRACE_S:
                    armed += 1
                    continue
                host = self.hosts.get(sid)
                rec['inflight'] = None
                if host is not None and host[1] and not pid_alive(host[0]):
                    # the whole editor host went away (long disconnect): pick the work up again
                    rec['pending'] = {'dueAt': now, 'label': 'rerun', 'type': 'interrupted', 'attempts': 0,
                                      'isRecovery': True}
                    log(self.state, '%s: auto-continue was cut off with its host, recovering' % sid[:8])
                else:
                    # only this window was closed while it ran: the person stopped it
                    rec['pending'] = None
                    rec['note'] = tr('the window was closed while the auto-continue ran; not run again',
                                     '自動繼續跑到一半時視窗被關掉，沒有補跑')
                changed = True
            if rec.get('inflight') and not rec.get('runner'):
                rec['inflight'] = None  # a headless run's mark with no run behind it
                changed = True
            if not rec.get('pending') and (rec.get('left') is None or rec.get('left', 0) > 0):
                # a dead session's transcript does not grow: search it again only when it, or the record, changed
                try:
                    info = os.stat(rec['transcript'])
                    seen = (info.st_mtime_ns, info.st_size, rec.get('updatedAt'), rec.get('handledStopAt'))
                except OSError:
                    seen = None
                stop = None
                if seen is None or self.checked.get(sid) != seen:
                    self.checked[sid] = seen
                    stop = find_stop(read_tail(rec['transcript']), rec.get('handledStopAt') or 0, must_be_last=True)
                if stop:
                    # the process went away before the mod could schedule this stop
                    rec['pending'] = pending_for(stop, first_due(stop, rec['config'], now, sid), 0)
                    rec['handledStopAt'] = stop['at']
                    changed = True
            if changed:
                save_rec(self.state, rec)
            else:
                sync_marker(self.state, rec)
            pending = rec.get('pending')
            if not pending:
                # armed, its process gone, and stopped at no limit: nothing will ever come due here unless a
                # window opens it again (then the mod has it). It does not keep the daemon up, and not for ever.
                if now - rec.get('updatedAt', 0) > STALE_ARMED_MS:
                    remove_rec(self.state, sid)
                continue
            armed += 1
            due = pending.get('dueAt', 0) <= now
            settled = dead_for >= DEAD_GRACE_S and time.time() - self.started >= START_GRACE_S
            if due and settled:
                with self.lock:
                    if len(self.running) < MAX_PARALLEL and sid not in self.running:
                        thread = threading.Thread(target=self.run_headless, args=(sid,), daemon=True)
                        self.running[sid] = thread
                        thread.start()
        for seen_sid in [k for k in self.checked if k not in known]:
            self.checked.pop(seen_sid, None)
            self.hosts.pop(seen_sid, None)
            self.dead_since.pop(seen_sid, None)
        for sub in ('pending', 'beats'):
            for path in glob.glob(os.path.join(self.state, sub, '*.json')):
                if os.path.basename(path)[:-5] not in known:
                    try:
                        os.remove(path)
                    except OSError:
                        pass
        if armed:
            self.idle_since = time.time()
        return armed

    def loop(self):
        log(self.state, 'daemon %s started (pid %d)' % (VERSION, os.getpid()))
        while not self.stopping:
            try:
                self.step()
            except Exception as error:
                log(self.state, 'step failed: %r' % (error,))
            with self.lock:
                busy = bool(self.running)
            if not busy and time.time() - self.idle_since > IDLE_EXIT_S:
                log(self.state, 'nothing armed for %d min, exiting' % (IDLE_EXIT_S // 60))
                break
            if not busy and not os.path.exists(os.path.abspath(__file__)):
                log(self.state, 'the mod was removed, exiting')
                break
            for _ in range(POLL_S):
                if self.stopping:
                    break
                time.sleep(1)
        log(self.state, 'daemon stopped')


def detach(out_path):
    """Leave the caller's session and terminal (double fork), so the caller's exit does not take us along."""
    if os.fork() > 0:
        os._exit(0)
    os.setsid()
    if os.fork() > 0:
        os._exit(0)
    sys.stdout.flush()
    sys.stderr.flush()
    with open(os.devnull, 'rb') as null, open(out_path, 'ab') as out:
        os.dup2(null.fileno(), 0)
        os.dup2(out.fileno(), 1)
        os.dup2(out.fileno(), 2)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--state', default=os.environ.get('AUTO_CONTINUE_STATE_DIR')
                        or os.path.join(HOME, '.local', 'state', 'auto-continue'))
    parser.add_argument('--once', action='store_true', help='one pass, then exit (for checking)')
    parser.add_argument('--detach', action='store_true',
                        help='go to the background: own session, output appended to <state>/daemon.out')
    args = parser.parse_args()
    state = os.path.abspath(args.state)
    for sub in ('sessions', 'pending', 'beats', 'runs'):
        os.makedirs(os.path.join(state, sub), exist_ok=True)
    try:
        # prompts, working directories and run output are the person's own. Closed at the folder, not with
        # a umask: a umask would be inherited by every headless run and change the files it writes.
        os.chmod(state, 0o700)
    except OSError:
        pass
    if args.detach:
        detach(os.path.join(state, 'daemon.out'))
    load_lang(state)
    runner = Runner(state)
    pid_path = os.path.join(state, 'daemon.pid')
    lock = open(os.path.join(state, 'daemon.lock'), 'w')
    if args.once:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print('a runner is already at work on this state directory; --once does nothing beside it')
            return 0
        print('armed: %d' % runner.step())
        for thread in list(runner.running.values()):
            thread.join()
        return 0

    for attempt in range(40):
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            # another instance holds it: step aside for the same version, replace an older one
            try:
                with open(pid_path) as f:
                    other, other_version = (f.read().split() + ['', ''])[:2]
            except OSError:
                other, other_version = '', ''
            if other_version == VERSION:
                return 0
            if attempt == 0 and other.isdigit():
                try:
                    os.kill(int(other), signal.SIGTERM)
                except OSError:
                    pass
            time.sleep(0.5)
    else:
        return 1
    with open(pid_path, 'w') as f:
        f.write('%d %s\n' % (os.getpid(), VERSION))

    def stop(*_):
        runner.stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        runner.loop()
    finally:
        try:
            os.remove(pid_path)
        except OSError:
            pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
