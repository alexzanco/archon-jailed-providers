# archon-jailed-providers

Archon provider plugins that run an AI coding CLI inside a bubblewrap jail instead of as your user.

| Plugin | Provider id | Executable | Drives |
|---|---|---|---|
| [`plugins/provider-claude-cli`](plugins/provider-claude-cli) | `claude-cli` | `archon-provider-claude-cli` | Claude Code (`claude -p`) |
| [`plugins/provider-agy`](plugins/provider-agy) | `agy` | `archon-provider-agy` | Google Antigravity CLI (`agy --print`) |

Status: pre-release. This is an independent project, not affiliated with or endorsed by
Anthropic, Google or the Archon project. Changes per release are in [CHANGELOG.md](CHANGELOG.md).

## Why

An Archon AI step normally runs with your full user account. It can read your SSH keys, your
cloud credentials and your home directory. If a prompt injection reaches the step, it can use
all of that.

These plugins run the step in a jail. The jail sees only the files the node's policy allows.
With the credential relay, it also holds no real model credential.

## How it works

```text
Archon node (provider: claude-cli, sandbox: ...)
        |
plugin provider          validates config, builds the command, enforces the budget
        |
supervisor (host)        reads the policy, starts the jail and, if asked, the credential relay
        |
bwrap jail               private mounts, namespaces and network
        |
agent CLI                claude -p / agy --print
```

The plugin does not build the jail. It calls a supervisor executable:

```text
<supervisor_bin> run --policy <policy> --capture-root <dir> [--reuse-capture-root] ... -- <cli> <args>
```

The supervisor may print a JSON envelope `{status, returncode, stdout, stderr}` on its last
stdout line. The reference implementation is `run_supervised` in the Python package
`zai-core`. It needs a broker from you: write a short entry point of your own, as zai-core's
`examples/hello-note/supervisor.py` does, and name it as the supervisor. The bare
`zai-core-sandbox` command refuses every run.

Credential relay (`claude-cli`, `auth: api-key` or `subscription-relay`): your real credential
stays in a file on the host. The plugin only names that file to the supervisor
(`--credential KIND:PATH`) and never reads it. The supervisor starts a local relay for the run.
The jail gets a random per-run secret that works nowhere else.

## Requirements

