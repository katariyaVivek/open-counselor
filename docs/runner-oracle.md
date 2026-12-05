# Set up the runner on Oracle Cloud (free)

The runner lets your **ChatGPT** and **Gemini** subscriptions sit on councils.
It runs the official `codex` and `gemini` CLIs on a small always-on server and
connects *out* to your hub, so no ports need to be opened.

Everything below works from a phone: Oracle's web console includes **Cloud
Shell**, a terminal in the browser, so you never need a computer.

Time: about 20 minutes. Cost: $0 on Oracle's Always Free tier.

## 1. Create the server

1. Sign up at **cloud.oracle.com** (Always Free account; a card is asked for
   identity checks but Always Free resources aren't charged).
   **Home region:** pick the one nearest you, in a country where both ChatGPT
   and Gemini are officially available. It can't be changed later, and Always
   Free servers can only be created there. Latency hardly matters for the
   runner, so don't overthink it.
2. Menu → **Compute → Instances → Create instance**.
3. **Image**: Canonical Ubuntu 24.04.
4. **Shape**: *Ampere* `VM.Standard.A1.Flex` with 1 OCPU and 6 GB memory
   (Always Free). If it says "out of capacity", try another availability
   domain or try again later, or pick the AMD `VM.Standard.E2.1.Micro` (also
   Always Free and usually available, but only 1 GB of memory: add swap in
   step 3 and set `OC_MAX_CONCURRENCY=1` in step 5). When you switch to the AMD
   shape, also switch the image to the regular (x86) Ubuntu 24.04, not aarch64.
5. **SSH keys**: choose **Generate a key pair** and **save the private key**
   (or paste a public key you already have).
6. Leave networking as is (a public IP, only SSH allowed in). **Create**.

When it's running, note its **public IP address**.

## 2. Connect

Easiest from a phone: in the console, open **Cloud Shell** (the `>_` icon at
the top), upload the private key (Cloud Shell menu → Upload), then:

```sh
chmod 600 ~/ssh-key-*.key
ssh -i ~/ssh-key-*.key ubuntu@<public-ip>
```

## 3. Install Node.js and the CLIs

On the 1 GB `E2.1.Micro` shape, add swap first so the CLIs don't run out of
memory (skip this on the Ampere shape):

```sh
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Then:

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo npm install -g @openai/codex @google/gemini-cli
```

Create a dedicated user for the runner, so the CLI logins live in one place:

```sh
sudo useradd -m -s /bin/bash counselor
sudo -iu counselor
```

## 4. Log in to your subscriptions (as `counselor`)

**ChatGPT (Codex):**

```sh
codex login --device-auth
```

Open the link it prints on your phone, sign in with your ChatGPT account, and
enter the code. Check it works:

```sh
echo "Reply with one short sentence: what is 2+2?" | codex exec --skip-git-repo-check --sandbox read-only -
```

**Gemini:**

```sh
NO_BROWSER=true gemini
```

Choose **Sign in with Google**, open the link on your phone, sign in, and paste
the code back. Type `/quit` to leave. Check it works:

```sh
echo "What is 2+2?" | gemini --approval-mode plan -p "Reply with one short sentence."
```

Skip either CLI if you don't want that subscription on councils; the runner only
offers the ones that are installed. Then return to the `ubuntu` user:

```sh
exit
```

## 5. Install the runner

The hub serves the runner, so this is one download:

```sh
sudo mkdir -p /opt/open-counselor /etc/open-counselor
sudo curl -fsSLo /opt/open-counselor/open-counselor-runner.mjs \
  https://open-counselor-hub.vivek-bce.workers.dev/runner.mjs
```

Create its settings file. Use the **runner token** from your tokens file:

```sh
sudo tee /etc/open-counselor/runner.env > /dev/null <<'EOF'
OC_HUB_URL=https://open-counselor-hub.vivek-bce.workers.dev
OC_RUNNER_TOKEN=<your runner token>
# Which counselors to offer (default: codex,gemini-cli)
# OC_COUNSELORS=codex,gemini-cli
# On the 1 GB E2.1.Micro shape, answer one turn at a time:
# OC_MAX_CONCURRENCY=1
EOF
sudo chmod 600 /etc/open-counselor/runner.env
```

Run it as a service that starts on boot and restarts if it stops:

```sh
sudo tee /etc/systemd/system/open-counselor-runner.service > /dev/null <<'EOF'
[Unit]
Description=Open Counselor runner
After=network-online.target
Wants=network-online.target

[Service]
User=counselor
EnvironmentFile=/etc/open-counselor/runner.env
ExecStart=/usr/bin/node /opt/open-counselor/open-counselor-runner.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now open-counselor-runner
```

## 6. Check it

```sh
journalctl -u open-counselor-runner -f
```

You should see `connected as "oracle-vm", serving: codex, gemini-cli`. In the
control panel, **Counselors → Available now** lists `codex` and `gemini-cli`
with adapter `runner`, and new councils include them by default.

## Updating

```sh
sudo curl -fsSLo /opt/open-counselor/open-counselor-runner.mjs \
  https://open-counselor-hub.vivek-bce.workers.dev/runner.mjs
sudo systemctl restart open-counselor-runner
```

Update the CLIs with `sudo npm install -g @openai/codex@latest @google/gemini-cli@latest`.
If a login expires, repeat step 4 as `counselor`; the runner reports
"not logged in" errors in the panel until you do.

## How it's kept safe

- **Outbound only.** The runner connects to the hub; nothing on the server
  listens for connections.
- **Answer-only CLIs.** Each answer runs in a fresh empty folder: Codex in its
  read-only sandbox, Gemini in read-only plan mode.
- **Credentials never leave the server.** The runner's own token is hidden
  from the CLIs, and every value in the CLIs' login files is scrubbed from
  answers before they're sent, so a case that tricks a CLI into reading its
  login still can't leak it.
- **Your subscriptions serve only your agents.** Runner counselors answer
  councils on your own hub. Providers' rules for automated use of consumer
  plans change; check them if you're unsure.
