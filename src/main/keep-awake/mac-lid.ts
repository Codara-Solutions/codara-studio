import { execFile, execFileSync } from "node:child_process";
import type { KeepAwakeBattery } from "@shared/keep-awake";

// Keeps a Mac laptop running with its lid closed, without admin rights and
// without pmset: IOKit's kPMSetClamshellSleepState tells the kernel not to
// sleep on a closed lid. The selector is in Apple's IOPMLibDefs.h; caffeinate
// and the sleep assertions cover idle sleep only.
//
// The kernel keeps the setting when the process that made it ends, so it has
// to be put back. A child does that: it waits on a pipe whose write end only
// Codara holds, so a quit, a crash or a kill all end the wait. It ignores the
// signals a whole process group gets, or it could go before it has put the
// setting back. A restart of the Mac clears the setting in any case.

export const MAC_LID_COMMAND = "/bin/sh";

const HELPER = `
ObjC.import("Foundation");
ObjC.bindFunction("dlopen", ["void *", ["char *", "int"]]);
ObjC.bindFunction("IOPMFindPowerManagement", ["unsigned int", ["unsigned int"]]);
ObjC.bindFunction("IOConnectCallScalarMethod", ["int", ["unsigned int", "unsigned int", "void *", "unsigned int", "void *", "void *"]]);
function run() {
  $.dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", 1);
  const power = $.IOPMFindPowerManagement(0);
  // One 64-bit number, 1 or 0, as its bytes in base64.
  const set = (value) => $.IOConnectCallScalarMethod(power, 12, $.NSData.alloc.initWithBase64EncodedStringOptions($(value), 0).bytes, 1, $(), $());
  if (!power || set("AQAAAAAAAAA=") !== 0) throw new Error("the system refused the lid setting");
  const pipe = $.NSFileHandle.fileHandleWithStandardInput;
  while (pipe.availableData.length > 0) set("AQAAAAAAAAA=");
  set("AAAAAAAAAAA=");
}`;

export function macLidArgs(): string[] {
  return ["-c", `trap "" HUP INT TERM; exec /usr/bin/osascript -l JavaScript -e "$1"`, "codara-lid", HELPER];
}

export function macHasLid(): boolean {
  try {
    return execFileSync("/usr/sbin/ioreg", ["-r", "-k", "AppleClamshellState", "-d", "1"], { encoding: "utf8", timeout: 2_000 }).includes("AppleClamshellState");
  } catch {
    return false;
  }
}

/** `pmset -g batt` output, or null without a battery. */
export function parseMacBattery(text: string): KeepAwakeBattery | null {
  const level = /InternalBattery[^\n]*?(\d{1,3})%/.exec(text);
  if (!level) return null;
  // A charger too weak for the load still lets the battery run flat.
  return { onBattery: /drawing from 'Battery Power'/.test(text) || /;\s*discharging/.test(text), level: Math.min(100, Number(level[1])) };
}

/** Answers with the last reading and asks for the next one; `onChange` follows when it differs. */
export function macBatteryReader(onChange: () => void): () => KeepAwakeBattery | null {
  let last: KeepAwakeBattery | null = null;
  let asking = false;
  let askedAt = 0;
  return () => {
    // Busy agents refresh the hold twice a second; a battery moves slower.
    if (!asking && Date.now() - askedAt >= 10_000) {
      asking = true;
      askedAt = Date.now();
      execFile("/usr/bin/pmset", ["-g", "batt"], { timeout: 5_000 }, (error, stdout) => {
        const next = error ? last : parseMacBattery(stdout);
        const changed = next?.level !== last?.level || next?.onBattery !== last?.onBattery;
        last = next;
        if (changed) onChange();
        asking = false;
      });
    }
    return last;
  };
}
