// The always-on Remote Access listener, active only while the "Remote
// access" setting is enabled.
//
// Transport choice (per docs/remote-access.md, "Transport security"):
// two rungs share one identity keypair and one connection-routing path:
//
//   1. Direct TCP (LAN, and WAN when the router cooperates): a plain
//      net.Server wrapped per-connection in @hyperswarm/secret-stream's
//      NoiseSecretStream with the IK pattern. IK means the initiating phone
//      must already
//      know our public key (it pinned it at pairing), and we learn the
//      phone's static key from the handshake. The QR payload's addrs/port
//      point here. Production derives a small candidate sequence from the
//      persistent computer identity and binds the first available port, so a
//      collision cannot make Remote Access unavailable and paired phones can
//      rediscover the chosen port after a Studio process restart.
//   2. Codara relay (works from any network): Studio makes one outbound WSS
//      connection to our blind relay. The relay authenticates signed endpoint
//      identities and multiplexes opaque bytes; the phone and Studio still run
//      Noise IK end to end, so the relay cannot read application traffic.
//
// The silent-listener rule is enforced structurally in both rungs. On the
// relay rung admits only locally paired keys and then verifies that key again
// in Noise. On the TCP rung, Noise IK's responder never speaks first, so a
// port scanner reads zero bytes; after the handshake, streams
// from unknown keys are either handed to the pairing exchange (only while a
// pairing window is open) or destroyed without a single byte written.
//
import { createServer, type Server, type Socket } from "node:net";
import NoiseSecretStream from "@hyperswarm/secret-stream";
import { isPrivateOrLocalAddress } from "./pairing";
import {
  DEFAULT_REMOTE_RELAY_URL,
  RemoteRelayClient,
  type EncryptedPeerStream,
} from "./relay-client";

export type { EncryptedPeerStream } from "./relay-client";

export interface RemoteListenerOptions {
  keyPair: { publicKey: Buffer; secretKey: Buffer };
  // The authorization decision, consulted on every completed handshake and
  // before a relay tunnel is accepted.
  isAuthorized(publicKey: Buffer): boolean;
  // Streams from paired devices land here.
  onAuthorizedStream(stream: EncryptedPeerStream): void;
  // Streams from unknown keys land here ONLY while a pairing window is
  // open (listener.setPairingOpen(true)) and only from a local (loopback /
  // private / link-local) peer, or through the relay when allowsRelayPairing
  // says so; the pairing exchange decides their fate. All other strangers
  // never reach any callback. `promote` clears the short IK-unauthorized deadline
  // for this stream: the pairing exchange calls it once the device has proven
  // the pairing secret, handing the stream's remaining lifetime to the
  // desktop approval timer instead of the pre-auth reaper.
  // `viaRelay` marks one that did not come from the local network.
  onPairingCandidateStream(
    stream: EncryptedPeerStream,
    promote: () => void,
    viaRelay?: boolean,
  ): void;
  // Where a pairing candidate may come from. Default: isPrivateOrLocalAddress.
  acceptsPairingFrom?(address: string | undefined): boolean;
  // Whether an open pairing window also covers the relay. Default: never.
  allowsRelayPairing?(): boolean;
  // How many of the MAX_PENDING_HANDSHAKES one address may hold. Default: all.
  maxPendingPerAddress?: number;
  log(line: string): void;
  // TCP bind host. Default 0.0.0.0; the e2e harness narrows it to loopback.
  host?: string;
  // Exact TCP port override; 0 lets the OS pick. Tests and the interop harness
  // use this path, including explicit zero. Production leaves it unset.
  port?: number;
  // Ordered production bind candidates derived from the computer identity.
  // Used only when `port` is undefined. EADDRINUSE advances to the next one;
  // any other bind error still fails closed.
  portCandidates?: readonly number[];
  // Relay URL override. `false` disables it in local/hostile tests.
  relayUrl?: string | false;
  onRelayReadyChanged?(ready: boolean): void;
}

export interface RemoteListenerStartResult {
  port: number;
  relayReady: boolean;
}

