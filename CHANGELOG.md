# Changelog

## [0.1.4] - 2026-12-09

### Changed

- Package metadata: `description` now matches the repository About text, `bugs` points at the issue tracker, and `pi` / `typescript` join `keywords`

## [0.1.3] - 2026-12-09

### Note

- Republished the same comment-only changes: the 0.1.2 upload left the registry metadata without a downloadable tarball, so this version carries the payload instead.

## [0.1.2] - 2026-12-09

### Changed

- Comment-only sync with the shipped behavior: the `edit` schema is chosen per tier at registration (only `hashline` is dual-mode), `replace-recovery` L4 snapshots are plain line numbers with no hash, and the router comments now describe DeepSeek as `replace` rather than a recovery tier
- Removed an unused internal constant

## [0.1.1] - 2026-12-09

### Note

- Accidentally published with the 0.1.0 payload (a staged publish from an earlier attempt was released under this version), so it carries no changes. Use 0.1.2.

## [0.1.0] - 2026-12-09

First release. Anchor-based `read`/`edit` protocol for Pi, with deterministic recovery and per-model routing.

### Added

- Anchored `read` output (`line:hash|`) behind the `hashline` tier, with `offset`-aware line numbers, truncation notices, and image replies left untouched
- `edit` override accepting either the built-in `edits[]` or `anchorEdits[]` with `replace_range`, `insert_after` (including `0:000` for the top of the file), and `delete_range`; operations apply atomically and abort without writing on overlap, mismatch, out-of-range lines, or a no-op
- L1 window recovery: a stale anchor is re-located within ±12 lines when the hash is unique there, and the reply reports `anchor shifted: old->new`
- L3 text recovery for `edits`: stripped `line:hash|` prefixes, per-line trailing-whitespace normalization, and a line-similarity match that needs ≥ 0.85 with a ≥ 0.10 lead
- L4 refusals carry the current file content around the target (±3 lines), so the model can retry instead of guessing
- Per-file soft circuit breaker: the first mismatch only points at the fresh anchors, the second additionally suggests `edits` or re-reading the range; `edits` is never blocked in code
- Per-model routing (`deepseek` -> `replace`, `kimi`/`claude`/`gemini`/`glm`/`minimax` -> `hashline`, unknown -> `replace`), read-only tool-set detection, and `model_select` prompt refresh that only re-registers on a tier change
- Tool schemas and prompts are chosen per tier, so `replace` and `replace-recovery` never mention anchors: no extra schema tokens and nothing for the model to copy into `newText`

### Evaluation

- 27 preflight-verified tasks (Go 10 / Python 8 / TypeScript 9) and a three-arm harness in `bench/`
- 72-run DeepSeek pilot: anchors cost 4.2 pp of pass rate and 15% tokens, and the recovery chain never fired, so `deepseek` routes to plain `replace`. Details and limits in `docs/ab-report.md`
