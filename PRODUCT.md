# Agent Usage

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Sir, inspecting real local AI coding agent token usage and Codex / Anti Gravity account quota history on macOS through a private local browser console.

## Product Purpose

A private local browser tool to explore real token usage from local Codex, Claude Code, and Anti Gravity logs alongside observed Codex and Anti Gravity account quota snapshots—giving accurate minute-level visibility across time ranges, sessions/tasks, models, token composition, and reasoning effort without leaving the machine.

## Positioning

A strictly read-only, loopback-only measurement console built directly on local log files (plain JSONL, immutable Zstandard archives, Antigravity Pulse ledgers, and CLI transcripts). Unlike cloud analytics or estimated billing wrappers, it keeps response-level records, legacy cumulative interval estimates, and account quota snapshots strictly separate and never invents missing history, account identities, or server reset causes.

## Operating Context

- Runs locally on macOS via a Python loopback server (`127.0.0.1`, started via `python3 -m backend.app` or `start.command`) backed by a derived local SQLite index (`var/usage.sqlite`) and a compiled Data-app frontend (`web/dist`).
- Manual sync on demand refreshes all three platforms together without background uploads or auto-start daemons.
- Supports light, dark, and system appearances persisted locally.

## Capabilities and Constraints

- **Core workflows:** minute-precise date ranges with explicit IANA timezone interpretation (fixed vs. live ranges, quick presets including platform-adaptive `本周期` quota-cycle ranges per plan/model group, equal-span stepping, and direct endpoint editing), linked multi-session/task filtering, natural 1h/6h/12h/day bins, shared zoom range, all-model total chart, cross-agent and per-agent rankings, per-model charts with token composition and reasoning-effort coloring, CSV export, and source evidence inspection.
- **Account quota:** Codex quota snapshots (from local logs, grouped by `plan_type`) and Anti Gravity quota snapshots (fetched asynchronously on startup, manual sync, and reset-time expiry via local `agy usage --json` and persisted in `var/usage.sqlite`, grouped by model group) share the selected timeline, timezone, and zoom independently of session/task filters, showing live local-clock reset countdowns (for ranges reaching now) and folding per-window snapshot plots and recovery intervals beneath the summary.
- **Privacy & safety constraints:** no network uploads, no model API calls, no mutations to original logs; local data outputs (`var/`, `web/src/data.json`, `web/dist/`) remain excluded from version control.
- **Engineering boundary:** ordinary UI changes stay within `web/src/content/` and `web/src/theme.css`, leaving the verified protected Data-app runtime intact.
- **Environment status:** verified on macOS; Windows support is not yet adapted or tested.

## Brand Commitments

- `docs/design.md` and the supplied reference screenshot (`docs/reference.png`, gitignored) serve as the behavioral and interface references.
- Official agent marks reside under `web/src/content/assets/agents/` with licences and provenance tracked in `web/src/content/assets/agents/SOURCES.md`.

## Evidence on Hand

- **Local log sources:** Codex (`~/.codex/sessions` and `~/.codex/archived_sessions`, `.jsonl` / `.jsonl.zst`), Claude Code (`~/.claude/projects/**/*.jsonl`), and Anti Gravity (Antigravity Pulse `usage-v1` ledgers and Anti Gravity CLI `transcript.jsonl`).
- **Explicit absences future work must not fabricate:**
  - Missing or deleted local logs are never zero-filled and do not imply zero account usage.
  - Claude Code local records contain no account quota snapshots; Anti Gravity quota snapshots come from `agy usage --json` (per-model-group 5h/weekly percentages and reset times only, with no AI Credits numeric balance or tier name). Never convert token counts into quota percentages.
  - Codex quota logs record `plan_type` without reliable account identity; multiple accounts on one plan share a summary row, and recovery intervals never claim server reset causes.
  - Legacy cumulative-only Codex logs retain observed intervals without inventing model names, reasoning effort, compaction classification, or response counts.

## Product Principles

1. **Evidence over inference** — Surface observed records honestly and keep missing coverage, legacy estimates, and unknown fields visible instead of guessing.
2. **Local-only and read-only** — Never upload personal logs, call external model APIs, or modify original log files.
3. **Aligned measurement** — Totals, model charts, rankings, and quota views share exact time bounds, IANA timezone interpretation, and zoom state.
4. **Operate-first clarity** — Favor scannable tabular numbers, consistent controls, and low-friction filtering over decorative chrome.

## Accessibility & Inclusion

- Keyboard-accessible navigation, controls, and chart exploration with visible focus states.
- Respects `prefers-reduced-motion` and maintains legible contrast in light, dark, and system appearances across desktop and narrow/mobile viewports.
