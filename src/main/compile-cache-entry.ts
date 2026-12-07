// Main's first entry: turn on V8's compile cache (compile-cache.ts), then load
// the real main, boot.js, built from index.ts. On the next start V8 reads
// boot.js's compiled code from the cache instead of compiling it again.

import { enableMainCompileCache } from "./compile-cache";

enableMainCompileCache();
// Indirect path keeps Rollup from merging boot.js back into index.js so the
// compile cache above is active before V8 compiles the main bundle.
const mainBootModule = "./boot.js";
require(mainBootModule);
