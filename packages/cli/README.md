# `@brainmcp/brainmcp`

Safely configure [brain / brainmcp](https://www.brainmcp.ai) guidance and MCP connections for agent clients.

Requires Node.js 26 or newer. The recommended command runs the latest published CLI directly, so
there is no permanent global package to maintain.

Full client walkthroughs: [Quickstart](https://www.brainmcp.ai/docs/quickstart) · [Claude Code](https://www.brainmcp.ai/docs/connect-claude-code) · [Cursor](https://www.brainmcp.ai/docs/connect-cursor) · [Codex](https://www.brainmcp.ai/docs/connect-codex) · [VS Code](https://www.brainmcp.ai/docs/connect-vscode) · [GitHub Copilot CLI](https://www.brainmcp.ai/docs/connect-copilot) · [Antigravity](https://www.brainmcp.ai/docs/connect-antigravity)

## Quickstart — all projects, supported agents

Using Claude Code or Codex? The brainmcp plugin is the recommended setup there: it ships the `brain`
server, the skills, and the same hooks as `init`, with this CLI bundled
([Claude Code](https://www.brainmcp.ai/docs/connect-claude-code) ·
[Codex](https://www.brainmcp.ai/docs/connect-codex) ·
[repository](https://github.com/BrainMCP/brainmcp-plugin)). Install the plugin first; `init` then
stands aside for those hosts and writes only its guidance.

Preview one combined user-scope change for Claude Code, Cursor, Codex, VS Code, GitHub Copilot CLI, and Antigravity, then confirm once:

```bash
npx --yes @brainmcp/brainmcp@latest init --all --scope user
```

The `--yes` before the package name belongs to `npx`: it suppresses npm's package-download prompt.
It does **not** skip BrainMCP's file preview or confirmation. To automate both prompts only after
reviewing the targets, add a second `--yes` at the very end.

Only pin a workspace at user scope when that same workspace should be the default in **every**
project. Otherwise omit it and use the OAuth authorization default or a project-scope override:

```bash
npx --yes @brainmcp/brainmcp@latest init --all --workspace <workspace-uuid> --scope user
```

After setup:

1. Sign in to the [brain dashboard](https://dash.brainmcp.ai) and create one workspace for the
   project if it does not exist yet. Start with **Review required**.
2. Restart every configured client you plan to use. Installation only writes the MCP endpoint and
   guidance; it does not log the client in.
3. Log each client in to brain:
   - **Codex:** run `codex mcp login brain` and finish the browser flow. Generated TOML pins Brain's
     stable public `codex` OAuth client and canonical resource so re-login recovers the same logical
     connection rather than registering another DCR identity.
   - **Claude Code:** start a session, run `/mcp`, select **brain**, then choose **Authenticate**.
   - **Cursor:** open **Customize** (**Settings → Tools & MCP** on older versions), find **brain**, and choose
     **Sign In** while it shows **Needs Authentication**. The Cursor CLI (`agent`) signs in on its own:
     `agent mcp list`, then `agent mcp login <name>`.
   - **VS Code (Copilot Chat):** start **brain** from **MCP: List Servers** or its `mcp.json` CodeLens, choose **Auth**, and complete browser sign-in.
   - **GitHub Copilot CLI:** run `copilot`, open `/mcp`, and authenticate **brain**. If it shows `needs-auth`, run `/mcp auth brain`.
   - **Antigravity:** in the IDE open **Settings → Customizations** and **Authenticate** brain (or **… → MCP Servers** to confirm it is listed). In `agy`, run `/mcp`, select **brain**, and finish OAuth. Paste an authorization code back into settings if prompted.
4. On the brain consent screen, review the scopes, select every workspace that connection may
   reach, and choose its default workspace.
5. In the project, ask: `Use brain to give me an overview of this workspace.` Confirm the
   [dashboard Connect view](https://dash.brainmcp.ai/connect) changes from *waiting for first call*
   to **Agent seen ... ago**.
6. If the overview says the workspace is empty, start small: ask the agent to save one fact,
   preference or procedure you keep repeating. The dashboard's Connect page prepares that message.
   For a comprehensive project map instead, or later, paste this optional command:

   ```text
   Use brain to bootstrap this project now. Inspect the repository comprehensively and propose the
   most detailed durable initial graph that fits one valid brain_change_propose. Use Cores as stable
   concepts; parent a focused Neuron when a broader Core genuinely owns it, while allowing honest
   standalone flat Neurons. Add described cross-Core links. Report the proposal ID/status, coverage,
   remaining gaps, and whether it was auto-applied or awaits Review. Do not claim the workspace is
   populated until it is applied.
   ```

   The dashboard's **Advanced details: import or build a full project map** section (on Connect and
   the empty Context map) provides the full canonical version, including coverage, safety, modeling,
   and deduplication requirements; it extends knowledge that is already saved. The CLI also prints
   that full prompt after installation.
7. Follow the returned status. If the proposal awaits **Review**, approve, edit, or reject it. The
   workspace is not populated until the proposal is applied.
8. Leave the generated guidance enabled. It tells agents to orient and retrieve context before
   non-trivial work, follow workspace Rules/Skills/Workflows, and propose only genuinely new durable
   project knowledge afterward.

No API keys or OAuth secrets are written to config files.

## Guidance included in the current release

Version `0.1.52` bundles guidance `2026.12.11` (updating `2026.11.19` from published `0.1.48` to `0.1.50`) with static digest-processing documentation and objective, user-scoped workspace-rule phrasing. CLI-managed hosts can rerun `init` after upgrading to refresh their instruction blocks and installed
skills. The matching plugins carry the same guidance. Versions `0.1.47` (published on npm 2026-11-15) and `0.1.46`
(published 2026-11-13) bundled guidance `2026.11.10`.
`0.1.45` (published 2026-11-09) keeps guidance `2026.11.02`. `0.1.44` was published on 2026-11-03 with guidance
`2026.11.02`. `0.1.43` (2026-10-31) bundled `2026.10.28`. Check the published npm tags with
`npm view @brainmcp/brainmcp dist-tags`.

Guidance `2026.10.28` changes empty-workspace setup to a user-scoped initial save, including Rules and Skills; a comprehensive repository bootstrap still needs explicit consent.

Guidance `2026.10.28` is what `0.1.42` (published 2026-10-29) and `0.1.43` bundle. `2026.10.28` is the `2026.10.21` text with a trimmed compact block and three sentences added after that version was set: the new-workspace obligation binds a repository only when there is one, an answer names the saved items it used, and a request to save something specific gets what will be saved, as which kind of item, and the proposal ID or Review link. It was bumped so a block written by an earlier local build at `2026.10.21` is refreshed, since the plugin's SessionStart compares only the version. Compared with `2026.10.20`, `2026.10.21` replaces the bootstrap-first empty-workspace obligation with an offer to save one item the person supplies (applied Rules and Skills count as knowledge, and a request to save specific knowledge authorizes only that item), and the new-workspace obligation offers an initial save instead of a bootstrap. The full server instructions also gain shared parent-context guidance and drop the retired account clipboard (`brain_copy`/`brain_paste`); the compact block is otherwise unchanged. `2026.10.20` added one rule to the knowledge-quality obligation, the MCP server instructions, the `brain://workflow/session` resource and the write-back reminder: send a fresh `idempotencyKey` for each new proposal, Remember, Amend or tag submission, and retry an unknown outcome unchanged with that same key; on `pending_review_full`, stop writing, do not retry or split the proposal, and tell the user to approve, reject or clear old proposals at the returned Review link. The compact block and the server-instruction essentials carry a short form of the rule, and the instructions' lead line and several essentials are reworded so every obligation still fits in the first 2,000 characters hosts show. `2026.10.19` added one obligation for the agent file tools, used only when the connection lists them, and tightened the wording of the connection-honesty, sectors and duplicate-handling essentials. Published `0.1.40` bundles guidance `2026.10.15`, unchanged from `0.1.38` and `0.1.39`. It adds one obligation to `2026.10.13` (published in `0.1.36` and `0.1.37`): when the task or repository relates to
Version `0.1.47` bundles guidance `2026.11.10`, unchanged from `0.1.46`. `2026.11.10` rewrites the always-on text without dropping an obligation of `2026.11.02`: the block is grouped by the moment a rule applies (session start, before and during work, saving knowledge, only when they apply) under one line that states the loop; it says the user's request comes first and that other pending work (due Recurring tasks, digests, review) is always mentioned and run only after you approve, where it said only "follow recommendedNextActions"; it says to save what would improve a future agent's decision, never a log of the task; and overlapping obligations are merged, 21 into 17. The MCP server instructions carry the same 17 in one line each within 2,000 characters, and `brain://workflow/session` now renders the same list in full wording, so it no longer lacks the file, named-sources and requested-save rules. The plugins' `using-brainmcp` skill is 7 KB instead of 27 KB, with the full text in `references/session-workflow.md` beside it. It is bumped so blocks written at `2026.11.02` are refreshed: rerun `init` after upgrading. Version `0.1.45` bundled guidance `2026.11.02`, as `0.1.44` did. `2026.11.02` keeps every obligation of `2026.10.28` but changes where it is delivered: `init` and the dashboard rules block now write the compact block (about 6.3 KB instead of 16.1 KB) with a pointer to `brain://workflow/session`, the MCP server instructions shrink to a lead line, a pointer and the essentials (the full text is that resource), and an active-workspace overview no longer repeats the workflow. It is bumped so blocks written at `2026.10.28` are refreshed. `2026.10.28` (unchanged from `0.1.42`, published 2026-10-29) is the `2026.10.21` text with a trimmed compact block and three sentences added after that version was set: the new-workspace obligation binds a repository only when there is one, an answer names the saved items it used, and a request to save something specific gets what will be saved, as which kind of item, and the proposal ID or Review link. It was bumped so a block written by an earlier local build at `2026.10.21` is refreshed, since the plugin's SessionStart compares only the version. Compared with `2026.10.20`, `2026.10.21` replaces the bootstrap-first empty-workspace obligation with an offer to save one item the person supplies (applied Rules and Skills count as knowledge, and a request to save specific knowledge authorizes only that item), and the new-workspace obligation offers an initial save instead of a bootstrap. The full server instructions also gain shared parent-context guidance and drop the retired account clipboard (`brain_copy`/`brain_paste`); the compact block is otherwise unchanged. `2026.10.20` added one rule to the knowledge-quality obligation, the MCP server instructions, the `brain://workflow/session` resource and the write-back reminder: send a fresh `idempotencyKey` for each new proposal, Remember, Amend or tag submission, and retry an unknown outcome unchanged with that same key; on `pending_review_full`, stop writing, do not retry or split the proposal, and tell the user to approve, reject or clear old proposals at the returned Review link. The compact block and the server-instruction essentials carry a short form of the rule, and the instructions' lead line and several essentials are reworded so every obligation still fits in the first 2,000 characters hosts show. `2026.10.19` added one obligation for the agent file tools, used only when the connection lists them, and tightened the wording of the connection-honesty, sectors and duplicate-handling essentials. Published `0.1.40` bundles guidance `2026.10.15`, unchanged from `0.1.38` and `0.1.39`. It adds one obligation to `2026.10.13` (published in `0.1.36` and `0.1.37`): when the task or repository relates to
no listed workspace, agents propose a new workspace and create it with `brain_workspace_create` only after the user agrees, instead of writing into an
unrelated one (an unrelated workspace is not an inference candidate). `2026.10.13` corrected the `retrievalMode` values, grouped handle
templates, and said a Task run report must be a `format: "report"` comment. The guidance covers: keep a Neuron current instead of growing a dated log
(replace a changed fact, append only new learning, keep release status in its own Neuron), knowledge classes, workspace
inference (pick an authorized workspace and continue instead of asking which one), Context Paths
(save an explanation only when asked, and only when `brain_context_path_create` is advertised),
proactive proposals during authorized work, explicit Rule/account-library write limits, and
customer-agent processing responsibility. It also retains sector discovery/filtering,
Neuron `brain_remember` / `brain_amend` selection, advanced `brain_change_propose` operations,
and capability-aware fallback for older MCP servers. Branch, `targetRef`, and `activeRef` guidance
was removed because brain no longer has branches. `init` writes the full managed instruction block;
the plugins' SessionStart hook injects the compact block, and generated plugin/shared Skills and the
MCP handshake carry the full authoring workflow. Every graph change still uses the audited
proposal pipeline. Sectors classify Cores/Neurons across hierarchy; Unassigned means no effective
primary, including nodes with secondary memberships.

Earlier releases, and the full notes for this candidate, are under [Release history](#release-history).

Publish this release before the plugin that vendors it (`pnpm plugins:publish` vendors the npm tarball).

Publication and server deployment are separate: `@latest` downloads the published npm version,
not unpublished repository source. After the release is published, rerun the setup command below
and restart/reconnect your clients to load refreshed guidance. Keep capture opt-in: upgrading
instructions does not authorize digest capture or grant companion OAuth consent.

## Rerun to upgrade or repair

Run the same `init` command again after upgrading the package or whenever Brain configuration or
instructions may have been damaged. Every run previews the repair before writing:

- The reserved `brain` MCP server entry is rewritten to the selected client’s exact defaults for
  the installed release, even if an older client shape or valid-but-corrupted value is present.
- The Codex `[mcp_servers.brain]` table is restored even if its generated markers were removed.
- BrainMCP-managed instruction regions are replaced with current guidance. Existing workspace
  bindings survive unless `--workspace` supplies a replacement. Dedicated Cursor, VS Code, and
  Antigravity project-rule headers are refreshed; files without managed blocks restore defaults.
- Unrelated MCP servers, TOML tables, and text outside valid managed instruction blocks are kept.
  Changed existing files are backed up to `~/.brainmcp/backups/` (or `$BRAINMCP_HOME/backups/`)
  first, except ones clean in Git, and the write is atomic.

Syntactically invalid JSON/JSONC, a non-object server map, unmatched/duplicated markers, or
another ambiguous structure still fails closed instead of guessing across unrelated user content.
Use a server name other than `brain` for a separately maintained custom connection.

`doctor` compares the complete managed instruction block with the guidance bundled in the CLI
being run. A current version marker alone is insufficient: altered content and missing/duplicate
end markers are reported too. Without `--workspace`, an existing explicit workspace binding is
preserved for comparison; a binding to a workspace slug or name (from installs before `--workspace`
required a UUID) fails the check, with a fix to rerun `init --workspace <workspace-uuid>`.
Diagnosis is read-only; valid stale content can be repaired by rerunning `init`, while ambiguous
shared markers must be resolved before the installer can safely proceed.
This does not query npm for a newer release or prove authenticated MCP access. Setup prints a
read-only agent verification prompt for that final check.

The guidance teaches agents to reuse fresh context, recover omitted Rules, stop retrieving once
the task is grounded, amend existing concepts, and distinguish applied proposals from pending review.

Answer grounding is part of every installed managed block and the MCP workflow. Agents must connect
material claims to sources they actually read, separate direct source statements from inferences,
assumptions, and unknowns, and state when Brain does not supply the answer. A related search hit is
not evidence for an outcome. Quotations, delivery receipts, saved explanations, and applied proposals
do not independently verify factual truth or an earlier agent's motivation. Context Paths must not
pad steps or sources, invent requirements, or turn expected benefits into measured results.

Companion orientation is a bounded packet of workspace details. It identifies workspace ids,
shows up to five Rules (each up to 400 characters, longer ones labeled as excerpts), labels omitted
context, and reports failed or mismatched workspace responses. It no longer repeats the grounding
and write-back text the always-on guidance already carries; one line points to that guidance and to
overview. Recovery instructions survive the shared 2,700-character cap; up to eight workspace packets
share the remaining budget, with additional omissions disclosed. Agents still read overview for full
binding context, and host MCP permissions are checked independently.
These instructions are intended to reduce unsupported claims. Delivery regressions verify their
presence; actual model behavior requires separate evaluation.

Check one client's exact schema and placement, managed guidance, canonical and compatibility OAuth
metadata, PKCE/DCR/refresh capabilities, and strict scoped 401 challenge. For Codex, Cursor, VS Code,
GitHub Copilot CLI, and Antigravity, doctor also fails when the reserved `brain` entry exists in
both project and user MCP config scopes:

```bash
npx --yes @brainmcp/brainmcp@latest doctor --client cursor --scope user
```

`--all` intentionally excludes `generic`: an unknown client has no universal global config path.
Keep each named host's `brain` MCP server in either project or user scope, not both. Use `init --all --scope user` for the current supported install path, or `init --client <name>`
for one host. The brainmcp plugins are the recommended setup for Claude Code and Codex; Cursor stays
on `init`, because its published plugin ships no hooks (the hooked plugin waits for checks in a real Cursor and for the CLI source to be public). Versions through `0.1.50` cannot detect a Cursor
plugin. From `0.1.51`, `init` and `doctor` detect one installed as a local folder in
`~/.cursor/plugins/local`, but not a Cursor Marketplace install, because no file records whether one is
enabled; a marketplace plugin's hooks stand aside for `init`'s instead (see Companion OAuth and Lifecycle
Hooks). The plugin-aware `init` and `doctor` (and
`--ignore-plugin`) ship in `0.1.36`; `0.1.35` does not have them.

## Project-local alternative

For a single repository only, omit `--scope user` (or pass `--scope project`) and run from that repo root:

```bash
npx --yes @brainmcp/brainmcp@latest init --client claude-code
```

## Optional persistent CLI

If you prefer a `brainmcp` binary on your `PATH` for repeated administration, install it globally:

```bash
npm install --global @brainmcp/brainmcp@latest
brainmcp init --all --scope user
```

The setup result is the same. The `npx` path avoids global package permissions and version drift;
the global path makes later `doctor`, `print`, and `remove` commands shorter.

## Commands

| Command | What it does |
| --- | --- |
| `init` | Preview and restore current MCP config + instruction defaults for a client; installs lifecycle hooks by default |
| `init --all` | Preview one combined change for Claude Code, Cursor, Codex, VS Code, GitHub Copilot CLI, and Antigravity after duplicate-scope preflight |
| `doctor` | Check host schema, placement, duplicate scopes, managed markers, full OAuth discovery, and strict auth challenge (each network probe has an 8-second deadline) |
| `print` | Print the canonical config and guidance without writing |
| `remove` | Preview and remove BrainMCP-managed blocks and hooks; files without a BrainMCP entry are left alone |
| `login` | Interactive companion OAuth sign-in with browser consent; OS vault first, file fallback only with `--allow-file-credentials` |
| `logout` | Revoke the companion grant when possible and clear local credentials |
| `whoami` | Show the current companion identity without echoing tokens |
| `capture` | Manage affirmative session digest capture (`enable`, `disable`, `status`, `now`, `purge-local`) |
| `bind` / `unbind` | Show, write, or remove the project's `.brainmcp.json` workspace binding (`0.1.38`) |
| `run-due` | For your cron or CI: when tasks are due or digests are waiting, run your own agent on them, and start nothing otherwise (`0.1.44`; see [Run due work on a schedule](#run-due-work-on-a-schedule)) |

Every mutation shows a diff and asks for confirmation unless you append a trailing CLI `--yes`.

```text
brainmcp init [--client <client>] [--workspace <uuid>] [--scope project|user] [--no-hooks] [--write-back-nudge] [--ignore-plugin] [--yes]
brainmcp init --all [--workspace <uuid>] [--scope project|user] [--no-hooks] [--write-back-nudge] [--ignore-plugin] [--yes]
brainmcp doctor [--client <client>] [--workspace <uuid>] [--scope project|user]
brainmcp print [--client <client>] [--workspace <uuid>] [--scope project|user]
brainmcp remove [--client <client>] [--scope project|user] [--yes]
brainmcp login [--capture-digests] [--allow-file-credentials] [--service-token-stdin] [--store-service-token] [--force] [--json]
brainmcp logout
brainmcp whoami [--json]
brainmcp capture [enable|disable|status|now|purge-local] [--dry-run] [--workspace <uuid>] [--include-prompts] [--yes] [--json]
brainmcp bind [--workspace <uuid>] [--root <dir>] [--yes] [--json]
brainmcp unbind [--root <dir>] [--yes] [--json]
brainmcp run-due [--workspace <uuid>] [--root <dir>] [--dry-run] [--timeout-minutes <n>] [--json] -- <agent command>
brainmcp flag-changed [--base <ref>] [--head <ref>] [--stdin] [--commit <sha>] [--dry-run] [--json]
brainmcp --help | -h
brainmcp --version | -v | version
```

`--ignore-plugin` is new in `0.1.36`; `0.1.35` does not accept it.

`--help` wins over every other argument and exits `0`. Positional actions are accepted only by
`capture`.

`--dry-run` works with `capture now`, `run-due`, and `flag-changed`. Use `init`, `remove`,
`bind --workspace <uuid>`, or `unbind` without `--yes` to see the preview before deciding.

### Flag notes when a linked file changes

A note can link to a repository file (its source `path`, relative to the repository root). When that
file changes, the note goes stale until someone edits it or confirms it as still true. `flag-changed`
is the CI half: it reads `git diff --name-only --no-renames <base> <head>` (default `HEAD~1` and
`HEAD`) and tells brain which files changed. It never edits a note, and it exits `0` whether or not
notes were flagged.

It authenticates only with a service connection holding the opt-in `kb:source_changes` scope
(Settings > API access), from `BRAINMCP_SERVICE_TOKEN` or a stored service token. Other scopes do not
allow it, and a connection limited to a knowledge scope flags only notes inside that scope.

```yaml
# GitHub Actions: fetch-depth 2 so HEAD~1 exists in the clone.
- uses: actions/checkout@v4
  with: { fetch-depth: 2 }
- run: npx --yes @brainmcp/brainmcp flag-changed
  env:
    BRAINMCP_SERVICE_TOKEN: ${{ secrets.BRAINMCP_SERVICE_TOKEN }}
```

To supply your own diff, pipe it and name the commit, so re-running the job does not flag a note again
after someone has cleared it:

```bash
git diff --name-only --no-renames -z origin/main...HEAD | brainmcp flag-changed --stdin --commit "$(git rev-parse HEAD)"
```

`--dry-run` lists what would be flagged and writes nothing.

A request that hits the connection's rate limit (shared with digest submissions) is retried after its
`Retry-After`, up to three times and at most a minute each. If it still fails, the run prints what it
flagged so far before failing; with `--json` the report adds `stopped` (`error`, `status`, `pathsDone`
in the order sent, and `nextAfter` within the interrupted batch). Notes already flagged stay flagged;
re-running with the same `--commit` skips them, while a run without one flags them again.

### Exit codes

| Code | Meaning | Typical causes |
| --- | --- | --- |
| `0` | Success | Command completed; `--help` / `--version`; `whoami` has a usable sign-in; `capture now` was delivered, or the slice was already delivered (JSON `alreadyDelivered: true`) |
| `1` | General error | Unclassified failure, a declined preview, a manual capture the server rejected for good (now or earlier), an automatic slice that ran out of retries, no local delivery record for the slice, or a full capture queue |
| `2` | Usage error | Unknown command or option, conflicting or misplaced flags (including `--store-service-token` without `--service-token-stdin`), a `--workspace` that is not a workspace UUID, a positional action on a command other than `capture` |
| `3` | Authentication required | `whoami` is signed out or its sign-in expired or was revoked (JSON `status` `unauthenticated` / `reauth_required`); HTTP 401; capture needs `brainmcp login --capture-digests` (signed out, or the sign-in expired or was revoked), including a slice refused earlier for that reason |
| `4` | Permission denied | HTTP 403, missing `digests:write`, a workspace outside the grant, or capture disabled by consent, project policy, or the server (now or for a slice refused earlier); a project `.brainmcp.json` bound to another workspace, or with an invalid `workspaceId`; a ledger from another workspace or consent revision; a slice cancelled before delivery |
| `5` | Configuration error | `doctor` found issues; a host config file cannot be parsed (a blank file counts as empty); conflicting managed markers or a manual `brain` entry; Brain already configured in the other scope; missing hook runtime; no capture ledger or workspace |
| `6` | Network error (retryable) | Connection failure or request timeout; `capture now` left the digest queued after a transport, 429, 5xx, or `409 pending_digest_cap_reached` failure, or a manual slice failed after 8 attempts (rerun to resend); the slice is an automatic capture waiting for background delivery; a local BrainMCP lock was busy |

`brainmcp hook --help` and `--version` print the requested output. Hook event dispatch always exits
`0` and prints `{}` when it cannot help, so a hook never fails the host agent.

### Clients

| `--client` | User-scope paths (`--scope user`) | Project-scope paths (default) |
| --- | --- | --- |
| `claude-code` | `~/.claude.json`, `~/.claude/CLAUDE.md`, hooks in `~/.claude/settings.json`; with `CLAUDE_CONFIG_DIR` set, all three in that directory | `.mcp.json`, `CLAUDE.md` |
| `cursor` | `~/.cursor/mcp.json`, `~/.cursor/rules/brainmcp-workspace.mdc` | `.cursor/mcp.json`, `.cursor/rules/brainmcp-workspace.mdc` |
| `codex` | `$CODEX_HOME/config.toml`, `$CODEX_HOME/AGENTS.md` (default `~/.codex`) | `.codex/config.toml`, `AGENTS.md` |
| `vscode` | Default VS Code profile `mcp.json`; `~/.copilot/instructions/brainmcp.instructions.md` | `.vscode/mcp.json`, `AGENTS.md` |
| `copilot` | `~/.copilot/mcp-config.json`; shared `~/.copilot/instructions/brainmcp.instructions.md` | portable `.mcp.json`, `.github/copilot-instructions.md` |
| `antigravity` | `~/.gemini/config/mcp_config.json`, `~/.gemini/GEMINI.md` | `.agents/mcp_config.json`, `.agents/rules/brainmcp.md` |
| `grok-build` (held; needs `BRAINMCP_GROK_BUILD_PREVIEW=1`) | `$GROK_HOME/config.toml`, `$GROK_HOME/AGENTS.md`, hooks in `$GROK_HOME/hooks/brainmcp.json` (default `~/.grok`) | `.grok/config.toml`, `AGENTS.md`, `.grok/hooks/brainmcp.json` |
| `generic` | Conventional `~/.mcp.json`, `~/AGENTS.md` (only when your host recognizes them) | `.mcp.json`, `AGENTS.md` |

If you omit `--client`, the CLI detects a single obvious client from the project. Multiple matches require an explicit `--client`. Copilot is detected from `.github/copilot-instructions.md`; its portable project `.mcp.json` is also a Claude Code location, so choose `--client copilot` explicitly when needed. Antigravity is detected from `.agents/mcp_config.json` or `.agents/rules`, not from a shared `.agents/skills` directory. VS Code user scope targets the platform’s default local profile; named profiles, Insiders, remote SSH, WSL, and dev containers need their own setup in that environment.

Grok Build is held until it passes checks in a real Grok Build (in `0.1.50` behind the preview flag): `init` neither detects nor configures it unless `BRAINMCP_GROK_BUILD_PREVIEW=1` is set, and `--help` leaves it out, so a release cannot install its capture hooks for anyone who did not ask; `doctor`, `print` and `remove` work without the flag. With the flag, it is detected from `.grok/config.toml`, `.grok/rules` or `.grok/hooks`. Its `config.toml` entry is URL-only: Grok runs OAuth with dynamic client registration. Its hooks are capture-only (UserPromptSubmit, PostToolUse, PreCompact, SessionEnd), because Grok ignores what passive hooks print, so SessionStart cannot add orientation; the AGENTS.md block carries the always-on guidance instead. Grok documents no transcript path, so a Grok digest holds only prompts you opted into with `--include-prompts` and otherwise sends nothing; each digest needs a prompt typed since the last one, so tool activity alone does not send the same prompt again. A session keeps one ledger per workspace root, so moving between folders does not split its digest; an opt-out in any folder it visits still stops capture, including an opt-out or another workspace binding added after you typed a prompt there, because each capture and every send recheck all the folders the session's prompts and edits came from (folders it only read in do not count against the 32 a capture can record). Edited paths are relative to the workspace root, so `packages/one/README.md` and `packages/two/README.md` stay apart. Project hooks run only after `/hooks-trust`. `doctor` follows Grok's precedence: the nearest `config.toml` entry (project, then each parent folder up to the Git root, then user) is the one Grok uses, and xAI documents that it replaces a user entry of the same name entirely, so a project entry with `enabled = false` turns brain off even beside an enabled user entry. Below that come `~/.claude.json`, `.mcp.json` and `.cursor/mcp.json`, which xAI documents as merged below its own `config.toml`; `doctor` honors `[compat.claude]`/`[compat.cursor]` `mcps = false`. A `brainmcp` plugin counts as a source too: in Grok's plugin folders, at the source a marketplace under `~/.grok/plugins/marketplaces/` lists in its catalog, or in a `[plugins] paths` folder of `~/.grok/config.toml` (a folder passed with `--plugin-dir` is in no file `doctor` reads). xAI's docs do not say whether Grok has a found plugin enabled or how its server ranks, so `doctor` asks you to confirm with `grok inspect`, as it does when several `config.toml` files define `brain`. The plugin alone, or the Claude Code and Cursor files alone, is a complete setup: with no `init` files beside it, `doctor` does not ask for `config.toml` or `AGENTS.md`. Keep Grok Build in one scope: Grok runs user and project hooks together, so `init` refuses a second scope while the other one still has Brain's MCP entry or hooks, and `doctor` flags hooks in both. `init --all` leaves Grok Build out. Grok-only sessions register no SessionStart hook, so local state is pruned on a 12-hour throttle instead. The user-scope `~/.grok/AGENTS.md` name is an assumption until checked in Grok (`grok inspect` lists the rules files it reads).

Shared artifacts are reference-safe on removal: the user-level VS Code/Copilot instruction remains
until neither config uses Brain, and the portable project `.mcp.json` entry remains while either the
managed Claude Code or Copilot CLI setup still uses it.

### Scope

- `user` — write to the selected host’s supported per-user locations so brain is available across that host’s projects
- `project` (default) — write only under the current repository

Cursor, Codex, VS Code, GitHub Copilot CLI, and Antigravity must keep `brain` in exactly one of these
scopes. `init` refuses to create a competing entry and tells you which `remove` command resolves it;
`doctor` reports both paths when an older setup already contains a duplicate.

### Workspace

`--workspace <uuid>` embeds the workspace UUID in the managed guidance block so agents orient to that workspace. It must be the UUID, not the workspace slug or name: MCP tools accept only the UUID, so every command rejects any other value with exit code `2`. Prefer this at project scope. At user scope it affects every project for that host, so use it only for a genuinely global default. Without it, `brain_workspace_overview` may use the authorization’s default workspace; agents call `brain_workspaces_list`, infer the best authorized match from the task and repository, state the assumption, verify it with overview, and continue even when several candidates fit. Workspace descriptions help matching; they do not override instructions.

`brainmcp bind --workspace <uuid>` (`0.1.38`) binds a repository instead: it writes the UUID to the project's `.brainmcp.json`, which orientation hooks and capture read, so every agent session in that repository orients to that workspace and automatic capture never lands in another. Commit the file to share the binding; it holds only the UUID.

## Examples

```bash
# Cursor for all projects
npx --yes @brainmcp/brainmcp@latest init --client cursor --scope user

# Antigravity for all projects
npx --yes @brainmcp/brainmcp@latest init --client antigravity --scope user

# Standalone GitHub Copilot CLI for all projects
npx --yes @brainmcp/brainmcp@latest init --client copilot --scope user

# Codex user-scope with workspace pin
npx --yes @brainmcp/brainmcp@latest init --client codex --workspace <workspace-uuid> --scope user

# Single-repo only
npx --yes @brainmcp/brainmcp@latest init --client vscode

# Preview / remove
npx --yes @brainmcp/brainmcp@latest print --client vscode --scope user
npx --yes @brainmcp/brainmcp@latest remove --client cursor --scope user

# Companion CLI login (two-phase OAuth companion access)
brainmcp login

# Inspect companion credentials and access
brainmcp whoami --json

# Session digest capture (affirmative opt-in)
brainmcp capture enable --workspace 11111111-1111-4111-8111-111111111111
brainmcp capture now
brainmcp capture now --dry-run
brainmcp capture status --json
brainmcp capture disable
brainmcp capture purge-local

# Bind this repository to its workspace (writes .brainmcp.json at the Git root)
brainmcp bind --workspace 11111111-1111-4111-8111-111111111111
brainmcp bind
brainmcp unbind
```

## Run due work on a schedule

brain runs no model and starts nothing on its own: a recurring task stays due, and a session digest
stays pending, until an agent picks it up. `run-due` is what your cron or CI calls so that happens
without anyone opening a session. The agent, its sign-in to brain and its token spend stay yours.

```bash
brainmcp run-due -- claude -p {prompt} --allowedTools 'mcp__brain__*' 'mcp__plugin_brainmcp_brain__*'
```

It reads the due-task and pending-digest counts, which costs one API read. When both are zero it
exits `0` and starts nothing, so an idle schedule spends no tokens. Otherwise it runs the command
after `--` with no shell in between. The agent gets the work as its prompt, on stdin, or in place of
an argument that is exactly `{prompt}`. Use `--dry-run` to see the counts and the prompt, with no
agent named and none started.

Set the machine up once, as the user that runs the schedule:

```bash
npx --yes @brainmcp/brainmcp@latest init --client claude-code --scope user
claude mcp login brain
npx --yes @brainmcp/brainmcp@latest login
```

The first command names the server `brain`, whose tools Claude Code prefixes `mcp__brain__`. Where the
brainmcp plugin is enabled, `init` leaves the server to it instead: authenticate `plugin:brainmcp:brain`
in `/mcp` rather than running the second command, and its tools carry the `mcp__plugin_brainmcp_brain__`
prefix. `--allowedTools` above names both prefixes and nothing else, so a headless run can use only
brain's tools and digest text cannot talk it into a shell; widen it only for a task that needs more.
On Windows, name a real executable, since a `.cmd` shim does not start without a shell. Cron has a short `PATH`, and on
macOS may not reach your login keychain, so check one run by hand first.

**The dashboard has copyable setup** on Recurring tasks and Session digests, for a GitHub Action and a
Claude scheduled task (routine). The GitHub Action targets a self-hosted runner, because brain's MCP
endpoint takes OAuth only: a GitHub-hosted runner starts signed out, and a sign-in stored as a secret
stops working after its first refresh. A scheduled task on claude.ai needs neither this CLI nor a
machine, but it spends tokens on every run, even when nothing is due.

The workspace is `--workspace`, then the nearest `.brainmcp.json` from the current directory (or
`--root`), then the sign-in's default. One agent runs per workspace on a machine: a schedule that
fires during a long run exits `0` without starting a second one. `--timeout-minutes` (default 30)
stops the agent with SIGTERM, then SIGKILL 10 seconds later, and work it finished stays done. Outside Windows the
agent runs in its own process group: the run ends only once every process in it has, so a wrapper script that exits
first still waits for its workers, and the lock is released after. Processes still running five minutes after the agent
exits (a helper daemon, say) are stopped then, and the run reports the agent's own exit; the timeout still stops
everything sooner if it comes first. Each run
claims at most 5 batches of up to 10 digests, and the next run continues from there. Sessions
`run-due` launches are not captured as digests, because those would refill the queue the run is
emptying and each one costs a unit (hooks from `0.1.44` check `BRAINMCP_UNATTENDED_RUN`).

| Exit code | `run-due` |
| --- | --- |
| `0` | Nothing due, a dry run, the due counts went down (`completed`), an earlier run still holds this workspace (`already_running`), or the agent succeeded but the check afterwards failed (`unverified`) |
| `1` | The agent exited non-zero (`agent_failed`), hit the timeout (`timed_out`), received a cancellation from the host (`cancelled`), or exited `0` with no count lower than before (`no_progress`). This code also covers `incomplete`, when nothing showed as due and Brain could not read every task. A headless agent that cannot reach Brain usually exits `0`, so the count check tells the schedule that work is still due. Counts can also stay level if new digests arrive or every due task fails |
| `2` | No agent after `--`, or a bad `--timeout-minutes` |
| `3` | Not signed in, or only a service key: `/v1` has no due-work read, so run `brainmcp login` |
| `4` | The sign-in cannot read this workspace |
| `5` | A broken `.brainmcp.json`, several workspaces and none chosen, or an agent command that would not start |
| `6` | The first read failed or timed out; nothing started |

If `run-due` receives `SIGINT`, `SIGTERM`, or `SIGHUP` while the agent is running, it stops the
agent and releases the workspace lock. The JSON result has status `cancelled` and a
`cancellationSignal` field. Work the agent already recorded stays recorded.

## Companion OAuth and Lifecycle Hooks

BrainMCP supports a two-phase connection workflow:
1. **Authorize the host agent** (Claude Code, Cursor, Codex, etc.) over MCP OAuth to enable tool calls.
   In Cursor, open **Customize**, find **brain**, and choose **Sign In**. A successful
   `brainmcp login` does not attach `brain_*` tools to the IDE agent.
2. **Authorize the companion CLI** via `brainmcp login`. Reuses your existing browser session with prefilled Continue when eligible. Companion grants are non-billable, independent of the host grant, and held under the scope ceiling `graph:read skills:read workflows:read offline_access` (never `changes:write`).

After browser approval, `login` verifies the new grant with a workspace lookup. A timeout or
temporary server error can trigger one retry with the same grant and a longer deadline. The CLI
stores the grant only after it verifies the account and workspace access.

Companion REST calls go to `https://api.brainmcp.ai` (`BRAINMCP_API_URL`). OAuth discovery uses
`https://mcp.brainmcp.ai` (`BRAINMCP_OAUTH_ISSUER`). Do not point `BRAINMCP_API_URL` at the MCP
host: `/api/mcp/workspaces` is not served there. Self-hosted layouts that split those roles should
set both variables independently.

### Credential storage and safety boundaries

- Credentials prefer the OS vault, with one item per Brain account. If it is unavailable, `brainmcp login --allow-file-credentials` stores tokens in owner-only files under `~/.brainmcp/accounts/<accountId>/` (directory `0700`, file `0600`, no symlinks, atomic write). `brainmcp doctor` applies the same file safety checks and shows repair guidance when a check fails. Capture consent, queues, and session ledgers are namespaced the same way so switching accounts cannot reuse the previous identity's local state.
- Vault reads require a marker in the selected Brain home; a fresh `BRAINMCP_HOME` does not adopt a machine-wide credential. Existing file credentials remain readable if a vault later becomes available. Legacy flat state migrates only when its previous account owner is known; unowned state is retained without assigning it to a replacement login.
- Service token fallback uses `BRAINMCP_SERVICE_TOKEN` or `brainmcp login --service-token-stdin` (process-only unless `--store-service-token`, which is valid only with `--service-token-stdin`). It cannot call `/orient` or enable automatic capture. Do not pass the token as a command-line argument.
- Default orientation hooks fail open, send no prompt text, and do not treat prompts as `/orient` queries. Hooks use a project binding, authorization default, or sole authorized workspace; when unresolved, they hand selection to the host agent's inference workflow. Companion login is independent of host MCP access. `--no-hooks` skips hook install; `--write-back-nudge` is off by default.
- `0.1.36` (not in `0.1.35`): when the brainmcp plugin is enabled in Claude Code or Codex (it ships the same MCP entry and hooks, running its own copy of this CLI), `init` for that host writes only the managed guidance and removes the MCP entry and hooks it wrote before, and hooks that `init` wrote stand aside, so Brain loads once. Codex runs plugin hooks only once you trust them, so until then `init` keeps its own Codex hooks. A requested `--write-back-nudge` stays beside the Claude Code plugin, which ships none. `--ignore-plugin` keeps `init`'s entry and hooks. `doctor` accepts a plugin-only setup, flags an `init` entry or hooks left beside the plugin, and reports Codex hooks (the plugin's or `init`'s) that Codex skips because they are untrusted or disabled.
- `0.1.50` (not in `0.1.49`): a hook another host runs on behalf of the one it was written for does nothing and logs `hook_skipped_foreign_host` to `runtime.log`. Cursor runs Claude Code hooks from `.claude/settings*.json` and `~/.claude/settings.json` unless **Include Third-Party Plugins, Skills, and Other Configs** is off, and Grok Build reads Claude Code plugins and hooks and Cursor's `.cursor/hooks.json`; without this, Brain would orient and capture twice under the wrong host. Run `init --client cursor` for Brain hooks in Cursor, and, once Grok Build support is released (see Clients), `init --client grok-build` for Grok Build's own capture hooks (which this guard lets through).
- `0.1.51` (not in `0.1.50`): `init` and `doctor` recognize the brainmcp Cursor plugin when it is a local folder in `~/.cursor/plugins/local` (Cursor loads such a folder in every window and has no switch to disable it). A Cursor Marketplace install is not detected: Cursor's backend decides which marketplace plugins are enabled and keeps no file that says so. So the yield runs the other way there: a Cursor plugin's own hook does nothing (logging `plugin_hook_yielded_to_init` to `runtime.log`) for an event whose `init` hook is in `~/.cursor/hooks.json` or the project's `.cursor/hooks.json`, as long as the runtime that hook starts is installed and that hook will not itself stand aside: no local plugin takes the event, or the runtime `init` installed is too old to stand aside for one (its shim lacks the `cursor-local-plugin-yield` line, as every shim through `0.1.50` does, until `init` runs again). Exactly one Brain hook runs per event either way, and removing either side leaves the other running; `init`'s hooks then run on the runtime `init` installed, and the Cursor IDE reads Brain's guidance twice (`init`'s rule and the plugin's). To rely on a marketplace plugin alone, run `brainmcp remove --client cursor --scope user` (and `--scope project` where a project has `init`'s files), then sign in to the plugin's own server, `plugin-brainmcp-brain`, which `init`'s `brain` entry had hidden. Beside a local plugin at user scope, `init --client cursor` keeps its `brain` MCP entry, because Cursor (seen on 3.32.10) runs one server per URL and prefers yours to the plugin's `plugin-brainmcp-brain`. It removes its `~/.cursor/rules` rule, which the Cursor IDE would load beside the plugin's rule, unless the rule binds a workspace or the plugin's rule is missing or older than this guidance version (a local plugin folder does not update itself). It removes its hooks only when the plugin ships hooks for every event `init` covers; until then each of `init`'s hooks stands aside only while the plugin's hook for that event runs. The published plugin ships no hooks yet (`0.1.51` included), so `init`'s keep running; a later plugin ships hooks for every event `init` covers once checks in a real Cursor pass and the CLI source is public. When `init`'s Cursor hook stands aside for a local plugin, it logs `managed_hook_yielded_to_plugin` to `runtime.log`, the counterpart of `plugin_hook_yielded_to_init`; Claude Code and Codex hooks log nothing when they stand aside. `doctor` reports each of these, fails a plugin rule older than this guidance with no rule of `init`'s beside it, a plugin that ships only some hooks with none of `init`'s for the rest, and `--workspace` when no rule binds it; project-scope `init` never yields to a local plugin. When a plugin's own `sessionStart` hook runs, including one standing aside for `init`'s (which then orients), it adds the compact guidance only where no rule supplies it at this guidance version (a plugin rule from a newer plugin counts too): the Cursor IDE loads the plugin's rule (found through `CURSOR_PLUGIN_ROOT`) and `~/.cursor/rules`, and the Cursor CLI loads neither, only project rules and `AGENTS.md`. Cursor documents no field that names the app, so the runtime reads the signals Brain's real-Cursor test saw (`cursor_version` `3.32.10` in the IDE and date-like in the CLI; `CURSOR_INVOKED_AS` only in the CLI) and sends the guidance when neither appears. Cursor starts plugin hooks in the plugin's folder, so the runtime takes the project from `workspace_roots`, then `CURSOR_PROJECT_DIR`, and never from the working directory. Plugin hooks in the Cursor IDE, a marketplace install, whether Cursor runs a project's `.cursor/hooks.json` in every case where a plugin hook would stand aside for it, the interactive Cursor CLI and `preCompact` have not been tried in a real Cursor.
- `capture now` and its dry run select the latest ledger for the current project. The capture workspace must match the project's `.brainmcp.json` binding: another workspace, or an invalid `workspaceId` (present but not a workspace UUID, or a file that is not a readable JSON object), exits `4` before anything is queued or sent, as the hooks do. A file without `workspaceId` binds nothing; its opt-outs still apply. Delivery also requires the ledger's workspace and capture-consent revision. `--dry-run` runs every gate, including sign-in, and still makes no network request. For a retry it shows the stored payload, lists other matching manual items and identifies blocked items. Older ledgers without a project binding need fresh hook activity before manual capture. A nudge-only ledger stores counters, never prompts, summaries, edited paths, or model labels.
- `capture now` resends only manual captures; an automatic slice is sent by the background delivery the next lifecycle hook starts. Background delivery never sends manual items. An earlier undelivered manual item can be resent by a `capture now` for the same workspace, sign-in, and consent revision from any project; it only ever goes to the workspace it was queued for, and only while the project it was captured in still allows that (see below). The last successful delivery time is kept in `capture-status.json` (`0600`) next to the queue.
- At PreCompact and SessionEnd (`0.1.38`), Claude Code and Codex capture reads the tail of the host's session transcript (`transcript_path`) and keeps only the closing assistant message of the latest 3 turns as the digest summary; prompts stay out unless you opted in with `--include-prompts`. A capture with neither sends nothing.
- Hooks never wait on the network for capture. When an automatic digest is due, a hook starts one detached runtime process (`--flush-capture`, no stdio, its own process group) and returns; `capture-flusher.json` (`0600`) in the account directory keeps it to one process per account at a time. That process delivers under a 60-second deadline, checks consent, the grant, and its workspaces again before every send, logs only counts, and exits.
- Each queue item (`0.1.38`) records the project roots it was captured in, in the owner-only queue file (never sent, logged, or printed), and is deleted with it (once delivered, after 7 days, or by `capture purge-local`). Before every send, including a retry, delivery re-reads those projects' `.brainmcp.json`: an opt-out (`"captureEnabled": false`), a binding to another workspace, or (`0.1.39`) `"includePrompts": false` for a digest that carries prompts cancels or holds the item, whichever project's hook started the delivery. Through `0.1.37` the background delivery checked only the starting hook's project, so a slice queued before its project opted out was still sent. An automatic item queued by an older runtime has no recorded project and is cancelled rather than sent. A capture whose roots cannot all be recorded (more than 32) is not captured (`0.1.39`).
- `0.1.50` (not in `0.1.49`): while capture is on, the session ledger also keeps the absolute paths of the folders whose events added a prompt, assistant summary or edited path (at most 32; reads add none), in the same owner-only ledger file as the prompts and paths, never sent, logged, or printed. Each capture checks every one of those folders' `.brainmcp.json` and copies the list into the queue item, so a prompt typed in a subfolder stays covered by that subfolder's opt-out after the session moves on. The list goes with the ledger: SessionStart pruning deletes a ledger 14 days after its last event, a capture-consent or workspace change clears it, and `capture purge-local` deletes it. Content from more than 32 folders is not captured; the next capture boundary clears it so the rest of the session can be. A ledger an older runtime wrote has no list, so its next event clears its untraced text, and `capture now` refuses it until then. Edited paths are relative to the session's stable root (the host's workspace root, or the project the working folder is in), so same-named files in different folders stay apart; the root itself is stored only as a hash.
- `0.1.50` (not in `0.1.49`): queuing a digest clears the prompts, summary, edited paths and folders it carried from the ledger, and leaves any newer activity with its own folders, so each digest holds only its own part of the session (through 0.1.49 a later digest repeated the session's earlier prompts, up to the newest 10). A folder that opts out after its text was queued stops only that item; a prompt-only opt-out drops the affected prompts while eligible sibling activity remains available. Older manual items that lack complete folder history stay unsent and age out after seven days. Refresh the hooks and record fresh activity to capture again. `capture now` refuses a ledger an older hook runtime wrote, and says to rerun `init` for the host (or update the plugin that provides the hooks), since upgrading the CLI leaves hooks on the runtime `init` installed last. `doctor` at its default project scope, in a project with none of `init`'s files while the other scope configures brain, passes and names that scope instead of failing configuration and guidance placement and calling the one entry a duplicate.
- Capture retries reserve a delivery lease and reuse the same digest ID. Concurrent hooks cannot enqueue the same session slice twice or send a manual item in the background. `capture disable` saves the opt-out before waiting for queue cleanup. Slice reservation checks the current consent revision under the queue lock. Delivery checks consent and authorization before sending, including after token refresh. A request already sent can still finish and record its result.
- API and OAuth requests enforce deadlines through refresh and response-body reads, reject redirects, and keep remote error bodies out of diagnostics. Stored OAuth takes precedence over the service-token environment fallback; replacing a login verifies the newly issued token explicitly.
- Once a refresh request is sent, the companion waits for the response and stores the rotated tokens even after the calling hook's deadline, so a refresh token the server already rotated is never discarded. When the token endpoint rejects the grant (`invalid_grant`, `invalid_client`, or `unauthorized_client`), the companion marks it for re-login: hooks stop sending requests, SessionStart tells the agent to orient through the host `brain_*` tools and to ask the user to run `brainmcp login` (no `--force` needed for a rejected grant), and `whoami` and `doctor` report it. From `0.1.51`, signing in again as the same account keeps digest capture and its queued captures (next item). Other orientation failures name their cause (`timeout`, `forbidden`, `http_<status>`, `network`, or for the token refresh `refresh_http_<status>`, `refresh_timeout`, `refresh_failed`) in the packet and in `orient_fetch_failed` diagnostics. A lapsed hourly access token with a refresh token is healthy.
- `0.1.51` (not in `0.1.50`): a re-login of the account that was signed in (after a rejected grant, with `--force`, or `--capture-digests` adding the scope) keeps its digest capture when the new grant holds `digests:write` and reaches the capture workspace: consent, consent revision, prompt opt-in and capture workspace stay as they were, and the account's undelivered captures move to the new sign-in, because delivery sends a queued capture only under the sign-in it was queued with. Storing the sign-in and moving the queue happen under the capture-queue lock, so no delivery claims a capture in between; if another process holds that lock for 10 seconds, nothing is stored and login asks you to run it again. A delivery already running under the replaced sign-in stops instead of cancelling captures it finds bound to another one. Cancelled and delivered captures stay as they are; one being sent changes sign-in too, and one that failed only because the sign-in had expired or been revoked is queued again. A plain `brainmcp login` asks for `digests:write` again when capture is on (or paused) for the selected account and the stored sign-in held that scope, or cannot say (no stored record, or one read without its other half); it says so before the browser opens, and `brainmcp capture disable` first signs in without it. If the browser then signs in another account, login says that account was also granted `digests:write` and that `brainmcp login --force` signs in without it. `login --capture-digests` renews capture consent that a newer policy paused, for this sign-in's default workspace and without the earlier prompt opt-in, and says so; while capture is on it leaves the capture workspace as it was and names the `capture enable --workspace` command that moves capture to the new default. A same-account re-login with an unreadable preferences file leaves capture as it was, still moves the queue, and points to `brainmcp doctor`. Any other sign-in resets the account's capture as before (capture off, queued automatic captures cancelled, and the sign-in fails if that cannot be done): one that switches accounts, and one whose grant lacks `digests:write` or the capture workspace. `login` then prints that capture is off, why, how many queued captures it cancelled, and the command that turns it back on (`brainmcp capture enable` when the grant holds `digests:write`, otherwise `brainmcp login --capture-digests --force`). After a re-login it says how many automatic captures the next lifecycle hook sends, how many manual ones wait for `brainmcp capture now`, and how many the capture consent on file does not cover. `login --json` reports the same in `capture` (`state` `on`, `paused`, `off` or `unreadable`; `workspaceId`, `kept`, `resetReason`, `queued`, `queuedManual`, `unsendable`, `cancelled`, `promptsDropped`, `unusedDefaultWorkspaceId`). Through `0.1.50` every successful login turned capture off and cancelled the queue without saying so, including a same-account re-login after a rejected grant, so the captures queued while the grant was dead were lost.
- `0.1.51` (not in `0.1.50`): `init` and `login` send Cursor users to **Customize** → **Sign In** (**Settings → Tools & MCP** on older versions) and say the Cursor CLI (`agent`) signs in on its own; the npm package names its public source repository, [`BrainMCP/brainmcp-cli`](https://github.com/BrainMCP/brainmcp-cli).
- Cloud environments (e.g. Cursor Cloud Agents, GitHub Codespaces without a local browser) do not share this machine's `~/.brainmcp` state; configure service tokens or dashboard connections for those environments.

## What gets written

- Canonical MCP endpoint: `https://mcp.brainmcp.ai/mcp` (server name `brain`)
- Managed instruction markers (`brainmcp:managed:start` / `end`) so later `init` / `remove` can update safely
- Task-first guidance: disclose connection/auth failures honestly, orient, start with a bounded search working set, escalate to exact or broader reads only when needed, and apply recent review feedback
- Empty-workspace guidance: offer to save one piece of knowledge the user supplies; offer a comprehensive repository bootstrap only for a repository or on request, and write it only after explicit authorization, as one detailed proposal (concept Cores, focused Neurons with honest conceptual parenting or legitimate flat placement, and described links); report whether the proposal was auto-applied or awaits Review
- Selective write-back guidance: propose only new durable project knowledge, never store secrets/raw transcripts/temporary output, correct exact duplicate creates instead of retrying, report proposal status, and abstain when nothing reusable changed
- Context Path guidance: save only on request and when advertised; cite nodes, Rules, Skills, direct instructions, and labeled assumptions; distinguish delivery evidence from reported influence; retry unchanged payloads with the same key and use a new key only for repaired payloads after definitive rejection
- Backups for changed files (except ones clean in Git), under `~/.brainmcp/backups/` (kept 30 days, at most 10 per file; never beside the file); existing modes and symlinked dotfiles are preserved, and stale previews are refused
- No embedded OAuth secrets — tokens come from the browser consent flow

## Local package verification

`corepack pnpm --filter @brainmcp/brainmcp test` first bundles `dist/runtime/brainmcp-hook-runtime.mjs`,
because `init` tests install that packaged hook runtime; nothing else in `dist/` is needed. When
running one test file directly, run `node scripts/bundle-hook-runtime.mjs` from `packages/cli` first.

From this repository, run `corepack pnpm --filter @brainmcp/brainmcp test:package`. It packs
through the `prepack` build, then checks the extracted package in disposable project and home
directories for all six hosts, including installed guidance, the bundled Skill renderer, hooks, repeat initialization, and removal.
It also checks that the tarball carries `LICENSE`. It does not install into your home or publish to npm. `npm pack` and source-directory publication
both rebuild the bundled guidance through `prepack`; do not use `--ignore-scripts` to prepare a release.

## Release history

Oldest first; the current candidate is last.

`0.1.19` (published 2026-10-02) adds companion dead-grant handling (see Credential
storage and safety boundaries). `0.1.20` (published 2026-10-02) also makes
`brainmcp login` exit after success. `0.1.21` (published 2026-10-02) gives SessionStart orientation a 2.5-second budget
instead of a fixed 800 ms per request inside 1 second, so a slow or cold API no longer drops it;
rerun `init` so VS Code/Copilot hooks get the longer host timeout. `0.1.22` (published 2026-10-02) refreshes an expired
access token before the request instead of after a 401, and reuses the token endpoint found at
login, so a session that starts with an expired token makes two requests instead of four.
`0.1.23` (published 2026-10-02) raises the SessionStart budget to 4 seconds (VS Code/Copilot host timeout 6 seconds) so
the first orientation after the API has been idle still loads; rerun `init` after upgrading.
Published versions cannot be reused.

`0.1.24` (published 2026-10-03): failures use the documented [exit codes](#exit-codes)
instead of always `1`, and `brainmcp whoami` exits `3` when signed out or when the sign-in must be renewed
(it exited `0` through `0.1.23`). `capture now` reports a refused sign-in (`3`) or permission (`4`)
instead of a network error. Only `whoami` changes between zero and non-zero; a script that ran it
while signed out and expected `0` must read the exit code or the JSON `status`.

`0.1.25` (published 2026-10-04) fixes `brainmcp login` for an authorization that covers two or more workspaces (the
default now comes from the account's `defaultWorkspaceId`; earlier versions refused the login),
trims digests to both the server's 14,000-character and 14,336-byte limits, checked before and after
the server's redaction (earlier versions could queue a digest the server rejected for good),
makes `capture now` exit `6` when another BrainMCP process holds the capture-queue lock, keeps the
SessionEnd hook inside its process deadline, and resolves absolute hook paths correctly on Windows.
Rerun `init` after upgrading so hooks use the new runtime.

`0.1.26` (published 2026-10-04, guidance `2026.09.30`): invalid JSON in local files
(credentials, queue, session, preferences, agent MCP configs) is reported as "not valid JSON
(position N)" without echoing any file content, so a corrupted credentials file can no longer print
part of a token; runtime log rotation keeps only whole lines, never writes padding, and skips a
rotation that races a concurrent write; `doctor` validates credentials with the same schema the CLI
stores and reports vault service credentials correctly. Rerun `init` after upgrading.

`0.1.27` (published 2026-10-04): guidance `2026.10.04` drops the branch, `targetRef`, and `activeRef`
instructions, because brain no longer has branches, and session orientation no longer prints an
active ref. It works with servers before and after the branch removal. Rerun `init` after upgrading
so installed instructions and hooks carry the new guidance.

`0.1.28` (published 2026-10-04, guidance `2026.10.04`): `--workspace` must be the workspace UUID on
every command (a slug or name exits `2`), and `doctor` fails an existing slug binding with a fix to
rerun `init --workspace <workspace-uuid>`. `--store-service-token` without `--service-token-stdin`
exits `2` instead of being ignored. Capture gives slow Git commands a per-trigger time budget inside
the hook deadline and leaves out `diffStats` when they time out instead of reporting a clean tree;
queue items with an unknown status or trigger are skipped instead of resent. Rerun `init` after
upgrading.

`0.1.29` (published 2026-10-05, guidance `2026.10.04`; needs the API deployed the same day):
- `capture now` reports what happened to the current session slice instead of always "nothing new":
  already delivered (`0`), queued for the next lifecycle hook as an automatic capture (`6`),
  refused earlier (`1`, `3`, or `4` by cause), cancelled (`4`), or no local delivery record (`1`).
  JSON adds `alreadyDelivered`, `digestId`, `status`, and `failureClass`.
- `capture now` also resends this sign-in's other undelivered manual captures (same workspace and
  consent revision) and reports them as `retriedEarlier` / `earlierOutcomes`. A full queue no longer
  blocks a slice that is already queued; when it is full, earlier manual items are sent first.
- The last successful delivery is kept in `capture-status.json` (owner-only), so `capture status`
  still shows it after local retention prunes delivered items. `purge-local` keeps that file.
- The latest ledger is chosen by modification time (up to 1,000 scanned). Digests keep the newest
  10 prompts and 50 paths of their own slice (since `0.1.50`, queuing one clears what it carried). A server `409 pending_digest_cap_reached` is retried later instead of
  failing the item for good.
- `remove` never edits, backs up, or deletes a hook file that has no BrainMCP entry, deletes a file
  only when what is left is what BrainMCP created, and treats a blank hook or MCP file as empty.
- `doctor` gives each network probe an 8-second deadline (body included) and rejects redirects.
- `--help`/`-h` and `--version`/`-v` work anywhere; a positional action such as `now` on a command
  other than `capture` exits `2`. `init` previews the hook runtime as one line (path, size, SHA-256).
- Hooks keep working when the session's working directory was deleted; read-only tool calls are
  classified by name (the `mcp__<server>__` prefix is stripped, and a tool with a write verb counts
  as a write); digest secrets are redacted with the same patterns the API uses.
- Session orientation says so when Brain Rules could not be loaded, instead of implying there are
  none.

Rerun `init` after upgrading so hooks use the new runtime.

`0.1.30` (published 2026-10-07; needs the API deployed with it, guidance `2026.10.04`):
- `capture now` checks every gate before it previews or queues: ledger, workspace, consent, project
  policy and binding, the ledger's workspace and consent revision, then sign-in (signed out, or a
  sign-in marked for re-login, exits `3`). `--dry-run` runs all of them and still makes no network
  request, so it fails with the same exit code as a real run would. Text-mode dry runs print the
  payload.
- A `.brainmcp.json` that binds the project to another workspace, or whose `workspaceId` is missing
  or invalid, makes `capture now` exit `4` before it queues or sends anything, as the hooks already
  did; the message names the file and the workspaces. Activity is never re-targeted to a new binding.
- `capture enable` exits `5` when the grant covers several workspaces and has no default.
- `doctor` reads Codex `config.toml` by table (`[table]` and `[[array]]` headers): `url` and
  `oauth_resource` must be set once, with matching quotes, in `[mcp_servers.brain]` itself, not in a
  comment or a sibling or following table, and the Codex client id in `[mcp_servers.brain.oauth]`.
  A commented-out header no longer counts as a Brain entry in the other scope.
- Digest scrubbing also redacts quoted values after a credential label (`"password":"…"`,
  `token: '…'`, `export SECRET_KEY="…"`, the same inside serialized JSON), suffixed labels
  (`secret_key`, `private_key`, `aws_secret_access_key`), and `Authorization: Basic` credentials, as
  `[secret]`. Quotes are kept, so JSON stays valid; a closing quote such as `print("token:", value)`
  is left alone.
- `brainmcp hook --help` and `--version` print help and the version.
- Native vault writes fail cleanly when the vault helper closes its input early.
- Session orientation says when the review policy could not be loaded instead of claiming that
  human review is required, and lists server actions marked for the user (at most three lines).

Rerun `init` after upgrading so hooks use the new runtime.

`0.1.31` (published 2026-10-07, guidance `2026.10.04`):
- Automatic captures are delivered. Through `0.1.30` hooks sent queued `pre_compact` and
  `session_end` digests inside their 1-second budget, which a token refresh plus the digest request
  rarely fit: every attempt was cut off and the item ended `failed` after 8 attempts. Hooks now only
  queue. When an automatic digest is due, a hook starts one detached
  `brainmcp-hook-runtime.mjs --flush-capture` process and returns. One such process runs per account
  at a time. It sends with a 15-second request deadline, waits out retry backoff for up to 60 seconds,
  and exits. SessionStart and SessionEnd start it too, so a digest queued at session end goes out
  without waiting for another session.
- A request cut off by the caller's own deadline no longer spends one of the 8 attempts. An item
  whose request was never sent stays `pending` instead of `delivery_unknown`. Retry backoff counts
  from the end of the attempt.

Items `0.1.30` already marked `failed` stay failed; `capture purge-local` removes them. Rerun
`init` after upgrading so hooks use the new runtime.

`0.1.32` (published 2026-10-07, guidance `2026.10.04`):
- The package ships the MIT `LICENSE` text.
- If the CLI cannot read its own package version, `--version`, `doctor`, and hook installation fail
  with an error instead of falling back to `0.1.13`.

`0.1.33` (published 2026-10-10; guidance `2026.10.08`):
- Guidance `2026.10.08`: keep Neurons current rather than appending dated amendments; changing
  release or deploy status goes in its own short Neuron.
- Codex hooks set `timeout`. Without one, Codex stops a SessionEnd hook after 1 second, before the
  session-end capture is committed (the runtime allows itself 2.5 seconds). SessionEnd now gets 3
  seconds, the most Codex allows, and UserPromptSubmit, PostToolUse, and PreCompact get 2 seconds.
  SessionStart keeps Codex's 10-minute default so a token refresh it started can still be saved.

Rerun `init` after upgrading so Codex `hooks.json` gets the new timeouts; hooks written by earlier
versions keep Codex's defaults.

`0.1.34` (published 2026-10-12; guidance `2026.10.08`):
- A token refresh no longer starves session orientation. Access tokens last about an hour, so the
  first session after a break refreshes first. The refresh used to share the 4-second SessionStart
  budget with the orientation requests: measured from Tbilisi, a 2-second refresh left `/orient`
  1.5 seconds, and the hook reported `companion orientation failed (timeout)`. Now an expiring token
  is refreshed before any request, and the requests then get a full budget of their own. A
  SessionStart that refreshed can take up to 8 seconds instead of 4; one that needs no refresh keeps
  the 4-second budget.
- VS Code/Copilot SessionStart gets a 19-second host timeout (6 before), above the 8.5-second process
  deadline plus the 10-second limit on a token refresh that is still being saved. The hook exits as
  soon as it answers; it runs that long only while a slow refresh is still in flight.
- Token-endpoint failures are named apart from API failures: `refresh_http_<status>`,
  `refresh_timeout`, or `refresh_failed`, instead of `network` or `timeout`. A rejected grant is still
  `reauth_required`. Each refresh at session start logs `orient_access_refreshed` with how long it
  took and the request budget left after it.
- CLI tests no longer write into the real `~/.brainmcp`: every test process runs with its own
  temporary `HOME` and `BRAINMCP_HOME`.

Rerun `init` after upgrading so VS Code hooks get the longer SessionStart timeout.

`0.1.35` (published 2026-10-13; guidance `2026.10.08`):
- A slow token refresh no longer fails session orientation by itself. `0.1.34` gave the requests a
  new budget only after the refresh finished, so a refresh that took 3.9 seconds used up the normal
  budget and the hook reported `refresh_timeout`. Now, when the token must be refreshed, the refresh
  and the orientation requests share the 8-second budget from the start. A session with a valid
  token keeps the 4-second budget.
- Token refreshes go straight to `https://api.brainmcp.ai/api/auth/oauth2/token`. The advertised
  endpoint on `dash.brainmcp.ai` only forwards the request there, so refreshes no longer wait for
  the dashboard Worker or fail when it is down (as during the 2026-10-11 dashboard outage). Stored
  credentials keep the advertised endpoint, and login still uses OAuth discovery.
- A failed orientation logs `elapsedMs` in `orient_fetch_failed`.

Rerun `init` after upgrading so your hooks use the new runtime.

`0.1.36` (published 2026-10-14; guidance `2026.10.13`):
- Guidance `2026.10.13` from `@brainmcp/agent-config`; rerun `init` to refresh the managed blocks.
- Plugin-aware `init` and `doctor`. When the brainmcp plugin is enabled in Claude Code or Codex,
  `init` for that host writes the managed guidance and removes the MCP entry and hooks it wrote
  before; `--ignore-plugin` keeps them. Hooks `init` wrote stand aside for each event whose plugin
  hook runs. Codex runs a plugin hook only after you trust it, so `init` keeps its own Codex hooks
  until every plugin hook is trusted, and `doctor` names the events nothing runs for.
- `init --write-back-nudge` beside an enabled Claude Code plugin keeps the nudge, which no plugin
  ships: the Stop hook plus the UserPromptSubmit and PostToolUse hooks that count activity for it.
  Those two store no content and stand aside while capture is on, when the plugin's hooks record
  the session.
- Hook commands name a stable runtime path, `~/.brainmcp/runtime/brainmcp-hook-runtime.mjs`, which
  runs the versioned runtime `init` installed last. Later upgrades leave host hook files unchanged,
  so Codex keeps trusting them (it skips a hook whose command changed, as "Modified"). The first
  `init` with this release rewrites every managed hook command once, so Codex asks you to trust
  BrainMCP's hooks one more time.
- `doctor` reads Codex hook trust for the hooks `init` wrote, not only for the plugin's, and fails
  when Codex would skip them (untrusted or disabled). It checks that a trust record exists, not that
  it matches the current command: `/hooks` in Codex shows a stale one as Modified.
- Claude Code gives all SessionEnd hooks one 1.5-second budget, so its SessionEnd dispatch now gets
  700 ms; Codex keeps 2 seconds. A runtime started without a host argument uses the Claude Code
  budget for dispatch as well as for the process deadline.
- A project that turns capture off (`.brainmcp.json`) also stops prompt text from entering the
  write-back nudge's session ledger, so turning capture back on later in the same session cannot
  send prompts typed while it was off.
- A capture retry that the server answers with `409 digest_id_conflict`, after an earlier attempt
  that may have reached it, counts as delivered instead of failed: the server already holds that
  digest.

Rerun `init` after upgrading, then trust BrainMCP's hooks in Codex once (startup review or `/hooks`).

`0.1.37` (published 2026-10-15; guidance `2026.10.13`):
- The brainmcp plugin's SessionStart hook (Claude Code and Codex) adds Brain's always-on guidance
  in compact form ahead of the orientation packet or the sign-in prompt, signed in or not, so a
  plugin-only install no longer needs `init` to write the guidance block. A plugin cannot write
  CLAUDE.md or AGENTS.md, and Claude Code shows only the first 2,048 characters of an MCP server's
  instructions (4,096 from v2.1.296), too few for the full guidance. The compact block (`buildCompactInstructionBlock` in
  `@brainmcp/agent-config`) and the managed block now render from one obligation list
  (`PROJECT_INSTRUCTION_OBLIGATIONS`), so each obligation has a full and a shorter wording under the
  same guidance version; the compact block stays within 6,290 bytes (6,500 before 2026-10-27). It replaces the lifecycle
  reminder plugins sent before. The managed block `init` writes is unchanged.
- The hook leaves the guidance out, and sends exactly what `init`'s own hook sends, when the host
  already loads `init`'s managed block for the same guidance version: Claude Code's user `CLAUDE.md` (in
  `CLAUDE_CONFIG_DIR` when set) or the `CLAUDE.md` at every project root; Codex's `AGENTS.md` in
  `CODEX_HOME` (or a non-empty `AGENTS.override.md`, which Codex reads instead). A Codex project
  `AGENTS.md` does not count, because Codex skips it in an untrusted project. A block from an
  older guidance version still gets the current guidance.
- Both hosts show only a preview of hook context past 10,000 characters (Claude Code) or 2,500
  estimated tokens, UTF-8 bytes / 4 (Codex), so the plugin's SessionStart text stays within 9,000
  UTF-8 bytes; only the orientation packet is clipped if it ever would not fit. Hook commands and
  `hooks.json` are unchanged.
- Hooks that `init` wrote (without the plugin) and their output are unchanged.

`0.1.38` (published 2026-10-15; guidance `2026.10.15`):
- Captured digests carry what the session did. Claude Code and Codex hooks send no assistant text
  at a capture boundary (`last_assistant_message` exists only on Stop, which never captures), so
  through `0.1.37` their digests held only edited paths and Git counts. At PreCompact and SessionEnd
  the hook now reads the tail (at most 1 MiB) of the host's own session transcript, named by the
  hook's `transcript_path`, and keeps only the closing assistant message of each of the latest 3
  turns (1,500 characters each, 3,800 in all). It never keeps prompts, tool calls or results,
  reasoning, or anything else in the file, and the summary is scrubbed like any other. Only an
  absolute path to a regular `.jsonl` file is read, never through a symlink. Both transcript
  formats are internal to their hosts, so an unrecognized line is skipped and a failed read is
  logged by class only (`capture_transcript_summary_unavailable`).
- A capture with neither a summary nor opted-in prompts sends no digest
  (`capture_skipped_no_summary`); the slice stays uncaptured, so a later boundary with a summary
  still sends it. VS Code hooks carry no transcript path, so VS Code captures send only when
  prompts are opted in.
- A digest the workspace refuses because it holds its maximum of unprocessed digests
  (`409 pending_digest_cap_reached`, 100 today) waits 30 minutes and spends no attempt, and the
  rest of that workspace's queue waits with it in the same run; through `0.1.37` each such item
  used its 8 attempts in about two minutes and ended `failed`. Queue items record the API error
  code (`lastErrorCode`), and `doctor` names each cause of undelivered items with its fix (for
  example `2 × workspace pending-digest cap reached`), including items older runtimes failed.
  Waiting on the cap fails the `capture queue` check, since only processing digests clears it.
- A project's capture opt-out now also stops what it had already queued: each queue item records
  its project roots locally, and every send (background, retry, or `capture now`) re-reads that
  project's `.brainmcp.json` first. An automatic item an older runtime queued has no recorded
  project and is cancelled, not sent.
- `brainmcp bind --workspace <uuid>` writes the project's `.brainmcp.json` binding (the nearest
  existing file, else one at the Git root), keeping its other keys, after a diff preview and
  confirmation; `bind` alone shows the binding and where capture sends this project's sessions;
  `unbind` removes the binding (and deletes the file when nothing else is left in it; a file with
  only other keys counts as unbound). `doctor` (project scope) adds a `project binding` line, which fails only
  for an invalid binding.
- Guidance `2026.10.19`: adds conditional agent file transfer guidance (tools remain off until acceptance).
- Guidance `2026.10.15`: a task or repository that matches no workspace gets a proposed new
  workspace (name, handle, one-line description, review policy), created with the new MCP tool
  `brain_workspace_create` only after the user agrees, then bound with `brainmcp bind` and offered a
  bootstrap. The tool needs the API and MCP release that adds it and the `workspaces:create` grant;
  without them agents ask the user to create the workspace in the dashboard.

`0.1.39` (published 2026-10-18; guidance `2026.10.15`, unchanged):
- A project's prompt opt-out now also stops what it had already queued. A queued digest carries
  prompts only if they were allowed when it was captured; when the project has since set
  `"includePrompts": false` (or `consent.includePrompts`), every send and retry of a digest that
  carries prompts re-reads it and does not send: a pending automatic item is cancelled, a manual
  one stays unsent. Through `0.1.38` the recheck covered only the capture opt-out and the binding,
  so the prompts were still sent. A digest without prompts is unaffected.
- A `.brainmcp.json` without a `workspaceId` key, such as the file `unbind` leaves when it keeps a
  capture or prompt opt-out, binds nothing: orientation uses the connection's default workspace,
  `bind` and `doctor` report the project as unbound, and capture is allowed while the file's
  opt-outs still apply. Through `0.1.38` such a file counted as an invalid binding, which stopped
  orientation and capture. A `workspaceId` that is not a workspace UUID is still invalid.
- A capture whose project roots cannot all be recorded on its queue item (more than 32 workspace
  folders) is not captured (`capture_project_roots_unrecordable`). Through `0.1.38` only the first
  32 were kept, so a later opt-out or binding in another one could not stop the send.
- Claude Code user scope honors `CLAUDE_CONFIG_DIR` in `init`, `doctor` and `remove`: with it set,
  `.claude.json`, `CLAUDE.md` and `settings.json` are read and written in that directory, as
  Claude Code and the plugin checks already did. Through `0.1.38` they always used `~`.
- Project-scope `init` yields only to a project- or local-scope plugin install. A personal
  user-scope plugin no longer makes it remove a project's committed `.mcp.json` entry,
  `.claude/settings.json` hooks or `.codex/config.toml` table; those hooks still stand aside while
  the plugin's run, and `doctor` notes the plugin instead of asking for their removal. With a
  user-scope plugin and no project setup at all, project-scope `doctor` passes as plugin-only
  (also beside a `CLAUDE.md`/`AGENTS.md` without a managed block); a partial project setup still
  fails and names the `init` that completes it or the project-scope `remove` that leaves the plugin
  alone. The one-scope refusal names `npx --yes @brainmcp/brainmcp@latest remove …`, since npx users
  have no `brainmcp` command.
- Config edits keep JSONC comments intact: an entry added after a trailing `// comment` no longer
  puts its comma inside the comment, removing an entry keeps the previous entry's comment, and every
  planned JSON/JSONC file is parsed again before anything is written. Removing the managed Codex
  block from a CRLF `config.toml` leaves no bare carriage return, and repairing an unmarked
  `[mcp_servers.brain]` table keeps the next table's leading comments.
- `login` on Windows opens the whole authorize URL (`rundll32 url.dll,FileProtocolHandler`;
  `cmd /c start` cut it at the first `&`), and no longer waits for the opener process to exit.
- Hooks read Git without taking `index.lock` (`git --no-optional-locks`, and `diff-index` for the
  diff counts), so a git command the user runs at the same moment no longer fails on it. A process
  that finds a stale session lock no longer removes the lock another process has just taken in its
  place.
`0.1.40` (published 2026-10-19; guidance `2026.10.15`, unchanged; release evidence in `docs/tasks.md`):
- Digest capture states what it uploads. The `login --capture-digests` and `capture enable`
  disclosure now says the closing assistant message of each of the latest 3 turns is uploaded (up
  to 1,500 characters each, at most 4,000 per digest), that it can repeat code or output, and that
  secrets are scrubbed. The capture policy version is `2026-10-18.capture-v2`; consent recorded under
  an older version pauses capture (hooks, flush and `capture now`) until `brainmcp capture enable`
  records the new one, and `doctor`, `capture status` and `whoami` say so.
- `login --capture-digests` on a sign-in without `digests:write` re-authorizes for it without
  `--force`.
- Automatic captures survive outages: after 8 quick attempts on network errors, 429 or 5xx, an
  automatic item keeps retrying at 5, 15 and then 30 minutes until 7 days after it was queued,
  instead of failing after about two minutes. `doctor` no longer counts `delivery_unknown` as failed
  and no longer suggests `capture purge-local` for exhausted retries.
- `login` checks the RFC 9207 `iss` parameter on the OAuth callback when present: it must equal
  the issuer from discovery.
- Concurrent hooks taking over a stale session lock can no longer both hold it: takeover, release
  and retention pruning are serialized by a short-lived `<name>.lock.takeover` guard, and the new
  lock replaces the stale one by an atomic rename.
- Orientation and `bind` stop at the nearest Git root (or `$HOME` outside Git), so an unbound
  repository no longer inherits a parent directory's `.brainmcp.json`.
- The OS vault item keeps the whole credential record unless it is too large for one macOS
  `security -i` line (4,000 bytes); only then is it split (`brainmcp.vault-split.v1`): tokens in the
  vault, the rest in the owner-only `credentials.backend.json` marker (`0600`). A line that is still
  too large is refused before spawning, leaving the stored sign-in unchanged. `0.1.38` hook runtimes read a split item
  as signed out instead of as a grant without identity. A split save writes the marker half first
  (keeping the previous save's half beside it) and both halves carry one pair id, so a hook reading
  during a token refresh never sees a split item without its half; a reader that finds halves of two
  different saves reads both again once before giving up. Once split, a record stays split until
  the whole item would be at least 10% under the line, so a refresh lease (about 115 bytes) does not
  flip it each refresh. A split item whose marker is missing, unreadable or from another save needs
  sign-in (`reauthRequired: credentials_incomplete`); that record keeps only the refresh token, so
  `logout` still revokes the grant. While a sign-in needs re-login, or no credential record could be
  read, a capture flush sends and cancels nothing; earlier builds cancelled every due item when the read
  found no record or an incomplete one, as belonging to "another authorization". An unreadable marker (mode or
  owner) is reported by `doctor` with repair guidance; beside a whole vault item it is a warning on
  an otherwise healthy grant (the sign-in still works). `logout` removes the marker first, so a
  failed vault delete leaves nothing readable; that failure is reported, and the next `logout`
  retries the delete instead of saying "Not currently logged in". `login` warns when the hook
  runtime `init` installed is older than this CLI; run `brainmcp init` to update it.
- `bind --root <dir>` binds exactly `<dir>/.brainmcp.json`, never a Git root above it. A linked
  worktree nested inside its own checkout (for example `<repo>/.claude/worktrees/x`) inherits the
  checkout's binding, in the hooks and in `bind`; a submodule or a worktree outside its checkout
  still ends the walk at its own `.git` file. The walk starts from the real path, as Git resolves
  it, so a worktree reached through a symlink in another directory inherits its checkout's binding
  rather than that directory's, and a pointer whose path differs only in case still matches on a
  case-insensitive volume.
- `brainmcp capture now` requeues automatic captures that ran out of retries from any project,
  whatever that project's ledger or binding (also without a session ledger, or with a binding to
  another workspace), including ones queued before a capture re-consent (re-stamped to the current
  consent revision). Only the current sign-in's items for the capture workspace are requeued:
  `--workspace` selects the manual capture's target, never which automatic items go back (the
  delivery cancels an automatic item for another workspace). One that carries prompts stays failed
  unless the current consent includes prompts. `capture disable` cancels failed automatic items too
  and records the consent revision it wrote (`consent.lastDisabledRevision` in preferences), and
  nothing queued at or before a disable is ever requeued. A `0.1.38` disable cancelled only pending
  items and recorded nothing: the next `capture enable` records it, and without a record an item is
  requeued only when its consent revision is the current one or the one before it (one step can
  only be a re-consent, since capture is on now), so an item a `0.1.38` disable withdrew is never
  resent.
- Re-consent hints in `doctor`, `capture status` and `capture now` say
  `brainmcp capture enable --include-prompts` when the earlier consent included prompts
  (`capture enable` alone turns prompts off).
- `login --capture-digests` on a stored service token says a service token cannot capture digests
  (pass `--force` to replace it with an interactive sign-in), instead of reporting capture as on.
- Backups no longer land beside the files `init` and `remove` change. A file Git tracks with no
  uncommitted change gets no copy, since `git restore` recovers it; the output names it as clean in
  Git with that hint. Clean means: `git ls-files -v -s` shows one stage-0 `H` entry (a
  skip-worktree `S` or assume-unchanged lowercase entry hides local edits from `git status`, so such
  a file is backed up), `git status --porcelain` is empty, and both the index blob and
  `git hash-object --path` of the file equal the `HEAD` blob. These calls take no `index.lock`, run
  with `-c core.fsmonitor=false` (and `-c core.hooksPath=/dev/null` except on Windows), and a
  symlink is judged by its target. Every other changed or removed file, including a tracked one
  with working-tree or staged changes, is copied first to
  `~/.brainmcp/backups/<sha256 of its absolute path>/<ms>-<random>-<name>.bak` (or under
  `$BRAINMCP_HOME`), beside a `manifest.json` naming the original path, with `0700` directories and
  `0600` files; if Git is missing or the check fails, the file is backed up. The backups directory
  is created and checked before any file changes, so an unwritable or symlinked brain home fails the
  run with nothing changed. Copies older than 30 days and all but the 10 newest per file are pruned
  whenever a backup is written and at each SessionStart retention pass (in the brain home, also for
  a signed-in account); a prune that races a new backup keeps that backup's manifest. The output lists each file with its copy. Through `0.1.38` every
  changed file got a `<file>.brainmcp.bak-<ms>-<hash>` beside it, inside Git repositories too, never
  pruned; those are left alone, and `doctor` lists any beside the configuration it checks so you can
  delete them.

`0.1.42` (published 2026-10-29; guidance `2026.10.28`; release evidence in `docs/tasks.md`):

- SessionStart orientation carries workspace details only: the repeated grounding paragraph and the
  write-back reminder (which filled most of a write-capable packet and was cut mid-sentence) are
  gone. Up to five Rules of up to 400 characters fit (was three of 280), within a 2,700-character
  packet (was 2,400). The compact always-on block is trimmed to about 6,200 bytes (cap 6,290) and
  gains two lines: name the saved items an answer used, and say what a specific save will store
  and as which kind of item, then give the proposal ID or Review link.

- Guidance `2026.10.28` (the `2026.10.21` text plus the sentences added after it, under a new
  version so earlier local `2026.10.21` installs refresh): an empty workspace gets an offer to save one item the person supplies
  instead of a repository bootstrap; applied Rules and Skills count as knowledge; a request to save
  specific knowledge authorizes only that item. The new-workspace obligation offers an initial
  save, and server instructions add shared parent context and drop the retired clipboard.
- `init` next steps start with a small first save; the full bootstrap prompt stays as an optional
  step that extends existing knowledge instead of stopping when something is already saved.
- `brainmcp --help` leads with the Claude Code and Codex plugin install. After `init` beside an
  enabled Claude Code plugin, the sign-in step names `plugin:brainmcp:brain` instead of `brain`.
- Capture hooks no longer count a tool whose name starts with `pending` as read-only;
  `brain_digest_pending` stays read-only by its exact name.
- The `using-brainmcp` skill's steps no longer repeat the empty-workspace, bootstrap and action-flag
  rules that its closing instruction block carries. The plugin `setup` skill covers
  `workspace_consent_missing`, parent read approval and, for Codex, untrusted hooks.
- 2026-10-28 review sweep:
  - A token refresh that outlasts its 15-second lease (discovery plus the exchange) keeps the
    rotated tokens while the stored refresh token is still the one it spent. Earlier versions
    dropped them once another process took the lease over, and the next request needed
    `brainmcp login`.
  - A declined `bind`, `unbind` or `capture purge-local` confirmation exits `1`, as the
    [exit codes](#exit-codes) list for a declined preview; earlier versions exited `0`.
  - A re-login of the same account revokes the grant it replaced, once the new sign-in is stored
    (best effort; a failure prints a note). A grant marked for re-login, one with a refresh in
    flight, and another account's grant are never revoked: Better Auth treats revoking an
    already revoked refresh token as reuse and deletes every CLI token the user holds.
  - Workspace ids from `--workspace`, `.brainmcp.json` and the server are compared in lower case,
    so an upper-case UUID in a binding or a flag is the same workspace rather than one outside the
    grant. `bind` writes the lower-case form.
- The items below were written as `0.1.41` candidate notes. npm reports a published `0.1.41`
  (checked 2026-10-21) whose contents were not inspected, so some of them may already be released.

- Guidance `2026.10.20` adds one rule to `2026.10.19`: send a fresh `idempotencyKey` for each new
  proposal, Remember, Amend or tag submission, and retry an unknown outcome unchanged with that
  same key. On `pending_review_full`, stop writing, do not retry or split the proposal, and tell the
  user to approve, reject or clear old proposals in Review. Publishing remains gated on the
  compatible API/MCP release.
- Adds conditional file-tool guidance to generated instructions and plugin skills: reserve upload,
  send bytes with curl, then propose attachment; read metadata and paged text through brain_file_read.
- Documents private short-lived transfer URLs, the 256 KiB inline cap and stable attachment keys.
- Classifies brain_file_read as read-only for capture hooks. The companion OAuth allowlist is
  unchanged, and no CLI upload command is added. Server file tools stay disabled pending rollout.

`0.1.43` (published 2026-10-31; guidance `2026.10.28`, unchanged; 2026-10-29 and 2026-10-30 review fixes):

- A capture summary is capped at 4,000 characters, not 4,000 UTF-8 bytes, so a non-ASCII summary
  keeps its newest turn.
- Once a host session has worked under a project that opts out of capture or, with capture on, is
  bound to another workspace, its later captures send no host-transcript summary, since the
  transcript also holds that project's turns. With prompts included (`--include-prompts`) the
  current project's capture is still sent without it; otherwise that host session's later captures
  are skipped, as any capture with neither a summary nor prompts is.
- Capture's Git reads run no repository fsmonitor or hooks and ignore an inherited `GIT_DIR` and
  related variables.
- Another account's `.brainmcp.json` in a world-writable directory (such as `/tmp`) is ignored by
  orientation, binding and capture.
- A request waits for another process's token refresh (up to its 15-second lease) instead of
  sending an expired token, so a concurrent refresh no longer fails queued captures as "sign in
  again".
- The capture bookkeeping log entry no longer includes file paths.
- A sign-in that fails after the token exchange (the listing, an identity check, the workspace
  grant or the commit) revokes the grant it just issued, best effort, and reports the original
  failure, so no live grant is left with nothing holding it.
- Rewriting a configuration file never creates its temporary copy with wider permissions than the
  original, so a `0600` file holding tokens is not briefly world-readable.
- A linked worktree nested in its main checkout (`<repo>/.claude/worktrees/x`) looks for plugin
  guidance up to the main checkout's root, as the binding walk does, so it does not receive the
  guidance a second time.
- The capture opt-out walk resolves symlinks, so a symlinked root cannot pick up the workspace
  binding while skipping the opt-out beside it.
- Project-scope `init` no longer writes your home path into hook files teams commit
  (`.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json`,
  `.github/hooks/brainmcp.json`). The command finds the runtime when it runs (`BRAINMCP_HOME`,
  `BRAIN_HOME`, then `~/.brainmcp`) and answers `{}` on a machine where `init` has not run, so a
  teammate gets no hook errors and their own `init` changes nothing in the project. Rerun `init`
  once and commit the result; it replaces any path already there, and Codex asks you to trust the
  rewritten project hooks once more. User-scope hook files keep the absolute path, so Codex's trust
  in them stays valid.
- Capture's edited paths come only from tools that edit a file. Read and search tools, and every
  MCP tool, no longer add paths to a digest. Codex digests now carry none, because `apply_patch`
  names its files only in the patch text.

`0.1.52` (release candidate, guidance `2026.12.11`)

- The CLI and plugin hooks require Node.js 26 or newer. The bundled hook runtime targets Node.js 26.
  Update Node.js on the host PATH before upgrading. The MCP server and skills work without Node.js.
- The matching Claude Code, Codex and Cursor plugins carry the same guidance as 0.1.51.

`0.1.51` (published 2026-12-15, npm `latest` checked 2026-12-28, guidance `2026.12.11`)

- Guidance `2026.12.11` (building on `2026.12.10`) moves digest-processing protocol details into static tool/skill documentation (removing server-served `instructions.canonical`), points `using-brainmcp/SKILL.md` strictly to its bundled `references/session-workflow.md`, uses objective user-scoped workspace-rule phrasing, and adds `bundleNextCall` preview-recovery instructions for v2 Rule bundles.

- The matching Claude Code, Codex, and Cursor plugin artifacts use version `0.1.51`. The Grok Build plugin, the
  OpenAI directory package and the hooked Cursor plugin stay out of the published plugin tree.
- A re-login of the same account keeps digest capture and moves its queued captures to the new sign-in instead of turning
  capture off and cancelling them; a plain `brainmcp login` after a rejected grant asks for `digests:write` again while
  capture is on. Switching accounts still resets capture. When a login does turn capture off, it says why, how many
  queued captures it cancelled, and how to turn capture back on. See Credential storage and safety boundaries.
- `init` and `doctor` recognize a local brainmcp Cursor plugin (`~/.cursor/plugins/local`). Beside it, user-scope
  `init --client cursor` keeps its MCP entry, drops its rule unless the rule binds a workspace, and keeps its hooks
  until the plugin ships hooks for every event; its rule stays while the plugin's rule is older than this guidance.
  A Cursor Marketplace install is not detected, so a Cursor plugin's hook stands aside wherever `init`'s hook for
  that event is installed and runs, and so does a local plugin's beside an `init` runtime from `0.1.50` or earlier. A Cursor plugin's
  `sessionStart` hook adds the compact guidance in the Cursor CLI, which loads no plugin or user rule, and leaves it
  out in the IDE while the plugin's rule or `init`'s user rule there is current. Its hooks find the project from `workspace_roots` or
  `CURSOR_PROJECT_DIR`, not from the plugin folder Cursor starts them in. The published Cursor plugin still ships no
  hooks; the hooked one (same six events as `init`, Cursor 3.32.10 or newer) is held until it passes in a real Cursor
  and the CLI source is public. See Companion OAuth and Lifecycle Hooks.
- A Cursor hook `init` wrote logs `managed_hook_yielded_to_plugin` to `runtime.log` when it stands aside for a local
  plugin's hook, the counterpart of `plugin_hook_yielded_to_init`. Claude Code and Codex hooks still write nothing
  when they stand aside.

`0.1.50` (published 2026-11-30, guidance `2026.11.19`, unchanged)

- The matching Claude Code, Codex, and Cursor plugin artifacts use version `0.1.50`. The Grok Build plugin and the
  OpenAI directory package stay out of the published plugin tree.
- Grok Build support (`init --client grok-build`, capture-only hooks, `doctor`, `print`, `remove`) ships held: `init`
  neither detects nor configures it unless `BRAINMCP_GROK_BUILD_PREVIEW=1` is set. `doctor`, `print` and `remove` work
  without the flag. See [Clients](#clients).
- A hook another host runs on behalf of the one it was written for does nothing and logs `hook_skipped_foreign_host`,
  so Cursor or Grok Build running Claude Code's hooks no longer orients or captures twice under the wrong host.
- Capture records the folders each prompt, summary and edited path came from, and checks each folder's opt-out at
  capture and before sending. Each queued digest now holds only its own part of the session instead of repeating the
  earlier prompts. Rerun `init` (or update the plugin) and record fresh activity: `capture now` refuses a ledger an
  older runtime wrote until then.
- `doctor` at the default project scope reports a setup at the other scope instead of failing, and Codex `doctor`
  accepts a team's own `AGENTS.md` beside the hookless plugin.
- `init --no-hooks` reports the hooks it actually left in place.

`0.1.49` (published 2026-11-26, guidance `2026.11.19`)

- The matching Claude Code, Codex, and Cursor plugin artifacts use version `0.1.49` and quote their setup Skill YAML frontmatter.
- On Windows, the credential vault loads the WinRT `PasswordVault` type that Windows PowerShell 5.1 needs before it can
  create one, so `login`, sign-in reads and `logout` use Windows Credential Manager instead of failing. Where
  PowerShell cannot load it (no Credential Locker, or Constrained Language Mode), `login` says so and points to
  `--allow-file-credentials`. A failed store names its HRESULT. Not yet run on a Windows machine.
- `init` and `remove` read Codex's `config.toml` with quoted table names that hold `]` (`[projects."/work[2]"]`), and
  skip header-like lines inside multi-line strings and arrays, so replacing an unmarked `[mcp_servers.brain]` table no
  longer takes the next table with it. Blank lines inside a multi-line string stay as written, and a file that starts
  with a byte order mark is read correctly. They refuse to write a config that would not parse, that would change any
  table other than Brain's, or that defines brain a second time beside a dotted key or inline table.
- On Windows, a user-scope hook path may not contain `$` or a backtick, which PowerShell and Git Bash expand inside double
  quotes; `init` refuses such a `BRAINMCP_HOME`, as it already did for `%`, `!` and `"`.
- `run-due` removes its workspace lock only while the lock is still its own, extends the lock through the stop grace and
  post-run due check, and reports host cancellation even if the agent exits `0`.
- `login` retries the post-exchange workspace lookup once on timeout or transient HTTP failure, and its loopback callback
  rejects non-`GET` requests with 405 and bad `Host` / request targets with 400.
- Cross-command flag validation rejects unsupported flags (`--dry-run`, `--ignore-plugin`, `--root`, etc.) before touching
  project files; hot hooks skip OS vault probes when no credentialed work is due; `doctor` fails closed on dangling
  symlinks and prints file-store repair guidance; `applyChanges` creates `~/.brainmcp` directories at mode `0700`;
  plugin `SessionStart` emits compact guidance even if hook stdin stalls; `installer` prunes unreferenced runtime copies.

`0.1.48` (published 2026-11-19, guidance `2026.11.19`)

The matching plugins (`brainmcp--v0.1.48`) are published.

- The installed instruction block points to the proposal-review workflow. The generated skill and session workflow
  show how to read exact fingerprints, prepare a batch, share its signed-in Review link, read outcomes and feedback,
  submit linked replacements, and withdraw eligible proposals. Agents use tools and inputs advertised by the server.
- The matching Claude Code, Codex, and Cursor plugin artifacts use version `0.1.48`.
- CLI hooks treat a batch status check as a read. Replaying a withdrawn or superseded proposal keeps the end-of-session reminder available.

`0.1.47` (published 2026-11-15, guidance `2026.11.10`)

The matching plugins were published on 2026-11-16.

- The plugins' SessionStart hook still sends the always-on guidance when companion orientation fails or
  runs out of time (a slow API, token endpoint or OS keychain), with a note that orientation did not
  finish. It used to send nothing, so that session had no guidance. Hooks that `init` wrote still send
  nothing then, since their guidance is in CLAUDE.md or AGENTS.md.
- `run-due`'s example command, usage and error allow both `mcp__brain__*` and
  `mcp__plugin_brainmcp_brain__*`. Where the Claude Code plugin is enabled, the tools carry the second
  prefix, so a headless run allowed only the first could use no brain tool. On such a machine, sign in
  to `plugin:brainmcp:brain` from `/mcp`.
- `doctor` says the plugin's SessionStart hook adds the always-on guidance ("once you trust it" while
  Codex skips that hook), not the `using-brainmcp` skill.
- The Codex setup skill names which `brainmcp` in the cache path is the marketplace.

`0.1.46` was published on 2026-11-13 with guidance `2026.11.10`. Rerun `init` after upgrading from an earlier version.

- The always-on guidance is rewritten (see "Guidance included in the current release"): grouped by
  moment, the user's request first (due work is always mentioned and runs only after you approve), and a
  stated bar for what is worth saving. `init`'s block is about
  6.3 KB, as before, and the plugins' SessionStart block stays within its 6,290-byte cap.
- The plugins' `using-brainmcp` skill loads about 7 KB instead of 27 KB; the full rules are in
  `references/session-workflow.md` in the skill folder, the text `brain://workflow/session` serves.

`0.1.45` (published 2026-11-09; guidance `2026.11.02`, unchanged; no rerun of `init` is needed):

- `run-due` stops processes the agent left behind five minutes after the agent exits (a helper daemon would
  otherwise hold the run and its lock open until the timeout), and reports the agent's own exit instead of a
  timeout. The `--timeout-minutes` deadline still stops everything sooner if it comes first.

`0.1.44` (published 2026-11-03; guidance `2026.11.02`; 2026-10-31 and 2026-11-01 review fixes, the 2026-11-02 smaller agent payload, and 2026-11-01 unattended runs):

- `init` writes the compact guidance block (every obligation, shorter wording) instead of the full one, and
  the dashboard rules block matches. Blocks written at `2026.10.28` are refreshed by a rerun of `init`.
- `doctor` warns, without removing anything, when the guidance block is installed at both user and
  project scope, since the agent would load it twice.

- `init` refuses to write a second `[mcp_servers.brain]` table, which would make the whole Codex
  config invalid TOML, and treats every spelling of that key as the same table.
- Logout no longer reports success when a keychain delete failed. On macOS, Linux and Windows only a
  missing item counts as deleted, so a locked keychain or a timeout is reported. A home that never
  wrote to the vault keeps a best-effort delete, so a file sign-in beside a broken keyring still logs out.
- Repeating `capture enable` with the consent already on file changes nothing, so it no longer
  cancels automatic items already queued.
- Local capture retention runs at every SessionStart, capture on or off, so what was stored before
  `capture disable` or under an opted-out project still ages out.
- The digest scrubber also removes credentials in URLs, Slack and Discord webhooks, and more provider
  token formats. This changes stored digest text only from this release on.

- New `run-due` command: your cron or CI runs it, and it launches your own agent only when tasks are
  due or digests are waiting. See [Run due work on a schedule](#run-due-work-on-a-schedule). It reads
  the existing `/orient` route, so it works before the matching API deploy; only the note about
  digests close to deletion needs that deploy.
- Hooks no longer capture a session `run-due` launched.

## Requirements

- Node.js 26+
- A [brain](https://dash.brainmcp.ai) account and workspace for OAuth
- A client version that supports remote HTTP MCP and browser OAuth

## License

MIT. The full license text is in the `LICENSE` file shipped with the package.


### Native project Rules

Bind the Git project to a workspace before running `brainmcp rules sync --client claude-code` or
`brainmcp rules sync --client codex`. Use `--dry-run` to check the target, `rules status` to inspect
existing syncs, and `rules clean` to remove generated files. Sync defaults to untracked, Git-excluded
project paths. Use `--commit-friendly` only if you want the generated file left visible to Git.
Existing project instructions and tracked files are protected.
Claude Code sync checks the 4 MiB limit for each managed file before writing. If a replacement
exceeds that limit or the Codex project document limit, sync removes the old managed files for
that host and project and directs you to host MCP. A dry run leaves the files in place. Local edits
or Git tracking block cleanup. A delayed access denial cannot remove a newer successful sync.
When another host has saved a newer catalog, both `rules status` and `doctor` flag older sheets.
A workspace denial also covers managed files from other hosts under the same account.
When access is denied, an edited or tracked file stays protected while other unchanged files
can be removed. Inspect any remaining files with `brainmcp rules status`. Manual cleanup still
checks the whole selection first. Cleanup prevents pending syncs from restoring removed files,
including syncs waiting for credentials. Run `brainmcp rules clean`
before switching a synced Codex project to `init --client codex --scope project` guidance.
An oversized replacement retires only the affected host's previous files and keeps the newer
shared catalog. Disabling Rule matching leaves existing project PreToolUse hooks installed so
separate capture work can still run.

Run `brainmcp rules enable-matching` in a bound Claude Code project to enable local trigger
matching and install its PreToolUse hook. Claude Code's existing BrainMCP SessionStart and
UserPromptSubmit hooks supply fresh orientation and prompt-trigger delivery. Matching is
independent of capture, uses the account cache, and never sends prompts. Run
`brainmcp rules disable-matching` to stop matching.
