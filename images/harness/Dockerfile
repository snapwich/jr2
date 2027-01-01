# The Kit image `jr2-harness` (ADR-0005, ADR-0027, ADR-0076): the container `harness` of each
# Custodian, and of the Instance Custodian. It runs `@jr2/harness`, jr2's own server on pi, as the
# Harness of a Custodian: `main.ts` with `JR2_PLACEMENT` set (custodian-main.ts). It holds Node, the
# Harness's code and its dependencies, tini and jr2's probe, and nothing of a Sandbox: no git, no
# tool of an Agent. Each program of an Agent runs in the Sandbox, through the guest agent
# (ADR-0084), so this image is never on a Sandbox's filesystem.
#
# Build context is the KIT repo root:  docker build -f images/harness/Dockerfile -t jr2-harness:local .
# That exact path is load-bearing beyond this comment: ADR-0038's kit-checkout detection resolves
# it from the CLI's own module URL, so moving this file changes when `jr2 up` builds kit images.
#
# The container runs as uid 65532 (the Custodian's, ADR-0005) with a read-only root filesystem.
# Nothing writes under /opt/jr2-harness at run time. HOME is /run/jr2/home, a folder that the image
# does not have and that nothing can write, because node looks for modules in `$HOME/.node_modules`
# and the Harness refuses a folder of that list outside /opt/jr2 and /run/jr2 (module-paths.ts,
# ADR-0076). TMPDIR is /tmp, the container's own folder, which the operator mounts; its
# conversations are in their own volume (ADR-0005).
#
# Its exec probe is `/usr/local/bin/jr2-probe http http://127.0.0.1:8080/keys` (ADR-0063): the
# Harness's `GET /keys`, which serves before the guest agent connects (build.ts KIT_COMMANDS says why
# not `/healthz`). A small static program, never `node`.
#
# Secrets: none are baked, and none arrive: the Harness holds Stand-ins, and `proxy` holds each
# key (ADR-0059).

# jr2-launch is here for the Trial of a query pod alone, whose pod runs jr2-probe through it as a live
# query pod runs its function (ADR-0089).

# jr2-probe and jr2-launch, on the BUILD platform, cross-compiled: Go needs no emulation to target another arch,
# and the Go toolchain does not survive qemu user-mode (the foreign half of a multi-arch
# `just kit-push`, ADR-0044, dies with `fatal error: fault`). The smoke runs the foreign binary
# under binfmt, with `asyncpreemptoff`, because the emulator mishandles Go's preemption signal.
# The standard library alone: `GOPROXY=off` stops the build if the probe needs a module from outside.
FROM --platform=$BUILDPLATFORM golang:1.26 AS go
ARG TARGETARCH
WORKDIR /custodian
COPY packages/custodian/go.mod ./
COPY packages/custodian/internal ./internal
COPY packages/custodian/cmd/jr2-probe ./cmd/jr2-probe
COPY packages/custodian/cmd/jr2-launch ./cmd/jr2-launch
RUN set -eux; \
    for p in jr2-probe jr2-launch; do \
      GOPROXY=off CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -ldflags="-s -w" -o "/out/$p" "./cmd/$p"; \
    done; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-probe 2>&1 | grep -q '^usage: jr2-probe'; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-launch 2>&1 | grep -q '^usage: jr2-launch'

# tini, the OFFICIAL static release, as process 1: it forwards SIGTERM to node and reaps each
# orphan. Pinned version and literal per-arch sha256; the download asks again after an HTTP error,
# because a release asset of GitHub is behind a redirect to a signed URL whose server sometimes
# refuses a new signature. An arch with no asset fails the build and names itself.
FROM --platform=$BUILDPLATFORM golang:1.26 AS tini
ARG TARGETARCH
ARG TINI_VERSION=0.19.0
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) tini_sha='c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee' ;; \
      arm64) tini_sha='eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9' ;; \
      *) echo "jr2: no static tini asset for TARGETARCH='${TARGETARCH}'" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 -o /tmp/tini "https://github.com/krallin/tini/releases/download/v${TINI_VERSION}/tini-static-${TARGETARCH}"; \
    echo "${tini_sha}  /tmp/tini" | sha256sum -c -; \
    install -m 0755 /tmp/tini /out-tini

