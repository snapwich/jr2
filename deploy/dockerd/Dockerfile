# The Kit image `jr2-dockerd` (ADR-0085): the Docker daemon of a Sandbox with Docker access, in the
# pod's container `dockerd`. Docker's own image at the version that jr2 pins (by tag and by digest),
# with jr2's start (`jr2-dockerd`) and jr2's probe.
#
# Build context is the KIT repo root:  docker build -f deploy/dockerd/Dockerfile -t jr2-dockerd:local .
#
# The container is privileged in the guest of the Sandbox's VM, and the daemon runs as root there
# (ADR-0085). It listens on Docker's own socket, /var/run/docker.sock, in a folder that the
# container of the Sandbox Image mounts too, and the socket belongs to the pod's work group: the
# group of /work. It has no TCP listener. Its data is in /var/lib/docker, an emptyDir of this
# container alone, which is a block device of the guest.
#
# Its exec probe asks the daemon: `/usr/local/bin/jr2-probe unix /var/run/docker.sock /_ping`
# (ADR-0063, ADR-0085), so the pod is Ready only when the daemon answers.

# The standard library alone: `GOPROXY=off` stops the build if the probe needs a module from outside.
FROM --platform=$BUILDPLATFORM golang:1.26 AS go
ARG TARGETARCH
WORKDIR /custodian
COPY packages/custodian/go.mod ./
COPY packages/custodian/internal ./internal
COPY packages/custodian/cmd/jr2-probe ./cmd/jr2-probe
RUN set -eux; \
    GOPROXY=off CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -ldflags="-s -w" -o /out/jr2-probe ./cmd/jr2-probe; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-probe 2>&1 | grep -q '^usage: jr2-probe'

FROM docker:29.9.3-dind@sha256:08a98015fce594af7c382883bea080ea206de74402a95da9dc52b6428c8cd121
# No TLS for a TCP listener: the daemon has none. Unset, the image's entry script makes certificates
# in /certs at each start, for nothing.
ENV DOCKER_TLS_CERTDIR=
COPY --chmod=0755 deploy/dockerd/jr2-dockerd /usr/local/bin/jr2-dockerd
COPY --from=go --chmod=0755 /out/jr2-probe /usr/local/bin/jr2-probe
ENTRYPOINT ["/usr/local/bin/jr2-dockerd"]
