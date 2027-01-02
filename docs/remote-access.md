# Remote access

Remote access lets the Codara phone app watch and drive this computer: follow
Cora runs and answer their questions, edit boards, browse files and git,
open terminals, and get notifications, on your wifi or
from anywhere. It is off until you turn it on. This page starts with how to
use it and what a paired phone is allowed to do, then describes the security
design for anyone reviewing or changing it. The code is in
`src/main/remote-access/`, and the wire types shared with the phone are in
`src/shared/remote-access.ts`.

## Pairing a phone

1. Open Settings, **Remote access**, and switch it on.
2. Click **Pair a device**. A QR code appears; it is valid for two minutes and
   works once.
3. Scan it with the Codara app. Your phone must be on the same local network
   for this step.
4. Codara shows the phone's name and a short code. Check that the code
   matches the one on the phone, then click **Approve**.

The phone now appears under **Paired devices**. Revoking it there ends its
live sessions immediately and permanently. Turning remote access off stops
the listener and the relay connection.

## What a paired device can do

A paired phone can:

- list and add workspaces, with each worktree under its project, its pull
  request and what its agents are doing, and browse, read, create, rename, move and delete
  files in them. A phone cannot add the home folder itself, a disk root,
  Codara's own folder, or a folder where apps keep settings and sign-ins
  (the dot folders in your home folder, such as `~/.ssh`, and `~/Library` or
  `AppData`). Add those on the computer if you really need them. With
  `newFolder`, `workspaces.add` first makes an empty folder of that name in
  `path`, under the same rules. An older Studio ignores `newFolder` and adds
  `path` itself, so a phone offers it only when `chats.overview` has `groups`;
- read git status and history, and work with GitHub pull requests and issues
  (review, publish, merge, auto-merge);
- follow Cora runs, send messages, stop, resume and undo, and edit a run's
  board;
- use Chat as you do in Studio: see every chat, also the ones that rest, open
  or start one (in a new worktree too), follow it live, send messages with
  pictures, stop a turn, answer approvals and questions, change the model,
  thinking and permissions, take back a waiting message, compact and close,
  and trust a folder. The phone app must have the screens for it;
- open, attach to and type into terminals (up to eight per device): a shell,
  or Claude Code, Codex, Grok, Pi, Oh My Pi or Antigravity (as the phone app
  offers them), new or resuming a past session of that workspace. Studio
  picks the command, and it is the one the desktop's pane menu runs, so
  Claude Code starts with `--dangerously-skip-permissions` and Codex and Grok
  with `--yolo`, as they do on the desktop;
- see and type into the terminals open in Studio, including the ones you run
  an agent in, and close them. Terminals of SSH workspaces and Cora's workers
  are left out. Closing one whose agent is working or waiting for you needs a
  second, explicit confirmation;
- list, view, open and close browser preview tabs (`http` and `https` only)
  of local workspaces;
- search past agent sessions of the local workspaces. Sessions from SSH
  hosts and from folders outside every workspace are left out; Antigravity
  conversations that recorded no folder are included;
- read and change Capability Center items, Cora memory and profiles;
- receive notifications.