// Pre-authentication resource limits. These exist because an accepted
// socket costs real memory BEFORE anyone has proved anything: the Noise
// layer allocates a buffer sized by a length the peer declares in its
// first three bytes (up to ~16 MiB), so an unauthenticated peer can turn 4
// bytes into megabytes. Nothing downstream can undo that, so the defence is
// to keep the number of unauthenticated sockets small and their lifetime
// short.
//
// Worst case with these numbers is roughly MAX_PENDING_HANDSHAKES x 16 MiB
// held for at most HANDSHAKE_DEADLINE_MS, which is survivable and transient
// rather than unbounded. The cost is that eight simultaneous hostile
// sockets can delay a legitimate pairing by a few seconds; the short
// deadline is what keeps that from becoming a lasting lockout.
const MAX_PENDING_HANDSHAKES = 8;
const HANDSHAKE_DEADLINE_MS = 5_000;
// Sockets that completed IK but are NOT authorized get their own, smaller
// budget with their own short deadline. Completing IK proves only that the
// peer holds SOME keypair: our responder key is not secret (it is in every
// pairing QR), so anyone can complete IK with a
// self-generated key. Such a stream is only ever a pairing candidate, and
// only while a pairing window is open, so beyond this small budget it is
// refused. This is what keeps IK-complete-but-unauthorized streams, each of
// which can pin a ~16 MiB secret-stream receive buffer, from accumulating up
// to the 64-socket server cap (~1 GiB) during a pairing window.
const MAX_IK_UNAUTHORIZED = 4;
const IK_UNAUTH_DEADLINE_MS = 10_000;
// Total accepted sockets, authenticated or not. Node destroys anything past
// this itself.
const MAX_CONNECTIONS = 64;
// Applied to established sessions instead of the handshake deadline: a
// paired phone may legitimately sit idle for a long time with a terminal
// open, so we reap dead peers with TCP keepalive rather than by wall clock.
const KEEPALIVE_DELAY_MS = 60_000;
// stop() must always settle. server.close() only fires its callback once
// every accepted connection has ended, so we destroy sockets first and then
// bound the wait regardless.
const STOP_CLOSE_TIMEOUT_MS = 2_000;
// A relay close is bounded for the same lifecycle reason as TCP shutdown.
const RELAY_CLOSE_TIMEOUT_MS = 3_000;

export class RemoteListener {
  private tcpServer: Server | null = null;
  private relay: RemoteRelayClient | null = null;
  private pairingOpen = false;
  private stopped = false;
  // Every accepted socket, authenticated or not, so stop() can destroy them
  // instead of waiting on peers that may never disconnect.
  private readonly sockets = new Set<Socket>();
  // Sockets that have not completed a handshake yet, with their deadline
  // timers. Kept separate from `sockets` because the pre-auth cap and the
  // deadline apply only to this set.
  private readonly pendingHandshakes = new Map<Socket, NodeJS.Timeout>();
  // Sockets that completed IK but are not yet authorized: pairing candidates
  // held under MAX_IK_UNAUTHORIZED with their own IK_UNAUTH_DEADLINE_MS. Only
  // ever populated while a pairing window is open.
  private readonly ikUnauthorized = new Map<Socket, NodeJS.Timeout>();

  constructor(private readonly options: RemoteListenerOptions) {}

  // While true, post-handshake strangers on the TCP rung are routed to the
  // pairing exchange instead of being dropped. The relay rung does the same
  // only when the user also turned on pairing from any network.
  setPairingOpen(open: boolean): void {
    this.pairingOpen = open;
  }

  // Whether this listener still holds a relay client. False after stop even
  // if the TCP half was wedged.
  isRelayActive(): boolean {
    return this.relay?.isActive() ?? false;
  }

  async start(): Promise<RemoteListenerStartResult> {
    if (this.tcpServer) throw new Error("listener already started");
    this.stopped = false;
    const port = await this.startTcp();
    const relayReady = await this.startRelay();
    return { port, relayReady };
  }

  // Always settles, and always tears the relay down. The TCP half is best
  // effort by construction: server.close() waits for every accepted
  // connection to end, so a peer that connects and then goes silent could
  // otherwise hold the whole shutdown (and with it the relay teardown, the
  // status update, and any future enable) open forever.
  async stop(): Promise<void> {
    this.stopped = true;
    const tcp = this.tcpServer;
    this.tcpServer = null;
    try {
      for (const timer of this.pendingHandshakes.values()) clearTimeout(timer);
      this.pendingHandshakes.clear();
      for (const timer of this.ikUnauthorized.values()) clearTimeout(timer);
      this.ikUnauthorized.clear();
      for (const socket of [...this.sockets]) {
        try {
          socket.destroy();
        } catch {
          // Already gone.
        }
      }
      this.sockets.clear();
      if (tcp) {
        // net.Server has no closeAllConnections (that is http.Server), so
        // the destroy loop above IS the mechanism. It is complete because
        // every accepted socket is tracked, and `stopped` was set first, so
        // anything accepted from here on is destroyed on arrival. The
        // bounded wait is the backstop for a socket that resists teardown.
        await withTimeout(
          new Promise<void>((resolve) => tcp.close(() => resolve())),
          STOP_CLOSE_TIMEOUT_MS,
        );
      }
    } catch (err) {
      this.options.log(`tcp teardown did not complete cleanly: ${(err as Error).message}`);
    } finally {
      const relay = this.relay;
      this.relay = null;
      if (relay) await withTimeout(relay.stop(), RELAY_CLOSE_TIMEOUT_MS);
    }
  }

