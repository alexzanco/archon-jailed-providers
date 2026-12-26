# Upgrading Archon and the plugins

The plugins and Archon speak a numbered provider protocol. Archon refuses a plugin with
another number, so a protocol change means both upgrade together.

| | Version |
|---|---|
| Tested Archon | v0.20.2 |
| Provider plugin protocol | 8 |

CI runs one stub turn per plugin, and the workflow of the README, under that Archon (the
`archon` job, `test/archon.test.ts`). It builds the plugins from source and installs them
with `scripts/install-local.ts`. It does not run the backup, update or rollback steps below.

## Before you start

1. Note what runs now: `archon version` and `archon plugin list`.
2. Stop Archon and let no run be active.
3. Back up the Archon home (`$ARCHON_HOME`, default `~/.archon`). It holds the plugins,
   their receipts, `config.yaml` and the database:

   ```sh
   cp -a ~/.archon ~/.archon.backup
   ```

4. Try the new pair without touching your install. Check out the plugin release you want,
   and the new Archon from source with `bun install` done, then run the stub turn. It uses a
   temporary Archon home and stub CLIs, so it calls no model:

   ```sh
   bun install --frozen-lockfile
   ARCHON_CHECKOUT=/path/to/Archon bun test ./test/archon.test.ts
   ```

   Builds are reproducible, so these are the bytes of the release.

## If the protocol changed

`archon plugin list` then shows the installed plugins as `unavailable`, and the stub turn
fails. You need a plugin release that speaks the new protocol. To make one:

1. Re-vendor the contract from the new Archon, as [vendor/README.md](vendor/README.md) says,
   and update its table.
2. Rebuild and test: `bun install`, `bun run validate`, `bun run build`, and the stub turn
   above.
3. Release from a tag, see "Releases" in [CONTRIBUTING.md](CONTRIBUTING.md).

## Upgrade

1. Upgrade Archon.
2. Only if the protocol changed: move the old executables out of the plugins folder.
   Otherwise `update` refuses, see below.

   ```sh
   mkdir -p ~/archon-old-plugins
   mv ~/.archon/plugins/archon-provider-* ~/archon-old-plugins/
   ```

   This moves every provider plugin in that folder. Run `update` for each one you use.
3. Update the plugins, naming the release:

   ```sh
   archon plugin update alexzanco/archon-jailed-providers/plugins/provider-claude-cli@v<version>
   archon plugin update alexzanco/archon-jailed-providers/plugins/provider-agy@v<version>
   ```

   Without `@v<version>`, `update` takes the latest release that is not a prerelease. On an
   install of a `-rc` release that can be an older version.
4. Read "Upgrading" for every release you pass in [CHANGELOG.md](CHANGELOG.md), and change
   `config.yaml` as it says.
5. Verify the executables, see "Verify a release" in the [README](README.md). Compare the
   sha256 that `update` printed.
6. Check with `archon plugin list`: each plugin shows the new version and is not
   `unavailable`. Then run one small jailed workflow, such as the one in the README. That
   one calls a model.

## Roll back

Stop Archon, install the previous Archon version, then restore the backup. Move the current
home aside instead of deleting it: it holds read-only files, so `rm -rf` stops halfway.

```sh
mv ~/.archon ~/.archon.failed
cp -a ~/.archon.backup ~/.archon
```

This restores the plugins, their config and the database. Runs made since the backup stay in
`~/.archon.failed`.

To roll back only the plugins, run `archon plugin update <id>@v<previous version>`. Also
remove config keys that the older release does not know: it refuses unknown keys. For
example, 0.4.0 does not accept `supervisorPaths`, which 0.5.0 added.

## What refuses, and why

- **A copied executable.** A file in `~/.archon/plugins` without a receipt is refused:
  `exists but was not installed by archon plugin`. Move it away. Install only with
  `archon plugin add` and `update`, or, for a build of your own, with
  `scripts/install-local.ts` (it writes the receipt, and refuses the default `~/.archon`).
- **`add` over an install.** It says `is already installed`. Use `update`.
- **Both plugins on an old protocol.** `update` of one says that its executable
  `may belong to a plugin whose receipt cannot be read`, because the other plugin's receipt
  is unreadable too. Move the executables aside, as above.
- **An older Archon.** A release names the Archon versions it needs in its manifest, and the
  install is refused outside that range.
