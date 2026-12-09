# pi-edit-hashline

Anchor-based `read`/`edit` protocol for the [Pi](https://github.com/earendil-works/pi) coding agent.

Pi's built-in `edit` requires the model to reproduce `oldText` byte for byte. That format fails for models that cannot re-emit exact whitespace, and it costs output tokens to retype unchanged lines. This extension lets the model point at a line by the hash of its content instead, and adds a deterministic recovery chain for both input formats.

> Status: **0.1.0**. Anchored kernel, L1/L3/L4 recovery, soft circuit breaker, and per-model routing are implemented and covered by 137 tests. A 72-run pilot on DeepSeek is included in [`docs/ab-report.md`](docs/ab-report.md); the short version is that DeepSeek routes to the plain `replace` tier, so installing this extension is a no-op for that model until you set `PI_EDIT_PROTOCOL` yourself.

## Protocol switch

Three protocol tiers. `PI_EDIT_PROTOCOL` picks one explicitly; when it is unset (or set to `auto`), the tier is routed per model and per active tool set.

| Value | `read` | `edit` |
| --- | --- | --- |
| `replace` | built-in output, byte-identical | built-in `edits` only; `anchorEdits` is rejected |
| `replace-recovery` | built-in output, byte-identical (no input tax) | `edits` with L3 recovery and L4 snapshots |
| `hashline` | every content line prefixed with `line:hash\|` | `anchorEdits` with L0/L1/L4, `edits` with L3/L4, soft circuit breaker |

**The default is `auto`**: with no environment variable the tier is routed. The rules are checked in this order.

| Condition | Tier |
| --- | --- |
| `PI_EDIT_PROTOCOL` is `replace` / `replace-recovery` / `hashline` | that tier, no routing |
| `PI_EDIT_PROTOCOL` is any other non-empty value | `replace`, plus one Chinese warning on stderr |
| the active tool set has no `edit` (read-only session) | `replace` |
| model id starts with `deepseek` | `replace` (measured: anchors hurt, recovery never fired — see `docs/ab-report.md`) |
| model id starts with `kimi` / `claude` / `gemini` / `glm` / `minimax` | `hashline` |
| anything else, or no model | `replace` |

Routing is deliberately conservative: a model that has not been verified to follow anchors gets the zero-tax `replace` tier instead of a prefix it may copy into `newText`.

The `deepseek` mapping is the one entry backed by a local measurement rather than the upstream ablation: 72 DeepSeek runs over three arms showed anchors costing 4.2 pp of pass rate and 15% tokens, while the `replace-recovery` tier's recovery chain never fired once. `replace-recovery` and `hashline` stay reachable per session through `PI_EDIT_PROTOCOL`, and `docs/ab-report.md` records the numbers and the limits of that experiment.

The model id is lowercased and reduced to the part after the last `/` before matching, so `ollama-cloud/kimi-k3.1-pro` and a bare `kimi-k3.1-pro` route the same way, and a `:1017` suffix does not affect the prefix match. The tool whitelist is `pi.getActiveTools()`, read at call time; the extension never calls `setActiveTools()`, so a read-only session stays read-only.

`read` only prints anchors in the `hashline` tier, so `anchorEdits` is a hand-written fallback in `replace-recovery`: it still resolves through L0/L1 and still refuses what it cannot locate, but nothing in the prompt suggests it. In the `replace` tier `anchorEdits` is rejected outright.

Switching models mid-session re-registers both tools only when the *prompt tier* changes (`hashline` vs `replace`), so `replace` -> `replace-recovery` costs nothing and does not rebuild the system prompt. Both tools re-resolve the tier on every call, so behavior follows the current model even between re-registrations, and the `edit` schema always declares both `edits` and `anchorEdits`, so a switch never fails parameter validation.

```fish
# auto routing (default)
pi -e ~/Projects/pi-edit-hashline
# explicit override, for testing one tier
set -gx PI_EDIT_PROTOCOL hashline
```

## What changes

| Tool | Behavior |
| --- | --- |
| `read` | In `hashline` mode each content line is prefixed with `line:hash\|`, e.g. `42:a3f\|  return err`. Trailing truncation notices, image replies, and `offset`/`limit` line numbering are preserved. |
| `edit` | Accepts the built-in `edits[]` or `anchorEdits[]`. Mixing both in one call is an error. |

### `anchorEdits`

```json
{
  "path": "src/app.ts",
  "anchorEdits": [
    { "op": "replace_range", "startAnchor": "42:a3f", "endAnchor": "44:b71", "newText": "  return nil" },
    { "op": "insert_after", "anchor": "44:b71", "newText": "  // done" }
  ]
}
```

Omit `endAnchor` for a single-line replacement, use `anchor: "0:000"` to insert before the first line. Anchored operations are applied in one atomic step: a mismatch, an out-of-range line, overlapping ranges, or a no-op aborts the whole call and writes nothing.

Anchor resolution runs L0 -> L1 -> L4:

- **L0**: the anchor's hash matches the line it names.
- **L1**: otherwise the same hash is searched within ±12 lines of the named line. Exactly one candidate is required; two or more candidates are refused, because picking one of several identical lines is how an edit lands on the wrong line. On a hit the reply adds `anchor shifted: 3:173->5:173`.
- **L4**: no hit, or an ambiguous window. Nothing is written; the error carries the current anchors (`line:hash|content`, ±3 lines around the target) so the model can retry with the text that is actually there instead of re-reading the file.

There is no L2: an anchor either matches exactly, matches uniquely inside the window, or the call fails with a snapshot.

### `edits`

With `PI_EDIT_PROTOCOL=replace` the array is passed straight to the built-in tool. In the two recovery modes an `edits` call whose `oldText` values all match exactly, uniquely, and disjointly is still delegated to the built-in implementation; only a call that would fail exact matching enters the recovery chain:

- **L3a** strips a `line:hash|` prefix that was copied into `oldText` by mistake, then matches exactly again.
- **L3b** normalizes trailing spaces/tabs per line (leading indentation is never touched) on both sides, then matches exactly.
- **L3c** slides line-aligned windows, scores normalized similarity, and applies only when the best score is at least `0.85` **and** leads the runner-up by at least `0.10`. Line blocks with different leading indentation are never fuzzy-matched, and a length guard stops a short fragment from being fuzzy-matched onto a whole line.
- Every level must match the whole file exactly once. Anything else is a refusal.
- **L4**: nothing is written; the error shows the closest location with ±3 lines of `line:hash|content`, and lists every candidate line when a level matched more than once.

A successful recovery is reported as `recovered via L3a (anchor prefix stripped)`, `recovered via L3b (trailing whitespace normalized)`, or `recovered via L3c (line fuzzy, similarity 0.94)`. Writing reuses the anchored kernel, so BOM, CRLF, and a missing trailing newline round-trip the same way.

### Soft circuit breaker

Consecutive anchor mismatches are counted in memory per `(sessionId, realpath)` and cleared as soon as any edit to that file succeeds. The first mismatch only asks the model to reuse the anchors in the snapshot. On the second consecutive mismatch the error additionally suggests switching to `edits` or re-reading just the target range. `edits` is never blocked in code: it is the compatibility path for code mode, model switching, and the fallback the hint points at.

## Requirements

- Pi coding agent 1.8.0 or a compatible version with `registerTool()` overrides
- Node.js 22.18 or later for the development tests

## Install

```fish
pi install npm:pi-edit-hashline
```

Restart Pi or run `/reload` afterwards. To try it without touching your settings:

```fish
pi -e npm:pi-edit-hashline
# or straight from the checkout
pi -e /path/to/pi-edit-hashline
```

With `auto` routing, DeepSeek stays on the plain `replace` tier, `kimi`/`claude`/`gemini`/`glm`/`minimax` get anchors, and everything else gets built-in behavior. Force a tier for a single session with `set -gx PI_EDIT_PROTOCOL hashline` (fish) when you want to evaluate anchors on a model that is not in the table.

## Development

```fish
npm ci
npm run typecheck
npm run test
npm run test:coverage
npm run pack:check
```

`test:coverage` gates line coverage at 90% across `src/**` (currently ~99%) and includes the recovery modules.

The line hash is FNV-1a 32-bit over the line's UTF-8 bytes (a trailing `\r` is stripped first), rendered as the low 12 bits in three lowercase hex digits. Indentation and trailing spaces are significant.

## Prior art and credits

The baseline this builds on is [Pi](https://github.com/earendil-works/pi) by Earendil Works. The anchored edit idea comes from [oh-my-pi](https://github.com/can1357/oh-my-pi) (Stencil Labs), whose public ablation of edit formats over 16 models — the numbers reproduced in `docs/ab-report.md` — is why this project routes models instead of shipping one format for everybody. The implementation here is independent: FNV-1a hashing, the recovery chain, the circuit breaker, and the routing rules are written from scratch against Pi 1.8.0's extension API, and the hashes are not interchangeable with oh-my-pi's.

## License

MIT, see [LICENSE](LICENSE).

## Benchmark

`bench/` holds the harness used to pick the routing table: 27 tasks taken from real local commits (Go/Python/TypeScript), a two-way preflight (base must fail, target must pass), three isolated arms, and a report with paired McNemar tests plus bootstrap CIs.

The task bank itself is machine-local (every task embeds an absolute repo path) and is deliberately not committed; `bench/README.md` explains how to supply one with `--tasks`.

Results and the experiment's limits — high stall rate from the tool-call ceiling, "completed runs all passed" survivor bias, DeepSeek-only coverage — are written up in [`docs/ab-report.md`](docs/ab-report.md).

## Design notes

- `docs/probe-notes.md` records the verified extension-runtime facts this code depends on (locking, `ctx.model`, prompt metadata refresh, codemode dispatch).
- Model routing lives in `src/router.ts` as pure functions: `resolveProtocol()` takes the raw env value, the model id, and the active tool names, and returns a tier plus the reason it picked it. `model_select` and `session_start` re-register the tools (same names, new prompts) only when the prompt tier changes.
- The built-in `edit` already holds the per-file mutation queue internally, so anchored edits take the queue themselves and delegation to the built-in implementation never nests a second lock.
- BOM, CRLF, and a missing trailing newline are recorded on read and restored on write so a one-line change cannot show up as a whole-file diff.
- The recovery chain is deterministic on purpose: it either finds exactly one target or refuses with the current content attached. There is no guessing, and no silent rewrite of a second-best candidate.
