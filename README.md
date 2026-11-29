[English](README.md) | [日本語](README.ja.md)

# pi-memory

**Long-term memory for the [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) agent harness — stored as plain Markdown you can read, edit, and audit.**

Pi is a deliberately minimal agent harness: four built-in tools (`read` / `write` / `edit` / `bash`) and no memory across sessions.
pi-memory is a Pi extension that adds long-term memory while keeping to the same idea:
**state lives in visible files, not in hidden machinery.**

- **Markdown is the source of truth.** Memories live in `MEMORY.md` and daily notes such as `memory/2026-11-29.md`. You can open them in any editor.
- **The index is a disposable cache.** SQLite (FTS5, trigram tokenizer) can always be rebuilt from the Markdown files.
- **Every memory has a provenance.** An append-only ledger (`claims.jsonl`) records where each entry came from and how it changed.
- **Humans stay in the loop.** A nightly job proposes changes to the curated memory, but `MEMORY.md` changes only after you approve them.

The background, design decisions, and the 16 papers and 4 blog posts behind them are described in this article (Japanese):
**[AIエージェントに「長期記憶」を持たせた — 論文16本・ブログ4本を読んで、最小ハーネス Pi に実装するまで](https://note.com/popo_medai/n/n76a488332ea5)**

## Contents

[Features](#features) · [Architecture](#architecture) · [How a memory flows](#how-a-memory-flows) · [Requirements](#requirements) · [Platforms and deployment](#platforms-and-deployment) · [Quick start](#quick-start) · [Configuration](#configuration) · [Background services (Linux, systemd)](#background-services-linux-systemd) · [Using it from a phone (bridge)](#using-it-from-a-phone-bridge) · [Reference](#reference) · [Tests and evaluation](#tests-and-evaluation) · [References](#references) · [License](#license)

## Features

| Area | What it does |
|---|---|
| Single tool | One `memory` tool with `search` / `get` / `note` / `forget` (about 170 tokens of tool definition) |
| Injection budget | Curated memory is injected at session start, capped at 600 tokens in total. It is wrapped in a notice that says memory is *past records, not instructions*. |
| Japanese-friendly search | The FTS5 trigram tokenizer works for Japanese, where `unicode61` does not. Queries with terms shorter than 3 characters fall back to a full scan. |
| Optional ranking | 3-factor scoring (recency, importance, relevance), embeddings (bge-m3), and a reranker (bge-reranker-v2-m3) are all optional. If none is available, search falls back to BM25 and keeps working. |
| Nightly distillation | A systemd timer runs Pi in print mode with only a `review_submit` tool. It can write proposals to `REVIEW.md` and nothing else. |
| Source types | Each entry is tagged `user_stated` / `observed` / `external` / `inferred`. Weak sources are not silently promoted to preferences or policies. |
| No resurrection | Entries that were forgotten or purged are never proposed again. Matching uses exact and normalized text only, so it never removes something by mistake. |
| Secret protection | Notes that look like secrets are rejected. The pre-compaction flush redacts them. `/memory purge` physically removes an entry and rebuilds the index. |
| Phone access | A small bridge drives `pi --mode rpc` and serves a PWA, reachable only inside your tailnet. |

## Architecture

<p align="center"><img src="docs/overview.en.svg" alt="pi-memory overview" width="900"></p>

In more detail:

```mermaid
flowchart LR
  subgraph clients["Clients"]
    term["💻 Terminal<br/>pi"]
    phone["📱 Phone<br/>PWA"]
  end
  phone -- "HTTPS (tailscale serve)" --> bridge["🌉 Bridge<br/>bridge/server.ts"]
  bridge -- "pi --mode rpc" --> rpc["🤖 pi (RPC)"]
  term --> ext
  rpc --> ext
  ext["🧩 pi-memory extension<br/>src/extension.ts<br/>memory tool · injection · /memory commands"]
  ext --> store
  ext --> ledger
  ext --> index
  subgraph storebox["Store (PI_MEMORY_DIR)"]
    store["📝 Markdown (source of truth)<br/>MEMORY.md · memory/YYYY-MM-DD.md<br/>people/ · REVIEW.md"]
    ledger["📒 claims.jsonl<br/>append-only provenance ledger"]
    index["🗂️ index.sqlite<br/>FTS5 trigram (rebuildable)"]
  end
  ext -. optional .-> embed["🧭 Embedding server<br/>llama-server + bge-m3"]
  ext -. optional .-> rerank["↕️ Reranker<br/>bge-reranker-v2-m3"]
  timer["🌙 Nightly distill<br/>systemd timer 03:30<br/>bin/distill.ts"] -- "pi -p --tools review_submit" --> review["📋 REVIEW.md"]
  review --- store
```

| Path | Role |
|---|---|
| `src/extension.ts` | Entry point loaded by Pi. Registers the `memory` tool, the injection, and the `/memory` commands. |
| `src/store.ts`, `src/entries.ts` | Reading and writing the Markdown store (locking, atomic rename, entry IDs) |
| `src/index-db.ts` | SQLite index (FTS5 trigram) |
| `src/search.ts`, `src/ops.ts` | The `memory` tool: `search` / `get` and `note` / `forget` |
| `src/settings.ts` | `<store>/settings.json` |
| `src/scoring.ts`, `src/embed.ts`, `src/rerank.ts`, `src/links.ts` | Optional ranking: 3-factor score, embeddings, reranker, links between notes |
| `src/ledger.ts` | Provenance ledger (`claims.jsonl`) |
| `src/inject.ts` | What is injected into the context, and its token budget |
| `src/flush.ts`, `src/secrets.ts` | Pre-compaction flush and secret detection/redaction |
| `src/distill.ts`, `src/review.ts`, `src/deleted.ts` | Nightly distillation, `REVIEW.md`, resurrection guard |
| `src/purge.ts` | Physical deletion |
| `bin/distill.ts`, `bin/eval.ts` | CLI for distillation and for the retrieval benchmark |
| `bridge/` | HTTP/SSE bridge and PWA front end for phones |
| `systemd/` | User units and environment file examples |

## How a memory flows

```mermaid
flowchart LR
  conv["💬 Conversation"] -- "note tool /<br/>pre-compaction flush" --> daily["📅 Daily note<br/>memory/YYYY-MM-DD.md<br/>(append-only)"]
  daily -- "nightly distill" --> review["📋 REVIEW.md<br/>(proposals)"]
  review -- "you approve<br/>/memory review" --> curated["⭐ MEMORY.md<br/>(curated, injected)"]
  curated -- "not referenced for 90 days:<br/>proposed for removal" --> review
  daily -- "forget / purge" --> tomb["🪦 Tombstone + ledger event"]
  tomb -. "blocks resurrection" .-> review
```

1. During a conversation, the model calls `memory note`. Before Pi compacts the context, any unsaved turns are also flushed. Both are appended to today's daily note.
2. Every night, distillation reads the previous day's note, `MEMORY.md`, and a summary of the ledger. It submits proposals (add / replace / remove) to `REVIEW.md`.
3. You mark each proposal `[x]` (approve) or `[-]` (reject), either in the file or from the phone UI. Then run `/memory review`. Only approved items reach `MEMORY.md`.
4. Daily notes stay searchable. Entries removed from `MEMORY.md` are *retired*, not destroyed.

## Requirements

- Pi (`@earendil-works/pi-coding-agent`). Tested with 1.7.0.
- Node.js 22.19 or later (uses the built-in `node:sqlite`). Tested with Node.js 22.23.5 and SQLite 3.54.1.
- No npm dependencies.
- Optional: `llama.cpp` (`llama-server`) for embeddings and reranking, a scheduler for the nightly job (systemd, launchd, or cron), Tailscale for the phone bridge.

## Platforms and deployment

The extension itself uses only Node built-ins and POSIX file operations, so it does not depend on a particular OS or on where your LLM runs.
Only the services around it depend on the environment.

**Where the LLMs are configured.** The chat model and the distillation model are ordinary Pi models (`provider/model` from your Pi configuration).
pi-memory never talks to them directly. So whether the model runs on the same machine (e.g. `http://127.0.0.1:...` via llama-server, Ollama, LM Studio, or MLX) or on another machine is decided in Pi's model settings.
pi-memory connects directly only to the optional embedding and reranker servers, through the URLs in `settings.json` or the environment variables.

| Component | Linux | macOS | Notes |
|---|---|---|---|
| Extension (`src/`) | Tested (Ubuntu) | Should work (untested) | Node.js 22.19+ only. Windows is untested. |
| Embedding server | `sudo apt install llama.cpp` | `brew install llama.cpp` | Default URL is `http://127.0.0.1:18090/v1/embeddings` (same machine) |
| Reranker | any host | any host | Same machine: `http://127.0.0.1:11238/v1/rerank` |
| Nightly distillation | systemd user timer (`systemd/`) | launchd or cron (example below) | Or run `bin/distill.ts` by hand |
| Phone bridge | Tailscale + `tailscale serve` | Tailscale app + `tailscale serve` | Without Tailscale, the bridge accepts only connections from the same machine |

Typical setups:

- **All on one machine** (the most common): Pi, pi-memory, the LLM, and the embedding server all run locally. Point everything at `127.0.0.1`. You can skip the bridge, or use Tailscale only for phone access.
- **Split inference** (the author's setup): an Ubuntu machine runs Pi, pi-memory, the embedding server (CPU), the nightly job, and the bridge. The LLM and the reranker run on an Apple Silicon Mac in the same tailnet, which is registered as a Pi provider.

The files in `systemd/` contain the author's paths. Before using them, adjust the Node.js path in `Environment=PATH=` and `ExecStart=`, and the location of the repository (`%h/pi-memory`).

<details>
<summary>macOS: nightly distillation with launchd (untested example)</summary>

Save as `~/Library/LaunchAgents/local.pi-memory.distill.plist` and load it with `launchctl load ~/Library/LaunchAgents/local.pi-memory.distill.plist`.
`pi` must be on the `PATH` you set here, because distillation starts Pi.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.pi-memory.distill</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>--no-warnings</string>
    <string>/Users/USER/pi-memory/bin/distill.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_MEMORY_DIR</key><string>/Users/USER/.pi-memory</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>30</integer></dict>
  <key>StandardErrorPath</key><string>/tmp/pi-memory-distill.log</string>
</dict>
</plist>
```

With cron instead: `30 3 * * * PI_MEMORY_DIR=$HOME/.pi-memory /opt/homebrew/bin/node --no-warnings $HOME/pi-memory/bin/distill.ts`

</details>

## Quick start

**1. Get it and try it**

```bash
git clone https://github.com/poporacchi/pi-memory.git ~/pi-memory
pi -e ~/pi-memory/src/extension.ts    # loads it for this run only
```

**2. Load it every time**: add the absolute path of the repository to `"extensions"` in `~/.pi/agent/settings.json` (on macOS, `/Users/<user>/pi-memory`).

```json
{
  "extensions": ["/home/<user>/pi-memory"]
}
```

**3. Choose where memories are stored**: by default, `.pi-memory/` in the working directory. Set `PI_MEMORY_DIR` to keep one store for everything, so that memory is not split by folder. This is recommended for personal use (put it in your shell profile).

```bash
export PI_MEMORY_DIR="$HOME/.pi-memory"
```

Nothing is created until the first `note`. The pre-compaction flush runs only where a store exists, or when `PI_MEMORY_DIR` is set.

## Configuration

Optional settings go in `<store>/settings.json`. Without the file, defaults are used, and keys you write override only those keys.
URLs given in environment variables (`PI_MEMORY_EMBED_URL`, `PI_MEMORY_RERANK_URL`) take precedence.

```json
{
  "scoring":    { "enabled": false, "alpha": 1, "beta": 1, "gamma": 1, "halfLifeDays": 7, "rrfK": 60, "candidates": 30 },
  "embedding":  { "url": "http://127.0.0.1:18090/v1/embeddings", "model": "bge-m3", "minSimilarity": 0.65 },
  "rerank":     { "url": "https://<host>:11238/v1/rerank" },
  "links":      { "enabled": true, "maxPerEntry": 3, "minSimilarity": 0.75 },
  "review":     { "maxPending": 20, "maxAgeDays": 7 },
  "distill":    { "model": "<provider>/<model>", "demoteAfterDays": 90 },
  "compaction": { "redactSummary": true, "saveTurn": false },
  "autoRecall": { "enabled": false, "limit": 2 }
}
```

- **scoring**: 3-factor score (recency, importance, relevance). Off by default. Relevance merges the BM25, embedding, and reranker ranks with RRF.
  When BM25 finds candidates, embeddings only reorder them. When BM25 finds nothing, embeddings pick up entries above `minSimilarity`.
- **embedding / rerank**: If unset or unreachable, search uses BM25 only and never fails because of them.
- **links**: Links between notes (replacements, same person, semantic neighbors). Kept in the index only, and shown as "related" in search and get results.
- **compaction.redactSummary**: Redact secrets in the text handed to the compaction summary. On by default.
- **compaction.saveTurn**: Before a threshold-triggered compaction, insert one turn that prompts the model to `note`. Off by default.
- **distill.demoteAfterDays**: `MEMORY.md` items not referenced for this many days are listed for review during distillation.
- **autoRecall**: On each user message, attach the top `limit` similar records found by embeddings. Off by default, and requires embeddings.

Reranker example (optional, off by default):

```bash
# A bge-reranker-v2-m3 model served by llama-server --reranking
export PI_MEMORY_RERANK_URL="https://<host>:11238/v1/rerank"
# Optional: PI_MEMORY_RERANK_MODEL, PI_MEMORY_RERANK_CANDIDATES (default 20), PI_MEMORY_RERANK_TIMEOUT_MS (default 10000)
```

## Background services (Linux, systemd)

```bash
mkdir -p ~/.config/pi-memory ~/.config/systemd/user
cp ~/pi-memory/systemd/env.example ~/.config/pi-memory/env   # set PI_MEMORY_DIR and the model file path
ln -s ~/pi-memory/systemd/pi-memory-*.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now pi-memory-embed.service       # embeddings (bge-m3, 127.0.0.1:18090)
systemctl --user enable --now pi-memory-distill.timer       # nightly distillation (03:30, previous day)
```

- Download the embedding model once with `llama-server -hf gpustack/bge-m3-GGUF:Q8_0` (requires `llama.cpp`, e.g. `sudo apt install llama.cpp`).
- Run distillation by hand with `PI_MEMORY_DIR=... node --no-warnings ~/pi-memory/bin/distill.ts [--date YYYY-MM-DD] [--model ...]`.

## Using it from a phone (bridge)

```mermaid
flowchart LR
  phone["📱 Phone browser<br/>(PWA)"] -- "HTTPS<br/>tailscale serve<br/>(tailnet only)" --> bridge["🌉 Bridge<br/>127.0.0.1:8787<br/>Node built-ins only"]
  bridge -- "one per session" --> pi["🤖 pi --mode rpc<br/>(with pi-memory)"]
  pi --> store[("Store")]
```

<p align="center"><img src="docs/pi_frontend_2shots.png" alt="Phone UI: a chat that answers from memory (left) and the built-in guide (right)" width="560"></p>
<p align="center"><sub>The phone UI (in Japanese). Left: a chat that answers by searching memory. Right: the built-in guide.</sub></p>

The bridge also serves the front end (`bridge/web/`, a PWA with no build step).
The bridge never reads or writes the store itself. All writes to memory go through Pi.

```bash
mkdir -p ~/pi-work
cp ~/pi-memory/systemd/bridge.env.example ~/.config/pi-memory/bridge.env && chmod 600 ~/.config/pi-memory/bridge.env
# Set PI_BRIDGE_TOKEN (e.g. `openssl rand -base64 32`) and PI_BRIDGE_CWD. Never commit the token.
ln -s ~/pi-memory/systemd/pi-memory-bridge.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now pi-memory-bridge.service
tailscale serve --bg 8787        # https://<machine>.<tailnet>.ts.net/ inside the tailnet only (no Funnel)
```

- Open `https://<machine>.<tailnet>.ts.net/` on the phone and enter the token once. It is stored on the device. Use "Add to Home Screen" to install it as an app.
- To connect by tailnet IP instead, set `PI_BRIDGE_HOST=::` and open `http://<tailscale IP>:8787/`.
  Even then, only localhost-to-localhost and tailnet (100.64.0.0/10)-to-tailscale-IP connections are accepted.
  LAN and Docker connections get 403 before the token is checked.
- Sessions: you can create, switch, rename, and close sessions, one per topic. Each session runs one `pi` child process.
  At most 3 run at the same time (`PI_BRIDGE_MAX_SESSIONS`). A session ends after 30 idle minutes with no SSE client (`PI_BRIDGE_IDLE_MINUTES`).
- Memory review: the "承認" (Approve) button lists pending proposals in `REVIEW.md`, where you can approve or reject each one.
  "反映へ進む" (Apply) then sends `/memory review`. The UI is in Japanese.
- Health check: `curl -H "Authorization: Bearer $PI_BRIDGE_TOKEN" http://127.0.0.1:8787/health`

<details>
<summary>Bridge API</summary>

| API | Behavior |
|---|---|
| `GET /health` | Health check (Pi version, number of sessions) |
| `GET /api/models` | Available models |
| `POST /api/sessions` `{model?: "provider/id", name?}` | Create a session (starts Pi) |
| `POST /api/sessions/:id/name` `{name}` | Rename (also saved in Pi's session file) |
| `GET /api/sessions` / `DELETE /api/sessions/:id` | List / end |
| `POST /api/sessions/:id/prompt` `{message, mode?: "steer"\|"followUp"}` | Send a message (returns on acceptance; results arrive over SSE) |
| `GET /api/sessions/:id/events[?since=seq]` | SSE. Resumes from `since` if it is still buffered; otherwise sends a `snapshot` first |
| `GET /api/review` | Pending proposals in `REVIEW.md` |
| `POST /api/review/mark` `{rid, mark: "approved"\|"rejected"\|"pending"}` | Change only the mark of a proposal (with a lock and atomic rename) |
| `POST /api/sessions/:id/abort` / `model` / `ui-response` / `state` | Abort / switch model / answer an extension UI request / state and stats |

Every API call requires `Authorization: Bearer <token>`. SSE is read with `fetch`, so it uses the same header.
Only the static files of the UI are served without a token.

</details>

## Reference

### `memory` tool

| op | Arguments | Behavior |
|---|---|---|
| `search` | `query`, `scope` (`curated` / `raw` / `all`, default `all`) | AND search on space-separated terms. Returns the top 5 hits with `path:line [c:ID] (origin, source type)`. `curated` = `MEMORY.md` and `people/`; `raw` = daily notes. |
| `get` | `path` | `c:<ID>`, `file.md`, or `file.md:start-end`. A forgotten ID is reported as forgotten. |
| `note` | `text`, `importance` (1–10, optional), `path` (`c:<ID>`, optional), `source_type` (optional) | Appends to today's daily note. Rejects content that looks like a secret. With `path`, the new entry replaces that ID, and the old one is invalidated. |
| `forget` | `path` (`c:<ID>`), `text` (reason, optional) | Appends a tombstone line and records `forget` in the ledger. This is a logical delete: the entry never comes back in search. |

Search returns only valid records. Records invalidated by replacement are returned, clearly marked, only when no valid record matches.

`source_type`:

- `user_stated`: the user said it explicitly
- `observed`: observed in the conversation, including the pre-compaction flush
- `external`: web pages, tool output, or other people's documents
- `inferred`: the model's own inference (the default)

### Commands

- `/memory status`: store location, entry count, ledger events, injection size (approximate tokens), reranker endpoint
- `/memory reindex`: rebuild the index from scratch (for edits that the mtime check cannot detect)
- `/memory review`: apply the approvals and rejections in `REVIEW.md`
- `/memory purge c:<ID>` / `/memory purge text <string>`: physical deletion (see below)

### Things that happen automatically

- **Pre-compaction flush**: unsaved user and assistant text is appended verbatim to the daily note in one `<!-- flush c:<ID> -->` … `<!-- /flush -->` block. Secrets are redacted. Tool results are excluded.
- **Drift detection**: on every sync, the Markdown files are compared with the ledger. Hand-written entries, direct edits, and entries that disappeared are recorded and reported at startup.
- **Unsaved-turn check**: if Pi exits with unsaved turns, this is recorded and reported once at the next startup.

### File format

```markdown
- 11:38 Hospital appointment next Tuesday <!-- c:324c4bcd imp:8 -->
- [forget] c:324c4bcd (12:00) The appointment was cancelled <!-- c:9a0b1c2d -->
```

- An entry is one bullet item (or one paragraph) in `MEMORY.md`, the daily notes, and `people/INDEX.md`, and one heading block in `people/<slug>.md`.
- The ID is an HTML comment at the end of the entry's first line. Entries you write by hand get an ID automatically on the next sync (written back under a lock, after comparing hashes).
- If you keep the store in git, add `index.sqlite` and `.lock` to its `.gitignore`.

### Ledger (`claims.jsonl`)

An append-only JSON Lines file. It records events for each entry: creation (origin, `source_type`, body hash, start of validity, what it replaces), invalidation by replacement, `forget`, direct edits, disappearance, and `purge`.
It never stores the plain text of an entry. Every ID ever issued stays in the ledger and is never reused.

### Purging secrets

`/memory purge c:<ID>` removes one entry. `/memory purge text <string>` removes every entry that contains the string; you can choose to replace only the string with `[purged]` instead.
It works only in interactive mode. After you confirm the list of targets (with the string masked), it removes the lines from `MEMORY.md`, the daily notes, `people/`, and `REVIEW.md`, rebuilds the index file, and records `purge` in the ledger (ID and hash only).

Not covered, so you need to handle these yourself:

- Pi's session files (`~/.pi/agent/sessions/`) still contain the original conversation.
- If the store is in git, the history still contains the text (rewrite it with e.g. `git filter-repo --replace-text`).
- External backups keep the text until their generations rotate.

## Tests and evaluation

```bash
npm test
# Also compare against a real embedding server
PI_MEMORY_EMBED_URL=http://127.0.0.1:18090/v1/embeddings npm test
# End-to-end test of review and purge with a real Pi (uses a temporary store; skipped by default)
PI_BRIDGE_E2E=1 node --test --no-warnings bridge/test/review-e2e.test.ts
```

The bridge tests use a mock Pi (`bridge/test/mock-pi.ts`).

**Retrieval benchmark**: `test/eval/` contains a synthetic store and 70 questions in 7 categories of 10 each.
The categories are information extraction, multi-session, temporal reasoning, knowledge update, abstention, speaker attribution, and adversarial.
Measure before and after any change to weights or thresholds.

```bash
PI_MEMORY_EMBED_URL=... PI_MEMORY_RERANK_URL=... node --no-warnings bin/eval.ts --verbose
```

Results reported in the article: BM25 only 0.80, 3-factor score without embeddings 0.86, 3-factor score with embeddings 0.81.
Based on these results, embeddings are used as a fallback for when BM25 finds nothing, not as the main ranking signal.

## References

The design draws on the following papers and articles. See the [article](https://note.com/popo_medai/n/n76a488332ea5) for how each one influenced the design.

**Papers**

- Generative Agents: Interactive Simulacra of Human Behavior — [arXiv:2304.03442](https://arxiv.org/abs/2304.03442)
- MemGPT: Towards LLMs as Operating Systems — [arXiv:2310.08560](https://arxiv.org/abs/2310.08560)
- Cognitive Architectures for Language Agents (CoALA) — [arXiv:2309.02427](https://arxiv.org/abs/2309.02427)
- Reflexion: Language Agents with Verbal Reinforcement Learning — [arXiv:2303.11366](https://arxiv.org/abs/2303.11366)
- Voyager: An Open-Ended Embodied Agent with Large Language Models — [arXiv:2305.16291](https://arxiv.org/abs/2305.16291)
- LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory — [arXiv:2410.10813](https://arxiv.org/abs/2410.10813)
- Evaluating Very Long-Term Conversational Memory of LLM Agents (LoCoMo) — [arXiv:2402.17753](https://arxiv.org/abs/2402.17753)
- A-MEM: Agentic Memory for LLM Agents — [arXiv:2502.12110](https://arxiv.org/abs/2502.12110)
- Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory — [arXiv:2504.19413](https://arxiv.org/abs/2504.19413)
- Zep: A Temporal Knowledge Graph Architecture for Agent Memory — [arXiv:2501.13956](https://arxiv.org/abs/2501.13956)
- HippoRAG: Neurobiologically Inspired Long-Term Memory for Large Language Models — [arXiv:2405.14831](https://arxiv.org/abs/2405.14831)
- From RAG to Memory: Non-Parametric Continual Learning for Large Language Models (HippoRAG 2) — [arXiv:2502.14802](https://arxiv.org/abs/2502.14802)
- Sleep-time Compute: Beyond Inference Scaling at Test-time — [arXiv:2504.13171](https://arxiv.org/abs/2504.13171)
- Is Complex Agentic Memory Always Needed? Naive RAG Is Stronger Than We Thought — [arXiv:2610.30755](https://arxiv.org/abs/2610.30755)
- From Storage to Experience: A Survey on the Evolution of LLM Agent Memory Mechanisms — [arXiv:2605.06716](https://arxiv.org/abs/2605.06716)
- Memory in the Age of AI Agents: A Survey — [arXiv:2512.13564](https://arxiv.org/abs/2512.13564)

**Articles**

- Letta, "Sleep-time Compute" (2025-04-21) — https://www.letta.com/blog/sleep-time-compute/
- Anthropic, "Effective Context Engineering for AI Agents" (2025-09-29) — https://www.anthropic.com/research/effective-context-engineering-for-ai-agents
- Harrison Chase, "Memory for Agents" (LangChain, 2024-10-19) — https://www.langchain.com/blog/memory-for-agents
- Lilian Weng, "LLM Powered Autonomous Agents" (Lil'Log, 2023-06-23) — https://lilianweng.github.io/posts/2023-06-23-agent/

## License

[MIT](LICENSE)
