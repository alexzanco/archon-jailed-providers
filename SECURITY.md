# Security policy

## Supported versions

Only the latest release receives security fixes.

## Reporting a vulnerability

Use GitHub private vulnerability reporting: open the repository's **Security** tab and choose
**Report a vulnerability**. Please do not open a public issue for a vulnerability.

Include the plugin and version, the supervisor you used, and the steps to reproduce. You can
expect an acknowledgement within a few days.

## Threat model

These plugins run an AI coding CLI inside a bubblewrap jail that an external supervisor builds.
The step inside the jail is treated as untrusted: it may follow a prompt injection and try to
read host files, steal a credential, or run for too long.

In scope:

- A step escaping or weakening the jail through the plugin: an unvalidated `sandbox` value, a
  path or symlink in the capture root, or a flag the plugin passes to the supervisor.
- The plugin reading, logging or leaking a credential, or putting one into the jail when the
  relay is selected.
- A node running unjailed when it should be refused or fail closed.
- Budget limits that fail to stop a step.

Out of scope:

- Weaknesses in the supervisor, the policy file, bubblewrap or the kernel. Report those to the
  project that owns them.
- Behaviour the README documents as a non-guarantee, such as a step spending quota through the
  relay, or a step with network access sending data to public hosts.
- A step that can read the token under `auth: subscription`. That mode is never the default:
  `assistants.claude-cli.auth` has none and must be chosen.