- Linux. No macOS builds are published: the jail needs bubblewrap.
- [bubblewrap](https://github.com/containers/bubblewrap), [passt](https://passt.top) (`pasta`)
  and nftables, for the supervisor's jail. On Debian or Ubuntu:
  `sudo apt install bubblewrap passt nftables`.
- [Archon](https://github.com/coleam00/Archon) 0.20.0 or later. These plugins speak provider
  plugin protocol 8, which Archon 0.20.0 introduced; the host refuses any other protocol.
- A supervisor executable: your own entry point around `run_supervised` (see above). `zai-core`
  0.8.0 or later (or `zanco` 0.7.x) supports the credential relay.
- The CLI you want to drive (`claude` or `agy`) on the host.
- To build or develop: [Bun](https://bun.sh) 1.4.5 and `python3` (the stand-in supervisor of
  the tests is a Python script).

## Install

```sh
archon plugin add alexzanco/archon-jailed-providers/plugins/provider-claude-cli
archon plugin add alexzanco/archon-jailed-providers/plugins/provider-agy
```

Install only the one you use. To pin a release, append a tag, for example `@v0.4.0`.

## Configure

`zai-core setup` checks the host, stores your credential (mode 0600) and writes the
`assistants.claude-cli` block below into `~/.archon/config.yaml` after showing you the diff.
To write it by hand:

```yaml
assistants:
  claude-cli:
    auth: api-key                                # subscription | api-key | subscription-relay
    apiKeyPath: ~/.config/zai-core/anthropic-api-key
    supervisorBin: /path/to/your-supervisor      # your entry point, not the bare zai-core-sandbox
    supervisorPaths:                             # only if nodes name their own supervisor
      - /path/to/project/.venv/bin
```

`assistants.claude-cli`:

| Key | Meaning |
|---|---|
| `model` | Default model for `claude --model`. A node's `model` wins. |
| `effort` | Default `claude --effort`: `low`, `medium`, `high`, `xhigh` or `max`. |
| `claudeBinaryPath` | The `claude` binary. Overrides `CLAUDE_BIN_PATH` and `PATH`. |
| `auth` | Credential mode, see below. **Required**, no default. |
| `apiKeyPath` | Anthropic API key file for `auth: api-key`. |
| `oauthTokenPath` | `claude setup-token` token file (one line, mode 0600). Default `$CLAUDE_OAUTH_TOKEN_FILE`, then `~/.config/claude/oauth-token`. |
| `supervisorBin` | Supervisor used when a node names none. |
| `supervisorPaths` | Directories whose executables a node's `supervisor_bin` may name, see below. |
| `allowUnjailed` | Let a node without a jail run unjailed. Default off: such a node is refused. |
| `maxTurnSeconds` | Longest one turn may run, default 3600. |
| `logFile` | Plugin log file. |

`assistants.agy`: `model`, `agyBinaryPath`, `printTimeout`, `additionalDirectories`, `sandbox`,
`dangerouslySkipPermissions`, `transcriptToolEvents`, `oauthTokenPath` (login token seeded
into a fresh jail), `supervisorBin`, `supervisorPaths`, `allowUnjailed`, `maxTurnSeconds`, `logFile`.

Unknown keys are refused.

Set `dangerouslySkipPermissions: true` for a jailed `agy` node that writes files. Without it,
AGY allows some writes and refuses others: print mode cannot ask for permission, and the turn
fails `misconfigured` when a write is refused. The jail is the boundary.

### Trusted supervisors

The supervisor is what confines the step, and a workflow's YAML names it. So it must be the
file `assistants.<id>.supervisorBin` names (a bare name means the one on Archon's own
`PATH`), or sit below a directory in
`assistants.<id>.supervisorPaths`. Symlinks are followed before the check, so list the
directory the file really is in. List only directories that a jailed step cannot write.

### Credential modes (`assistants.claude-cli.auth`)

| `auth` | Where the real credential lives | Protection |
|---|---|---|
| `subscription` | A `claude setup-token` token is passed into the jail by name. | None: a step running in the jail can read it. |
| `api-key` (recommended) | A key file (`apiKeyPath`, default `~/.config/zai-core/anthropic-api-key`, or the older `~/.config/zanco/anthropic-api-key` if only that exists; mode 0600) stays on the host. The supervisor relays it. | The jail holds no real credential. Needs a supervisor that supports `--credential`. |
| `subscription-relay` (opt-in) | Same relay, for the setup token file (`oauthTokenPath`). | As `api-key`. Read the note below first. |

There is no default: a turn without `auth` fails `misconfigured`.

The host's `ANTHROPIC_API_KEY` variable never reaches the CLI. Runs with `allowUnjailed` have
no relay and pass the credential to the CLI directly.

**Subscription note.** `subscription-relay` makes a local program substitute your Claude
subscription token into the CLI's requests. Anthropic's Claude Code legal page says third-party
developers may not "route requests through Free, Pro, Max, or Ultra plan credentials on behalf
of their users" and may not "collect, store, or intermediate Claude.ai credentials", while
allowing an end user to sign in to the unmodified Claude Code binary with their own
subscription. Whether a local relay for your own token falls on the allowed side has not been
settled with Anthropic, so this mode is off by default and is not an endorsement. Consumer plans
are for individual, non-commercial use; use an API key for anything else.

## Use in a workflow

A node declares its jail under `sandbox`. The plugin validates it and fails the turn
`misconfigured` if it is wrong. Unknown keys are refused. `${VAR}` references in `policy_path`
and `supervisor_bin` are expanded from the turn's environment; an unset variable is an error,
never an empty path.

```yaml
- id: write
  provider: claude-cli     # or agy
  command: write-note
  sandbox:
    os: bwrap
    policy_path: ${POLICY_PATH}
    supervisor_bin: ${SUPERVISOR_BIN}   # or assistants.<id>.supervisorBin
    fail_closed: true
    budget:                             # optional per-turn limits
      enforcement: enforce              # or report: a warning, the turn goes on
      max_tool_calls: 12
      max_wall_seconds: 600
```

| Key | Meaning |
|---|---|
| `os` | `bwrap`. Required to get a jail. |
| `policy_path` | The supervisor's policy file. Passed through unread. |
| `supervisor_bin` | Supervisor executable. Falls back to `supervisorBin` in the config. One of the two is required. |
| `fail_closed` | Accepted, without effect: a node that declares a jail never runs unjailed. |
| `enabled` | Keep the CLI's own sandbox flag on inside the jail (agy `--sandbox`). |
| `budget` | `enforcement`, `max_tool_calls`, `max_tool_result_bytes`, `max_single_tool_result_bytes`, `max_wall_seconds`, `forbidden_path_globs`. |

Tool limits count what the CLI's transcripts and final output show, subagents included
(`claude-cli`). With `assistants.agy.transcriptToolEvents: false` only `max_wall_seconds`
can be enforced. Apart from the budget, every turn ends after
`assistants.<id>.maxTurnSeconds`: heartbeats keep Archon's idle timeout from firing.

A node without a jail is refused unless `assistants.<id>.allowUnjailed: true`. Archon ignores
`sandbox` on `loop:` nodes, so a jailed turn must be a prompt or command node.

Jailed sessions live under `ARCHON_PROVIDER_SESSIONS_DIR`, else
`$XDG_RUNTIME_DIR/archon-provider-sessions/<id>/`, else `/tmp/archon-provider-sessions-<uid>/`.
Transcripts (never credentials) are copied to `$ARTIFACTS_DIR/provider-sessions/<session>/`,
next to `supervisor.json`, the supervisor's report of the turn without the CLI's stdout.

### Long prompts

Linux refuses a command argument of 128 KiB or more. `claude-cli` passes a prompt over
100 KiB on stdin; a jailed node then needs a supervisor with `run --stdin-file`
(`zai-core-sandbox` from `zai-core` 0.11.0), else the turn fails `misconfigured`. `agy` takes
its prompt only as an argument and fails `misconfigured` over 131071 bytes.

## Security model

What the design provides:

- The CLI runs in a bubblewrap jail built by the supervisor from your policy. It does not see
  the rest of your home directory.
- A node with no jail is refused by default (`allowUnjailed` is off). A node that declares a
  jail never runs without it.
- Only a supervisor the operator's config trusts is run.
- With `auth: api-key` or `subscription-relay`, the jail holds no real model credential. The
  relay forwards only Anthropic API requests.
- A per-turn budget can stop a step that makes too many tool calls or runs too long.

What it does not provide:

- The jail is only as strict as the policy file and the supervisor. The plugin passes the
  policy through unread and does not check it.
- While a step runs, it can spend your quota through the relay.
- Network access follows the policy. A step with network access can send anything it can read
  to public hosts.
- With `auth: subscription`, the token is inside the jail and a step can read it.
- A bubblewrap jail shares the host kernel. It is not a virtual machine.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

```sh
bun install
bun run validate      # type-check, lint, unit and conformance tests
bun run build         # dist/: executables, notices, checksums.txt (--all for more targets)
bun scripts/install-local.ts --archon-home /tmp/some-archon-home   # test install without a release
```

The conformance suite compiles both plugins and drives them over stdio with stub CLIs and stub
supervisors. No test needs bubblewrap or calls a model. See [CONTRIBUTING.md](CONTRIBUTING.md).

`bun run build` needs Bun 1.4.5: the third-party notices name that release's sources, and
only that version reproduces the released executables, so build with it to verify
`checksums.txt`.

Two more tests run in CI and are skipped otherwise: `test/real-supervisor.test.ts` (the
released `zai-core` in a real jail, needs `ZAI_CORE_PYTHON`) and `test/archon.test.ts` (a
pinned Archon, needs `ARCHON_CHECKOUT`). Their files say how to run them.

## License

MIT, see [LICENSE](LICENSE). Release executables also contain third-party code, including the
Bun runtime with its LGPL parts; each release built from 0.4.0 on carries
`THIRD_PARTY_NOTICES.txt` with those licenses.
