# Releasing

The package is [`@theoklitosbam7/verdict-kit`](https://www.npmjs.com/package/@theoklitosbam7/verdict-kit) on npm. A release starts when a maintainer pushes an annotated tag `vX.Y.Z` on a commit in `main`. The [release workflow](../.github/workflows/release.yml) then:

1. Runs the full CI workflow and the [OS matrix](../.github/workflows/os-matrix.yml) on macOS and Windows. A macOS failure stops the release. A Windows failure does not, because Windows is tested, not supported.
2. Checks that the tag equals `v` and the `package.json` version, and that the tagged commit is on `main`.
3. Packs the package once and runs `scripts/check-package.mjs` on that tarball.
4. Stages the same tarball on npm with a provenance statement. A version with a pre-release suffix, such as `1.2.0-rc.1`, gets the `next` dist-tag. Other versions get `latest`.
5. Creates a GitHub Release. The release notes are the message of the annotated tag.

A staged version is not public. It becomes public only after a maintainer approves it with 2FA.

A macOS runner can wait in a queue for several minutes, so a release can take longer than a push to `main`. If no macOS runner starts, cancel the run with `gh run cancel <run-id>`. Then, or after a macOS failure that the release does not cause, re-run the whole run with `gh run rerun <run-id>`. The publish job did not run, so the re-run stages the version once. A tag runs the `release.yml` of its own commit, so a later change to that file does not affect a release that has started. To release without the macOS gate, for example when a macOS-only failure cannot be fixed in time, remove `os-matrix` from `needs` of the `publish` job in a commit on `main`, tag that commit, and add `os-matrix` back in the next commit.

## Release a version

1. Set the version and commit it on `main`:

   ```bash
   npm version 0.2.0 --no-git-tag-version
   git commit -am "chore(release): 0.2.0"
   git push origin main
   ```

2. Draft the release notes. `release:notes` runs [git-cliff](https://git-cliff.org) with [`cliff.toml`](../cliff.toml). It lists the commits since the latest `v*` tag that are breaking changes, features, fixes, or performance changes and that change a shipped path (`src`, `policies`, `templates`, `config/routing`, `integrations`, or `package.json`):

   ```bash
   pnpm --silent release:notes > .git/RELEASE_NOTES.md
   ```

3. Create an annotated tag from the draft. Git opens the draft in an editor. Add a first line that summarizes the release, because the first line is the tag subject. Then rewrite the entries for users, and say what a user must change for each breaking change:

   ```bash
   git tag -a v0.2.0 -e -F .git/RELEASE_NOTES.md
   git push origin v0.2.0
   ```

   Git removes lines that start with `#` from a tag message, so do not use Markdown headings. The draft uses bold group labels instead.

4. Wait for the release workflow to finish, then approve the staged version with 2FA:

   ```bash
   npm stage list @theoklitosbam7/verdict-kit
   npm stage approve <stage-id>
   ```

   You can also approve it on npmjs.com, in the **Staged Packages** tab of the package. To inspect the tarball first, run `npm stage download <stage-id>`.

If the staged version is wrong, reject it with `npm stage reject <stage-id>`, delete the GitHub Release, and release a new patch version. Do not move or reuse a published tag.

## One-time setup

npm can only trust a workflow for a package that already exists, so the first version is published by hand.

1. In the GitHub repository settings, open **Environments**, create `npm`, and limit its deployment branches and tags to the tag pattern `v*`.

2. Add a tag ruleset for `v*` that blocks updates and deletions. Turn on release immutability in the repository settings.

3. Tag the first version on `main` and push the tag:

   ```bash
   git tag -a v0.1.0
   git push origin v0.1.0
   ```

   The release workflow runs CI, the OS matrix and the package check, then fails at the npm step, because npm does not trust the workflow yet. This failure is expected for the first version only.

4. Publish the first version from a clean clone at its tag. Use an npm account with 2FA enabled:

   ```bash
   git clone https://github.com/theoklitosBam7/tb-verdict-kit.git verdict-kit-release
   cd verdict-kit-release
   git checkout v0.1.0
   pnpm install --frozen-lockfile
   pnpm pack
   node scripts/check-package.mjs theoklitosbam7-verdict-kit-0.1.0.tgz
   npm login
   npm stage publish theoklitosbam7-verdict-kit-0.1.0.tgz
   npm stage list @theoklitosbam7/verdict-kit
   npm stage approve <stage-id>
   gh release create v0.1.0 --verify-tag --notes-from-tag --title v0.1.0
   ```

   This version has no provenance statement, because it was not built in CI.

5. When the next version is ready to release, trust the release workflow on npm. A new trusted publisher expires if it has no successful publish within 2 days, so do this just before you push the tag:

   ```bash
   npm trust github @theoklitosbam7/verdict-kit --file release.yml --repo theoklitosBam7/tb-verdict-kit --env npm --allow-stage-publish
   ```

   This allows the workflow to stage versions, but not to publish them directly.

6. On npmjs.com, open the package **Settings** and set publishing access to **Require two-factor authentication and disallow tokens**.
