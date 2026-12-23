# Changelog

All notable changes to this project will be documented in this file.

## 0.1.11 - 2026-12-24

### Added

- 價格表新增 Claude Opus 5.6 與 Sonnet 5.6，費用與 5.5 同價；先前這兩個模型的費用估不出來。官方頁面仍列出的其他模型於 2026-12-24 重新核對，價格沒有變動。

### Fixed

- 修正 Claude Code 2.1.246 起費用重複計算：記錄檔新增的 `cost-state` 是整個對話的累計費用，原本被當成另一筆用量再加一次，還會誤報 `missing_tokens`。現在略過這一行，費用只依逐則訊息估算；Claude Code 不逐則記錄的 `/btw` 問答因此不計入。token 數不變（#31）。
- 修正 Codex 對話分岔後重複計算父對話用量，包含帶著對話歷史啟動的子代理：用 0.150 以前開的對話，分岔時會把父對話的 `token_count` 抄進新記錄檔（升級後才分岔也一樣）；0.151 起開的對話預設不再抄寫，但累計值可能從父對話的總量接著算。兩種都改為只計分岔後的用量，並歸在分岔出來的對話，不再算到父對話名下（#14）。
- 解析器版本更新為 `local-json-v9-codex-fork-cost-state`，升級後自動從原始記錄檔重建快取，不需手動刪除先前算錯的結果。VS Code 1.100 以前讀不到 Codex 壓縮的 `.jsonl.zst`，重建後這些檔案先前匯入的用量會消失，改用 1.101 以上即可恢復。

## 0.1.10 - 2026-12-21

### Added

- 價格表更新到 2026-12-21 的官方價格，新增模型：Claude Fable 5.2、Mythos 5.2、Opus 5.5、Sonnet 5.5、Haiku 5.5（prompt 超過 100,000 tokens 改用較高費率）；GPT-6.3 Astra、GPT-6.2 Astra／Sol、GPT-6.1 Sol／Terra、GPT-6 Sol／Luna；Grok 4.7 與 Grok 4.20 Multi-agent。GPT-5.6 以後的模型新增 30 分鐘快取寫入價（輸入價的 1.25 倍）；GPT-5.6 降價前與促銷期的寫入價官方沒有列出，依同一倍率推算。
- DeepSeek 支援尖離峰計價：每筆用量依 UTC 時段與星期套用尖峰或離峰價，價格面板列出兩組費率與尖峰時段。DeepSeek 把中國國定假日算離峰，這裡照尖峰計，這幾天的費用略為高估。`deepseek-flash` 等新模型名稱也能對應到價格。
- Codex 接 DeepSeek（Responses API）的用量會估價：`deepseek-flash`、`deepseek-v4-pro` 與舊模型名稱沿用 DeepSeek 的尖離峰價格。Codex 的 Alpha Search 在這個接法下呼叫 DeepSeek 獨立的 Search／Fetch API，按成功請求次數另外計費，不在 token 用量裡，面板不估這部分（#20）。

### Changed

- 依官方價格調整歷史費用，重新整理面板後，過去的費用會跟著改變：
  - GPT-5.6 Sol：2026-08-21 前與 2026-12-01 後恢復 $5／$30（原本全期用促銷價 $4／$20）。官方 changelog 只寫促銷「至少到 11 月 21 日」，12 月 1 日恢復原價依多個第三方價格追蹤站，以 UTC 午夜為界。
  - GPT-5.6 Terra、Luna：2026-07-30 降價前的用量改用降價前價格（Terra 高 25%，Luna 為 5 倍）。
  - DeepSeek：2026-08-16 16:00 UTC 起改用尖離峰價，2026-09-10 04:00 UTC 起 Flash 改用 V4.1 Flash 價格（原本全期都用 8 月前的舊價）。9 月起尖峰只算平日：9 月 10 日的公告只講 Flash，現行定價頁的平日限定也涵蓋 Pro 但沒寫起始日，Pro 這裡比照 Flash 從同一時間起算；Pro 價格照現行定價頁不變。
- 價格面板的 DeepSeek 規則只列一組：Claude Code、Codex、pi 的 DeepSeek 用量共用同一組價格，pi 不再另列一份相同的規則，費用不變（#20）。
- 長上下文門檻改用整個 prompt 計算，快取讀取與寫入都算進去（先前只算輸入與快取輸入），新的 Claude Haiku 5.5 依官方規則這樣分級。既有模型的紀錄若帶有快取寫入（例如 pi 的紀錄），也可能因此跨過門檻、改用長上下文價。

