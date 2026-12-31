import type { ChatResult } from "@shared/chat-engine";
import type { ComputersState } from "@shared/computers";
import { subscribeAgentBoardChanged } from "../agent-board-signal";
import { onChatChanged, onChatEvent } from "../chat-engine/studio-panes";
import { codaraHome } from "../codara-home";
import { E2E_BACKGROUND } from "../e2e-background";
import { logMain } from "../file-log";
import { getTrustedMainWindow } from "../main-window-trust";
import { onStateSaved } from "../storage";
import { onStudioTerminalInventoryChanged } from "../terminal-bridge";
import { computersDir, ComputerHost } from "./host";
import { HostSwitch } from "./host-switch";
import { ComputerLinks } from "./links";
import { studioChats } from "./studio-chats";

const PUSH_DELAY_MS = 100;

/** This Studio's own computers: the ones it shows, and the ones it lets in. */
export class StudioComputers {
  readonly host: ComputerHost;
  readonly links: ComputerLinks;
  private readonly dir = computersDir(codaraHome());
  private readonly letIn = new HostSwitch(this.dir, (enabled) => this.listen(enabled));
  private pushing: NodeJS.Timeout | null = null;
  private listening: (() => void)[] = [];
  private started: Promise<void> | null = null;

  constructor() {
    const changed = () => this.push();
    const log = (line: string) => logMain("computers", line);
    this.links = new ComputerLinks({
      dir: this.dir, changed, log,
      chatEvent: (computerId, envelope) => this.send("computers:chatEvent", { computerId, envelope }),
    });
    this.host = new ComputerHost({
      dir: this.dir, changed, log, backend: studioChats().backend,
      // A test must never reach the network, nor the user's firewall prompt.
      ...(E2E_BACKGROUND ? { addresses: () => [{ address: "127.0.0.1", tailscale: false }] } : {}),
    });
    void this.start();
  }

  start(): Promise<void> {
    return this.started ??= (async () => {
      this.links.start();
      if (this.letIn.enabled) await this.listen(true);
    })();
  }

  resume(): void {
    this.links.retryAll();
    void this.host.refresh();
  }

  async setHost(enabled: boolean): Promise<ChatResult> {
    // A start that failed must not keep the user from turning it off.
    await this.start().catch(() => undefined);
    return this.letIn.set(enabled);
  }

  /** Follows this Studio's chats only while another computer may ask for them. */
  private async listen(enabled: boolean): Promise<void> {
    for (const stop of this.listening.splice(0)) stop();
    if (!enabled) return this.host.stop();
    // First: it hears of a changed workspace before the listeners below do.
    await studioChats().ready();
    const changed = () => this.host.overviewChanged();
    this.listening = [
      onChatEvent((envelope) => this.host.chatEvent(envelope)),
      onChatChanged(changed),
      subscribeAgentBoardChanged(changed),
      onStudioTerminalInventoryChanged(changed),
      onStateSaved(changed),
    ];
    await this.host.start();
  }

  state(): ComputersState {
    return { host: this.host.status(), guests: this.host.guests(), linked: this.links.list() };
  }

  private push(): void {
    this.pushing ??= setTimeout(() => {
      this.pushing = null;
      this.send("computers:state", this.state());
    }, PUSH_DELAY_MS).unref();
  }

  private send(channel: string, payload: unknown): void {
    const contents = getTrustedMainWindow()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send(channel, payload);
  }
}
