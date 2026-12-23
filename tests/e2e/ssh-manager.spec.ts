import { test, expect, type ElectronApplication } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "./agent-env";

// The SSH manager with made-up hosts in a throwaway home. Nothing is dialled:
// the config host's ProxyCommand prints what it was asked to reach and exits,
// and the codaracloud CLI is a script. Set CODARA_SSH_MANAGER_SHOTS to a
// folder to keep screenshots.

test.skip(process.platform === "win32", "The fixtures are shell scripts");

const CONFIG = `Host mac-build
  HostName build.example
  User builder
  HostKeyAlias build-key
  ProxyCommand echo "asked for %r@%h:%p" >&2; exit 3
Host studio-pilot
  HostName 192.0.2.41
  User dev
`;
const BOX = {
  id: "6f1c0000-0000-4000-8000-000000000001", name: "demo-box", client_slug: "acme",
  project_slug: "web", environment_slug: "dev", phase: "Sleeping", can_connect: true,
};

test("edit, hide and restore SSH config hosts without touching the file", async () => {
  test.setTimeout(90_000);
  const root = await mkdtemp(join(tmpdir(), "codara-ssh-manager-e2e-"));
  const [home, state, project, bin] = ["home", "state", "project", "bin"].map((name) => join(root, name));
  for (const dir of [join(home, ".ssh"), state, project, bin]) await mkdir(dir, { recursive: true });
  const config = join(home, ".ssh", "config");
  await writeFile(config, CONFIG, { mode: 0o600 });
  await writeFile(join(bin, "codaracloud"), `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify([BOX])}\nJSON\n`);
  await chmod(join(bin, "codaracloud"), 0o755);
  await writeFile(join(state, "spark-remote-hosts.json"), JSON.stringify([
    { id: "homelab", host: "192.0.2.10", port: 2222, username: "me", source: "manual" },
  ]));
  await writeFile(join(state, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-local", name: "project", cwd: project, color: "#34D3C3", workers: [] }],
    activeWorkspaceId: "ws-local",
  }));

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...cleanEnv(state),
        HOME: home,
        SSH_AUTH_SOCK: "",
        CODARA_E2E_BIN_CODARACLOUD: join(bin, "codaracloud"),
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.getByRole("button", { name: "New…", exact: true }).click();
    await page.getByRole("menuitem", { name: /SSH|remote/i }).click();
    const dialog = page.getByRole("dialog", { name: "SSH manager" });
    const shot = async (name: string) => {
      const dir = process.env.CODARA_SSH_MANAGER_SHOTS;
      if (dir) await dialog.screenshot({ path: join(dir, `${name}.png`), animations: "disabled" });
    };
    const row = (id: string) => dialog.getByRole("region", { name: id, exact: true });
    const more = (id: string) => dialog.getByRole("button", { name: `More actions for ${id}` }).click();

    const imported = row("mac-build");
    await expect(imported).toContainText("SSH config");
    await expect(imported).toContainText("builder@build.example:22");
    await expect(row("homelab")).toContainText("Added in Studio");
    await expect(imported.getByRole("button", { name: "Edit" })).toHaveCount(0);
    await more("mac-build");
    await expect(imported).toContainText("Your SSH config file is never edited.");
    await shot("list");

    await imported.getByRole("button", { name: "Edit" }).click();
    await expect(imported.getByLabel("Name")).toBeDisabled();
    await imported.getByLabel("Host", { exact: true }).fill("192.0.2.99");
    await imported.getByLabel("User", { exact: true }).fill("admin");
    await shot("edit");
    await imported.getByRole("button", { name: "Save host" }).click();
    await expect(imported).toContainText("admin@192.0.2.99:22");
    await expect(imported).toContainText("Edited in Studio");

    // The edit goes through the file's own ProxyCommand.
    await more("mac-build");
    await imported.getByRole("button", { name: "Test" }).click();
    await expect(page.getByText("Password for admin@192.0.2.99")).toBeVisible();
    await page.getByPlaceholder("Password", { exact: true }).fill("not-a-real-password");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(imported).toContainText("asked for admin@192.0.2.99:22", { timeout: 20_000 });
    await imported.getByRole("button", { name: "Undo edits" }).click();
    await expect(imported).toContainText("builder@build.example:22");
    await expect(imported).not.toContainText("Edited in Studio");

    await more("mac-build");
    await imported.getByRole("button", { name: "Remove" }).click();
    await expect(imported.getByRole("group")).toContainText("only hidden here");
    await shot("remove");
    await imported.getByRole("button", { name: "Cancel" }).click();
    await imported.getByRole("button", { name: "Remove" }).click();
    await imported.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(imported).toHaveCount(0);
    await dialog.getByRole("button", { name: "Hidden 1" }).click();
    await shot("hidden");
    await dialog.getByRole("button", { name: "Restore mac-build" }).click();
    await expect(imported).toBeVisible();
    await expect(dialog.getByRole("button", { name: /^Hidden/ })).toHaveCount(0);

    await more("homelab");
    await row("homelab").getByRole("button", { name: "Edit" }).click();
    await row("homelab").getByLabel("Port").fill("2200");
    await row("homelab").getByRole("button", { name: "Save host" }).click();
    await expect(row("homelab")).toContainText("me@192.0.2.10:2200");
    await more("homelab");
    await row("homelab").getByRole("button", { name: "Remove" }).click();
    await row("homelab").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(row("homelab")).toHaveCount(0);

    await dialog.getByRole("button", { name: "Codara Cloud boxes" }).click();
    await expect(dialog.getByRole("region", { name: "Codara Cloud boxes" })).toContainText("demo-box");
    await expect(dialog.getByRole("button", { name: "Connect" })).toBeEnabled();
    await shot("cloud");
    await dialog.getByRole("button", { name: "Add host" }).click();
    await expect(dialog.getByRole("checkbox", { name: "Use Tailscale SSH" })).toBeVisible();
    await dialog.getByRole("button", { name: "Keys" }).click();
    await expect(dialog).toContainText("No SSH keys in ~/.ssh yet.");
    await shot("keys");

    expect(await readFile(config, "utf8")).toBe(CONFIG);
  } finally {
    await app?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
