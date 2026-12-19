import { workerData } from "node:worker_threads";

// Both isolated workers embed the same QuickJS WebAssembly image. Bundle
// it once, loading only the selected entry and its message handler per thread.
switch (workerData) {
  case "workflow": require("./orchestration/workflow-sandbox-worker"); break;
  case "browser": require("./browser/code/kernel-worker"); break;
  default: throw new Error("Missing QuickJS worker kind.");
}
