# The Kit image `jr2-effector` (ADR-0005, ADR-0068): the container `effector` of each Custodian. It
# holds the Effector, one static Go program, and what a push runs: git, ssh and gpg. The
# Effector finds them on its one fixed PATH, `/usr/local/bin:/usr/bin:/bin` (package gitclean), never
# on the image's.
#
# Build context is the KIT repo root:  docker build -f deploy/effector/Dockerfile -t jr2-effector:local .
#
# The container runs as uid 65532 with a read-only root filesystem (ADR-0005). The image has a passwd
# entry for that uid, because OpenSSH's client asks for one before any option and exits "No user
# exists for uid N" without it (ADR-0068). HOME is /tmp, the container's own memory folder, which the
# operator mounts: git, ssh and gpg write there, and nowhere else.
#
# It holds jr2-probe, the small static program of an exec probe (ADR-0063). The health port of a
# Custodian's Effector is not among the shared names yet, so build.ts (KIT_COMMANDS) names no probe of
# this container until that port exists.

# On the BUILD platform, cross-compiled (deploy/harness/Dockerfile says why). The Effector
# links one module from outside, the protobuf runtime; jr2-probe links the standard library alone.
FROM --platform=$BUILDPLATFORM golang:1.26 AS go
ARG TARGETARCH
WORKDIR /custodian
COPY packages/custodian/go.mod packages/custodian/go.sum ./
# The protobuf runtime, for the guest protocol (ADR-0088). Up to five tries: `go` does not try a download again
# (packages/operator/Dockerfile says why). go.sum checks the module.
RUN set -eu; \
    for try in 1 2 3 4 5; do \
      if go mod download; then exit 0; fi; \
      echo "go mod download: try $try of 5 failed" >&2; \
      sleep 2; \
    done; \
    exit 1
COPY packages/custodian/internal ./internal
COPY packages/custodian/cmd/effector ./cmd/effector
COPY packages/custodian/cmd/jr2-probe ./cmd/jr2-probe
RUN set -eux; \
    for p in effector jr2-probe; do \
      CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -ldflags="-s -w" -o "/out/$p" "./cmd/$p"; \
    done; \
    GODEBUG=asyncpreemptoff=1 /out/effector --help 2>&1 | grep -q 'usage: effector'; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-probe 2>&1 | grep -q '^usage: jr2-probe'

FROM alpine:3.21
RUN set -eux; \
    apk add --no-cache git openssh-client openssh-keygen gnupg gpg-agent ca-certificates; \
    echo 'jr2:x:65532:65532:jr2 Effector:/tmp:/sbin/nologin' >>/etc/passwd; \
    echo 'jr2:x:65532:' >>/etc/group
COPY --from=go --chmod=0755 /out/effector /usr/local/bin/effector
COPY --from=go --chmod=0755 /out/jr2-probe /usr/local/bin/jr2-probe
# Each program that a push form needs (ADR-0068), on the Effector's PATH. No git-lfs: the Effector
# uploads the LFS objects of a push itself (ADR-0067).
RUN set -eux; \
    for p in git ssh ssh-keygen gpg gpg-agent; do PATH=/usr/local/bin:/usr/bin:/bin command -v "$p"; done
ENV HOME=/tmp
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/effector"]
