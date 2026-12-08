# auto-continue — auto continue / auto resume Claude Code after a usage limit resets

A [Claude Code](https://claude.com/claude-code) mod (plugin) that **automatically continues a session when its usage limit resets**. When a session stops with *"You've hit your 5-hour limit · resets 2:50pm"*, *"You've hit your weekly limit"* or a model-specific limit, the mod reads which limit it was and when it resets, waits, and then sends your prompt (default: `continue`) so the work carries on unattended — overnight, over a weekend, or after the window was closed.

**Keywords:** Claude Code auto continue, auto resume, resume after rate limit, usage limit reached, 5-hour limit, weekly limit, session limit, limit reset, keep going overnight, unattended, VS Code extension, CLI, plugin, mod.

繁體中文說明在[下面](#繁體中文)。

## What it does

- **A switch per session.** Every session window has its own on/off switch in a row above the prompt. Nothing is continued unless that session is armed.
- **Detects the limit by itself.** 5-hour, weekly, and model-specific limits ("Switch to another model to continue") are told apart from the stop itself, together with the exact reset time. No clock guessing, no scraping of the screen.
- **Your prompt, model and effort.** Choose the text that is sent, and optionally a different model and effort level for the continued turn only.
- **How many times.** 1–5 times, or unlimited (keep continuing after every limit). Default: once.
- **When.** At the reset of the limit that stopped the session (default), at the first given clock time after the reset (for example `08:00`), or a fixed number of minutes after the stop.
- **A list of every armed session.** Open it from any session: which sessions are armed, across all projects, with their limit, send time, remaining count, model and prompt — and a count in the button. Cancel any of them from there.
- **Survives a closed window.** If the session's process is gone when the time comes (window closed, the editor's remote host disposed after a long disconnect, machine restarted), a small background runner resumes that conversation headless with `claude --resume <session> -p`, using the permission mode the session was in.
- **Does not waste your count.** A continue that bounces straight off a still-active limit is not counted; it is rescheduled for the new reset with a back-off. A prompt you type yourself cancels the scheduled one.

## Install

At the prompt of a terminal session:

```
/plugin install auto-continue --marketplace astcgt/auto-continue-after-reset-mod
```

Answer `y` to add the marketplace, then pick a scope. Choose the **user** scope to have it in every project and every session on the machine.

From a shell:

```
claude plugin install auto-continue --marketplace astcgt/auto-continue-after-reset-mod
```

On a version whose `plugin install` has no `--marketplace` option yet (2.1.286, for example), the same in two steps from a shell:

```
claude plugin marketplace add astcgt/auto-continue-after-reset-mod
claude plugin install auto-continue@auto-continue-after-reset-mod
```

(At the prompt of a session: `/plugin marketplace add …` and `/plugin install …`, with the same arguments.)

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `astcgt/auto-continue-after-reset-mod`, then **Add plugin**.

Installed at the user scope it also loads in sessions of the VS Code extension. Sessions that are already open pick it up after `/reload-plugins` or when they are reopened.

### Requirements

- A Claude Code version with mods (plugins that carry a hooks module). Developed and tested on **2.1.339** on Linux (the binary the VS Code extension ships, driven as real sessions). It also runs on the 2.1.286 CLI; there a model alias such as `sonnet` is not accepted for the continued turn, so use a full model ID or keep the session's model (if the model is refused, the mod falls back to the session's model by itself).
- The background runner needs `python3` on `PATH` (standard library only; tested with 3.10) and a POSIX system; it is tested on **Linux**. It should run on macOS but that is untested. On Windows it does not start, and the mod then says so once and still continues sessions whose window is open.
- Nothing else: no npm packages, no API key, no network access of its own.

## Use

The row above the prompt:

```
● Auto-continue on   5-hour limit → sends 14:51 (in 2 h 7 min) · at the limit reset · 1 left · session model   Settings   List (3)
```

Press the switch to arm the session, **Settings** to change what is sent and when, **List (N)** to see every armed session.

Or the slash command, which works on every surface:

| Command | What it does |
| --- | --- |
| `/auto-continue` or `/auto-continue status` | this session's switch, schedule and settings |
| `/auto-continue on` | arm this session (if it is already stopped at a limit, that stop is scheduled at once) |
| `/auto-continue off` | disarm it and drop what was scheduled |
| `/auto-continue list` | every armed session on this machine, with details and a count |
| `/auto-continue test` | send the prompt once in 10 seconds, to see it work; not counted |
| `/auto-continue lang en` · `lang zh` | interface language: English or Traditional Chinese |

