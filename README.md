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
stdout line. The reference implementation is in the Python package `zai-core`. It needs a
broker from you: write a short entry point of your own that calls `supervisor_main` (from
`zai-core` 0.16.0; before that, `run_supervised`), as zai-core's
`examples/hello-note/supervisor.py` does, and name it as the supervisor. `zai-core` has no
ready-made supervisor command: `zai-core-sandbox` refused every run and is gone since 0.16.0.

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
- A supervisor executable: your own entry point (see above). `zai-core`
  0.8.0 or later is required.
- The CLI you want to drive (`claude` or `agy`) on the host.
- To build or develop: [Bun](https://bun.sh) 1.4.5 and `python3` (the stand-in supervisor of
  the tests is a Python script).

## Install

```sh
archon plugin add alexzanco/archon-jailed-providers/plugins/provider-claude-cli
archon plugin add alexzanco/archon-jailed-providers/plugins/provider-agy
```

Install only the one you use. To pin a release, append a tag, for example `@v0.6.1`.
`archon plugin add` and `update` without a tag take the latest release that is not a
prerelease, so name the tag to install a `-rc` release. To upgrade or roll back, see
[UPGRADING.md](UPGRADING.md).

## Verify a release

```sh
gh release download v<version> --repo alexzanco/archon-jailed-providers
gh attestation verify <file> --repo alexzanco/archon-jailed-providers
sha256sum --check checksums.txt
```

