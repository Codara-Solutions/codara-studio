# Other computers

See and use the workspaces and chats of another computer in your own Studio.
The agents run on the other computer, with its files and its sign-ins. They go
on when you close Studio or lose the network.

It is off until you turn it on. There is no account and no server of ours.
Both computers must be on the same network, or both on
[Tailscale](https://tailscale.com).

## Connect two computers with Studio

1. On the other computer, open **Settings, Machines**. Turn on **Let other
   computers connect**, choose **Chat only** or **Full control**, and press
   **Create a link**. Copy the link.
2. On your computer, press **+** in the sidebar and choose **Add a computer**.
   Paste the link and press **Connect**.

The other computer now has a place at the end of the sidebar, with its
workspaces and chats. Studio connects again by itself after a break.

A link works once and for ten minutes.

## Connect a computer without a screen

The server needs Linux or macOS, Node.js 22.22 or newer, and an agent that is
installed and signed in (Claude Code, Codex, Grok, Pi, Oh My Pi or
Antigravity). It is not on npm yet, so build the package in this repository and
copy it to the server:

```sh
node scripts/build-server-package.mjs
npm pack ./out/server-package
scp codara-studio-*.tgz my-server:
```

On the server:

```sh
npm install -g ./codara-studio-*.tgz
cd ~/my-project
codara-studio
```

It shows a link with **full control**. For a link that can only chat, start it
with `codara-studio --chat-only`. Paste the link in **Add a computer** on your
computer. To add more
folders, open **Settings, Machines** there and use **Add folder**.

| Command | What it does |
|---|---|
| `codara-studio service install` | Keeps the server running after you log out, and shows a link. |
| `codara-studio service uninstall` | Stops and removes it. |
| `codara-studio link` | A link for one more computer. |
| `codara-studio status` | Folders, agents and connected computers. |
| `codara-studio remove <name or id>` | Does not let a computer in any more. `status` shows both. |

On Linux the service is a systemd user service. If your user may not stay
after a logout, the command says what to run with `sudo`. On a Mac it runs
while you are logged in on its screen. The service does not see keys you set
only in your shell: sign the agent in instead. A firewall on the server must
let your computer reach the port that `status` shows.

The server listens on every private address the computer has, a company VPN
included, and on its Tailscale address. `--address` limits it to one. Studio
listens the same way while **Let other computers connect** is on. Neither ever
listens on a public address.

A server with only a public address cannot be used directly: put Tailscale on
both computers.

## What the other computer may do

You choose it where the link is made, and that computer checks it on every
request.

| | Chat only | Full control |
|---|---|---|
| See workspaces and chats, send, stop, answer questions | Yes | Yes |
| Decline what an agent asks to do, or its plan | Yes | Yes |
| Allow it | No | Yes |
| Start and close chats, change model and permissions | No | Yes |

**Full control lets the other computer make agents run any command**, as you.
Give it only to your own computers.

With **Chat only**, what an agent asks to do must be allowed on the computer it
runs on, or from a computer with full control. The same goes for questions that
do not surely come from the agent itself: in Pi and Oh My Pi an extension can
ask for a permission that way, so there every question can only be declined.
Claude Code, Codex and Grok mark their own questions, and those stay answerable.
That does not help for a chat
that already may work without asking: it does what the message says. Commands
such as `/compact` and skills are refused too: a skill can be allowed beforehand
to run programs. An `@` arrives as `＠`, because
agents read the file named after an `@` without asking.

With **Chat only** a computer can also change, reorder and take back messages
that wait in a chat, yours included.

Remove a computer on either side in **Settings, Machines**. It is cut off at
once. Messages it already sent that still wait in a chat are answered.

What does not come over: terminals, files, git and browser tabs. For those,
use an SSH workspace. Going on with another agent, and going on by itself when a
usage limit resets, are set up on the computer the chat runs on.
