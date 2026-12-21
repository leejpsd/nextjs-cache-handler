---
"@leejpsd/nextjs-cache-handler": patch
---

`'use cache'` handler: fewer payload copies. `set()` copies the stream's chunks into one Buffer once instead of twice. On a hit, `get()` streams a view over the decoded payload when that Buffer owns its whole allocation, and copies it otherwise (for example small Buffers from Node's shared pool). The stored format is unchanged.
