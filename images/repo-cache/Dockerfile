# The Kit image `jr2-repo-cache` (ADR-0051, ADR-0053): the Instance's cache of its Repos, one pod
# `jr2-repo-cache` that no Sandbox mounts. It runs `/manager instance-cache serve`: the operator's
# binary, whose subcommand is the cache (packages/operator/internal/instancecache), with what the cache
# execs: git, git-lfs, ssh (a clone credential can be an ssh key, ADR-0051) and the CA store.
#
# Build context is `packages/operator/`, as the operator image's:
#   docker build -f images/repo-cache/Dockerfile -t jr2-repo-cache:local packages/operator
# so `packages/operator/.dockerignore` governs it: Go sources and the module files alone.
#
# It runs as uid 65532 with a read-only root filesystem; the pod gives its volumes (pod.go). Its
# probe is the kubelet's TCP probe of port 8080: the cache is not behind the Fence.

# On the BUILD platform, cross-compiling (images/operator/Dockerfile says why).
FROM --platform=$BUILDPLATFORM golang:1.26 AS builder
ARG TARGETOS
ARG TARGETARCH
WORKDIR /workspace
COPY go.mod go.sum ./
# Up to five tries (images/operator/Dockerfile says why).
RUN set -eu; \
    for try in 1 2 3 4 5; do \
      if go mod download; then exit 0; fi; \
      echo "go mod download: try $try of 5 failed" >&2; \
      sleep 2; \
    done; \
    exit 1

# git-lfs: the same version and sha256 as each other Kit image that carries it
# (packages/operator/internal/instancecache/lfspin_test.go compares them).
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
    install -m 0755 "/tmp/git-lfs-${GIT_LFS_VERSION}/git-lfs" /workspace/git-lfs

COPY . .
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o manager cmd/main.go

# The passwd entry of uid 65532: OpenSSH's client asks for one before any option, and exits "No user
# exists for uid N" without it.
FROM alpine:3.21
RUN apk add --no-cache git openssh-client ca-certificates \
 && echo 'jr2:x:65532:65532:jr2 Repo cache:/tmp/jr2:/sbin/nologin' >>/etc/passwd \
 && echo 'jr2:x:65532:' >>/etc/group
COPY --from=builder /workspace/manager /manager
COPY --from=builder /workspace/git-lfs /usr/local/bin/git-lfs
# `asyncpreemptoff`: in a multi-arch build this run can be the emulated one (images/operator/Dockerfile).
RUN GODEBUG=asyncpreemptoff=1 git lfs version && /manager instance-cache 2>&1 | grep -q 'instance-cache' \
 && su -s /bin/sh jr2 -c 'ssh -V'
USER 65532:65532
ENTRYPOINT ["/manager"]
CMD ["instance-cache", "serve"]
