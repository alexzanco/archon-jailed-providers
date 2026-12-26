# Vendored packages

`@archon/provider-contract` is not published to npm yet, so this repository vendors it,
as upstream's [community provider guide](https://github.com/coleam00/Archon/blob/dev/packages/docs-web/src/content/docs/contributing/adding-a-community-provider.mdx)
recommends.

| Package | Source | Upstream commit | Package version | `PROVIDER_PLUGIN_PROTOCOL` |
|---|---|---|---|---|
| `packages/provider-contract` | `coleam00/Archon` `packages/provider-contract` | `1c649645c` (2026-12-18) | 0.19.0 | 8 |

The tree is upstream's, byte for byte, except `LICENSE`, which upstream's archive of the
package does not include and which is kept from the first vendoring. It was produced with:

```sh
git -C <Archon checkout> archive 1c649645c packages/provider-contract | tar -x -C vendor/
```

Do not edit it here. To move to a newer contract, re-run the command at the new commit,
update this table, rebuild both plugins and reinstall them: a protocol bump means the host
and the plugins must upgrade together, and the host compares the live descriptor with the
install receipt on every spawn. The steps are in [UPGRADING.md](../UPGRADING.md).

`test/vendor.test.ts` fails when `PROVIDER_PLUGIN_PROTOCOL` differs from the value recorded
here, so a re-vendor cannot silently change the protocol.

The vendored tree keeps upstream's MIT license: `packages/provider-contract/LICENSE` (Copyright (c) 2025-2026 Cole Medin).
