# Contributing

Pull requests are welcome. For a larger change, open an issue first.

## Setup

You need [Bun](https://bun.sh), version 1.4.5: the build and its tests refuse another one,
because the third-party notices name that release's sources (see `scripts/notices.ts`). The tests also need `python3`, for their stand-in supervisor.

```sh
bun install
```

## Checks

Run all of them before you open a pull request:

```sh
bun run type-check    # tsc --noEmit
bun run lint          # biome check .
bun run test          # unit tests (src/) and conformance tests (test/)
bun run validate      # all three
```

`bun run format` applies Biome formatting. The tests use stub CLIs and stub supervisors, so they
need no bubblewrap and no model access. CI runs the same checks on every pull request, and
two tests you can run when you have the parts: `test/real-supervisor.test.ts` and
`test/archon.test.ts` (see the comment at the top of each).

## Releases

1. In one pull request: set the version in `package.json` and `src/version.ts` (the version
   both plugins report; their `archon-plugin.json` has none), rename `## Unreleased` in
   `CHANGELOG.md` to `## X.Y.Z` (or `## X.Y.Z-rc.N`), and set the `@vX.Y.Z` pin in the
   README's "Install" section.
2. Merge it. Tag the commit on `main` with `vX.Y.Z` or `vX.Y.Z-rc.N` and push the tag.

`.github/workflows/release.yml` does the rest and publishes a `-rc` tag as a prerelease. Its
`build` job also runs on every pull request and publishes nothing. Do not build or upload
release files by hand: they would have no attestation.

## Commits

Use conventional commit subjects, for example:

```text
feat(claude-cli): add api-key and subscription-relay auth modes
fix(jail): never follow links or block on files in the capture root
docs: name the upstream PR that hands ARTIFACTS_DIR to AI turns
release: 0.3.0
```

Keep the subject short and say what changed in the body when it is not obvious.

## Pull requests

- Branch from `main` and keep the change focused.
- Add or update tests with the code.
- Update the README when a config key, a `sandbox` key or a command changes.
- Do not commit credentials, personal paths or local data.

By contributing you agree that your work is released under the [MIT license](LICENSE).
