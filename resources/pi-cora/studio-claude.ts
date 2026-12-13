import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// A user command, never an agent tool. Claude Code runs interactively as
// installed. No Pi context, API adapter or subscription token crosses over.
export function registerStudioClaude(pi: ExtensionAPI, home: string): void {
  if (process.platform === "win32" || process.env.SPARK_PI_ISOLATED === "1") return;
  try {
    if (JSON.parse(readFileSync(join(home, "spark-preferences.json"), "utf8")).piSessionProfileId) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  pi.registerCommand("claude", {
    description: "Open Claude Code here. Exit Claude Code to return to this Pi session.",
    handler: async (args, ctx) => {
      if (!ctx.hasUI || !process.stdin.isTTY || !process.stdout.isTTY || !ctx.isIdle()) {
        ctx.ui.notify("Use /claude from an idle Pi terminal.", "warning");
        return;
      }
      if (args.trim() && args.trim() !== "resume") {
        ctx.ui.notify("Use /claude or /claude resume, then write your message in Claude Code.", "info");
        return;
      }
      const result = await ctx.ui.custom<number | null>((tui, _theme, _keys, done) => {
        tui.stop();
        let code: number | null = null;
        try {
          process.stdout.write("\x1b[2J\x1b[H");
          const child = spawnSync("claude", args.trim() ? ["--resume"] : [], {
            cwd: ctx.cwd, stdio: "inherit",
          });
          code = (child.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? 127 : child.status;
        } finally {
          tui.start();
          tui.requestRender(true);
          done(code);
        }
        return { render: () => [], invalidate: () => {} };
      });
      if (result === 127) ctx.ui.notify("Claude Code was not found on PATH.", "warning");
      else if (result !== 0) ctx.ui.notify("Claude Code closed early. Your Pi session is still here.", "warning");
    },
  });
}
