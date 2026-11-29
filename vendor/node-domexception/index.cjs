// Drop-in replacement for the deprecated node-domexception polyfill.
// The real package is deprecated in every published version because
// Node.js >= 17 provides a native DOMException global.
const nativeDOMException = globalThis.DOMException;
if (!nativeDOMException) {
  throw new Error(
    "node-domexception: native DOMException global is missing; requires Node.js >= 17",
  );
}
module.exports = nativeDOMException;