There are no permission tiers yet: a paired device has the same authority as
the desktop UI, never more. Treat pairing like handing someone your unlocked
laptop. Messages to Cora are limited to 20 at once per phone, then one every
3 seconds; a phone over the limit keeps the message queued and sends it a
little later. See also the security section of
[the September 2026 review](./reviews/2026-09-codebase-review.md#4-security).

## Identity and pairing

- The desktop has a static Noise identity in `~/.codarastudio/remote/` (the
  directory is mode 0700 and the private key 0600, written through exclusive,
  no-follow staging files).
- The QR code carries a 32-byte, single-use pairing secret that expires after
  2 minutes.
- Pairing requests are accepted only from loopback or private (RFC 1918)
  addresses, and only after you approve the device and its fingerprint in the
  app.
- **Pair from any network** (Settings, Remote access; off by default) also
  accepts them through the relay, only while a pairing code is on screen. The
  secret and the approval stay the same, but anyone who sees the code, for
  example in a screen share, can then ask from anywhere: compare the
  fingerprint before you approve.
- Once paired, the device's public key is stored. Revocation is immediate and
  survives restarts.

## Transport security

- **Local network:** a TCP listener on a stable port (`stable-port.ts`)
  speaking Noise IK pinned to the desktop's static key (`listener.ts`).
  Unauthenticated connections get a short handshake deadline.
- **Relay:** when the phone is away from the local network, both sides
  connect to the Codara relay over TLS (`relay-client.ts`). The relay only
  forwards ciphertext: a tunnel is accepted only when the claimed peer is
  paired (or pairing, see above) and the Noise-derived key matches, and payloads stay end-to-end
  encrypted. Once authenticated, Studio expects a relay heartbeat at least
  every 60 seconds.
- **Reconnecting:** the phone app gives the local network a 350 ms head start,
  then races the relay; the first pinned Noise handshake to succeed wins and
  the other attempts are cancelled. First-time pairing
  races the relay only when the code says it may.
- **Relay ownership:** before replacing a silent Studio connection, the relay
  probes it for two seconds, and a responsive Studio keeps its connection.
  Late frames from recently closed phone streams are ignored, so a cancelled
  phone cannot disconnect other sessions.

## Application protocol

`rpc.ts` defines the versioned, length-prefixed JSON protocol spoken inside the
encrypted stream, and `production.ts` binds it to the app's live services.

- Inbound limits: 1 MiB per frame, 32 requests in flight, a 4 MiB write
  backlog, 8 terminals per device (`rpc.ts`, `terminal-leases.ts`), and a
  `cora.send` budget per device (`device-rate-limit.ts`, owned by the
  service so reconnecting does not refill it).
- Terminals are launched from a profile name (`shell`, `claude`, `codex`,
  `grok`, `pi`, `omp`, `antigravity`); no command line crosses the wire.
  `terminal-launch.ts` maps each profile to the desktop's own launch command,
  and `session-search-remote.ts` checks that a session to resume belongs to
  the workspace (and, for Claude, to the active account). The window then
  refuses a session that a running or sleeping pane has open, before it makes
  a tab, and the phone shows the reason. Resuming Antigravity also requires
  a successful conversation lock check on the desktop (Linux or macOS).
  Windows supports starting a new Antigravity conversation.
- A Studio terminal has `closeable: false`: `terminal.close` only detaches the
  phone, because shipped phones use it to hide a terminal and replay it after
  a reconnect. One with `desktopCloseable: true` also takes
  `terminal.closeDesktop` (`terminalId`, `attachmentId`, optional `force`),
  which closes the pane on the computer. It answers `{ closed: true }`, or
  `{ closed: false, reason: "working" | "waiting" }` when that would stop a
  busy agent; send `force: true` once the user confirms.
- `preview.open` and `preview.close` share the preview budget per device;
  `sessions.search` has its own. A search hit marked `kept` can be found but
  not resumed: the agent deleted its transcript. If a hit includes
  `relativeCwd`, pass it as `cwd` to `terminal.create` with that workspace.
  The desktop checks the folder again before launching the agent.
- Agents in Chat are reached with `chats.list`, `chats.read`, `chats.send`,
  `chats.stop` and `chats.respond` (`engine-chats.ts`), and `chats.changed`
  names the chats to read again. An approval too large for a frame is counted, not
  shortened: it is answered on the computer. `chats.send` shares the
  `cora.send` budget.
- A phone that shows Chat as Studio does uses these instead (`phone-chats.ts`;
  the types are in `src/shared/chat-engine.ts` and `phone-chats.ts`). They work
  without "Let other computers connect" and share its code (`computers/`):

  | Method | Answer |
  | --- | --- |
  | `chats.overview {}` | `{ workspaces, groups, railOrder, chats, settled, agents }`: every workspace with its colour, icon, folder, branch, the project a worktree hangs under and whether it is merged, the folders and the order of the rail, every chat, the ones that rest too, the keys of those the user settled in the Agents view, and what a new chat of each agent can start with. A chat with a tab has a `mention`, the name and link a message to another agent holds |
  | `chats.open { key, wake? }` | `{ chatId }`; wakes a chat that rests. An agent's own session (`as-` key) is only read, unless `wake` |
  | `chats.start { once, workspaceId, runtime, settings?, newWorktree? }` | `{ key, chatId }`; the same `once` is the same chat |
  | `chats.trust { workspaceId }` | `{}`; after the error `needs-trust`, then start again with the same `once` |
  | `chats.follow { chatId }` | `{ snapshot, pendingOnComputer }`, and `chats.event` from now on |
  | `chats.unfollow { chatId }` | `{}` |
  | `chats.earlier { chatId, itemId }` | `{ items, earlier }`; the ones before that item |
  | `chats.post { chatId, clientId, text, imageIds?, skill?, steer? }` | `{ delivery }`; the same `clientId` is sent once |
  | `chats.configure { chatId, settings }` | `{}` |
  | `chats.unqueue { chatId, queuedId, once }` | `{ text, skill?, imageCount? }`; its pictures do not come back |
  | `chats.children { chatId }` | `{ children }`: the agents this chat started, each in a chat of its own. Its `id` is the key for `chats.open` |
  | `chats.visual { visualId, theme, at? }` | `{ text, size, version }`: a page, chart, diagram or gallery as one HTML page, in parts. An MCP App comes as JSON (`PhoneMcpApp`), and the phone is its host. `at` is where to go on. An agent wrote it: show it only in a sandboxed frame without an origin, and refuse every navigation |
  | `chats.picture { chatId, itemId, imageId, full?, at? }` | `{ text, size, version }`: a picture of a message as a data URL, in parts as above. Small, unless `full` |
  | `chats.app { chatId, visualId, tool, args, approved?, once? }`, or with `uri`, or with `context` | `{ value }`: what an MCP App asks of its own server. A tool that may change something answers `{ kind: "ask" }` until the user approved that call, and then needs `once` |
  | `chats.limits {}` | `{ accounts }`: what every subscription has used of its limits |
  | `chats.load {}` | `{ cpu, memory, gpu? }`: how busy the computer is, in percent |
  | `chats.useAccount { accountId }` | `{}`; new chats of its agent use that account, as when it is picked in Studio. Antigravity has only one |
  | `chats.files { chatId?, workspaceId?, query }` | `{ files }`: what "@" and these letters can name in the folder of that chat, else of that workspace. Names only. `chats.post` attaches what the text names |
  | `chats.commands { workspaceId, runtime }` | `{ commands }`: what "/" can name in a chat that has not started, from a running chat of that agent in the repository, else what Studio last saw it offer |
  | `chats.secret { chatId, secretId, value }` | `{}`; saves what the user typed for the `secret` of a notice in the file it names, or skips it with null. The value is in no chat, log or answer |
  | `chats.compact { chatId }` | `{}` |
  | `chats.close { key, force? }` | `{}`; closes its tab. Refused while the agent works, unless forced |
  | `chats.settle { key, settled }` | `{}`; puts it under Settled in the Agents view, or takes it out. New work takes it out too |

  Pictures go through `files.imageUpload.*`, whose `finish` also answers with an
  `imageId` for `imageIds`. Each `chats.event { envelope }` has the next `seq`.
  Any other `seq` above the last one, a fraction too, means that events were
  left out, because one was too large or the phone fell behind: call
  `chats.follow` again. After `chats.changed`, call `chats.overview` again. All
  of them share a budget per device; `chats.post` also spends `cora.send`'s.
- Mutations carry idempotency keys recorded in a ledger
  (`mutation-ledger.ts`), so a retry over a flaky link never applies twice.
- Notifications reach the phone through `phone-notify.ts`, which bridges the
  app's notification pipeline (`src/main/notify/`) to paired devices with
  delivery receipts.

## Running the relay

The relay's code is not in this repository. It must run as a single replica
until connection routing has shared ownership. Its aggregate `relay_metrics`
logs report active connections and sessions, forwarded bytes, slow receivers,
buffer high-water marks and accept latency; it never inspects application
messages.

For the full list of files Codara keeps for remote access, see
[on-your-machine.md](./on-your-machine.md).
