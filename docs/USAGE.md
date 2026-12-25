# User Guide

Languages: **English** | [Tiếng Việt](vi/HUONG-DAN-SU-DUNG.md) | [Back to README](../README.md)

## 1. Opening Multi SCM

After installing and approving the plugin, click the **Multi SCM** branch icon in Orca's right-sidebar activity bar, or run:

```sh
orca plugin open XXLC.multi-scm --panel multi-scm --json
```

The panel stays alive while hidden (`whenHidden: "keep"`) so switching between sidebar panels preserves your scroll position and open state.

## 2. Repository Discovery and Pinning

- **Automatic discovery**: When a local Orca workspace is active, Multi SCM scans the workspace root and subdirectories up to `scanDepth` levels (default: `3`), detecting standard `.git` directories as well as `.git` files used by Git worktrees and submodules.
- **Ignored folders**: Directories listed in `ignoredDirs` (such as `node_modules`, `.venv`, `dist`, `build`, `target`, `vendor`, `.orca`) and hidden dot-directories are skipped automatically to keep scans fast.
- **Manual pinning**: Click the pin icon in the top toolbar to add any local Git repository path (even outside the current workspace). Multi SCM resolves the repository root via `git rev-parse --show-toplevel` and stores the pin per workspace. Click the close icon on a pinned repository card to unpin it.

## 3. Filtering and Navigation

- **Search bar**: Filter repositories live by repository name, relative path, branch name, or any changed file path.
- **Provider filter chips**: Quickly isolate `All`, `GitLab`, `GitHub`, or `Other` repositories. Repositories that configure both GitLab and GitHub remotes display both provider badges and match either filter.
- **Changed-only toggle**: Hide clean repositories with one click.
- **Flat List / Folder Tree toggle**: Switch between flat file rows (filename plus muted parent path) and a compact folder tree that collapses single-child directory chains.
- **Global actions**: Refresh all repositories (`Refresh`) or fetch all repositories in parallel (`Fetch All`). Both are also available from Orca's Command Palette (`Multi SCM: ...`).

## 4. Managing Changes and Diffs

Each expanded repository card contains four tabs: **Changes**, **Branches**, **Stash**, and **History**.

In the **Changes** tab:

- **Sections**: Files are grouped into **Merge Conflicts**, **Staged Changes**, and **Changes** (modified, deleted, renamed, and untracked files).
- **File actions**:
  - Click a file row to open the built-in unified **Diff Viewer** (showing old/new line numbers, additions/deletions counts, and Stage/Unstage or Open File controls in the header).
  - Click the file icon to open the file directly in Orca's editor tab.
  - Click `+` to stage, `-` to unstage, or the undo icon to discard tracked edits / delete untracked files (protected by an inline confirmation bar).
- **Commit controls**:
  - Commit messages are auto-saved as per-repository drafts.
  - Press `Ctrl+Enter` (or `Cmd+Enter` on macOS) inside the commit box to commit.
  - Check **Amend** to amend the latest commit.
  - If nothing is staged yet, clicking **Commit** or **Commit & Push** stages all changes before committing (matching VS Code behavior).
- **Remote sync buttons** in each repository header: Refresh, Fetch (`--all --prune`), Pull, Push (automatically passes `-u <remote> <branch>` when no upstream is set), Sync (Pull then Push), and Open on Web.

## 5. Branches, Stash, and History

- **Branches tab**:
  - Use the **branch search input** to filter local and remote branches in real time by branch name, remote name, short commit hash, or commit subject (press `Esc` to clear).
  - Create a new branch from the current `HEAD`, switch to any local or remote branch (automatically creates a local tracking branch for remotes), or delete non-current local branches.
  - Click the Merge Request / Pull Request button to open the provider's web compare/MR page for the current branch.
- **Stash tab**: Create a stash (including untracked files) with an optional note, then Pop, Apply, or Drop existing stashes.
- **History tab**: Browse recent commits with short hash, author, relative date, and branch/tag refs. Click any commit to inspect its full changed-file list and unified diff, or open it in the browser.

