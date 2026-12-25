# Configuration and Permissions

Languages: **English** | [Tiếng Việt](vi/CAU-HINH.md) | [Back to README](../README.md)

## Plugin Settings

All settings are stored under **Settings -> Plugins -> Multi SCM** in Orca and can also be updated from the in-panel AI configuration dialog.

| Setting Key | Type | Default | Description |
| --- | --- | --- | --- |
| `scanDepth` | integer (`0..6`) | `3` | Maximum subdirectory depth scanned when discovering Git repositories in the active workspace. |
| `ignoredDirs` | string | `node_modules,.git,.venv,venv,dist,build,out,target,vendor,__pycache__,.next,.nuxt,.orca,backup` | Comma-separated directory names skipped during repository discovery. |
| `autoRefreshSeconds` | integer (`0..300`) | `0` | Periodic background refresh interval in seconds (`0` disables polling). |
| `showCleanRepos` | boolean | `true` | Whether to display repositories with zero uncommitted changes by default. |
| `defaultViewMode` | enum (`list`, `tree`) | `list` | Default file display layout (flat list or compact folder tree). |
| `uiLanguage` | enum (`auto`, `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`, `vi`) | `auto` | Panel display language. Follows Orca's active UI locale by default (`auto`), or select any supported language explicitly. |
| `commitAgent` | enum (`auto`, `claude`, `codex`, `agy`, `codewhale`, `gemini`, `opencode`) | `auto` | CLI agent invoked to generate commit message suggestions. |
| `commitModel` | string | `""` | Model identifier passed to the selected agent. Leave empty to use the agent's default model. |
| `commitEffort` | string | `""` | Reasoning effort level dynamically discovered from Orca's catalog and installed providers (`claude --effort`, `codex -c model_reasoning_effort=...`, `agy --effort`, `opencode --variant`). Accepts any Orca-valid effort identifier (`/^[a-z][a-z0-9-]{0,31}$/`); empty uses the agent/model default. |
| `commitLanguage` | enum (`auto`, `en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`, `vi`) | `auto` | Output language for AI-generated commit messages. Follows Orca's active locale / panel language by default (`auto`), or select any language explicitly. |
| `commitStyle` | enum (`conventional`, `concise`, `detailed`) | `conventional` | Format of AI-generated commit messages (Conventional Commits, single-line concise, or title with bullet list). |
| `commitExtraPrompt` | string (max 1000 chars) | `""` | Optional extra instructions appended to the AI prompt (for example, team commit rules). |

## Contributed Commands and Status Bar

- `multi-scm.refresh`: Rescans and refreshes Git status for all repositories in the active workspace and updates the status bar.
- `multi-scm.fetchAll`: Runs `git fetch --all --prune` across all discovered and pinned repositories (up to 4 in parallel).
- Status bar item `multi-scm-status`: Displays repository count and total uncommitted changes or conflicts. Clicking it runs `multi-scm.refresh`.

## Execution Profile and Capabilities

Multi SCM declares `"execution": "trusted-worker"` in `orca-plugin.json` because scanning local directories and executing `git` and agent CLIs requires a Node.js worker process.

| Capability | Purpose |
| --- | --- |
| `workspace:read` | Reads the active workspace context, workspace list, and workspace change events (`workspace.changed`, `workspace.created`, `workspace.removed`). |
| `workspace:write` | Opens changed files inside Orca's editor via `editor.open` and opens linked worktrees via `workspace.open` when a checked-out MR branch belongs to another worktree. |
| `storage:own` | Persists manually pinned repository paths, collapsed card states, non-secret host metadata, view preferences, and commit/MR drafts in plugin-private storage. |
| `settings:own` | Reads and saves the plugin settings listed above. |
| `secrets:own` | Stores optional per-host GitLab/GitHub Personal Access Tokens encrypted via OS keyring (`orca.secrets`). Tokens are never returned to the panel or logged. |

## Security Notes

- **No shell injection**: All `git`, `gh`, and `glab` commands run via `child_process.spawn` with `shell: false` and explicit argument arrays. Commit messages and API JSON bodies are passed via `stdin`.
- **Per-host TLS isolation**: Self-signed certificates or private CA PEM files for self-hosted GitLab are attached to a per-host `https.Agent` only; global `NODE_TLS_REJECT_UNAUTHORIZED` is never modified.
- **Safe CLI invocation**: Agent CLIs run non-interactively with read-only or tools-disabled flags (`claude --tools "" --no-session-persistence`, `codex exec --ephemeral --sandbox read-only`, `agy --disable-slash-commands`, `codewhale exec` without `--auto`). Model names are validated against `/^[a-zA-Z0-9._:@/-]{1,120}$/`.
- **Credential hygiene**: Embedded credentials in HTTP/HTTPS remote URLs are stripped before display or web URL construction; tokens and auth headers are redacted from error messages and logs; `GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`, and `GLAB_NO_PROMPT=1` prevent headless hangs.
- **No direct network access from the panel**: The HTML panel runs inside Orca's isolated frame and communicates exclusively with its own worker via `orca.plugin.request` and `orca.plugin.on`. External browser links use `orca.shell.openExternal` only on explicit user clicks.
