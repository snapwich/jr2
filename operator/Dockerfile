# The Kit image `jr2-operator` (ADR-0001): the manager, which composes a Sandbox and its Custodian
# from a Workspace object and a Command pod from a Command object, and `jr2 up`'s two short reads of
# a Sandbox node (`/manager node-read`, `/manager guest-read`, ADR-0085). The manager execs no
# program, so the image holds the static binary alone: no git, no ssh, no nft and no CNI plugin. The
# Instance's Repo cache is its own image (deploy/repo-cache/Dockerfile), from the same module.
#
# The binary is built on the BUILD platform and cross-compiled to TARGETARCH. The Go toolchain does
# not survive qemu user-mode emulation (`fatal error: fault`), and the foreign half of a multi-arch
# `just kit-push` (ADR-0044) is exactly that; this is kubebuilder's own `docker-buildx` pattern,
# applied in place instead of sed-ed into a Dockerfile.cross.
FROM --platform=$BUILDPLATFORM golang:1.26 AS builder
ARG TARGETOS
ARG TARGETARCH

WORKDIR /workspace
# The module files first, so that a change of the source does not download the modules again.
COPY go.mod go.mod
COPY go.sum go.sum
RUN go mod download

# The Go source (operator/.dockerignore filters it).
COPY . .

# GOARCH has no default, so the binary is built for the platform of the image.
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath -a -o manager cmd/main.go

# The node read runs as root with the node's /dev mounted, and the guest read runs with no
# privilege; neither needs a file of the image but the binary. Alpine, not scratch, so that a
# person can `kubectl exec` a shell into the manager's pod.
FROM alpine:3.21
WORKDIR /
COPY --from=builder /workspace/manager /manager
USER 65532:65532

ENTRYPOINT ["/manager"]
