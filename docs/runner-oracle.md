# Set up a server for your subscriptions (Oracle Cloud, free)

A ChatGPT subscription can sit on councils through the official `codex` CLI,
and that login has to live on a machine that stays on. This guide gets you a
free one on Oracle Cloud. Everything works from a phone: Oracle's console has
**Cloud Shell**, a terminal in the browser.

You use the terminal **once**, to paste one command. Signing in to ChatGPT and
choosing models happen in the control panel.

Time: about 15 minutes. Cost: $0 on Oracle's Always Free tier.

> **Gemini:** Google stopped serving Gemini CLI to Google AI Pro/Ultra and free
> accounts on 2026-06-18. Add Gemini with a free AI Studio key instead, in the
> panel under **Connections → API keys**. No server needed.

## 1. Create the server

1. Sign up at **cloud.oracle.com**. A card is asked for identity checks, but
   Always Free resources aren't charged. **Home region:** pick the nearest one
   in a country where ChatGPT is available. It can't be changed later, and
   Always Free servers can only be created there.
2. Menu → **Compute → Instances → Create instance**.
3. **Image:** Canonical Ubuntu 24.04.
4. **Shape:** *Ampere* `VM.Standard.A1.Flex` (1 OCPU, 6 GB), Always Free. If it
   says "out of capacity", use the AMD `VM.Standard.E2.1.Micro` instead (also
   Always Free, 1 GB; the setup adds swap). After switching shape, check the
   image is still the regular x86 Ubuntu 24.04, not aarch64.
5. **SSH keys:** choose **Generate a key pair** and **save the private key**.
   If you paste your own public key instead, paste exactly one line; the review
   page may show a shortened preview (`ssh-rsa AA...`) after it, which is only
   display. Keys can't be changed after the server is created.
6. Leave networking as is (public IP, only SSH allowed in) and **Create**.

## 2. Connect

Open **Cloud Shell** (the `>_` icon at the top), upload the private key (Cloud
Shell menu → Upload), then:

```sh
chmod 600 ~/ssh-key-*.key
ssh -i ~/ssh-key-*.key ubuntu@<public-ip>
```

- `Permission denied (publickey)` right after creating the server: wait two
  minutes (the key is installed during first boot) and try again.
- Pasted commands showing `^[[200~` in front: run
  `bind 'set enable-bracketed-paste off'` once, then paste again.

## 3. Paste the setup command

In the control panel: **Connections → Add a server**, give it a name (e.g.
`oracle-vm`) and tap **Create setup command**. Copy the command it shows
(it contains the server's token and is shown once) and paste it into the SSH
session. It looks like:

```sh
curl -fsSL https://<your-hub>/install.sh | sudo OC_RUNNER_TOKEN=ocr_... bash
```

It adds swap on small machines, installs a pinned Node.js 22 release (checked
against its published SHA-256), a pinned Codex and its sandbox, creates a
`counselor` user, downloads the runner (checked against the hash the hub put
in the script), installs it as a service that starts on boot, and connects it
to your hub. It ends with
`connected as "oracle-vm", offering: codex (not logged in)`.

**Claude Code too?** Add `OC_CLIS=codex,claude-code` after `sudo` (or
`OC_CLIS=claude-code` for Claude only), then sign in on the server with
`sudo -iu counselor claude auth login`. Whether using your Claude or ChatGPT
plan this way fits the provider's terms is your decision; check them first.

## 4. Sign in and pick models (in the panel)

1. **Connections:** your server shows up online. Tap **Sign in with ChatGPT**.
   The panel shows a link and a code: open the link, sign in to ChatGPT and
   enter the code. If ChatGPT says device code sign-in is off, turn it on under
   ChatGPT **Settings → Security** and start again.
2. **Pick models:** choose models (for example GPT-6.2-Astra, Sol, Luna) and a
   reasoning effort for each. Add the same model twice with different efforts if
   you like.
3. **Council:** order them, choose which sit on the default council, and change
   efforts any time. The top default counselor writes the synthesis.

## Updating

Paste this on the server any time (it keeps the token, the logins and your
choice of CLIs; versions move only when the hub pins new ones):

```sh
curl -fsSL https://<your-hub>/install.sh | sudo bash
```

The panel shows the exact command under **Connections → Add a server**.

## Troubleshooting

```sh
sudo journalctl -u open-counselor-runner -n 30 --no-pager
```

- `hub refused this runner: 4001`: the token was revoked or mistyped. Create a
  new setup command in the panel and paste it.
- `hub refused this runner: 4002`: the runner is older than the hub. Run the
  update command above.

## How it's kept safe

- **Outbound only.** The runner connects to the hub; nothing on the server
  listens for connections.
- **Answer-only CLI.** Each answer runs in a fresh empty folder, with Codex in
  its read-only sandbox.
- **Credentials never leave the server.** The ChatGPT login stays in Codex on
  the server. The runner's token is hidden from the CLI, and every value in the
  CLI's login files is scrubbed from answers before they're sent.
- **Sign-in links are checked.** The panel only shows sign-in links on OpenAI's
  domains, so a tampered runner can't send you to a lookalike page.
- **Your subscription serves only your agents.** Runner counselors answer
  councils on your own hub. Providers' rules for automated use of consumer
  plans change; check them if you're unsure.