This needs `gh` 2.97.0 or newer (`gh --version`). Older versions have known flaws in this
check, and Ubuntu's own package can be too old to have the command at all. Get a current one
from [cli.github.com](https://cli.github.com).

Run `gh attestation verify` for each executable you use. It proves that this repository's
release workflow built those bytes. The workflow runs on a pushed version tag, builds from
that commit and attests the executables, `checksums.txt` and `THIRD_PARTY_NOTICES.txt`.

Why it matters: `archon plugin add` checks a download against `checksums.txt` from the same
release. Whoever can change the release can change both. Only the attestation is independent
proof. Archon does not check it, so check it yourself: the sha256 that `archon plugin add`
prints must be the one of the file you verified.

Releases up to v0.5.0 were built on the maintainer's machine and have no attestation.

## Configure

`zai-core setup` checks the host, stores your credential (mode 0600) and writes the
`assistants.claude-cli` block below into `~/.archon/config.yaml` after showing you the diff.
To write it by hand:

```yaml
assistants:
  claude-cli:
    auth: api-key                                # subscription | api-key | subscription-relay
    apiKeyPath: ~/.config/zai-core/anthropic-api-key
    supervisorBin: /path/to/your-supervisor      # your own entry point, see above
    supervisorPaths:                             # only if nodes name their own supervisor
      - /path/to/project/.venv/bin
```

`assistants.claude-cli`:

<!-- keys: claude-cli -->
| Key | Meaning |
|---|---|
| `model` | Default model for `claude --model`. A node's `model` wins. |
| `effort` | Default `claude --effort`: `low`, `medium`, `high`, `xhigh` or `max`. |
| `helperModel` | Small model the CLI uses for its side work, such as reading a page for `WebFetch`. Default for a relayed run: `$ANTHROPIC_DEFAULT_HAIKU_MODEL`, then `claude-haiku-5-5`. |
| `claudeBinaryPath` | The `claude` binary. Overrides `CLAUDE_BIN_PATH` and `PATH`. |
| `auth` | Credential mode, see below. **Required**, no default. |
| `apiKeyPath` | Anthropic API key file for `auth: api-key`. |
| `oauthTokenPath` | `claude setup-token` token file (one line, mode 0600). Default `$CLAUDE_OAUTH_TOKEN_FILE`, then `~/.config/claude/oauth-token`. |
| `supervisorBin` | Supervisor used when a node names none. |
| `supervisorPaths` | Directories whose executables a node's `supervisor_bin` may name, see below. |
| `allowUnjailed` | Let a node without a jail run unjailed. Default off: such a node is refused. |
| `maxTurnSeconds` | Longest one turn may run, default 3600. |
| `logFile` | Plugin log file. |

`assistants.agy`:

<!-- keys: agy -->
| Key | Meaning |
|---|---|
| `model` | Default model. A node's `model` wins. |
| `agyBinaryPath` | The `agy` binary. Overrides `AGY_BIN_PATH` and autodetection. |
| `printTimeout` | Passed to `agy --print-timeout`, for example `5m0s`. |
| `additionalDirectories` | Extra directories, each passed as `--add-dir`. |
| `sandbox` | Pass AGY's own `--sandbox` flag. In a jail, `sandbox.enabled` decides. |
| `dangerouslySkipPermissions` | Pass `--dangerously-skip-permissions`, see below. |
| `transcriptToolEvents` | Report tool calls from AGY's transcript. Default true. |
| `oauthTokenPath` | Login token file seeded into a fresh jail. Default: AGY's own token file, when it exists. A path set here must exist. |
| `supervisorBin` | Supervisor used when a node names none. |
| `supervisorPaths` | Directories whose executables a node's `supervisor_bin` may name, see below. |
| `allowUnjailed` | Let a node without a jail run unjailed. Default off: such a node is refused. |
| `maxTurnSeconds` | Longest one turn may run, default 3600. |
| `logFile` | Plugin log file. |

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
| `api-key` (recommended) | A key file (`apiKeyPath`, default `$ZAI_CORE_ANTHROPIC_API_KEY_FILE`, then `~/.config/zai-core/anthropic-api-key`; mode 0600) stays on the host. The supervisor relays it. | The jail holds no real credential. Needs a supervisor that supports `--credential`. |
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

This workflow publishes the node's policy and supervisor, runs one jailed node and cleans
up. It needs two files of yours, outside the repository: the policy at
`~/.config/my-jail/policy.json` and your supervisor at `~/.local/lib/my-jail/supervisor`.
List `~/.local/lib/my-jail` in `assistants.claude-cli.supervisorPaths`.

<!-- example: jailed-workflow -->
```yaml
name: write-note
description: One jailed step.
nodes:
  - id: publish
    always_run: true              # publish again when a run is resumed
    bash: |
      set -euo pipefail
      run="${XDG_RUNTIME_DIR:?}/archon-jail/${WORKFLOW_ID:?}"
      install -d -m 700 "$XDG_RUNTIME_DIR/archon-jail" "$run" "$run/write"
      install -m 600 "$HOME/.config/my-jail/policy.json" "$run/write/policy.json"
      ln -sfn "$HOME/.local/lib/my-jail/supervisor" "$run/write/supervisor"

  - id: write
    depends_on: [publish]
    provider: claude-cli          # or agy
    prompt: Write a three-sentence note about sandboxes.
    sandbox:
      os: bwrap
      policy_path: ${XDG_RUNTIME_DIR}/archon-jail/${WORKFLOW_ID}/write/policy.json
      supervisor_bin: ${XDG_RUNTIME_DIR}/archon-jail/${WORKFLOW_ID}/write/supervisor
      fail_closed: true
      budget:                     # optional per-turn limits
        enforcement: enforce      # or report: a warning, the turn goes on
        max_tool_calls: 12
        max_wall_seconds: 600

  - id: cleanup
    depends_on: [write]
    trigger_rule: all_done        # also after a failed step
    bash: |
      rm -rf "${XDG_RUNTIME_DIR:?}/archon-jail/${WORKFLOW_ID:?}"
```

### The per-run folder

Archon does not put a node's output into another node's `sandbox`. The plugin only expands
`${VAR}`. So a workflow publishes each jail at a fixed place that the run's variables name:

```text
${XDG_RUNTIME_DIR}/archon-jail/<run id>/<slot>/policy.json
${XDG_RUNTIME_DIR}/archon-jail/<run id>/<slot>/supervisor
```

This is a convention of the workflows, not something the plugin requires. zai-core's
`examples/hello-note` uses the same one.

- `<run id>` is `$WORKFLOW_ID`, which Archon sets for bash nodes and for AI turns. `<slot>`
  names the jailed step, so two steps of a run can have different policies.
- A bash node of the workflow writes the folder before the jailed step. Nothing else does:
  neither Archon nor the plugin.
- Folders are mode 0700 and `policy.json` is 0600. `supervisor` is the executable or a link to
  it. A link is followed before the trust check, so trust the directory of the real file.
- The workflow removes the run's folder in a last node with `trigger_rule: all_done`. A run
  that is killed leaves it behind; `$XDG_RUNTIME_DIR` is emptied at logout or reboot.
- Do not publish into the repository folder. A jailed step may be allowed to write there, and
  it could then change the policy or the supervisor of the next step. The policy must not
  make `$XDG_RUNTIME_DIR/archon-jail` visible to the jail.
- `XDG_RUNTIME_DIR` must be set for the Archon process. A login session sets it; a system
  service or a container may not.

### Node options

`sandbox`:

<!-- keys: sandbox -->
| Key | Meaning |
|---|---|
| `os` | `bwrap`. Required to get a jail. |
| `policy_path` | The supervisor's policy file. Passed through unread. With `zai-core` 0.13.0 or later a policy for `agy` must have `"engine": "agy"`, or the run is refused. Releases before 0.12.0 refuse the key. |
| `supervisor_bin` | Supervisor executable. Falls back to `supervisorBin` in the config. One of the two is required. |
| `fail_closed` | Accepted, without effect: a node that declares a jail never runs unjailed. |
| `enabled` | Keep the CLI's own sandbox flag on inside the jail (agy `--sandbox`). |
| `budget` | Per-turn limits, see the next table. |

`sandbox.budget`:

<!-- keys: budget -->
| Key | Meaning |
|---|---|
| `enforcement` | `enforce` (default) stops the turn. `report` only warns. |
| `max_tool_calls` | Most tool calls in a turn. |
| `max_tool_result_bytes` | Most bytes of all tool results together. |
| `max_single_tool_result_bytes` | Most bytes of one tool result. |
| `max_wall_seconds` | Longest the turn may run. |
| `forbidden_path_globs` | Patterns that must not appear in a tool input or result. |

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

### Supervisor exit codes

The plugins use the supervisor's exit code only as zero or non-zero. The envelope's `status`
says why a turn failed. So the exit codes of `zai-core` before 0.13.0 and those from 0.13.0
(0, 2 and 120 to 125) both work.

A jailed turn fails when the supervisor exits non-zero or is killed by a signal, whatever its
envelope says and even when the CLI printed a successful result: nothing then confirms that
the jail held. Both plugins classify it the same way:

| The supervisor | With a result | Without a result |
|---|---|---|
| exits non-zero after reporting `ok` | `unknown` | `unknown` |
| exits non-zero without a readable envelope | `unknown` | `misconfigured` |
| is killed, after reporting `ok` or without a readable envelope | `unknown` | `transient` |

`unknown` is not retried by Archon, so a finished turn is not paid for twice. An error that the
CLI reported itself (such as a missing login) keeps its own class. So do the envelope statuses
`BUDGET_ABORT`, `SANDBOX_FAIL_CLOSED` and `BROKER_FAILED`. With exit code 0 and no envelope,
the CLI's output is used as it is.

### Long prompts

Linux refuses a command argument of 128 KiB or more. `claude-cli` passes a prompt over
100 KiB on stdin; a jailed node then needs a supervisor with `run --stdin-file`
(built on `zai-core` 0.11.0 or later), else the turn fails `misconfigured`. `agy` takes
its prompt only as an argument and fails `misconfigured` over 131071 bytes.

## Stability

The plugins are not at 1.0 yet. A 0.x minor release may break something; [CHANGELOG.md](CHANGELOG.md)
then lists it under "Upgrading". From 1.0.0 on, these will not change in an incompatible way
within 1.x:

- the plugin ids, the provider ids and the executable names;
- the `assistants.<id>` keys and the `sandbox` and `sandbox.budget` keys above, with their
  meanings and defaults. A minor release may add optional keys. Unknown keys stay refused;
- `${VAR}` expansion in `policy_path` and `supervisor_bin`;
- the supervisor command line and the envelope `{status, returncode, stdout, stderr}` as
  described here. A new supervisor flag is passed only for a feature that needs it.

Not covered: log lines, the wording of failure evidence, the session folders, and the files
under `$ARTIFACTS_DIR`. A release speaks one Archon provider protocol, so a new Archon may
need a new release, see [UPGRADING.md](UPGRADING.md).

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
