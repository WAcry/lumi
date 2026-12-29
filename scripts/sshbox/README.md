# sshbox: a local stand-in for a remote machine

A Debian container with sshd, reachable only from this machine at `ssh://lumi@127.0.0.1:2222`, key login only, with the home directory in the volume `lumi-sshbox-home` so installed harnesses and their logins survive rebuilds.

```sh
docker build -t lumi-sshbox scripts/sshbox
docker run -d --name lumi-sshbox --restart unless-stopped -p 127.0.0.1:2222:22 \
  -v lumi-sshbox-home:/home/lumi -v "$HOME/.ssh/id_ed25519.pub:/keys/authorized_keys:ro" \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined lumi-sshbox
ssh -o StrictHostKeyChecking=accept-new -p 2222 lumi@127.0.0.1 install-harnesses.sh
```

Log in to the harnesses once, interactively, as you would on a real remote machine:

```sh
ssh -t -p 2222 lumi@127.0.0.1 '~/.local/bin/claude'             # then /login
ssh -t -p 2222 lumi@127.0.0.1 '~/.local/bin/codex login --device-auth'
```

`seccomp=unconfined` lets Codex's bubblewrap sandbox create namespaces inside the container.