### Settings (per session)

| Setting | Values | Default |
| --- | --- | --- |
| Prompt | any text; a slash command such as `/my-command args` also works | `continue` |
| Model | same as the session, `fable`, `opus`, `sonnet`, `haiku`, or a custom model ID | same as the session |
| Effort | same as the session, `low`, `medium`, `high`, `xhigh`, `max` | same as the session |
| Count | 1–5, or unlimited | 1 |
| When | at the limit's reset · first `HH:MM` after the reset · N minutes after the stop | at the reset |

Model and effort apply to the continued turn only; your own turns keep the session's settings. **Save as the default for new sessions** stores the current settings for sessions armed later.

The interface is in **English or Traditional Chinese (繁體中文)**. It follows the locale (`LC_ALL`, `LC_MESSAGES`, `LANG`: `zh…` gives Chinese) until you choose one in Settings or with `/auto-continue lang zh`; the choice is shared by every session.

If a **model-specific** limit stopped the session and you chose a different model family for the continue, it is sent right away instead of waiting days for that model's reset.

## How it works

1. When a turn of an armed session ends on a rate-limit error, the mod reads the rejection row Claude Code wrote to the session's transcript: the limit's name, its type and its reset time. An idle armed session also looks at the end of its transcript on every tick, so a stop is still scheduled when that error never reached the mod as an event.
2. It stores a due time in a small per-session record (`~/.local/state/auto-continue/sessions/<session id>.json`): reset + 60 s + a per-session offset of 0–45 s, so that several sessions do not all fire in the same second.
3. A 15-second tick in the session checks the record. When it is due and the session is idle, the prompt is submitted in that window as if you had typed it.
4. If the session has no live process at that time, the background runner (`daemon/auto_continue_daemon.py`, started by the mod, one per machine, exits by itself when nothing is armed) resumes it headless. It never touches a session whose process is alive.
5. After a machine restart, opening any session wakes the runner, which catches up on what came due meanwhile.

Because the schedule lives in a file and is re-read every tick, a reloaded window, an updated extension or a restarted editor does not lose it.

### Things to know

