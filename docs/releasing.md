# Releasing

The package is [`@theoklitosbam7/verdict-kit`](https://www.npmjs.com/package/@theoklitosbam7/verdict-kit) on npm. A release starts when a maintainer pushes an annotated tag `vX.Y.Z` on a commit in `main`. The [release workflow](../.github/workflows/release.yml) then:

1. Runs the full CI workflow.
2. Checks that the tag equals `v` and the `package.json` version, and that the tagged commit is on `main`.
3. Packs the package once and runs `scripts/check-package.mjs` on that tarball.
4. Stages the same tarball on npm with a provenance statement. A version with a pre-release suffix, such as `1.2.0-rc.1`, gets the `next` dist-tag. Other versions get `latest`.
5. Creates a GitHub Release. The release notes are the message of the annotated tag.

A staged version is not public. It becomes public only after a maintainer approves it with 2FA.

## Release a version

1. Set the version and commit it on `main`:

   ```bash
   npm version 0.2.0 --no-git-tag-version
   git commit -am "chore(release): 0.2.0"
   git push origin main
   ```

2. Draft the release notes from the commits that change the package:

   ```bash
   git log --no-merges --format='- %s' v0.1.0..HEAD -- src policies templates config/routing package.json
   ```

   Edit the list for users: keep features, fixes, and breaking changes, and say what a user must change.

3. Create an annotated tag. Git opens an editor; the first line is the subject, and the rest is the release notes:

   ```bash
   git tag -a v0.2.0
   git push origin v0.2.0
   ```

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

   The release workflow runs CI and the package check, then fails at the npm step, because npm does not trust the workflow yet. This failure is expected for the first version only.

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
