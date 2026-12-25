# Development and Architecture

Languages: **English** | [Tiếng Việt](vi/PHAT-TRIEN.md) | [Back to README](../README.md)

## Architecture Overview

Multi SCM follows Orca's `trusted-worker` + isolated `html` panel architecture with zero build step (Orca transpiles TypeScript worker modules directly on load).

```mermaid
flowchart LR
    Panel["HTML Panel (src/panel/app.js)"] -->|"orca.plugin.request"| Worker["Node Worker (src/worker.ts)"]
    Worker -->|"orca.panels.post"| Panel
    Worker --> Git["Git Engine (src/git.ts)"]
    Worker --> AI["Commit AI Runner (src/commit-ai.ts)"]
    Worker --> Host["Orca Host API (workspace, editor, storage, settings, statusBar)"]
    Git -->|"spawn git"| Disk["Local Git Repositories"]
    AI -->|"spawn CLI"| Agents["Installed Agent CLIs (claude, codex, agy, codewhale, gemini, opencode)"]
```

## Project Layout

```text
orca-multi-scm/
  orca-plugin.json         # Format 2 plugin manifest (panel, worker, commands, events, statusBar, settings)
  assets/icon.png          # 256x256 plugin icon
  src/
    protocol.ts            # Shared TypeScript RPC request and panel event contracts
    git.ts                 # Multi-repo discovery, remote/provider parsing, porcelain v2, diff, branch, stash, log
    commit-ai.ts           # Agent detection, agy models discovery, prompt builder, output sanitizer, CLI runner
    worker.ts              # Worker entrypoint activate(orca), strict JSON response wrapper, status bar updates
    panel/
      index.html           # Panel markup and modals (Pin Repo, AI Config, Diff Overlay)
      styles.css           # Theme-native styling driven by --orca-* CSS variables
      tree.js              # Pure UI helpers (compact folder tree, repo/branch filters, inline SVG icons)
      app.js               # Interactive panel client
    git.test.ts            # Unit and real-repo integration tests for git.ts and tree.js
    commit-ai.test.ts      # Unit tests for commit-ai.ts and getCommitDiffContext
    worker.test.ts         # Worker RPC, strict JSON, and Orca mockHost integration tests
```

## Local Development Workflow

Generate or refresh Orca author typings (stored in `.orca/types/`, gitignored):

```sh
orca plugin types . --json
```

Validate manifest, run automated tests, and verify panel/worker checks:

```sh
node --check src/panel/tree.js
node --check src/panel/app.js
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

Load the folder in live development mode (auto-reloads on save and streams logs):

```sh
orca plugin dev watch . --json
```

Inspect permissions and content hash before installing:

```sh
orca plugin inspect . --json
```

## Releasing to Orca Community Marketplace

Community plugins in `stablyai/orca-community-plugins` are indexed automatically from public GitHub repositories carrying the `orca-plugin` topic and semantic version tags (`vX.Y.Z`). Version tags are immutable once indexed (first seen wins).

1. Bump `"version"` in `orca-plugin.json`.
2. Run `orca plugin validate . --json`, `orca plugin test . --json`, and `orca plugin check . --json`.
3. Commit and push to `main`:
   ```sh
   git add -A
   git commit -m "chore(release): prepare vX.Y.Z"
   git push origin main
   ```
4. Tag and push the release tag:
   ```sh
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Verify the catalog release entry and directory listing:
   ```sh
   orca plugin release-entry . --json
   ```
   Check status at `https://www.onorca.dev/plugins/XXLC/orca-multi-scm`.
