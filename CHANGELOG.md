# Changelog

Releases before 0.4.0 are described on the
[releases page](https://github.com/alexzanco/archon-jailed-providers/releases).

## Unreleased

### Added

- `claude-cli`: `helperModel` names the small model the CLI uses for its side work.

### Fixed

- `claude-cli`: with `auth: api-key` or `subscription-relay`, the CLI read web pages with the
  turn's main model. It now uses `claude-haiku-5-5`, as it does without the relay.
- `claude-cli`: a resumed session reported the cost of all its turns again on each turn. It
  now reports the turn's own cost, or none when the session does not say what it had cost.

## 0.6.1

- The README and the error for a long prompt no longer name the `zai-core-sandbox` command,
  which `zai-core` 0.16.0 removed. Write your supervisor with `supervisor_main` instead.
  Supervisors that call `run_supervised` keep working.

## 0.6.0

### Upgrading (breaking)

- `claude-cli`: the names from before `zai-core` 0.8.0 are gone.
  `$ZANCO_ANTHROPIC_API_KEY_FILE` and `~/.config/zanco/anthropic-api-key` are no longer read.
  Move the key file to `~/.config/zai-core/`, or set `$ZAI_CORE_ANTHROPIC_API_KEY_FILE` or
  `assistants.claude-cli.apiKeyPath`.
- With `zai-core` 0.13.0 or later, name the engine in every sandbox policy an `agy` node
  uses: `"engine": "agy"`. `zai-core` refuses the run without it. `zai-core` before 0.12.0
  refuses the key. 0.13.0 has more breaking changes, to policy files and supervisors too:
  read its changelog before you upgrade.
- A jailed turn whose supervisor exits non-zero or is killed now fails, see "Fixed". A
  supervisor of your own must exit 0 when the turn succeeded.
- The supervisor must be `zai-core` 0.8.0 or later. `zanco` 0.7.x is no longer supported.

### Added

- Releases are built by a workflow from a version tag, with GitHub artifact attestations for
  the executables, `checksums.txt` and `THIRD_PARTY_NOTICES.txt`. See "Verify a release" in
  the README.
- [UPGRADING.md](UPGRADING.md): upgrade and roll back the plugins together with Archon.
- The README documents the per-run folder that workflows publish a jail in, lists every
  config key and node option, and says what will be stable from 1.0.0 on.

### Fixed

- A jailed turn whose supervisor exits non-zero or is killed now fails in both plugins, even
  with a successful result, which `claude-cli` accepted. With a result it is `unknown`.
  Without one, a kill is `transient` and an exit is `unknown` after an `ok` report,
  `misconfigured` without a report.
- `agy`: a `BUDGET_ABORT`, `SANDBOX_FAIL_CLOSED` or `BROKER_FAILED` report keeps its class
  when the supervisor was killed, as in `claude-cli`. It was `transient`.
- The README workflow example works as written. It used variables that Archon does not set.

## 0.5.0

### Upgrading (breaking)

- `assistants.claude-cli.auth` has no default any more. It was `subscription`, which puts
  your setup token into the jail where a step can read it. Set it explicitly: `api-key`
  (recommended), `subscription-relay` or `subscription`. Without it every turn fails
  `misconfigured`, `allowUnjailed` turns included.
- A node's supervisor must be trusted by the operator's config: below a directory in
  `assistants.<id>.supervisorPaths`, or the file `assistants.<id>.supervisorBin` names.
  Symlinks are followed first. A node whose `sandbox.supervisor_bin` points elsewhere fails
  `misconfigured`.
- `agy`: a node that declares a jail never runs unconfined. `fail_closed: false` with
  `allowUnjailed: true` used to run it unjailed when the supervisor was missing.
- No macOS builds are published any more: without a jail there, they could only run
  unjailed.

### Fixed

- `agy`: a successful reply that only mentions an auth or quota phrase is no longer
  discarded. Reply text is searched for failure phrases only when the run failed or replied
  nothing.
- `claude-cli`: a model alias (`sonnet`, `opus`, `haiku`, `[1m]` suffix included) no longer
  fails the turn after it ran.
- `agy`: a file write that was denied or canceled fails `misconfigured` and names
  `assistants.agy.dangerouslySkipPermissions`.
- `claude-cli`: a supervisor status other than `ok` fails the turn even when the CLI printed a
  result.
- A content-filter refusal, a stall or a non-zero exit inside the jail is classified
  `unknown`, so Archon does not retry it (and pay again) unless the node asks with
  `retry.on_error: all`. It was `transient`.
- `claude-cli`: the tool calls of subagents, and calls seen only in the final output, now
  count against the budget. An enforced budget crossed by them fails the turn.
  **Workflows that start subagents will see higher numbers than before**, also with
  `enforcement: report`, where this shows as new warnings.
- `agy`: an enforced tool budget with `transcriptToolEvents: false` is `misconfigured`; it
  could never trip.
- `forbidden_path_globs` matching is linear. A long tool result without spaces could block
  the plugin for minutes.
- Every turn now has a total time limit, `assistants.<id>.maxTurnSeconds` (default 3600),
  because heartbeats keep Archon's idle timeout from firing. A turn over it fails
  `budget_exceeded`.
- Files a jailed step plants no longer stall the plugin: transcripts are followed from a
  byte offset, asynchronously and with a limit per poll, and AGY's token database is read in
  a child process with a time limit, only when `gen_metadata` is a plain table.
- `agy`: a turn that no conversation claimed leaves no folder behind, so no copy of the
  seeded login stays on disk.
- `claude-cli`: a prompt over 100 KiB goes to the CLI on stdin; it failed with `E2BIG`. A
  jailed node needs `zai-core-sandbox` from `zai-core` 0.11.0 for it. `agy` now says
  `misconfigured`, with the limit, for a prompt over 131071 bytes.

### Added

- `$ARTIFACTS_DIR/provider-sessions/<session>/supervisor.json` records the supervisor's
  report of a jailed turn (status, return code, stderr; never stdout).

### Development

- CI runs one stub turn per plugin through the released `zai-core` supervisor in a real
  jail, and one workflow through a pinned Archon (v0.20.2). Bun is pinned (1.4.5), biome
  is 2.6.11, and the repository has a CODEOWNERS file.

## 0.4.0

### Upgrading

- Archon 0.20.0 or later is required. The plugins speak provider plugin protocol 8.
- The supervisor package `zanco` is now `zai-core`. The `claude-cli` plugin looks for the API
  key in the new config folder `~/.config/zai-core/`, and reads
  `$ZAI_CORE_ANTHROPIC_API_KEY_FILE`. The old `~/.config/zanco/anthropic-api-key` is still read
  when the new file does not exist, and so is `$ZANCO_ANTHROPIC_API_KEY_FILE`.

### Fixed

- `agy`: token usage counts every model step. Steps with a usage record of 128 bytes or more
  were left out, so earlier figures are too low.
- zod 4.6.6, for advisory GHSA-mrhx-c7xc-m3w5.
- Releases carry `THIRD_PARTY_NOTICES.txt`, listed in `checksums.txt`.
