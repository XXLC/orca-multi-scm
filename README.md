# Multi SCM for Orca

Languages: **English** | [Tiếng Việt](README.vi.md)

A VS Code-style multi-repository Git Source Control panel for Orca. It lets you manage multiple GitLab (including self-hosted GitLab), GitHub, Bitbucket, Azure DevOps, and generic Git repositories inside a single Orca folder workspace or project.

## Why Multi SCM

Orca's built-in Source Control sidebar targets a single Git repository per workspace. When you open a parent folder workspace containing multiple microservices, libraries, or mixed GitLab and GitHub repositories, Multi SCM automatically discovers every nested repository (and lets you pin external repositories) so you can inspect, stage, diff, commit, branch, stash, sync, and generate AI commit messages for each one in a single right-sidebar panel.

## Key Features

- **Multi-repository discovery and pinning**: Automatically scans subdirectories inside the active local workspace (configurable scan depth and ignored directories) and lets you manually pin additional Git repositories anywhere on disk.
- **Multi-provider detection**: Identifies GitLab (including self-hosted instances), GitHub, Bitbucket, Azure DevOps, and generic Git remotes, supports multiple remotes per repository, and provides one-click links to open repositories, commits, or new Merge/Pull Request pages in your browser.
- **Full per-repository Git workflow**:
  - View Merge Conflicts, Staged Changes, Working Tree Changes, and Untracked files in either **Flat List** or **Compact Folder Tree** mode.
  - Stage, Unstage (single file or all), Discard tracked changes, or clean untracked files with inline confirmation.
  - Commit (`Ctrl+Enter`, per-repository draft persistence, `Amend` mode), Commit and Push, Pull, Push (auto-sets upstream when missing), Fetch, Fetch All, and Sync.
  - Built-in unified **Diff Viewer** (dual line numbers, additions/deletions highlighting, binary and large-diff protection) plus one-click **Open in Orca Editor**.
  - **Branches** tab with real-time branch search (filter by branch name, remote, commit hash, or subject), switch local/remote branches, create new branches, and delete local branches.
  - **Stash** tab to save, pop, apply, and drop stashes.
  - **History** tab to browse recent commits, inspect full commit file lists and diffs, and open commits on the web.
  - **MRs / PRs** tab (GitLab, self-hosted GitLab, and GitHub): list and filter by state, scope, search, Assignee, and Milestone; view current-branch MR/PR badges on repo cards; filter across the whole workspace with **Needs Review**; create MRs/PRs with local template detection, unpushed auto-push, and **AI Draft Title & Description**; review in a narrow-sidebar-optimized overlay with file dropdown, word-wrap toggle, inline line comments, Resolve/Reopen, **AI Review Diff** with one-click Prefill Comment, **Copy Fix Context**, **Quick Checkout** (worktree-aware and cross-fork safe), **Open on Web**, Approve/Revoke, Request Changes, and SHA-guarded Merge (`merge`/`squash`/`rebase`).
- **Per-host GitLab / GitHub authentication**: Automatically prefers authenticated `glab` / `gh` CLI (`glab api` / `gh api`), with fallback to per-host Personal Access Tokens stored encrypted via Orca's OS keyring (`secrets:own`), custom domain-to-provider mapping, custom Root CA PEM support, and per-host TLS isolation.
- **AI commit message suggestions**: Generate commit messages directly from staged (or working-tree) diffs using your preferred CLI agent (`auto`, `claude`, `codex`, `agy`, `codewhale`, `gemini`, `opencode`), model, and dynamically discovered Orca/provider reasoning effort, with configurable language (`auto` following Orca UI locale, all 11 built-in Orca languages, and Vietnamese), style (`conventional`, `concise`, `detailed`), and custom instructions.
- **Automatic Orca language sync with manual override**: Both the panel display language (`uiLanguage`) and AI commit message language (`commitLanguage`) automatically follow Orca's active UI language by default across all 11 built-in Orca locales (`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`) plus Vietnamese (`vi`), while letting you override either setting independently at any time.
- **Workspace filtering and status bar**: Filter repositories by platform (`All`, `GitLab`, `GitHub`, `Other`), toggle changed-only repositories, search by repo/branch/file path, and monitor total changes in Orca's status bar.

## Installation

### Option 1: Orca Community Marketplace

1. Open **Settings -> Plugins -> Add marketplace** in Orca.
2. Add `https://github.com/stablyai/orca-community-plugins.git` (branch `main`).
3. Search for **Multi SCM** (`XXLC.multi-scm`) and install it.

### Option 2: Install via Orca CLI

```sh
orca plugin install XXLC/orca-multi-scm@v1.5.0 --json
```

Orca will display the exact execution profile, capabilities, and an `--approve <fingerprint>` command. Review the requested permissions and re-run with the provided `--approve` flag to enable the plugin.

## Permissions Overview

Multi SCM uses the `trusted-worker` execution profile to execute local `git` commands, optional `gh`/`glab` CLIs, and optional AI agent CLIs. It requests 5 capabilities:

- `workspace:read`: Read active workspace paths and react to workspace switches.
- `workspace:write`: Open changed files directly in Orca's editor (`editor.open`) and switch to existing linked worktrees (`workspace.open`).
- `storage:own`: Persist pinned repositories, collapsed states, per-host non-secret metadata, and commit/MR drafts.
- `settings:own`: Read and write the plugin's own settings.
- `secrets:own`: Store optional per-host GitLab/GitHub Personal Access Tokens encrypted via OS keyring (never exposed to the panel or logged).

See [Configuration and Permissions](docs/CONFIGURATION.md) for full details.

## Documentation

| Topic | English | Tiếng Việt |
| --- | --- | --- |
| User Guide | [docs/USAGE.md](docs/USAGE.md) | [docs/vi/HUONG-DAN-SU-DUNG.md](docs/vi/HUONG-DAN-SU-DUNG.md) |
| Configuration and Permissions | [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | [docs/vi/CAU-HINH.md](docs/vi/CAU-HINH.md) |
| Development and Architecture | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | [docs/vi/PHAT-TRIEN.md](docs/vi/PHAT-TRIEN.md) |

## Requirements

- Orca `>= 1.4.291`
- `git` available in `PATH`
- Optional: one or more supported CLI agents in `PATH` (`claude`, `codex`, `agy`, `codewhale`, `gemini`, `opencode`) to use AI commit message suggestions

## License

MIT License. See [LICENSE](LICENSE).
