# Set up the runner on Oracle Cloud (free)

The runner lets your **ChatGPT** subscription sit on councils. It runs the
official `codex` CLI on a small always-on server and connects *out* to your
hub, so no ports need to be opened.

> **Gemini:** Google stopped serving Gemini CLI to Google AI Pro/Ultra and free
> accounts on 2026-06-18 and replaced it with the Antigravity CLI. The runner
> still has a `gemini-cli` adapter for accounts that keep access (Enterprise,
> paid API keys), but most owners should skip it and add Gemini on the hub
> instead, with a free AI Studio key (`GEMINI_API_KEY`, see the hub README).

Everything below works from a phone: Oracle's web console includes **Cloud
Shell**, a terminal in the browser, so you never need a computer.

Time: about 20 minutes. Cost: $0 on Oracle's Always Free tier.

## 1. Create the server

1. Sign up at **cloud.oracle.com** (Always Free account; a card is asked for
   identity checks but Always Free resources aren't charged).
   **Home region:** pick the one nearest you, in a country where ChatGPT is
   officially available. It can't be changed later, and Always Free servers
   can only be created there. Latency hardly matters for the runner.
2. Menu → **Compute → Instances → Create instance**.
3. **Image**: Canonical Ubuntu 24.04.
4. **Shape**: *Ampere* `VM.Standard.A1.Flex` with 1 OCPU and 6 GB memory
   (Always Free). If it says "out of capacity", try another availability
   domain or try again later, or pick the AMD `VM.Standard.E2.1.Micro` (also
   Always Free and usually available, but only 1 GB of memory: add swap in
   step 3). When you switch to the AMD shape, check the image is still the
   regular (x86) Ubuntu 24.04, not aarch64.
5. **SSH keys**: choose **Generate a key pair** and **save the private key**
   (or paste a public key you already have: exactly one line, starting with
   `ssh-rsa` or `ssh-ed25519`). The review page may show a shortened preview
   (`ssh-rsa AA...`) right after the key; that's display only. Keys can't be
   changed after the server is created.
6. Leave networking as is (a public IP, only SSH allowed in). **Create**.

When it's running, note its **public IP address**.

## 2. Connect

Easiest from a phone: in the console, open **Cloud Shell** (the `>_` icon at
the top), upload the private key (Cloud Shell menu → Upload), then:

```sh
chmod 600 ~/ssh-key-*.key
ssh -i ~/ssh-key-*.key ubuntu@<public-ip>
```

If you get `Permission denied (publickey)` right after creating the server,
wait two minutes (the key is installed during first boot) and try again.

If pasted commands show up with `^[[200~` in front, turn off bracketed paste
once per login, then paste again:

```sh
bind 'set enable-bracketed-paste off'
```

## 3. Install Node.js and Codex

On the 1 GB `E2.1.Micro` shape, add swap first so Codex doesn't run out of
memory (skip this on the Ampere shape). One line, safe to run twice:

```sh
[ -f /swapfile ] || sudo fallocate -l 2G /swapfile; sudo chmod 600 /swapfile; sudo mkswap /swapfile; sudo swapon /swapfile; grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab; free -h
```

Then (one line; takes a few minutes):

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs bubblewrap && sudo npm install -g @openai/codex && node --version && codex --version
```

`bubblewrap` is the sandbox Codex uses to keep answers read-only.

Create a dedicated user for the runner, so the login lives in one place:

```sh
sudo useradd -m -s /bin/bash counselor
sudo -iu counselor
```

## 4. Log in to ChatGPT (as `counselor`)

```sh
codex login --device-auth
```

Open the link it prints on your phone, sign in with your ChatGPT account, and
enter the code. If ChatGPT says device code login is off, enable it under
ChatGPT **Settings → Security** and run the command again. Check it works:

```sh
echo "Reply with one short sentence: what is 2+2?" | codex exec --skip-git-repo-check --sandbox read-only -
```

It should end with a one-sentence answer. A warning about approvals is
expected: in this mode Codex refuses anything that would need permission,
which is what a counselor should do. Then return to the `ubuntu` user:

```sh
exit
```

## 5. Install the runner

The hub serves the runner, so this is one download:

```sh
sudo mkdir -p /opt/open-counselor /etc/open-counselor && sudo curl -fsSLo /opt/open-counselor/open-counselor-runner.mjs https://open-counselor-hub.vivek-bce.workers.dev/runner.mjs && echo OK
```

Create its settings file. This asks for the **runner token** from your tokens
file; paste it and press Enter. Nothing is shown while you paste, so the token
stays off the screen and out of shell history:

```sh
read -rsp "Runner token: " T; echo; printf 'OC_HUB_URL=https://open-counselor-hub.vivek-bce.workers.dev\nOC_RUNNER_TOKEN=%s\nOC_COUNSELORS=codex\nOC_CODEX_MODELS=gpt-6.2-astra:high,gpt-6.2-sol:medium,gpt-6.2-luna:low\nOC_MAX_CONCURRENCY=3\n' "$T" | sudo tee /etc/open-counselor/runner.env >/dev/null; unset T; sudo chmod 600 /etc/open-counselor/runner.env; echo saved
```

`OC_CODEX_MODELS` lists the Codex models to offer, most capable first, each
with an optional reasoning effort (`model:effort`). Each entry becomes its own
counselor, and the first one leads councils and writes the synthesis. Check
the names your account offers with `/model` inside `codex` (as `counselor`),
and test one with
`echo hi | codex exec --skip-git-repo-check --sandbox read-only -m gpt-6.2-luna -c model_reasoning_effort='"low"' -`.
Keep `OC_MAX_CONCURRENCY` equal to the number of models so a council's
answers run side by side; the Codex CLI is light enough for that on 1 GB with
swap.

To change models later, edit the file and restart:

```sh
sudo nano /etc/open-counselor/runner.env && sudo systemctl restart open-counselor-runner
```

Run it as a service that starts on boot and restarts if it stops:

```sh
printf '[Unit]\nDescription=Open Counselor runner\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nUser=counselor\nEnvironmentFile=/etc/open-counselor/runner.env\nExecStart=/usr/bin/node /opt/open-counselor/open-counselor-runner.mjs\nRestart=always\nRestartSec=10\n\n[Install]\nWantedBy=multi-user.target\n' | sudo tee /etc/systemd/system/open-counselor-runner.service >/dev/null && sudo systemctl daemon-reload && sudo systemctl enable --now open-counselor-runner && echo started
```

## 6. Check it

```sh
sudo journalctl -u open-counselor-runner -n 20 --no-pager
```

You should see one `counselor ...` line per model, then
`connected as "oracle-vm", serving: gpt-6.2-astra-high, gpt-6.2-sol-medium, gpt-6.2-luna-low`.
In the control panel, **Counselors → Available now** lists them with adapter
`runner`; new councils take the first three, and the first writes the
synthesis.

## Updating

```sh
sudo curl -fsSLo /opt/open-counselor/open-counselor-runner.mjs https://open-counselor-hub.vivek-bce.workers.dev/runner.mjs && sudo systemctl restart open-counselor-runner
```

Update Codex with `sudo npm install -g @openai/codex@latest`, then restart the
runner. If the login expires, repeat step 4 as `counselor`; the runner reports
"not logged in" errors in the panel until you do.

## How it's kept safe

- **Outbound only.** The runner connects to the hub; nothing on the server
  listens for connections.
- **Answer-only CLI.** Each answer runs in a fresh empty folder, with Codex in
  its read-only sandbox.
- **Credentials never leave the server.** The runner's own token is hidden
  from the CLI, and every value in the CLI's login files is scrubbed from
  answers before they're sent, so a case that tricks the CLI into reading its
  login still can't leak it.
- **Your subscription serves only your agents.** Runner counselors answer
  councils on your own hub. Providers' rules for automated use of consumer
  plans change; check them if you're unsure.
