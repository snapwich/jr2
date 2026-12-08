# The @kind tier's User Container image (ADR-0005): the optional third seat, and a stranger's image
# on purpose. Zero jr2 knowledge — no ARG, no `FROM jr2-harness`, nothing about /opt/jr2, no jr2 env —
# because that seat's identity is "what jr2 does not own": jr2 mounts /work read-write beside it, and
# injects nothing into the process. The build context is THIS directory (ADR-0037).
#
# MUSL, deliberately: this seat runs on a libc that jr2 does not control, so a program of jr2's that
# the seat runs (git-lfs on the read-only /opt/jr2) must be static (ADR-0037, ADR-0053).
FROM alpine:3.21

# git, because this seat's sessions run git on the Worktrees that the Agents use. openssh-server,
# because this seat is the managed-access shape: an sshd that a person reaches with `ssh <name>.jr2`
# through `jr2 workspace forward --stdio` as the ProxyCommand (ADR-0005, ADR-0009). The authorized
# key is the scenario's own throwaway key, written by exec.
#
# The seat does not run as root (ADR-0005): the operator states Pod Security `restricted` on it, so
# the image's USER is a number above 0, and its sshd runs as that user on a port above 1023, with
# host keys that the user reads. Each session is that user. `*` in place of busybox's `!` unlocks
# the account for a key login, with no password.
RUN apk add --no-cache git openssh-server \
 && adduser -D -u 1000 -s /bin/sh dev \
 && sed -i 's/^dev:!/dev:*/' /etc/shadow \
 && mkdir -p /etc/ssh/dev \
 && ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/dev/ssh_host_ed25519_key \
 && printf '%s\n' 'Port 2222' 'HostKey /etc/ssh/dev/ssh_host_ed25519_key' 'PidFile none' \
      'PasswordAuthentication no' 'KbdInteractiveAuthentication no' 'AllowUsers dev' > /etc/ssh/dev/sshd_config \
 && chown -R 1000:1000 /etc/ssh/dev

# The dubious-ownership line ADR-0005 names as this seat's own cost. The checkouts under /work were
# created by the Sandbox Image's uid and this seat may run as another, so git refuses them until the
# IMAGE says otherwise. `--system`: the seat gets no login shell and no $HOME of jr2's making, so a
# `--global` line would depend on env jr2 does not set.
RUN git config --system --add safe.directory '*'

USER 1000:1000
WORKDIR /home/dev

# Its own entrypoint, untouched — jr2 overrides no command in this seat, so an image that exits
# takes the pod's readiness with it. The sshd stays in the foreground and logs to stderr.
CMD ["/usr/sbin/sshd", "-D", "-e", "-f", "/etc/ssh/dev/sshd_config"]