- **Permissions in a headless continue.** The runner passes the permission mode the session had when it stopped (`--permission-mode`). In a mode that asks before a tool runs there is nobody to ask, so such a tool call is refused and the run may get less done than it would in the window. Sessions that should work through the night unattended are best armed in a mode that does not need you.
- **A continue cut off mid-run** (its process died while the continued turn was running) is picked up again only when the whole editor host went away; when only that window was closed, it is taken as you stopping it.
- **What is not counted.** A continue that comes straight back off a limit, one that fails at once for another reason (the API was overloaded, the network was down), and one whose model the account cannot use (the mod then falls back to the session's model) are tried again later with a growing back-off and do not use up the count. After 8 such bounces in a row the session is disarmed, with the reason shown in the row.
- **A slash command as the prompt** (`/my-command args`) is run as a command. Model and effort apply when that command starts a turn.
- **The background runner's environment** is the one of the session that started it (minus what belongs to that one session): `PATH`, the time zone and how you are signed in are taken from there for every headless continue.
- **The state folder is yours alone** (mode 700). Whoever can write to it can make the runner resume a session with a prompt and a permission mode of their choosing, so do not point `AUTO_CONTINUE_STATE_DIR` at a shared or repository folder. The permission mode is the one the session had at the stop.
- A record that is armed but whose process is gone, with nothing scheduled, is dropped after 30 days. Clock times (`HH:MM`) use the machine's current UTC offset; a schedule that crosses a daylight-saving change can be an hour off.
- Output of headless runs is kept in `~/.local/state/auto-continue/runs/`, the runner's log in `daemon.log` there.
- While a continue is scheduled or running, `~/.local/state/auto-continue/pending/<session id>.json` exists. A host with an idle-shutdown policy can watch that folder to stay up.

### Adapting it

| What | Where |
| --- | --- |
| Defaults for new sessions (prompt, model, effort, count, when) | Settings → **Save as the default for new sessions**, or edit `~/.local/state/auto-continue/defaults.json` |
| Where the state lives | environment variable `AUTO_CONTINUE_STATE_DIR` |
| Which `claude` binary a headless continue runs | environment variable `AUTO_CONTINUE_CLAUDE_BIN` (default: the newest version found on `PATH`, in `~/.local/bin`, or bundled with an editor extension) |
| Language | Settings, `/auto-continue lang en` or `lang zh`, or `{"lang": "en"}` in `~/.local/state/auto-continue/settings.json` |
| Wait after the reset (60 s + 0–45 s per session), back-off, bounce limit (8) | constants at the top of `hooks/core.ts`, mirrored in `daemon/auto_continue_daemon.py` |
| Wording of a limit message it should recognise | `findStop` in `hooks/core.ts` and `find_stop` in the daemon |

## Uninstall

```
claude plugin uninstall auto-continue
pkill -f auto_continue_daemon.py
```

The second line stops the background runner, so that nothing armed earlier is still continued (it also stops by itself within minutes once nothing is scheduled, or once the mod's files are gone). `~/.local/state/auto-continue` can then be removed.

## Develop

```
claude plugin validate .
claude plugin test .
```

`hooks/core.ts` holds the scheduling rules and the transcript reading (pure functions), `hooks/register.tsx` the hooks and the row, `daemon/auto_continue_daemon.py` the background runner (it mirrors the rules in `core.ts`), `types/index.d.ts` the record format both share.

## Status

Version 0.1.0. Covered by the test suite in `hooks/flow.test.tsx` and by end-to-end runs of real sessions (scheduled send, model override, background takeover of a session whose process was gone). Limit detection is built from transcript rows recorded at real limit stops; reports of a limit message it does not recognise are welcome as issues.

An independent, unofficial mod.

## License

MIT

---

## 繁體中文

Claude Code 的 mod（plugin）：**session 撞到用量限額停下來之後，等限額重置自動繼續**。

- **每個 session 視窗有自己的開關**（輸入框上方那一排），沒開的 session 不會被動到。
- **自動判斷是哪一種限額**：5-hour、weekly、模型專屬限額，連同確切的重置時間，都從停下來的那一刻讀出來。
- 可以設定**繼續時送出的 prompt**、**模型**和 **effort**（只套用在自動繼續的那一回合）。
- **次數**：1–5 次或不限（一直繼續），預設 1 次。
- **時機**：限額重置時（預設）、重置後的第一個指定時刻（例如 `08:00`）、或停止後延遲幾分鐘。
- **清單**：任何一個 session 都能點開，看到這台機器上所有掛著 auto continue 的 session（哪一種限額、幾點送、剩幾次、模型、prompt），按鈕上有個數，也可以從清單取消。
- **視窗關了也會繼續**：到點時 session 的程序不在（視窗關掉、遠端連線斷太久被收掉、機器重開），背景程式會用 `claude --resume <session> -p` 接手，權限模式沿用掛上時的那一個。
- 送出去馬上又被限額擋回來**不扣次數**，會照新的重置時間重排；你自己送了 prompt，排好的那一次就作廢。

### 安裝

在終端機 session 的輸入框：

```
/plugin install auto-continue --marketplace astcgt/auto-continue-after-reset-mod
```

回答 `y` 加入 marketplace，scope 選 **user**，這台機器上所有專案、所有 session 都會有。或在 shell：

```
claude plugin install auto-continue --marketplace astcgt/auto-continue-after-reset-mod
```

`plugin install` 還沒有 `--marketplace` 選項的版本（例如 2.1.286）分兩步：

```
claude plugin marketplace add astcgt/auto-continue-after-reset-mod
claude plugin install auto-continue@auto-continue-after-reset-mod
```

已經開著的 session 要 `/reload-plugins` 或重開才會載入。

### 用法

介面有英文和繁體中文：預設跟著系統語系（`LANG` 是 `zh…` 就是中文），也可以在設定裡選，或輸入 `/auto-continue lang zh`，選了之後所有 session 都一樣。

按輸入框上方的 `○ Auto-continue 關` 打開，`設定` 改 prompt／模型／effort／次數／時機，`清單（N）` 看全部。或用指令：`/auto-continue on | off | status | list | test`（`test` 會在 10 秒後送一次，不扣次數，用來確認會動）。

### 注意

- 背景接手時沒有人可以按核准：權限模式是「每次都問」的話，需要核准的工具會被拒絕，能做的事比視窗開著時少。
- 送出去馬上被限額擋回、一開始就因為別的原因失敗（API 過載、網路斷線）、或設定的模型不能用，都不扣次數，會隔一段時間再試；連續 8 次就關閉並寫出原因。
- 解除安裝：`claude plugin uninstall auto-continue`，再 `pkill -f auto_continue_daemon.py` 停掉背景程式。
- 背景程式需要 `python3`（在 Linux 上測過）；沒有的話，視窗開著的 session 仍然會自動繼續。
- 狀態放在 `~/.local/state/auto-continue/`（每個 session 一個檔），背景續跑的輸出在裡面的 `runs/`。
