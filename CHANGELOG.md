# Changelog

Releases before 0.4.0 are described on the
[releases page](https://github.com/alexzanco/archon-jailed-providers/releases).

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
