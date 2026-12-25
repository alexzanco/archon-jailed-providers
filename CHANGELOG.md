# Changelog

Releases before 0.4.0 are described on the
[releases page](https://github.com/alexzanco/archon-jailed-providers/releases).

## 0.5.0 (unreleased)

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