# The Harness's dependencies. The package is vendored standalone: this is an image, not a pnpm
# workspace, so npm resolves its manifest directly. The devDependencies are test rigging, and one is
# a `workspace:*` link that npm cannot parse, so they are pruned from the manifest first. The
# runtime dependencies are exact-pinned where it matters (a pi minor can break, ADR-0027). The Agent
# SDK's optional platform packages each hold a `claude` program: a guest harness runs in the Sandbox,
# never in the Harness, so they are removed (ADR-0086), and image-check.cjs fails on one.
#
# `@jr2/agent-protocol`, what the Harness shares with the Orchestrator, comes from this checkout and
# never from a registry, as in images/orchestrator/Dockerfile. That image runs tsx; this one runs node
# alone, and node strips no types in a file below `node_modules`. So the package is a folder beside
# `src`, and npm makes `node_modules/@jr2/agent-protocol` a link to it: node resolves the link, and the
# file that it loads is not below `node_modules`. A `workspace:` dependency on a package that this
# stage did not copy fails the build and names the package.
FROM node:24-slim AS deps
WORKDIR /opt/jr2-harness
COPY --chmod=a+rX packages/harness/package.json ./package.json
COPY --chmod=a+rX packages/agent-protocol/package.json ./agent-protocol/package.json
RUN node -e ' \
  const fs = require("fs"); \
  const read = (f) => JSON.parse(fs.readFileSync(f, "utf8")); \
  const kit = { [read("agent-protocol/package.json").name]: "file:./agent-protocol" }; \
  for (const f of ["package.json", "agent-protocol/package.json"]) { \
    const j = read(f); \
    delete j.devDependencies; \
    for (const [name, range] of Object.entries(j.dependencies ?? {})) { \
      if (!range.startsWith("workspace:")) continue; \
      if (!(name in kit)) { console.error(`jr2: ${j.name} depends on ${name} (${range}), which this image does not copy`); process.exit(1); } \
      j.dependencies[name] = kit[name]; \
    } \
    fs.writeFileSync(f, JSON.stringify(j, null, 2)); \
  }' \
 && npm install --no-audit --no-fund --omit=dev --install-links=false \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-*

# The root of the image: node and the libraries that it links, and nothing else of Debian. The
# Harness reads what the model and the Sandbox answer (ADR-0005), so a fault in node must find no
# shell, no package tool and no setuid file in the container that holds the Harness's wire key and
# its Stand-ins. `ldd` names the libraries of THIS arch; ld.so.cache finds them at their paths.
FROM node:24-slim AS rootfs
RUN set -eux; \
    mkdir -p /out/usr/local/bin /out/etc /out/tmp /out/run/jr2; \
    cp /usr/local/bin/node /out/usr/local/bin/node; \
    for lib in $(ldd /usr/local/bin/node | grep -o '/[^ ]*'); do cp -L --parents "$lib" /out/; done; \
    cp /etc/ld.so.cache /out/etc/ld.so.cache; \
    printf 'root:x:0:0::/:/nonexistent\nnonroot:x:65532:65532::/run/jr2/home:/nonexistent\n' > /out/etc/passwd; \
    printf 'root:x:0:\nnonroot:x:65532:\n' > /out/etc/group; \
    chmod 1777 /out/tmp

# The image itself, on `scratch`: Node's runtime alone, with tini as process 1 and jr2's probe.
FROM scratch
COPY --from=rootfs /out/ /
COPY --from=tini /out-tini /usr/local/bin/tini
COPY --from=go --chmod=0755 /out/jr2-probe /out/jr2-launch /usr/local/bin/
WORKDIR /opt/jr2-harness
COPY --from=deps /opt/jr2-harness/package.json ./package.json
COPY --from=deps /opt/jr2-harness/node_modules ./node_modules
COPY --from=deps /opt/jr2-harness/agent-protocol/package.json ./agent-protocol/package.json
# Node 24 strips the types natively: @jr2/harness ships as source, with no build step (ADR-0010). The
# code of the guest protocol is in it, generated and checked in as JavaScript (src/guest/guestpb, ADR-0088).
# `a+rX`: the modes come from the CHECKOUT, whose umask may be 077.
COPY --chmod=a+rX packages/agent-protocol/src ./agent-protocol/src
COPY --chmod=a+rX packages/harness/src ./src
ENV NODE_ENV=production HOME=/run/jr2/home TMPDIR=/tmp PATH=/usr/local/bin
# The check of the image, with no shell (exec form): image-check.cjs, mounted for this step alone
# and never a file of the image (it says what it checks).
RUN --mount=type=bind,source=images/harness/image-check.cjs,target=/tmp/image-check.cjs \
    ["/usr/local/bin/node", "/tmp/image-check.cjs"]
USER 65532:65532
# tini is process 1 and the Harness its one child. --disable-sigusr1 keeps SIGUSR1 from opening
# Node's inspector. node by its full path, the one that the root stage copies: tini looks a bare
# name up on PATH, and PATH is jr2's (`harness.env` cannot set it, ADR-0076).
ENTRYPOINT ["/usr/local/bin/tini", "--", "/usr/local/bin/node", "--disable-sigusr1", "/opt/jr2-harness/src/main.ts"]