### Fixed

- 修正 Claude Code 同一回應重複計入：拆成多行的內容區塊、串流快照，以及被複製到其他 session 記錄檔的回應，依 `message.id` 與 `requestId` 只算一次，保留 token 總數最大的那筆，避免用量與成本高估（#10）。
- 修正 Codex `token_usage_record` 與 `token_count` 重複計入：保留新格式出現前的舊格式歷史，之後只採用單次回應用量；`codex fork` 複製到新記錄檔的父對話用量不再重算，子代理記錄檔的 `token_usage_record` 仍歸在自己的 session（#10）。
- 修正 Codex 壓縮成 `.jsonl.zst` 的對話紀錄讀不到、歷史用量從面板消失：Codex 開啟本機對話紀錄壓縮（`features.local_thread_store_compression`，Codex 擴充套件設定裡也有開關）後，會壓縮超過一週沒有更新的紀錄。同一份紀錄壓縮前後只算一次；讀壓縮檔需要 VS Code 1.101 以上，較舊的編輯器會保留壓縮前已匯入的用量，其餘壓縮檔在問題清單顯示 `file_unreadable`（#15）。
- 修正 Codex 的快取寫入被當成一般輸入計價：Codex 紀錄的 `cache_write_input_tokens` 改計入「快取建立」，不再算在輸入裡。GPT-5.6 以後照官方 30 分鐘寫入價（輸入價的 1.25 倍）計算，成本會上升；更早的模型沒有寫入費，照輸入價計算。面板上 Codex 的輸入會變少、快取建立會變多，總 token 數不變。Codex 不記錄快取保存時間，12 小時寫入（輸入價的 2.5 倍）會低估；沒有這個欄位的舊版 Codex 紀錄，快取寫入仍算在輸入裡（#16）。
- 修正 Codex 封存的對話用量從面板消失：Codex 封存對話時會把紀錄從 `sessions` 搬到旁邊的 `archived_sessions`。Codex 路徑是名為 `sessions` 的資料夾時，一併讀取 `archived_sessions`；封存或取消封存都不會重複計入。所有對話都封存時，自動偵測仍找得到 Codex（#24）。
- 修正快取率幾乎一直接近 100%：快取率改為「快取讀取 ÷ 全部輸入」，全部輸入是一般輸入、快取讀取與快取建立的總和，不含輸出，和 Anthropic、OpenAI 的算法相同。有快取寫入的 Claude Code 和 pi 紀錄，模型卡的快取率可能下降；這是算法修正，不代表快取效果變差，用量與成本不變，這項修正本身也不需重建快取。工作階段表的「快取比例」改用同一算法並改名為「快取率」，分母不再包含輸出，所以這一欄可能上升（#27）。
- 修正自訂時段的時間輸入框空白時顯示字面的 `\u2014`，改為顯示「—」。
- 解析器版本更新為 `local-json-v8-codex-cache-write`，升級後自動從原始記錄檔重建快取，不需手動刪除先前算錯的結果。

## 0.1.9 - 2026-09-07

### Fixed

- Usage path settings (`aiCodingUsage.*.usagePath`) are now `machine-overridable`: Settings Sync no longer carries them between machines, a Remote-SSH window keeps its own, and workspace settings can still override them (fixture testing). Previously an auto-detected Linux path could be synced to a Windows machine, where it was ignored as not valid there and left the provider empty. A value Settings Sync delivered before this release stays in that machine's local user settings; Remote-SSH windows ignore it, and a local window uses it until you empty it once if it is invalid or missing there ("Clear invalid paths" when offered, otherwise clear `aiCodingUsage.<provider>.usagePath` by hand) — the re-detected path is machine-local and never syncs out again.

## 0.1.8 - 2026-09-06

### Added

- `grok` provider for xAI's `grok` coding agent (`~/.grok/sessions/**/updates.jsonl`: per-turn billed cost from `costUsdTicks`, cached reads split out of `inputTokens`, subagent child sessions excluded because the parent turn already includes them) and for grok-cli (`~/.grok-cli/session.db`, SQLite via the bundled sql.js wasm runtime, no native modules): text requests are imported with their token counts; cache-free rows price from the xAI catalog, rows with cache hits are counted but not priced because grok-cli does not record which `input_tokens` convention it stored. Auto-detected, configurable via `aiCodingUsage.grok.usagePath`.
- xAI Grok pricing (grok-4.6 / 4.5 / 4.3 / 4.20 / build-0.1) with the 200K long-context tier, used for grok-cli records without a recorded cost and for pi transcripts that ran Grok models.

