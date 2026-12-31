# Other computers: their chats in your Studio (design)

See and use the workspaces and chats of another computer in your own Studio,
and run a small server on a computer without a screen. No account, no hosted
service: the two computers talk to each other, on the same network or over
Tailscale.

SSH machines ([machines-plan.md](./machines-plan.md)) stay what they are: your
terminals, running on a host. Here the agent, its sign-in and its chat live on
the other computer, and Studio is only a window on them. Closing Studio, or
losing the network, stops nothing there.

## What the user does

1. On the other computer:
   - with Studio: Settings, Machines, **Let other computers connect**, choose
     **Chat only** or **Full control**, **Create a link**;
   - without a screen: `npx codara-studio`, once it is on npm.
2. Copy the link it shows. It works once, for 10 minutes.
3. In your Studio: **+** in the sidebar, **Add a computer**, paste, **Connect**.

The computer then has a place in the sidebar, under its name, with its
workspaces and chats. `npx codara-studio service install` keeps a server
running after you log out.

T3 Code taught us the shape: a server on the far computer, one command that
prints one link, and a second command for the background service. We leave out
its account, its relay and plain HTTP on the local network.

## What the code already gives, and what it depends on

Checked with an esbuild import graph on 2026-12-29.

| Part | Needs Electron | Use |
|---|---|---|
| `chat-engine/engine.ts`, `registry.ts`, `store.ts`, all drivers | no | the server runs them unchanged |
| `chat-engine/engine-modules.ts` | through visuals | drivers move to `drivers.ts`, which does not |
| `chat-engine/launch.ts`, `launch-trust.ts` | yes: accounts, state, MCP server, hooks | the server has its own `prepare`, the one part the engine takes as a dependency |
| `binary-resolver.ts`, `path-reconstruction.ts`, `env-sanitize.ts` | no | shared |
| `remote-access/` identity, pairing, listener, frames | no | shared by both sides |
| `remote-access/rpc.ts`, `index.ts` | no, but they are the phone's | not used, see below |
| `ChatEngineApi` (`shared/chat-engine.ts`) | no | the Chat view takes any implementation of it |

**Why not the phone's session.** `RpcSession` gives a paired phone the whole
desktop: terminals, files, git, browser tabs. It has no levels, and its chat
methods shorten what they send. Adding levels to it would put every one of its
70 methods at risk. Computers therefore have their own small session with a
closed list of methods, each with the level it needs, and their own identity,
trust list and port. A paired phone gains nothing from this and a paired
computer never speaks the phone protocol. The parts below that are the same
code: Ed25519 identity, `PairedDeviceStore`, `PairingWindow`, `RemoteListener`
(Noise IK, silent to strangers, handshake limits) and the frame format.

## Protocol

One TCP connection, Noise IK, length-prefixed JSON (`computers/protocol.ts`).

- `hello` first, with the protocol number. The answer carries the level, the
  computer's name and the addresses it can be reached at now.
- `overview` is pushed when it changes: workspaces, chats with their state,
  and which agents can run.
- `chat.snapshot` starts following a chat. Its engine events follow as they
  are, so the same `applyChatEvent` builds the same view.
- Every engine event has a number. When a connection falls behind, events are
  left out, not queued without end. After a gap or a reconnect the view gets a
  number between two real ones, sees the gap and reads the chat again.
- A message has an id, and the engine never takes one id twice. If the
  connection drops while it is sent, the view says it may not have arrived.
- Both sides send an empty frame every 20 seconds and drop a connection that
  is silent for 60. A lost connection is tried again after 1, 2, 4 ... 60
  seconds, and at once when the computer wakes or the user asks.

## Trust

| Question | Answer |
|---|---|
| Who may connect | Only keys on the trust list. A link adds one key, once, within 10 minutes. Five wrong tries close it. |
| Is it the right computer | The link carries its public key. Noise IK fails for any other. |
| Who reads the traffic | Nobody else: encrypted and authenticated, also on a local network. |
| What listens | Nothing until it is turned on. Then only this computer's private and Tailscale addresses, each bound by itself. Never `0.0.0.0`, never a public address. |
| Tailscale | `100.64.0.0/10` is also used by phone networks, so it counts only when this computer has a Tailscale address itself. Phone pairing keeps refusing it. |
| Where keys are | `~/.codarastudio/computers/` (Studio) or `server/`, 0700, files 0600, written as the phone's are. |

**Levels** are chosen on the computer that is connected to, kept there and
checked there on every call.

- **Chat only**: see its workspaces and chats, open one that rests, send
  messages (no commands), stop, answer questions, and decline approvals and
  plans. It cannot allow them: who writes to an agent and also allows what it
  asks can run anything.
- **Full control**: also start new chats and close them, change model and permission
  mode, "always allow", rewind, trust a folder, and add a folder on a server.

Chat only is not a sandbox. A message asks an agent to act, and what the agent
may do without asking is the permission mode its owner chose.

A question can be a permission too: extensions of Pi and Oh My Pi, and tool
servers, ask with the same dialogs. So a driver marks the questions of the
agent's own ask tool (`fromAgent`: Claude, Codex, Grok), and a chat-only
computer can only decline any other. Pi has no such tool. Oh My Pi has one,
but sends it the same way as an extension's dialog, so it is not marked.

**What comes back is untrusted.** A computer that was taken over must not
reach the one that looks at it. Main rebuilds everything it receives from known
fields (`computers/clean.ts`): names lose control and direction characters,
pictures must be `data:` images, pane ids are dropped, pages
and MCP apps become a plain line. The Chat view gets no folder, so a path in an
answer opens nothing here.

## Stages

- **A**: this page.
- **B**: two computers with Studio.
- **C**: the server, its background service, the npm package.

Not in these stages: terminals, files, git and browser tabs of the other
computer, a relay for computers that share no network, Windows as a server.
