# The Kit image `jr2-effector` (ADR-0005, ADR-0068): the container `effector` of each Custodian. It
# holds the Effector, one static Go program, and what a push runs: git, git-lfs, ssh and gpg. The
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

# On the BUILD platform, cross-compiled (deploy/harness/Dockerfile says why). The standard library
# alone, so nothing is downloaded.
FROM --platform=$BUILDPLATFORM golang:1.26 AS go
ARG TARGETARCH
WORKDIR /effector
COPY effector/go.mod ./
COPY effector/internal ./internal
COPY effector/cmd/effector ./cmd/effector
COPY effector/cmd/jr2-probe ./cmd/jr2-probe
RUN set -eux; \
    for p in effector jr2-probe; do \
      CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -ldflags="-s -w" -o "/out/$p" "./cmd/$p"; \
    done; \
    GODEBUG=asyncpreemptoff=1 /out/effector --help 2>&1 | grep -q 'usage: effector'; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-probe 2>&1 | grep -q '^usage: jr2-probe'

# git-lfs: the same version and sha256 as each other Kit image that carries it
# (operator/internal/instancecache/lfspin_test.go compares them).
FROM --platform=$BUILDPLATFORM golang:1.26 AS vendor
ARG TARGETARCH
ARG GIT_LFS_VERSION=3.8.1
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) lfs_sha='e72cf723a4a660438862282e8aecf3885fc8123e88bfcad534cf6b941a354b75' ;; \
      arm64) lfs_sha='67895dd77b63329796bc5efdd47b57f218e1f7b98717ebaf936a8238dbcaec0f' ;; \
      *) echo "jr2: no static git-lfs asset for TARGETARCH='${TARGETARCH}'" >&2; exit 1 ;; \
    esac; \
    tgz="git-lfs-linux-${TARGETARCH}-v${GIT_LFS_VERSION}.tar.gz"; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 -o "/tmp/${tgz}" "https://github.com/git-lfs/git-lfs/releases/download/v${GIT_LFS_VERSION}/${tgz}"; \
    echo "${lfs_sha}  /tmp/${tgz}" | sha256sum -c -; \
    tar -xzf "/tmp/${tgz}" -C /tmp "git-lfs-${GIT_LFS_VERSION}/git-lfs"; \
    install -m 0755 "/tmp/git-lfs-${GIT_LFS_VERSION}/git-lfs" /out-git-lfs

FROM alpine:3.21
RUN set -eux; \
    apk add --no-cache git openssh-client openssh-keygen gnupg gpg-agent ca-certificates; \
    echo 'jr2:x:65532:65532:jr2 Effector:/tmp:/sbin/nologin' >>/etc/passwd; \
    echo 'jr2:x:65532:' >>/etc/group
COPY --from=vendor --chmod=0755 /out-git-lfs /usr/local/bin/git-lfs
COPY --from=go --chmod=0755 /out/effector /usr/local/bin/effector
COPY --from=go --chmod=0755 /out/jr2-probe /usr/local/bin/jr2-probe
# Each program that a push form needs (ADR-0068), on the Effector's PATH, and git-lfs runs.
RUN set -eux; \
    for p in git git-lfs ssh ssh-keygen gpg gpg-agent; do PATH=/usr/local/bin:/usr/bin:/bin command -v "$p"; done; \
    GODEBUG=asyncpreemptoff=1 git lfs version
ENV HOME=/tmp
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/effector"]
