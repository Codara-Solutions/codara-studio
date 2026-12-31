# codara-studio

Use the agents of a computer without a screen from
[Codara Studio](https://github.com/Codara-Solutions/codara-studio) on your own
computer: a server, a build machine, a small box at home.

It is not on npm yet: whoever takes the name there is not us. Build and install
it as [Other computers](https://github.com/Codara-Solutions/codara-studio/blob/main/docs/other-computers.md)
shows, then:

    codara-studio

Run it in your project's folder. It shows a link. In Studio on your computer,
press **+** in the sidebar, choose **Add a computer** and paste it. Your agents
(Claude Code, Codex, Grok, Pi, Oh My Pi or Antigravity) run on the server, with
the sign-in they have there. They go on working when you close Studio.

    codara-studio service install     keep it running after you log out
    codara-studio link                a link for one more computer
    codara-studio status              folders, agents, connected computers
    codara-studio remove <name or id> do not let a computer in any more

It needs Linux or macOS and Node.js 22.22 or newer. Both computers must be on
the same network, or both on [Tailscale](https://tailscale.com). It never
listens on a public address. The connection is encrypted, a link works once and
for ten minutes, and nothing goes through a server of ours.

A computer with full control can make agents run any command there, as the user
who started the server. `--chat-only` gives a link that can only use chats that
exist, and cannot allow what an agent asks to do. A chat that already works
without asking does what its messages say.
