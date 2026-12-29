# A local stand-in for a remote Linux machine, reached over real ssh.
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server ca-certificates curl git procps less bubblewrap xz-utils zstd \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash lumi \
 && mkdir -p /run/sshd \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers lumi\n' > /etc/ssh/sshd_config.d/lumi.conf
COPY entrypoint.sh install-harnesses.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/install-harnesses.sh
EXPOSE 22
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
