import { workerData } from "node:worker_threads";

switch (workerData) {
  case "browser": require("./browser/code/kernel-worker"); break;
  default: throw new Error("Missing QuickJS worker kind.");
}
