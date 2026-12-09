# Host setup previews first and never changes permissions

`verdict setup codex|claude-code` writes to a **Host**'s own configuration, so a mistake can disable the host's hooks or other settings. Setup only shows the change by default. It writes only with `--apply`, and only to a JSON hook file that the host documents for the chosen scope or that `--file` names. Before it writes, it copies the file to a backup. It then replaces the file through a temporary file in the same directory, so a reader never sees a partial file. For a symbolic link, setup changes the file that the link points to and keeps the link. It keeps every other key and the file mode, and gives a new file mode 0600. It adds the bundled `PreToolUse` matcher group and never edits permission settings. The **Action policy** is advisory ([ADR 0001](0001-advisory-action-policy.md)), so setup must not widen or narrow what the host allows. Setup refuses what it cannot verify: a file that is not a JSON object, a `hooks.PreToolUse` value that is not a list, Codex hooks in `config.toml` (other than the trust records under `[hooks.state]`), a host older than the version in `docs/compatibility.md`, or a version it cannot read. A newer host only gets a warning, because hosts release often and the hook format has stayed the same. Setup prints the `mcp add` command and does not run it, because that command writes host files that setup does not back up. For Pi it only prints the steps, because Pi loads the policy as an extension and not from a hook file.

## Considered options

- **Apply by default.** One command would be faster. But a user who runs setup only to look would change a file shared by other tools, with no review.
- **Edit TOML, JSONC or any file the host reads.** This would cover more setups. But setup would have to guess formats it cannot test, and could lose comments or keys it does not understand.
- **Run `codex mcp add` or `claude mcp add` with `--apply`.** This would finish the setup in one step. But those commands write `config.toml` or `~/.claude.json` without a backup that setup controls.
- **Refuse every host version that is not in the compatibility table.** This is stricter. But it would block setup on every host release until the table changes, while the hook format has not changed.

## Consequences

- Setup changes only the hook entry, so a user rolls back by moving the backup over the file, or by deleting a file that setup created.
- When a host changes its hook format, update the bundled hook, the checked version in `src/setup.ts` and `docs/compatibility.md` together. A test keeps the two versions equal.
- A user with hooks in TOML or JSONC adds the hook by hand from the integration README.
