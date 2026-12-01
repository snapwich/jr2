# The Kit image `jr2-dockerd` (ADR-0085): the Docker daemon of a Sandbox with Docker access, in the
# pod's container `dockerd`. Docker's own rootless image at the version that jr2 pins (by tag and by
# digest), with two changes:
#
# - `newuidmap` and `newgidmap` run as their owner, root. The rootless daemon needs them to map its
#   uids into its user namespace, and the stock image gives them a file capability, which a file
#   that Kata shares from the node over virtio-fs does not keep.
# - jr2's start (`jr2-dockerd`): it runs as root, privileged in the guest. For rootless Docker access
#   it makes `/dev/net/tun`, adds the daemon's user (uid 2375, the pod's work group as its primary
#   group, the subordinate uids 100000 to 165535), and then starts the rootless daemon as that user;
#   for rootful Docker access it starts the daemon of the same image as root. Both listen on
#   `tcp://127.0.0.1:2375` with no TLS. Process 1 of the container is one `docker-init`, which reaps
#   what the start leaves: the image's entry script execs it for rootful, and the start for rootless.
#
# A move of the pin checks that the daemon still starts: Docker 29 logs that a TCP listener with no
# TLS becomes a refusal at the daemon's start in a future version.
FROM docker:29.9.3-dind-rootless@sha256:707a099b8ddd86306eb28c8b1775264a3ee0135b16dc505b7b48ffb328edf8d0

USER root
RUN chmod u+s /usr/bin/newuidmap /usr/bin/newgidmap
COPY jr2-dockerd /usr/local/bin/jr2-dockerd
RUN chmod 0755 /usr/local/bin/jr2-dockerd
ENTRYPOINT ["/usr/local/bin/jr2-dockerd"]
