import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { decisionPolicy } from "./decision-policy.js";

// The decision policy extension, with each enforced check shown in Pi's working line and footer.
// Load this file instead of decision-policy.ts, not together with it.
export default function decisionStatusExtension(pi: ExtensionAPI) {
  decisionPolicy(pi, { status: true });
}
