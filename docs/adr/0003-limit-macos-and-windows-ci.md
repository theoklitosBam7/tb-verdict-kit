# macOS and Windows CI runs only when it can catch a regression

GitHub macOS runners often wait in a queue. On 1 December 2026, both macOS package jobs for one commit were cancelled after 15 minutes without a runner, and commit `dbf895d` removed them. On 11 December 2026, the macOS job of the OS matrix started after 4 seconds for one push and after 5 minutes for the next one, while it ran for less than 2 minutes. For the third push, it got no runner and was cancelled after 15 minutes, so the run failed. Windows and Linux runners started within seconds. Linux therefore keeps the full checks on every push to `main` and every pull request, with Node.js 24 and the version in `.node-version`. The [OS matrix workflow](../../.github/workflows/os-matrix.yml) runs the build, the tests and the package check on macOS and Windows with Node.js 24 only. A push to `main` starts it only when the push changes a file that the install, the build, the tests or the package check read. Manual runs and releases also start it, and a newer run on the same ref cancels the previous one. A release runs the OS matrix but publishes without waiting for it, so a queued macOS runner cannot hold a release. A macOS failure still fails the run, and the maintainer checks it before approving the staged version. Windows is tested, not supported: its job runs, but a failure does not fail the run, because the setup tests, signal exit codes, file modes and device paths do not work on Windows yet.

## Considered options

- **Run macOS on every push, as a package job for each Node.js version.** This was the setup before `dbf895d`. It tests the most, but every push waited for one or two macOS runners, and some pushes got no runner at all.
- **Run no macOS or Windows CI.** This removes the queue, but a regression on macOS reaches a release without a check, and nobody sees the Windows gaps.
- **Run macOS and Windows only on release and manual dispatch.** This waits for a macOS runner only before a release. But a regression shows up only at release time, when it is most expensive to fix.
- **Make Windows supported now.** This needs portable setup tests, Windows signal handling and Windows file modes, which is larger than the CI change.
- **Make the publish job wait for macOS.** No version would be staged before macOS passes. But on 11 December 2026 one of three pushes got no macOS runner at all, so a release would often stop until someone re-ran it. Staging is not publishing: a maintainer still approves each version with 2FA, after the macOS result is known.

## Consequences

- A staged version can fail on macOS. [docs/releasing.md](../releasing.md) tells the maintainer to check the macOS job before approving the version, and how to re-run that job.
- When a change adds a file that the install, the build, the tests or the package check read, add its path to the `paths` filter of the OS matrix workflow, or macOS can miss a regression.
- [docs/compatibility.md](../compatibility.md) lists the known Windows gaps. To make Windows supported, fix those gaps, remove `continue-on-error` from the Windows job and change its row in that table.
