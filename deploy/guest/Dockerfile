# The Kit image `jr2-guest` (ADR-0037): what the init container of each Sandbox copies into the pod's
# volume `/opt/jr2`, and the program that copies it. It is never the image of a long-lived container.
#
# Build context is the KIT repo root:  docker build -f deploy/guest/Dockerfile -t jr2-guest:local .
#
# The init container's command is `/jr2-install /opt/jr2` (the converged ConfigMap's
# `kit.guest.install` is `["/jr2-install"]`, and the operator adds the volume's path). It copies each
# file under /opt/jr2-files into the volume, and writes /opt/jr2/etc/ssl/extra.crt and bundle.crt
# (ADR-0059). The probe of the `sandbox` container and of a Command pod's `command` container is
# `/opt/jr2/bin/jr2-probe guest` (`kit.guest.probe`, ADR-0063): it asks the guest agent on its
# abstract socket, and believes only pid 1. What the volume holds, which is a published surface:
#
#   bin/jr2-guest   the guest agent, the command of the `sandbox` container (ADR-0084)
#   bin/jr2-probe   the exec probe of the `sandbox` container and of a Command pod
#   bin/git-lfs     the static git-lfs that each clone's config names by this path (ADR-0053)
#   bin/rg          the static ripgrep, the fallback of the grep and find Working tools (ADR-0027)
#   etc/gitconfig   jr2's default git identity, at the lowest rung (ADR-0037)
#   etc/ssl/        extra.crt and bundle.crt, written by jr2-install at pod time
#
# Each program is static, so it runs on any C library (ADR-0037: no C library floor). The image is
# `scratch` with these files, the roots of the CA store (the fallback of bundle.crt when the
# Instance has no `jr2-ca` with roots) and jr2-install, and it runs as uid 65532: the init container
# meets the Pod Security level `restricted` with a read-only root filesystem (ADR-0005, ADR-0085).

# ---------------------------------------------------------------------------------------------
# The Go programs, on the BUILD platform, cross-compiled: Go needs no emulation to target another
# arch, and the Go toolchain does not survive qemu user-mode (deploy/harness/Dockerfile says why).
# The guest agent links one module from outside, the protobuf runtime; jr2-probe and jr2-install link
# the standard library alone (packages/custodian/cmd/links_test.go). Only the custodian module is copied.
# ---------------------------------------------------------------------------------------------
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
COPY packages/custodian/cmd/jr2-guest ./cmd/jr2-guest
COPY packages/custodian/cmd/jr2-probe ./cmd/jr2-probe
COPY packages/custodian/cmd/jr2-install ./cmd/jr2-install
RUN set -eux; \
    for p in jr2-guest jr2-probe jr2-install; do \
      CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -ldflags="-s -w" -o "/out/$p" "./cmd/$p"; \
    done; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-probe 2>&1 | grep -q '^usage: jr2-probe'; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-install 2>&1 | grep -q '^usage: jr2-install'; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-guest 2>&1 | grep -q 'JR2_GUEST_HARNESS'

# ---------------------------------------------------------------------------------------------
# The vendored static programs, each the OFFICIAL release at a pinned version, checked against a
# literal per-arch sha256. An arch with no asset fails the build and names itself. The downloads
# ask again after an HTTP error: a release asset of GitHub is behind a redirect to a signed URL,
# whose server sometimes refuses a new signature.
# ---------------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:1.26 AS vendor
ARG TARGETARCH
ARG RG_VERSION=15.2.0
ARG GIT_LFS_VERSION=3.8.1
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) rg_arch='x86_64-unknown-linux-musl';  rg_sha='33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c' ;; \
      arm64) rg_arch='aarch64-unknown-linux-musl'; rg_sha='800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915' ;; \
      *) echo "jr2: no static-musl ripgrep asset for TARGETARCH='${TARGETARCH}'" >&2; exit 1 ;; \
    esac; \
    tgz="ripgrep-${RG_VERSION}-${rg_arch}.tar.gz"; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 -o "/tmp/${tgz}" "https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/${tgz}"; \
    echo "${rg_sha}  /tmp/${tgz}" | sha256sum -c -; \
    tar -xzf "/tmp/${tgz}" -C /tmp; \
    mkdir -p /out; \
    install -m 0755 "/tmp/ripgrep-${RG_VERSION}-${rg_arch}/rg" /out/rg
# git-lfs: the same version and sha256 as each other Kit image that carries it
# (packages/operator/internal/instancecache/lfspin_test.go compares them).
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
    install -m 0755 "/tmp/git-lfs-${GIT_LFS_VERSION}/git-lfs" /out/git-lfs

# ---------------------------------------------------------------------------------------------
# The files, put together and checked. Each one runs on the TARGET arch here (binfmt emulates a
# foreign one for the few milliseconds of the smoke), and each must be readable by every uid: the
# image runs as 65532, and the Sandbox Image may run any uid (ADR-0037).
# ---------------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:1.26 AS files
# The folders first: a COPY with --chmod gives its mode to each folder that it makes.
RUN mkdir -m 0755 -p /opt/jr2-files/bin /opt/jr2-files/etc
COPY --from=go --chmod=0755 /out/jr2-guest /out/jr2-probe /opt/jr2-files/bin/
COPY --from=vendor --chmod=0755 /out/rg /out/git-lfs /opt/jr2-files/bin/
COPY --chmod=0644 deploy/guest/gitconfig /opt/jr2-files/etc/gitconfig
COPY --from=go --chmod=0755 /out/jr2-install /jr2-install
RUN set -eu; \
    /opt/jr2-files/bin/rg --version >/dev/null; \
    GODEBUG=asyncpreemptoff=1 /opt/jr2-files/bin/git-lfs version >/dev/null; \
    bad="$(find /opt/jr2-files /jr2-install \( -type d ! -perm -o+rx \) -o \( -type f ! -perm -o+r \) -o \( -type f -perm -u+x ! -perm -o+x \) -o \( ! -type f ! -type d \))"; \
    if [ -n "$bad" ]; then echo "jr2: each file of the guest image must be a file or folder that every uid can use (ADR-0037): $bad" >&2; exit 1; fi

# ---------------------------------------------------------------------------------------------
# Each vendored program runs in an image with NO C library (ADR-0037: "each program is a static
# binary, so it runs on any C library"): a scratch stage with jr2's files alone, and no shell, so
# each check is an exec-form RUN. A program that needs a loader or a libc fails the build here. The
# final image copies its files from this stage, so the check runs on each build of the image.
# GODEBUG is a build ARG, so it is in each RUN's env and in no layer: the Go runtime's async
# preemption does not survive the qemu user-mode emulation of a foreign arch (deploy/harness says
# why).
# ---------------------------------------------------------------------------------------------
FROM scratch AS nolibc
COPY --from=files /opt/jr2-files /opt/jr2-files
ARG GODEBUG=asyncpreemptoff=1
RUN ["/opt/jr2-files/bin/git-lfs", "version"]
RUN ["/opt/jr2-files/bin/rg", "--version"]

FROM scratch
COPY --from=files /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=nolibc /opt/jr2-files /opt/jr2-files
COPY --from=files /jr2-install /jr2-install
USER 65532:65532
CMD ["/jr2-install", "/opt/jr2"]
