# archon-jailed-providers

Two [Archon](https://github.com/coleam00/Archon) provider plugins that run a vendor CLI inside an
external bwrap supervisor:

| Plugin | Provider id | Executable | Drives |
|---|---|---|---|
| [`plugins/provider-agy`](plugins/provider-agy) | `agy` | `archon-provider-agy` | Google Antigravity CLI (`agy --print`) |
| [`plugins/provider-claude-cli`](plugins/provider-claude-cli) | `claude-cli` | `archon-provider-claude-cli` | Claude Code (`claude -p`) |

Both speak Archon's provider plugin protocol 8. No Archon release speaks it yet: v0.19.0 speaks
protocol 6, so the host must be built from `dev` at or after upstream commit `c8af75e38`
([#7512](https://github.com/coleam00/Archon/pull/7512)); the host refuses any other protocol when
it connects. Status: pre-release.

## Install

```sh
archon plugin add alexzanco/archon-jailed-providers/plugins/provider-agy
archon plugin add alexzanco/archon-jailed-providers/plugins/provider-claude-cli
```

## Jailing a node

A node declares its jail under `sandbox`; the plugin validates it and fails the turn
`misconfigured` when it is wrong. `${VAR}` references are expanded from the turn's environment;
an unset variable is an error, never an empty path.

```yaml
- id: curate
  provider: agy            # or claude-cli
  command: curate-entity
  sandbox:
    os: bwrap
    policy_path: ${POLICY_PATH}
    supervisor_bin: ${SUPERVISOR_BIN}   # or assistants.<id>.supervisorBin
    fail_closed: true
    budget:                             # optional per-turn fuse
      enforcement: enforce              # or report (a warning, the turn goes on)
      max_tool_calls: 12
      max_wall_seconds: 600
```

The supervisor is invoked as `<supervisor_bin> run --policy <policy> --capture-root <dir>
[--reuse-capture-root] ... -- <cli> <args>` and may print a JSON envelope
`{status, returncode, stdout, stderr}` on its last stdout line.

A node without a jail is refused unless `assistants.<id>.allowUnjailed: true`. Archon ignores
`sandbox` on `loop:` nodes, so a jailed turn must be an agent (prompt or command) node.

## Configuration

`assistants.agy`: `model`, `agyBinaryPath`, `printTimeout`, `additionalDirectories`, `sandbox`,
`dangerouslySkipPermissions`, `transcriptToolEvents`, `oauthTokenPath` (seeded into a fresh
jail), `supervisorBin`, `allowUnjailed`, `logFile`.

`assistants.claude-cli`: `model`, `effort`, `claudeBinaryPath`, `oauthTokenPath` (a
`claude setup-token` token, one line, mode 0600; or `CLAUDE_CODE_OAUTH_TOKEN`), `supervisorBin`,
`allowUnjailed`, `logFile`, `auth`, `apiKeyPath`. The host's `ANTHROPIC_API_KEY` variable never
reaches the CLI; a key is used only through `auth: api-key`.

### Credential modes (`assistants.claude-cli.auth`)

| `auth` | Where the real credential lives | Protection |
|---|---|---|
| `subscription` (default) | A `claude setup-token` token is passed into the jail by name. | None: a step running in the jail can read it. |
| `api-key` (recommended) | A key file (`apiKeyPath`, default `~/.config/zanco/anthropic-api-key`, mode 0600) stays on the host. The supervisor starts a local relay for the run and the jail gets only a per-run secret. | The jail holds no real credential. Needs a supervisor that supports `--credential` (a zanco release that includes the credential relay); `zanco setup` configures it. |
| `subscription-relay` (opt-in) | Same relay, but for the setup token file (`oauthTokenPath`). | As `api-key`. Read the note below first. |

With `auth: api-key` or `subscription-relay` the plugin only names the credential file to the
supervisor (`--credential <kind>:<file>`); it never reads the secret. Runs with `allowUnjailed`
have no relay and pass the credential to the CLI directly.

**Subscription note.** `subscription-relay` makes a local program substitute your Claude
subscription token into the CLI's requests. Anthropic's Claude Code legal page says third-party
developers may not "route requests through Free, Pro, Max, or Ultra plan credentials on behalf
of their users" and may not "collect, store, or intermediate Claude.ai credentials", while
allowing an end user to sign in to the unmodified Claude Code binary with their own
subscription. Whether a local relay for your own token falls on the allowed side has not been
settled with Anthropic, so this mode is off by default and is not an endorsement. Consumer plans
are for individual, non-commercial use; use an API key for anything else.

Jailed sessions live under `ARCHON_PROVIDER_SESSIONS_DIR`, else
`$XDG_RUNTIME_DIR/archon-provider-sessions/<id>/`, else `/tmp/archon-provider-sessions-<uid>/`.
Transcripts (never credentials) are copied to `$ARTIFACTS_DIR/provider-sessions/<session>/`.

## Development

```sh
bun install
bun run validate                 # type-check, lint, unit + conformance tests
bun run build                    # dist/<executable>-linux-x64 + checksums.txt (--all for more targets)
bun scripts/install-local.ts --archon-home /tmp/some-archon-home   # test install without a release
```

The conformance suite compiles both plugins and drives them over stdio with stub CLIs; no test
calls a model.

## License

MIT, see [LICENSE](LICENSE).
