import { loadRootEnv } from "@rakazo/core/node/load-root-env";

// fork: focus board. The entry imports this first, so `.env` is in `process.env` before any
// module reads a fork switch while it loads (the built-in tool list and handlers). ESM evaluates
// every import before the entry's own `loadRootEnv()` call.
loadRootEnv();
