---
"@leejpsd/nextjs-cache-handler": patch
---

Docs and `init` output no longer call `cacheMaxMemorySize: 0` required for multi-instance correctness. With a custom `cacheHandler`, Next keeps no in-memory ISR cache of its own: the value is passed to the handler's constructor (this handler ignores it) and only sizes Next's built-in `'use cache'` store, which `cacheHandlers.default` replaces. Keeping `0` is harmless; it was never what made multi-instance reads consistent.
