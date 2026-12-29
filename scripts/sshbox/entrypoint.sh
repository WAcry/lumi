#!/bin/sh
# Install the public key mounted at /keys/authorized_keys for user lumi, then run sshd.
set -e
install -d -m 700 -o lumi -g lumi /home/lumi/.ssh
install -m 600 -o lumi -g lumi /keys/authorized_keys /home/lumi/.ssh/authorized_keys
ssh-keygen -A >/dev/null
exec /usr/sbin/sshd -D -e