### Changed

- Webview provider filter and dashboard coverage validation accept every supported provider instead of a hard-coded list.
- Cache format bumped to `local-json-v6-grok`: existing caches are rebuilt on first launch (grok-cli record semantics changed).
- `Detect Local AI Usage Sources` can re-point a provider whose configured path was scanned completely and holds no usage; the dashboard also warns when such a path exists alongside a detectable default, and issues follow the selected provider filter.

## 0.1.7 - 2026-09-05

### Added

- GPT-6 Astra and Claude Fable 5.1 / Mythos 5.1 pricing (5.1 cache reads at $0.25 / MTok).
- Claude Sonnet 5 stays at $2 / $10 per MTok: Anthropic cancelled the scheduled 2026-09-01 increase, so the dated $3 / $15 rule is gone.
- `pi` model cards price with the model's native vendor rule (Claude or Codex) when no pi-specific rule exists, including dated rules and Codex `cachedInput` for transcript `cacheRead` tokens, and show "Billed cost from source" instead of "No pricing rule" when every record carries an imported cost.
- Claude Opus 5 pricing, matching `claude-opus-5`, `Claude Opus 5`, and `claude-opus-5[1m]`, with base, cache-write, and cache-read rates.
- `pi` provider for pi coding agent session transcripts (omp, pi CLI, vscode-pi), auto-detected from `PI_CODING_AGENT_DIR`, `~/.omp/agent/sessions`, `~/.pi/agent/sessions`, and the vscode-pi global storage; billed cost is imported from the transcript.
- Hourly trend buckets for ranges up to 48 hours, custom ranges with hour boundaries (`YYYY-MM-DDTHH`), and a cache-rate column in model usage cards.
- DeepSeek V4 pricing rules and refreshed GPT-5.6 Sol/Terra/Luna rates (Sol: $4 / $0.40 / $20, long context $8 / $0.80 / $30).

### Changed

- Display currency switches as soon as a valid code is entered; the manual rate input is gone and `setCurrency` no longer touches `aiCodingUsage.exchangeRates` (set rates there or refresh public rates).
- Hour buckets carry their UTC offset (`YYYY-MM-DDTHH±hh:mm`), so repeated local hours on DST fall-back days stay separate.
- JSONL sources that change during import are retried once and then skipped for that refresh instead of importing a partial snapshot.
- A usage file that cannot be read (permissions, I/O) is reported as `file_unreadable` and keeps its previously cached records; the cache retries it on the next refresh even when size and mtime are unchanged.

## 0.1.6 - 2026-07-10

### Added

- GPT-5.6 Sol, Terra, and Luna pricing, with `gpt-5.6` as an alias for Sol, plus official long-context rates for GPT-5.5 and GPT-5.4.

### Changed

- Long-context pricing now uses a strict per-record `input + cachedInput > 272K` threshold and applies the selected base or long-context tier to the whole record.
- Pricing cards, model badges, tooltips, and fallback canvas reports now show distinct base and long-context rates without overlapping or clipping adjacent rules.
- Clarified the Codex-only cache-write limitation: local Codex JSONL has no structured `cache_write_tokens`, so unreported cache-write usage is not inferred; Claude `cacheWrite5m` and `cacheWrite1h` remain supported when present.

## 0.1.5 - 2026-07-02

### Added

- Claude Sonnet 5 pricing in the packaged catalog, including the introductory rates ($2/$10 per MTok with matching cache rates) through 2026-08-31 and the standard rates ($3/$15) from 2026-09-01 — the switch is automatic based on each record's timestamp, and a catalog gate now enforces that dated rules stay contiguous.
- Display currency conversion. A new currency row in the dashboard lets you pick a 3-letter code, fetch public exchange rates on demand (user-triggered request to `open.er-api.com`; no local data is sent, nothing runs automatically), or enter a manual rate per 1 USD. Manual rates take precedence over public rates; applying with an empty rate clears the manual override. Costs are always calculated and cached in USD — conversion is display-only and also applies to the status bar and screenshots.
- Screenshot content settings: the full-page screenshot copy now excludes the pricing rules panel and the sessions table by default; `aiCodingUsage.screenshot.includePricing` and `aiCodingUsage.screenshot.includeSessions` opt them back in (both capture paths honor the settings, and the fallback renderer now draws pricing rules when included).

### Changed