## 6. AI Commit Message Suggestions

Multi SCM can draft a commit message from your current diff using a local CLI agent:

1. Click the sparkle icon in the top toolbar or the settings gear beside **AI Suggest** inside any repository card to open **AI Commit Configuration**.
2. Choose an **Agent**:
   - `auto`: Picks the first installed CLI found in `PATH`.
   - `claude` (Claude Code), `codex` (Codex), `agy` (Antigravity), `codewhale` (CodeWhale / DeepSeek), `gemini` (Gemini CLI), or `opencode` (OpenCode).
3. Choose a **Model** from the preset dropdown (for `agy`, Multi SCM dynamically queries `agy models` to show your currently available models), leave empty to use the agent's default model, or type any custom model ID.
4. Choose **Language** (`auto` to follow Orca's active UI locale, or explicitly select `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`, `vi`), **Style** (`conventional`, `concise`, or `detailed`), and optional **Extra Instructions**, then click **Save Settings**.
5. Inside a repository card with changes, click **AI Suggest**. Multi SCM prioritizes staged changes (falling back to working-tree changes if nothing is staged), skips large lockfile diffs, includes the last 5 commit subjects to match repository conventions, and writes the suggestion into the commit box for your review.

## 7. Merge Requests (GitLab) and Pull Requests (GitHub)

### Host Authentication

Click the lock icon in the top toolbar to open **GitLab / GitHub Host Authentication**:

- **CLI first**: If `glab` (for GitLab / self-hosted GitLab) or `gh` (for GitHub) is installed and logged in for a host, Multi SCM automatically uses `glab api` / `gh api` without requiring a separate token.
- **Encrypted PAT fallback**: When a CLI is not installed or you prefer a token, store a per-host Personal Access Token encrypted via Orca's OS keyring (`secrets:own`). Tokens are never returned to the panel UI or written to logs.
- **Self-hosted GitLab**: Map any custom domain (for example `git.example.org`), optionally specify a custom API base URL or Root CA PEM path, or enable per-host self-signed TLS only for that specific host.

### Listing, Filtering, and Creating MRs / PRs

- Open the **MRs** / **PRs** tab on any GitLab or GitHub repository card (or select a target remote when a repo has both `upstream` and `origin`).
- Filter by state/scope (`Open`, `Review requested`, `Assigned`, `Created by me`, `Merged`), search query, **Assignee**, and **Milestone**, or click **Needs Review** in the topbar to find repositories with reviews waiting for you across the workspace.
- Click **+ Create MR** / **+ Create PR** to choose source/target branches, auto-push unpushed commits, apply a local `.gitlab/merge_request_templates/` or `.github/pull_request_template.md` template, run **AI Draft Title & Description**, and set reviewers, assignees, milestone, labels, Draft, Squash, and Delete Source Branch options.

### Reviewing, Commenting, Checking Out, and Merging

- Click any MR/PR row (or the current-branch MR badge on the repo card) to open the **Review Overlay**.
- **Overview**: Read the description, inspect reviewer approval status and CI checks, run **AI Review Diff** (click **Prefill Comment** on any finding to jump to that file and line with a pre-filled comment box for your review), post/reply/resolve discussions, or click **Copy Fix Context** on any thread to copy the file path, diff snippet, and comment for pasting into an Orca agent.
- **Files**: Navigate files via the narrow-sidebar file dropdown and `<` / `>` buttons, toggle **Wrap**, open the file in Orca Editor, and click `+` on any diff line to post an inline comment.
- **Checkout**: Click **Checkout** to fetch and switch to the MR/PR branch locally (handles cross-fork refs via `pull/<n>/head` or `refs/merge-requests/<iid>/head`, detects linked worktree conflicts, and offers one-click Stash & Checkout when the working tree is dirty).
- **Actions**: Use **Open on Web**, **Approve** / **Revoke Approval**, **Request Changes**, and **Merge** (protected by an inline confirmation bar with merge strategy selection and `headSha` race-condition guard).