  private async startTcp(): Promise<number> {
    // Presence, not truthiness, distinguishes an explicit test port of zero
    // from production's candidate sequence.
    const candidates =
      this.options.port !== undefined
        ? [this.options.port]
        : this.options.portCandidates && this.options.portCandidates.length > 0
          ? [...this.options.portCandidates]
          : [0];

    let lastError: Error | null = null;
    for (let index = 0; index < candidates.length; index += 1) {
      try {
        return await this.startTcpOnPort(candidates[index]);
      } catch (err) {
        lastError = err as Error;
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EADDRINUSE" || index === candidates.length - 1) throw err;
        this.options.log(
          `remote access port ${candidates[index]} is in use; trying the next stable candidate`,
        );
      }
    }
    throw lastError ?? new Error("No Remote Access TCP port candidate was available.");
  }

  private startTcpOnPort(port: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = createServer((socket) => this.onTcpConnection(socket));
      // Node destroys anything past this itself, so the accept queue cannot
      // be used to hold thousands of sockets open.
      server.maxConnections = MAX_CONNECTIONS;
      this.tcpServer = server;
      let settled = false;
      server.on("error", (err) => {
        if (!settled && !server.listening) {
          settled = true;
          if (this.tcpServer === server) this.tcpServer = null;
          reject(err);
          return;
        }
        this.options.log(`tcp listener error: ${(err as Error).message}`);
      });
      try {
        server.listen(port, this.options.host ?? "0.0.0.0", () => {
          if (settled) return;
          settled = true;
          const address = server.address();
          if (address && typeof address === "object") resolve(address.port);
          else {
            if (this.tcpServer === server) this.tcpServer = null;
            reject(new Error("tcp listener reported no address"));
          }
        });
      } catch (err) {
        settled = true;
        if (this.tcpServer === server) this.tcpServer = null;
        reject(err);
      }
    });
  }

  private onTcpConnection(socket: Socket): void {
    socket.on("error", () => {
      // A prober resetting mid-handshake is routine, not reportable.
    });
    if (this.stopped) {
      socket.destroy();
      return;
    }
    // Refuse a new unauthenticated socket while the pre-auth slots are
    // full. Silently, like every other refusal on this rung.
    if (this.pendingHandshakes.size >= MAX_PENDING_HANDSHAKES) {
      socket.destroy();
      return;
    }

    const { maxPendingPerAddress } = this.options;
    if (maxPendingPerAddress !== undefined
      && [...this.pendingHandshakes.keys()].filter(({ remoteAddress }) => remoteAddress === socket.remoteAddress).length >= maxPendingPerAddress) {
      socket.destroy();
      return;
    }

    this.sockets.add(socket);
    socket.on("close", () => {
      this.sockets.delete(socket);
      const timer = this.pendingHandshakes.get(socket);
      if (timer) {
        clearTimeout(timer);
        this.pendingHandshakes.delete(socket);
      }
      const authTimer = this.ikUnauthorized.get(socket);
      if (authTimer) {
        clearTimeout(authTimer);
        this.ikUnauthorized.delete(socket);
      }
    });

    // Hard deadline on the unauthenticated phase. This is the fix that
    // matters: without it a peer can connect, declare a large Noise frame,
    // and then simply stop sending, holding that allocation forever.
    const deadline = setTimeout(() => {
      this.pendingHandshakes.delete(socket);
      socket.destroy();
    }, HANDSHAKE_DEADLINE_MS);
    this.pendingHandshakes.set(socket, deadline);
    // Covers the peer that dribbles bytes to keep a socket technically
    // active; the deadline above covers the one that sends nothing.
    socket.setTimeout(HANDSHAKE_DEADLINE_MS, () => socket.destroy());

    // Responder side of Noise IK under our identity key. The handshake
    // itself proves the initiator holds a full keypair; whether that key is
    // TRUSTED is decided below, after `open`.
    const stream = new NoiseSecretStream(false, socket, {
      keyPair: this.options.keyPair,
      pattern: "IK",
    }) as unknown as EncryptedPeerStream & { on(event: "open", handler: () => void): void };
    stream.on("error", () => {
      // Handshake failures (wrong server key, garbage bytes) end silently.
    });
    stream.on("open", () => {
      clearTimeout(deadline);
      this.pendingHandshakes.delete(socket);
      if (this.stopped) {
        stream.destroy();
        return;
      }
      this.route(stream, socket);
    });
  }

  private async startRelay(): Promise<boolean> {
    if (this.options.relayUrl === false) return false;
    const relay = new RemoteRelayClient({
      url: this.options.relayUrl ?? DEFAULT_REMOTE_RELAY_URL,
      keyPair: this.options.keyPair,
      isAuthorized: this.options.isAuthorized,
      onAuthorizedStream: this.options.onAuthorizedStream,
      acceptsPairing: () => this.pairingOpen && this.options.allowsRelayPairing?.() === true,
      // No promote: the relay client sets no deadline after the handshake, so
      // the exchange's own frame and approval timers are the only ones.
      onPairingCandidateStream: (stream) =>
        this.options.onPairingCandidateStream(stream, () => undefined, true),
      onReadyChanged: (ready) => this.options.onRelayReadyChanged?.(ready),
      log: this.options.log,
    });
    this.relay = relay;
    try {
      return await relay.start();
    } catch (err) {
      // Relay failure degrades to LAN-only. The relay client owns its own
      // bounded reconnect loop, so a transient cloud/network outage heals
      // without restarting Studio or changing the Remote Access setting.
      this.options.log(`relay unavailable: ${(err as Error).message}`);
      return false;
    }
  }

  // Post-handshake routing for the TCP rung.
  private route(stream: EncryptedPeerStream, socket: Socket): void {
    const key = stream.remotePublicKey;
    if (this.options.isAuthorized(key)) {
      // Proven paired key: promote to an established session. An established
      // session may idle for hours with a terminal open, so swap the
      // handshake deadline for TCP keepalive: dead peers still get reaped,
      // live idle ones are left alone.
      socket.setTimeout(0);
      socket.setKeepAlive(true, KEEPALIVE_DELAY_MS);
      this.options.onAuthorizedStream(stream);
      return;
    }
    // Completing IK proved possession of SOME keypair, nothing more. An
    // unknown key is a pairing candidate only while a window is open.
    if (!this.pairingOpen) {
      // Unknown key, no pairing window: silence. No banner, no error frame.
      stream.destroy();
      return;
    }
    // A direct connection pairs on the same network only. Accept one from a
    // loopback, private, or link-local peer; a routable (off-LAN, VPN-public)
    // remote address is refused silently, so the documented "same network"
    // property is actually enforced rather than merely advertised.
    if (!(this.options.acceptsPairingFrom ?? isPrivateOrLocalAddress)(socket.remoteAddress)) {
      stream.destroy();
      return;
    }
    // It is still UNAUTHORIZED until it proves the pairing secret, so it stays
    // inside a small, short-lived budget rather than being promoted to a
    // keepalive session. Beyond the budget it is refused, silently.
    if (this.ikUnauthorized.size >= MAX_IK_UNAUTHORIZED) {
      stream.destroy();
      return;
    }
    const authDeadline = setTimeout(() => {
      this.ikUnauthorized.delete(socket);
      stream.destroy();
    }, IK_UNAUTH_DEADLINE_MS);
    this.ikUnauthorized.set(socket, authDeadline);
    // No keepalive: an unauthenticated pairing candidate is held on the short
    // leash above, not the hours-long idle budget a paired session gets.
    socket.setTimeout(0);
    // promote(): once the device proves the pairing secret, its remaining
    // lifetime belongs to the desktop approval window (up to a minute), not
    // the short pre-auth reaper. Clearing the deadline here is safe because
    // the socket stays in the budget (so it still counts, and its close
    // handler still removes it) and the approval timer in index.ts now bounds
    // it. A candidate that never proves the secret keeps the short deadline.
    const promote = () => {
      const timer = this.ikUnauthorized.get(socket);
      if (timer) clearTimeout(timer);
    };
    this.options.onPairingCandidateStream(stream, promote);
  }
}

// Resolves when `promise` settles or when the timeout elapses, whichever is
// first. Used so a shutdown step can never hang the lifecycle chain.
function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve();
    }, ms);
    void promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
    );
  });
}