- Pricing rule cards now show their effective window inline, and the model breakdown marks models whose rate changed within the selected range.
- Display-only setting changes (currency, exchange rates, screenshot content) replay the cached summary instead of re-running the aggregate pipeline.
- The privacy static check now also scans `.tsx` sources and pins the one sanctioned network host; the exchange-rate fetch validates the provider response strictly (USD base, sane rates, valid timestamp), caps the response size, and refuses redirects.

## 0.1.4 - 2026-06-11

### Fixed

- Stale `missing_tokens` warnings cached by older releases now clear automatically: the usage cache parser version was bumped, so the first launch after upgrading rebuilds the cache once (cold pruning keeps that rebuild scoped to the files the current range needs).
- Custom date inputs no longer fire a reload on every keystroke. Dates are edited as a draft with an explicit Apply button, validated (start ≤ end, year ≥ 2000) with an inline error, so partially typed years can no longer trigger runaway multi-minute loads.
- A refresh started while another one is running (for example auto-refresh during a cache rebuild) no longer discards the in-flight result and freezes the dashboard; refreshes are now serialized with a single coalesced rerun, and rebuild progress stays visible to the end.
- Corrupt cache shard files now self-heal on the next refresh (affected files are re-imported automatically) instead of silently dropping other files' records until a manual rebuild.
- Model names containing colons (for example Bedrock-style `…-v2:0`) are no longer truncated in the model breakdown.
- Multiple VS Code windows on the same profile no longer risk overwriting each other's cached usage: each window detects cache writes from the others and reloads from disk before serving or appending data.
- Detection prompts (invalid usage paths, no sources found) no longer block the refresh pipeline while waiting for user input.

### Changed

- Summary calculation is ~100x faster on large ranges (a 2-month / 83k-record range dropped from 60–110 s of frozen UI to under one second) by caching Intl formatters, precomputing day boundaries, and estimating each record's cost once instead of five times.
- Full cache rebuilds are ~7x faster (3+ minutes down to ~26 s on a 1.5 GB corpus) via in-memory shard buffering, bulk-line prefiltering, and byte-streamed JSONL parsing; first-time cache builds only parse files that can affect the selected range (30x less I/O for the default week view).
- Grown Codex rollout files are parsed incrementally from the previous offset instead of re-reading the whole file on every refresh.
- The dashboard restores the last known data instantly when a webview reloads or reopens, long-running refreshes no longer lock every control (a watchdog also unlocks the UI if a response is delayed), and rebuilding the cache now asks for confirmation and shows per-file progress.
- `index.json` is only rewritten when the cache actually changed, and cache JSON is written compactly (~27% smaller).

## 0.1.3 - 2026-06-10

### Fixed

- Codex rate-limit-only `token_count` events (`info: null`) no longer flood the import issues panel with `missing_tokens` warnings; the warning now fires only when usage fields are genuinely missing from a populated payload.

## 0.1.2 - 2026-06-10

### Added

- Claude Fable 5 and Claude Mythos 5 pricing in the packaged catalog (API-equivalent USD estimates, including prompt cache rates).

### Fixed

- Codex JSONL usage import — streaming importer for large rollout files, tolerant parsing of escaped lines, `total_token_usage` deltas, cached-input split, and cold-cache time-range coverage (thanks @YuMJie, #1).

## 0.1.1 - 2026-05-29

### Added

- Claude Opus 4.8 pricing in the packaged catalog (API-equivalent USD estimates), sharing Opus 4.5–4.8 rates with backward-compatible model aliases.

### Changed

- README now leads with the app icon, Marketplace/GitHub/Discord links, and a single English dashboard preview that links out to the localized READMEs for other languages.
- CI and publish workflows run on the Node 24 GitHub Actions (`actions/checkout@v6`, `actions/setup-node@v6`, `actions/upload-artifact@v7`).
- Trimmed the packaged VSIX (~2 MB → ~0.5 MB) by excluding localized dashboard screenshots that the Marketplace listing (English README) does not render.

## 0.1.0 - 2026-05-10

### Added

- Local Claude Code and Codex usage dashboard for VS Code.
- Provider, model, daily trend, and session summaries.
- API-equivalent USD cost estimates for supported models.
- Time-zone-aware calendar shortcuts, custom date ranges, and selectable time zones.
- Dashboard language selection for English, Traditional Chinese, Simplified Chinese, Japanese, and Korean.
- Auto refresh controls and status bar summary.
- Local source detection for Claude Code and Codex usage paths.
- Privacy, i18n, pricing, test-data, and VSIX inspection release checks.

### Security and privacy

- Runtime remains local-only: no login, upload, sync, cloud service, telemetry, or runtime network request.
- Tests and public screenshot guidance require synthetic fixture data.
