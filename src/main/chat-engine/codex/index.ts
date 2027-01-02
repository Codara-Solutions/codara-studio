import { execFile } from "node:child_process";
import type { ChatDriver } from "../driver";
import { machineOutput } from "../machine";
import { codexCommand } from "./rpc";
import { CodexSession } from "./session";

/** The oldest release this driver has been run against; older ones lack calls it relies on. */
const MINIMUM = [0, 169, 0];
const VERSION = /^(?:codex-cli\s+)?(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?$/;

export const codexDriver: ChatDriver = {
  runtime: "codex",

  unsupported(binary, env, machine) {
    return new Promise(resolve => {
      let command: ReturnType<typeof codexCommand>;
      try {
        command = codexCommand(binary, ["--version"]);
      } catch (error) {
        return resolve((error as Error).message);
      }
      const answered = (error: unknown, stdout: string) => {
        const match = VERSION.exec(String(stdout).trim());
        if (!match) return resolve(error ? "Studio could not start Codex to check its version." : "Studio does not recognize this version of Codex.");
        const version = match.slice(1, 4).map(Number);
        const difference = version.map((part, index) => part - MINIMUM[index]).find(part => part !== 0) ?? 0;
        resolve(difference < 0 ? `Chat needs Codex ${MINIMUM.join(".")} or newer. You have ${version.join(".")}.` : null);
      };
      if (machine) void machineOutput(machine, command, env).then(output => answered(output === null, output?.split("\n").find(line => VERSION.test(line.trim())) ?? ""));
      else execFile(command.file, command.args, { env, timeout: 15_000, windowsHide: true }, answered);
    });
  },

  open: context => CodexSession.open(context),
};
