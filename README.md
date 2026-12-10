# archon-jailed-providers

Two [Archon](https://github.com/coleam00/Archon) provider plugins that run a vendor CLI inside an
external bwrap supervisor:

| Plugin | Provider id | Executable | Drives |
|---|---|---|---|
| [`plugins/provider-agy`](plugins/provider-agy) | `agy` | `archon-provider-agy` | Google Antigravity CLI (`agy --print`) |
| [`plugins/provider-claude-cli`](plugins/provider-claude-cli) | `claude-cli` | `archon-provider-claude-cli` | Claude Code (`claude -p`) |

Status: pre-release. Documentation follows with the first release.

## Development

```sh
bun install
bun run validate   # type-check, lint, unit + conformance tests
```

## License

MIT, see [LICENSE](LICENSE).
