# auto-continue — auto continue / auto resume Claude Code after a usage limit resets

A [Claude Code](https://claude.com/claude-code) mod (plugin) that **automatically continues a session when its usage limit resets**. When a session stops with *"You've hit your 5-hour limit · resets 2:50pm"*, *"You've hit your weekly limit"* or a model-specific limit, the mod reads which limit it was and when it resets, waits, and then sends your prompt (default: `continue`) so the work carries on unattended — overnight, over a weekend, or after the window was closed.

**Keywords:** Claude Code auto continue, auto resume, resume after rate limit, usage limit reached, 5-hour limit, weekly limit, session limit, limit reset, keep going overnight, unattended, VS Code extension, CLI, plugin, mod.

**[繁體中文說明](#繁體中文)**

<p align="center"><img src="docs/images/band-en.png" alt="The auto-continue row above the prompt: switched on, a 5-hour limit detected, the continue scheduled for its reset" width="900"></p>

## What it does

- **A switch per session.** Every session window has its own on/off switch in a row above the prompt. Nothing is continued unless that session is armed.
- **Detects the limit by itself.** 5-hour, weekly, and model-specific limits ("Switch to another model to continue") are told apart from the stop itself, together with the exact reset time. No clock guessing, no scraping of the screen.
- **Your prompt, model and effort.** Choose the text that is sent, and optionally a different model and effort level for the continued turn only.
- **How many times.** 1–5 times, or unlimited (keep continuing after every limit). Default: once.
- **When.** At the reset of the limit that stopped the session (default), at the first given clock time after the reset (for example `08:00`), or a fixed number of minutes after the stop.
- **A list of every armed session.** Open it from any session: which sessions are armed, across all projects, with their limit, send time, remaining count, model and prompt — and a count in the button. Cancel any of them from there.
- **Survives a closed window.** If the session's process is gone when the time comes (window closed, the editor's remote host disposed after a long disconnect, machine restarted), a small background runner resumes that conversation headless with `claude --resume <session> -p`, using the permission mode the session was in.
- **Does not waste your count.** A continue that bounces straight off a still-active limit is not counted; it is rescheduled for the new reset with a back-off. A prompt you type yourself cancels the scheduled one.

## Screenshots

The pictures are captures of a real terminal session with the mod installed, in three demo projects. The limit stop was simulated by writing the limit row Claude Code writes at a real stop into the session's transcript; everything else is the mod at work.

**Armed and scheduled** (the picture at the top). The session was stopped by its 5-hour limit; the mod read the reset time and shows when the continue will be sent.

**Settings** (per session): the prompt, model, effort, count, when, and the interface language.

<img src="docs/images/settings-en.png" alt="Settings panel: prompt, model, effort, count, when to continue, language, save, test and save-as-default buttons" width="900">

**The list** of every armed session on the machine, across projects, with what each one will do. One is scheduled at its 5-hour reset, one at the first 08:00 after its weekly reset with no limit on the count, one is standing by with its own model.

<img src="docs/images/list-en.png" alt="List of three armed sessions in three projects with their limit, send time, count, model, prompt and whether the window is alive" width="900">

**When the time comes** the prompt is submitted in that window, as if you had typed it, and the count goes down (here the count was 1, so the switch turns itself off).

<img src="docs/images/sent-en.png" alt="The prompt continue submitted by the plugin, the answer, and the row now off with count used up" width="900">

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
[ ● Auto-continue on ] [ Settings ][ List (3) ]  5-hour limit → sends 14:51 (in 2 h 7 min) · at the limit reset · 1 left · session model
```

Press the switch to arm the session, **Settings** to change what is sent and when, **List (N)** to see every armed session. In the terminal, `ctrl+x` then `tab` moves the keys to the row; `tab` goes from button to button, `enter` presses, `esc` goes back to the prompt.

Or the slash command, which works on every surface:

| Command | What it does |
| --- | --- |
| `/auto-continue` or `/auto-continue status` | this session's switch, schedule and settings |
| `/auto-continue on` | arm this session (if it is already stopped at a limit, that stop is scheduled at once) |
| `/auto-continue off` | disarm it and drop what was scheduled |
| `/auto-continue list` | every armed session on this machine, with details and a count |
| `/auto-continue test` | send the prompt once in 10 seconds, to see it work; not counted. Refused while a real continue is scheduled or running, since the test would replace it |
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

`hooks/core.ts` holds the scheduling rules and the transcript reading (pure functions), `hooks/register.tsx` the hooks and the row, `daemon/auto_continue_daemon.py` the background runner (it mirrors the rules in `core.ts`), `types/index.d.ts` the record format both share. When releasing, raise `version` in `.claude-plugin/plugin.json` and `VERSION` in the daemon together.

## Status

Version 0.1.0. Covered by the test suite in `hooks/flow.test.tsx` and by end-to-end runs of real sessions (scheduled send, model override, background takeover of a session whose process was gone). Limit detection is built from transcript rows recorded at real limit stops; reports of a limit message it does not recognise are welcome as issues.

An independent, unofficial mod.

## License

MIT

---

## 繁體中文

Claude Code 的 mod（plugin）：**session 撞到用量限額停下來之後，等限額重置就自動繼續**。session 停在 *"You've hit your 5-hour limit · resets 2:50pm"*、*"You've hit your weekly limit"* 或某個模型專屬的限額時，這個 mod 會讀出是哪一種限額、什麼時候重置，等到那時候再送出你設定的 prompt（預設 `continue`），讓工作在沒人看著的時候接著做下去：整晚、整個週末，或視窗已經關掉也一樣。

**[English](#what-it-does)**

<p align="center"><img src="docs/images/band-zh.png" alt="輸入框上方的 auto-continue 列：已開啟，偵測到 5 小時限額，排在重置時送出" width="900"></p>

### 功能

- **每個 session 有自己的開關。** 每個 session 視窗的輸入框上方都有一排自己的開關，沒有打開的 session 不會被動到。
- **自己判斷是哪一種限額。** 5 小時、每週、模型專屬限額（"Switch to another model to continue"）都從停下來的那一筆紀錄分辨，連同確切的重置時間。不用猜時間，也不是去抓螢幕上的字。
- **prompt、模型、effort 可以自己選。** 設定繼續時送出的文字；也可以另外指定模型和 effort，只套用在自動繼續的那一回合。
- **次數。** 1–5 次，或不限（每次撞到限額都繼續）。預設 1 次。
- **時機。** 停下來的那個限額重置時（預設）、重置後第一個指定時刻（例如 `08:00`），或停下來之後固定幾分鐘。
- **所有掛著的 session 一覽。** 從任何一個 session 都能打開：跨專案列出哪些 session 掛著、各自是哪一種限額、幾點送出、剩幾次、模型和 prompt，按鈕上有數量，也可以從清單取消任何一個。
- **視窗關了也會繼續。** 到時間時 session 的程序已經不在（視窗關掉、遠端連線斷太久被編輯器收掉、機器重開），會由一個小小的背景程式用 `claude --resume <session> -p` 在背景接著跑那段對話，權限模式沿用 session 停下來時的那一個。
- **不浪費次數。** 送出去馬上又被還沒過的限額擋回來，不算一次，會照新的重置時間、加上逐次拉長的間隔重排。你自己送出 prompt 的話，排好的那一次就作廢。

### 畫面

下面的圖是裝了這個 mod 的真實終端機 session 截圖，用三個示範專案拍的。限額停止是模擬的：把 Claude Code 在真正撞到限額時寫進逐字稿的那一筆紀錄寫進去；其餘全部是 mod 實際運作的畫面。

**已開啟並排好時間**（最上面那張圖）。session 被 5 小時限額擋下，mod 讀到重置時間，顯示幾點會送出。

**設定**（每個 session 各自的）：prompt、模型、effort、次數、時機，以及介面語言。

<img src="docs/images/settings-zh.png" alt="設定面板：prompt、模型、effort、次數、什麼時候繼續、語言，以及儲存、測試、存成預設的按鈕" width="900">

**清單**：這台機器上所有掛著的 session，跨專案，各自會做什麼。一個排在 5 小時限額重置時；一個排在每週限額重置後的第一個 08:00、次數不限；一個待命中，用自己指定的模型。

<img src="docs/images/list-zh.png" alt="三個專案裡三個掛著的 session，各自的限額、送出時間、次數、模型、prompt、視窗是否還在" width="900">

**時間到了**，prompt 會在那個視窗送出，就像你自己打的一樣，次數減一（這裡次數是 1，所以開關自己關掉）。

<img src="docs/images/sent-zh.png" alt="plugin 送出的 prompt continue、回覆，以及次數用完後已關閉的開關列" width="900">

### 安裝

在終端機 session 的輸入框：

```
/plugin install auto-continue --marketplace astcgt/auto-continue-after-reset-mod
```

回答 `y` 加入 marketplace，再選 scope。選 **user**，這台機器上所有專案、所有 session 都會有。

在 shell：

```
claude plugin install auto-continue --marketplace astcgt/auto-continue-after-reset-mod
```

`plugin install` 還沒有 `--marketplace` 選項的版本（例如 2.1.286），在 shell 分兩步：

```
claude plugin marketplace add astcgt/auto-continue-after-reset-mod
claude plugin install auto-continue@auto-continue-after-reset-mod
```

（在 session 的輸入框則是 `/plugin marketplace add …` 和 `/plugin install …`，參數相同。）

桌面版 app 不能用 `/plugin`：按輸入框旁邊的 **+**，選 **Plugins**，**Add marketplace** 填 `astcgt/auto-continue-after-reset-mod`，再 **Add plugin**。

裝在 user scope 的話，VS Code 擴充套件裡的 session 也會載入。已經開著的 session 要 `/reload-plugins` 或重開才會載入。

#### 需求

- 支援 mod（帶 hooks 模組的 plugin）的 Claude Code 版本。在 Linux 上以 **2.1.339** 開發和測試（VS Code 擴充套件附帶的那個執行檔，用真實 session 跑過）。2.1.286 的 CLI 也能用；但那一版在自動繼續的回合不接受 `sonnet` 這類模型別名，請填完整的模型 ID，或沿用 session 的模型（模型被拒時，mod 會自己改回 session 的模型）。
- 背景程式需要 `PATH` 上有 `python3`（只用標準函式庫；在 3.10 測過）和 POSIX 系統；在 **Linux** 上測過。macOS 應該可以跑，但沒有測過。Windows 上背景程式不會啟動，mod 會提示一次，視窗開著的 session 照樣會自動繼續。
- 其他都不需要：沒有 npm 套件、不需要 API key、自己不連網路。

### 用法

輸入框上方那一排：

```
[ ● Auto-continue 開 ] [ 設定 ][ 清單（3） ]  5 小時限額 → 14:51 送出（2 小時 7 分後） · 限額重置時 · 剩 1 次 · 沿用模型
```

按開關掛上這個 session，按 **設定** 改送出的內容和時機，按 **清單（N）** 看所有掛著的 session。在終端機裡先按 `ctrl+x` 再按 `tab` 把按鍵移到這一排；`tab` 換按鈕，`enter` 按下，`esc` 回到輸入框。

也可以用 slash 指令，所有介面都能用：

| 指令 | 作用 |
| --- | --- |
| `/auto-continue` 或 `/auto-continue status` | 這個 session 的開關、排程和設定 |
| `/auto-continue on` | 掛上這個 session（如果已經停在限額上，會立刻把那次停止排進去） |
| `/auto-continue off` | 取消掛上，並丟掉已經排好的 |
| `/auto-continue list` | 這台機器上所有掛著的 session，含細節和數量 |
| `/auto-continue test` | 10 秒後送一次 prompt，確認會動；不扣次數。已經排好或正在跑真正的自動繼續時會拒絕，因為測試會把它蓋掉 |
| `/auto-continue lang en` · `lang zh` | 介面語言：英文或繁體中文 |

#### 設定（每個 session 各自的）

| 設定 | 可選的值 | 預設 |
| --- | --- | --- |
| Prompt | 任何文字；也可以是 slash 指令，例如 `/my-command args` | `continue` |
| 模型 | 沿用 session、`fable`、`opus`、`sonnet`、`haiku`，或自訂模型 ID | 沿用 session |
| Effort | 沿用 session、`low`、`medium`、`high`、`xhigh`、`max` | 沿用 session |
| 次數 | 1–5，或不限 | 1 |
| 時機 | 限額重置時 · 重置後第一個 `HH:MM` · 停止後 N 分鐘 | 限額重置時 |

模型和 effort 只套用在自動繼續的那一回合；你自己的回合仍然用 session 的設定。**存成新 session 的預設** 會把目前的設定存起來，之後新掛上的 session 都從這組開始。

介面有**英文和繁體中文**。在你選定之前跟著系統語系（`LC_ALL`、`LC_MESSAGES`、`LANG`，`zh…` 就是中文）；可以在設定裡選，或輸入 `/auto-continue lang zh`。選了之後所有 session 都一樣。

如果擋下 session 的是**模型專屬**的限額，而你替自動繼續選了另一個模型家族，會馬上送出，不用等好幾天讓那個模型的限額重置。

### 運作方式

1. 掛著的 session 有一個回合因為 rate-limit 錯誤結束時，mod 會讀 Claude Code 寫進那個 session 逐字稿的拒絕紀錄：限額的名稱、類型和重置時間。閒置中的掛著的 session 每個 tick 也會看一次逐字稿的結尾，所以即使那個錯誤沒有以事件的形式送到 mod，也照樣排得到。
2. 它把送出時間存進每個 session 一份的小紀錄（`~/.local/state/auto-continue/sessions/<session id>.json`）：重置時間 + 60 秒 + 每個 session 固定的 0–45 秒錯開，避免好幾個 session 在同一秒一起送。
3. session 裡每 15 秒一次的 tick 會檢查這份紀錄。時間到了而且 session 閒置，就在那個視窗送出 prompt，就像你自己打的一樣。
4. 如果那時候 session 已經沒有活著的程序，背景程式（`daemon/auto_continue_daemon.py`，由 mod 啟動，一台機器一個，沒有東西掛著就自己結束）會在背景接手。程序還活著的 session，它絕對不碰。
5. 機器重開之後，打開任何一個 session 就會叫醒背景程式，把這段期間到期的補上。

因為排程存在檔案裡、每個 tick 都重新讀，所以重新載入視窗、更新擴充套件、重開編輯器都不會讓它不見。

#### 注意事項

- **背景接手時的權限。** 背景程式會傳入 session 停下來時的權限模式（`--permission-mode`）。如果是工具執行前要先問你的模式，背景裡沒有人可以按核准，那些工具呼叫會被拒絕，能完成的事會比視窗開著時少。要整晚無人看管的 session，最好在不需要你核准的模式下掛上。
- **跑到一半被切斷的自動繼續**（續跑的那一回合還在跑，程序就死了），只有在整個編輯器 host 都消失時才會補跑；只關掉那個視窗的話，視為你自己把它停掉。
- **不扣次數的情況。** 送出去馬上被限額擋回、一開始就因為別的原因失敗（API 過載、網路斷線）、或帳號不能用設定的模型（mod 會改回 session 的模型），都會在之後用逐次拉長的間隔再試，不扣次數。連續 8 次都這樣，就會關掉這個 session 的開關，並在那一排寫出原因。
- **prompt 是 slash 指令時**（`/my-command args`）會當成指令執行。模型和 effort 在那個指令開始一個回合時套用。
- **背景程式的環境** 沿用啟動它的那個 session（去掉只屬於那個 session 的部分）：每次背景續跑的 `PATH`、時區、登入方式都從那裡來。
- **狀態資料夾只有你能用**（權限 700）。能寫進這個資料夾的人，就能讓背景程式用他指定的 prompt 和權限模式接續某個 session，所以不要把 `AUTO_CONTINUE_STATE_DIR` 指到共用資料夾或 repo 裡。權限模式用的是 session 停下來時的那一個。
- 掛著、但程序已經不在、也沒有排程的紀錄，30 天後刪除。時刻（`HH:MM`）用機器當下的 UTC 時差；跨越日光節約時間切換的排程可能差一小時。
- 背景續跑的輸出放在 `~/.local/state/auto-continue/runs/`，背景程式的紀錄在同一個資料夾的 `daemon.log`。
- 有自動繼續已排好或正在跑的時候，`~/.local/state/auto-continue/pending/<session id>.json` 會存在。有閒置關機機制的主機可以監看這個資料夾，讓主機保持開著。

#### 依自己的環境調整

| 要改什麼 | 在哪裡改 |
| --- | --- |
| 新 session 的預設（prompt、模型、effort、次數、時機） | 設定 → **存成新 session 的預設**，或直接改 `~/.local/state/auto-continue/defaults.json` |
| 狀態放哪裡 | 環境變數 `AUTO_CONTINUE_STATE_DIR` |
| 背景續跑用哪一個 `claude` 執行檔 | 環境變數 `AUTO_CONTINUE_CLAUDE_BIN`（預設：在 `PATH`、`~/.local/bin` 或編輯器擴充套件附帶的執行檔中，挑版本最新的） |
| 語言 | 設定、`/auto-continue lang en` 或 `lang zh`，或在 `~/.local/state/auto-continue/settings.json` 寫 `{"lang": "en"}` |
| 重置後等多久（60 秒 + 每個 session 0–45 秒）、重試間隔、彈回上限（8 次） | `hooks/core.ts` 最上面的常數，`daemon/auto_continue_daemon.py` 裡有對應的同一組 |
| 要多認得一種限額訊息的寫法 | `hooks/core.ts` 的 `findStop` 和背景程式的 `find_stop` |

### 解除安裝

```
claude plugin uninstall auto-continue
pkill -f auto_continue_daemon.py
```

第二行停掉背景程式，之前掛上的就不會再被繼續（沒有任何排程、或 mod 的檔案不見之後，它也會在幾分鐘內自己結束）。之後可以把 `~/.local/state/auto-continue` 刪掉。

### 開發

```
claude plugin validate .
claude plugin test .
```

`hooks/core.ts` 是排程規則和讀逐字稿的部分（純函式），`hooks/register.tsx` 是各個 hook 和那一排介面，`daemon/auto_continue_daemon.py` 是背景程式（規則和 `core.ts` 一致），`types/index.d.ts` 是兩邊共用的紀錄格式。發新版時，`.claude-plugin/plugin.json` 的 `version` 和背景程式裡的 `VERSION` 要一起改。

### 狀態

版本 0.1.0。有 `hooks/flow.test.tsx` 的測試，也用真實 session 從頭到尾跑過（按時送出、指定模型、程序不在時由背景接手）。限額判斷是照真實撞到限額時記下的逐字稿紀錄寫的；如果有它認不得的限額訊息，歡迎開 issue。

獨立、非官方的 mod。

### 授權

MIT
