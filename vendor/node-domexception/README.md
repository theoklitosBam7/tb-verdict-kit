# node-domexception (local stub)

`fetch-blob@3.2.0` (reached through `pi-coding-agent` → `@google/genai` →
`google-auth-library` → `gaxios` → `node-fetch` → `formdata-polyfill`) depends
on the `node-domexception` polyfill, and every published version of that
package is deprecated. The polyfill only matters on Node.js < 17; on the
Node versions this repository supports the native `globalThis.DOMException`
is always present.

This package is a pass-through to the native global. `pnpm-workspace.yaml`
redirects every `node-domexception` dependency in the tree here with an
`overrides` entry, which removes the deprecation warning on fresh installs.

Nothing upstream currently removes the dependency (`gaxios` 7.3.1 here,
8.x latest, and `@google/genai` 3.6.1 still use `node-fetch@3`), so revisit
this stub when the chain drops `node-fetch` or `fetch-blob` ships a release
without the polyfill.
