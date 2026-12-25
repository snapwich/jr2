# Build the manager binary — on the BUILD platform, cross-compiling to TARGETARCH below. The Go
# toolchain does not survive qemu user-mode emulation (`fatal error: fault`), and the foreign half
# of a multi-arch `just kit-push` (ADR-0044) is exactly that; this is kubebuilder's own
# `docker-buildx` pattern, applied in place instead of sed-ed into a Dockerfile.cross.
#
# Build context is `packages/operator/`, whose .dockerignore governs it:
#   docker build -f images/operator/Dockerfile -t jr2-operator:local packages/operator
FROM --platform=$BUILDPLATFORM golang:1.26 AS builder
ARG TARGETOS
ARG TARGETARCH

WORKDIR /workspace
# Copy the Go Modules manifests
COPY go.mod go.mod
COPY go.sum go.sum
# cache deps before building and copying source so that we don't need to re-download as much
# and so that source changes don't invalidate our downloaded layer
#
# Up to five tries, as each `curl` of the Kit images has. `go` does not try a download again: one cut stream from
# Go's module proxy failed this step, and with it a shard of the release job of v0.12.0. A later try gets only the
# modules that are missing, and go.sum checks each module, so a try that passes gives the same modules.
RUN set -eu; \
    for try in 1 2 3 4 5; do \
      if go mod download; then exit 0; fi; \
      echo "go mod download: try $try of 5 failed" >&2; \
      sleep 2; \
    done; \
    exit 1

# Copy the Go source (relies on .dockerignore to filter)
COPY . .

# Build
# the GOARCH has no default value to allow the binary to be built according to the host where the command
# was called. For example, if we call make docker-build in a local env which has the Apple Silicon M1 SO
# the docker BUILDPLATFORM arg will be linux/arm64 when for Apple x86 it will be linux/amd64. Therefore,
# by leaving it empty we can ensure that the container and binary shipped on it will have the same platform.
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -a -o manager cmd/main.go

# The manager, and the short pods of `jr2 up` that read a node (`/manager node-read`) and a guest
# (`/manager guest-read`, ADR-0085). The Instance's Repo cache runs the same binary in an image of its
# own (images/repo-cache/Dockerfile), with what the cache execs.
FROM alpine:3.21
RUN apk add --no-cache ca-certificates
WORKDIR /
COPY --from=builder /workspace/manager /manager
# `asyncpreemptoff` because in a multi-arch build this run can be the emulated one, and the emulator
# mishandles Go's preemption signal (images/harness/Dockerfile); GODEBUG is the process's, not the binary's.
RUN GODEBUG=asyncpreemptoff=1 /manager no-such-subcommand 2>&1 | grep -q '^usage: manager'
USER 65532:65532

ENTRYPOINT ["/manager"]
