# The STOCK Harness image (ADR-0018/0027): jr2-harness:<kitversion>, one release train with the kit.
# It runs `@jr2/harness` — jr2's own server on pi-agent-core + Hono. An instance builds NO Harness
# image, and this one holds no Agents: each admission carries the plain-data definition it runs
# (ADR-0049), so main.ts boots knowing only what the instance can REACH (JR2_HARNESS_JSON) — no boot
# build, no readiness lag.
#
# Build context is the KIT repo root:  docker build -f deploy/harness/Dockerfile -t jr2-harness:local .
# That exact path is load-bearing beyond this comment: ADR-0038's kit-checkout detection resolves
# it from the CLI's own module URL, so moving this file changes when `jr2 up` builds kit images.
#
# It has THREE placements, and every line below serves all three:
#   1. the Instance Harness deployment (ADR-0031) and the fallback Sandbox Image — the image runs
#      as itself, on its own CMD;
#   2. the INJECTION SOURCE (ADR-0037): every Sandbox mounts it as an `image` volume, `subPath:
#      opt/jr2`, read-only at /opt/jr2 in every container that mounts it (primary, preflight, User
#      Container). The primary container is the USER'S Sandbox Image, byte-for-byte, no jr2
#      layers, with its command overridden to this CMD.
#   3. nothing else. There is NO build-time wrap any more: jr2 never builds a stage on top of a
#      user's image, so a Sandbox Image's tag is not coupled to this image's, and an image the user
#      baked on their own registry is runnable without jr2 ever touching it.
#
# So **/opt/jr2 is a published surface**, not an implementation detail. Its shape —
#   bin/node · bin/rg · bin/tini · bin/work-acl · bin/cut-lock · bin/jr2-upload-pack · bin/git-lfs ·
#   bin/jr2-lfs · bin/effector · lib/*.so · etc/gitconfig · src/ · node_modules/ · package.json
# — is mounted verbatim, this image's own layers, into a stranger's filesystem. Moving anything inside
# it (or making bin/ and lib/ non-siblings, see the rpath below) breaks every Sandbox, on a base
# this repo never sees. `/opt/jr2` and not `/app`, because a user's base may already use /app and a
# WORKDIR there would shadow it — one layout for both placements, never two.
#
# Image-level contracts (the operator's hardened pod imposes them, ADR-0001):
#   - runAsNonRoot with a NUMERIC uid — kubelet refuses a named USER, so `USER 1000`. It applies to
#     the jr2-owned seats per container (ADR-0005); the User Container is exempt.
#   - the serving port is TCP-probed for readiness: binding 0.0.0.0:8080 IS `phase: Ready` —
#     and with no build step before listen, Ready no longer lags container start (ADR-0027).
#   - git in the runtime image: the Harness runs the attach's `git clone --shared` + `git worktree
#     add` INSIDE the primary container on `POST /attach` (ADR-0004, ADR-0063), and the coder
#     commits with it. It stays apt-installed HERE and remains a USER contract for a Sandbox Image
#     (ADR-0037): relocating git means /usr/lib/git-core, the template dir, and git-remote-https →
#     curl + openssl + a CA store.
#     jr2 vendors what is self-contained (a static rg, node's two C++ libs) and asks for the rest.
#   - ripgrep in the runtime image: the grep Working tool shells out to `rg`, and the find Working
#     tool lists files with `rg --files` (ADR-0027). It is no longer apt's — it is the vendored
#     static-musl binary at /opt/jr2/bin/rg, reachable because the HARNESS PROCESS appends
#     /opt/jr2/bin to PATH at startup (startup.ts). Dropping apt's ripgrep does not fail loudly
#     without that append: grep silently falls through to plain `grep` (working-tools.ts), and find
#     to `find` (tool-ops.ts).
#
# Secrets: NONE are baked, and none arrive either: this container holds Stand-ins, each a file
# under /run/jr2 that only the Harness process reads, and the Custodian beside it holds the control
# token and every model key (ADR-0013, ADR-0059, ADR-0076).

# ---------------------------------------------------------------------------------------------
# Vendor stage — discarded. Assembles /opt/jr2/{bin,lib}: the parts of the runtime that must work
# on a base image jr2 does not control (ADR-0037's "jr2 vendors what it can").
# ---------------------------------------------------------------------------------------------
FROM node:24-slim AS vendor

# TARGETARCH is BuildKit's, and it is per-stage: declaring it in the final stage would not reach here.
ARG TARGETARCH
ARG RG_VERSION=15.2.0
ARG TINI_VERSION=0.19.0
ARG GIT_LFS_VERSION=3.8.1

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates patchelf \
 && rm -rf /var/lib/apt/lists/*

# Each download below asks again after a failure, also after an HTTP error (--retry-all-errors): a
# release asset of GitHub is behind a redirect to a signed URL, and its file server sometimes refuses
# a new signature (HTTP 618), which failed three of eight runners of one release job. A new request
# gets a new signature. The sha256 of each asset is checked after the download, as before.

# ripgrep, the OFFICIAL static-musl release: zero shared-library deps, so it runs on any base the
# user brings — which is the whole reason it is vendored rather than left as a third contract.
# Pinned version + literal per-arch sha256, because a build that silently accepts a moved asset is
# a supply chain, not a dependency. An unhandled arch is a HARD failure naming itself: s390x/ppc64
# have no musl asset, and skipping quietly would surface much later, mid-turn, as a grep tool error
# on a pod nobody is watching.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) rg_arch='x86_64-unknown-linux-musl';  rg_sha='33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c' ;; \
      arm64) rg_arch='aarch64-unknown-linux-musl'; rg_sha='800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915' ;; \
      *) echo "jr2: no static-musl ripgrep asset for TARGETARCH='${TARGETARCH}' — the Harness cannot vendor rg for this architecture" >&2; exit 1 ;; \
    esac; \
    tgz="ripgrep-${RG_VERSION}-${rg_arch}.tar.gz"; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 -o "/tmp/${tgz}" "https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/${tgz}"; \
    echo "${rg_sha}  /tmp/${tgz}" | sha256sum -c -; \
    tar -xzf "/tmp/${tgz}" -C /tmp; \
    mkdir -p /opt/jr2/bin; \
    install -m 0755 "/tmp/ripgrep-${RG_VERSION}-${rg_arch}/rg" /opt/jr2/bin/rg; \
    /opt/jr2/bin/rg --version

# tini, the OFFICIAL static release, as PID 1 of the Harness container (ADR-0061): the memory guard
# kills every process but PID 1 and the Harness, and a killed tree's orphans reparent to PID 1 —
# tini reaps them, so none lingers as a zombie, and it forwards SIGTERM to the Harness. Static for
# rg's reason: it is PID 1 in whatever image the user brought. Not `shareProcessNamespace` — ADR-0005
# keeps that off. Pinned version + literal per-arch sha256, the rg rule; an unhandled arch fails
# the build naming itself.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) tini_sha='c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee' ;; \
      arm64) tini_sha='eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9' ;; \
      *) echo "jr2: no static tini asset for TARGETARCH='${TARGETARCH}' — the Harness cannot vendor tini for this architecture" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 -o /tmp/tini "https://github.com/krallin/tini/releases/download/v${TINI_VERSION}/tini-static-${TARGETARCH}"; \
    echo "${tini_sha}  /tmp/tini" | sha256sum -c -; \
    mkdir -p /opt/jr2/bin; \
    install -m 0755 /tmp/tini /opt/jr2/bin/tini; \
    /opt/jr2/bin/tini --version

# git-lfs, the OFFICIAL release (ADR-0053): the attach writes its filter into each clone's config
# by this absolute path, with no `git lfs install`, so a Repo that stores files with Git LFS needs
# nothing from the user's image. The release binary is static (Ubuntu's is not), for rg's reason:
# it runs in every seat, on a base jr2 does not control. Pinned version + literal per-arch sha256
# from the release's sha256sums file, the rg rule; an unhandled arch fails the build naming itself.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) lfs_sha='e72cf723a4a660438862282e8aecf3885fc8123e88bfcad534cf6b941a354b75' ;; \
      arm64) lfs_sha='67895dd77b63329796bc5efdd47b57f218e1f7b98717ebaf936a8238dbcaec0f' ;; \
      *) echo "jr2: no static git-lfs asset for TARGETARCH='${TARGETARCH}' — the Harness cannot vendor git-lfs for this architecture" >&2; exit 1 ;; \
    esac; \
    tgz="git-lfs-linux-${TARGETARCH}-v${GIT_LFS_VERSION}.tar.gz"; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 -o "/tmp/${tgz}" "https://github.com/git-lfs/git-lfs/releases/download/v${GIT_LFS_VERSION}/${tgz}"; \
    echo "${lfs_sha}  /tmp/${tgz}" | sha256sum -c -; \
    tar -xzf "/tmp/${tgz}" -C /tmp "git-lfs-${GIT_LFS_VERSION}/git-lfs"; \
    mkdir -p /opt/jr2/bin; \
    install -m 0755 "/tmp/git-lfs-${GIT_LFS_VERSION}/git-lfs" /opt/jr2/bin/git-lfs; \
    /opt/jr2/bin/git-lfs version

# node, relocated. Two traps, both verified in docker rather than reasoned about:
#   - `cp -L` is load-bearing: libstdc++.so.6 is a SYMLINK, and a plain `cp` copies a dangling link
#     into an image where its target does not exist.
#   - the rpath is load-bearing: without it, this node on a base lacking libstdc++ dies with
#     "error while loading shared libraries: libstdc++.so.6"; with it, the same binary runs. That
#     is also why /opt/jr2/lib must stay a SIBLING of /opt/jr2/bin — the volume mounts the whole
#     tree, so $ORIGIN/../lib is the one form that survives landing in a stranger's image.
RUN set -eux; \
    mkdir -p /opt/jr2/bin /opt/jr2/lib; \
    cp /usr/local/bin/node /opt/jr2/bin/node; \
    cp -L /usr/lib/*-linux-gnu/libstdc++.so.6 /usr/lib/*-linux-gnu/libgcc_s.so.1 /opt/jr2/lib/; \
    patchelf --set-rpath '$ORIGIN/../lib' /opt/jr2/bin/node; \
    /opt/jr2/bin/node -e ''

# work-acl, compiled here and STATIC for the same reason rg is vendored static: the attach
# (attach.ts) runs it inside the USER'S image (it stamps ADR-0005's default ACL on each repo root),
# on a libc jr2 does not control. It writes the ACL xattr itself, so there is no libacl to link and
# glibc's `-static` is clean (nothing here touches NSS). The smoke test proves the hand-built blob is
# one the KERNEL accepts — setxattr validates it — and that getfacl reads it back as ADR-0005's line;
# `acl` is installed for that check alone and discarded with the stage.
COPY deploy/harness/work-acl.c /tmp/work-acl.c
COPY deploy/harness/cut-lock.c /tmp/cut-lock.c
RUN set -eux; \
    apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev acl \
 && rm -rf /var/lib/apt/lists/*; \
    gcc -Os -static -o /opt/jr2/bin/work-acl /tmp/work-acl.c; \
    gcc -Os -static -o /opt/jr2/bin/cut-lock /tmp/cut-lock.c; \
    /opt/jr2/bin/cut-lock < /tmp/cut-lock.c; \
    mkdir /tmp/acl-smoke; \
    /opt/jr2/bin/work-acl /tmp/acl-smoke; \
    getfacl -d --omit-header /tmp/acl-smoke | grep -qx 'group::rwx'

# ---------------------------------------------------------------------------------------------
# jr2-upload-pack stage — discarded. The program behind `origin`'s FETCH url in every Sandbox
# (ADR-0053): git's built-in `ext::` transport runs it, it asks the Custodian on localhost for a
# fetch of the Repo, waits for the landing, then execs `git upload-pack` on the node cache. Its
# source is the operator's Go module, because the ask and the cache agent that answers it are one
# decision; nothing about it is operator-specific at runtime. The stage also builds jr2-lfs, by
# the same rules: jr2's standalone transfer agent for git-lfs, and the attach's and the cut's ask
# for one commit's large files (ADR-0053, ADR-0075). It asks on the same path.
#
# STATIC, the work-acl rule (ADR-0037): it runs in whatever image the user brought, and in the
# User Container beside it (ADR-0005), on a libc jr2 does not control. `ext::` names it by absolute
# path, so that seat needs no PATH and jr2 injects no env.
# ---------------------------------------------------------------------------------------------
# On the BUILD platform, cross-compiling: Go needs no emulation to target another arch, and the
# Go toolchain does not survive one — under qemu user-mode (the foreign half of a multi-arch
# `just kit-push`, ADR-0044) the compiler dies with `fatal error: fault`, the runtime's
# signal-based preemption meeting an emulator that delivers signals differently. Native compile,
# foreign binary; the smoke below still runs the foreign binary, under binfmt, for the few
# milliseconds it takes to print usage.
FROM --platform=$BUILDPLATFORM golang:1.26 AS uploadpack

# TARGETARCH is BuildKit's and per-stage, as in the vendor stage above.
ARG TARGETARCH

WORKDIR /operator
# The programs import the standard library and nothing else. That is why this stage downloads no
# modules and copies no more of the operator than the packages it builds — a controller change
# does not rebuild it. An import beyond stdlib fails HERE, and would owe a `go mod download` and a
# wider copy.
COPY operator/go.mod operator/go.sum ./
COPY operator/cmd/jr2-upload-pack ./cmd/jr2-upload-pack
COPY operator/internal/uploadpack ./internal/uploadpack
COPY operator/cmd/jr2-lfs ./cmd/jr2-lfs
COPY operator/internal/lfstransfer ./internal/lfstransfer

# The smoke is the same proof the vendored rg and work-acl give: the blob built here RUNS on the
# TARGETARCH — binfmt dispatches by the ELF's own arch, so a foreign blob runs emulated here and a
# wrong-arch blob fails to exec at all. With no arguments the program prints its usage and exits 1,
# which is the whole of what it can prove outside a pod. `asyncpreemptoff` because this run may be
# the emulated one, and the preemption signal is what the emulator mishandles (above); the blob
# shipped is unchanged — GODEBUG is the process's, not the binary's.
RUN set -eux; \
    CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -ldflags="-s -w" -o /out/jr2-upload-pack ./cmd/jr2-upload-pack; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-upload-pack 2>&1 | grep -q '^usage: jr2-upload-pack'; \
    CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -ldflags="-s -w" -o /out/jr2-lfs ./cmd/jr2-lfs; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-lfs 2>&1 | grep -q '^usage: jr2-lfs'

# ---------------------------------------------------------------------------------------------
# effector stage — discarded. The Effector (ADR-0068): jr2's own process in the container that runs
# the Effects holding an Effect secret. It rides /opt/jr2 like rg and work-acl: a container
# becomes an Effector by running /opt/jr2/bin/effector as its command, in this image (the Instance
# Effector) or in an image the author chose, so it is STATIC and owes no glibc floor. The
# uploadpack stage's reasons hold: the BUILD platform, cross-compiled; the standard library only,
# so nothing is downloaded and only its own module is copied.
# ---------------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:1.26 AS effector

ARG TARGETARCH

WORKDIR /effector
COPY effector/go.mod ./
COPY effector/cmd ./cmd
COPY effector/internal ./internal

# The smoke, as above: with an argument the program prints its usage line and exits 1.
RUN set -eux; \
    CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -ldflags="-s -w" -o /out/effector ./cmd/effector; \
    GODEBUG=asyncpreemptoff=1 /out/effector --help 2>&1 | grep -q 'usage: effector'

# ---------------------------------------------------------------------------------------------
# The image itself.
# ---------------------------------------------------------------------------------------------
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*

COPY --from=vendor /opt/jr2/bin /opt/jr2/bin
COPY --from=vendor /opt/jr2/lib /opt/jr2/lib

# Beside work-acl, and published with it: the fetch url lives in the shared `default/.git/config`,
# so every seat that holds the checkouts holds the program (ADR-0053).
COPY --from=uploadpack --chmod=0755 /out/jr2-upload-pack /opt/jr2/bin/jr2-upload-pack

# Beside git-lfs, for the same reason: the clone's config names it as git-lfs's standalone
# transfer agent, and the attach and the cut run it (ADR-0053, ADR-0075).
COPY --from=uploadpack --chmod=0755 /out/jr2-lfs /opt/jr2/bin/jr2-lfs

# The Effector (ADR-0068): the Instance Effector runs this image with it as its command.
COPY --from=effector --chmod=0755 /out/effector /opt/jr2/bin/effector

# The default git identity (ADR-0037): the lowest rung of git's config, for every git the Agent runs.
# The Harness points GIT_CONFIG_SYSTEM at it (startup.ts) only when the image sets neither
# GIT_CONFIG_SYSTEM nor GIT_CONFIG_NOSYSTEM and its git reads /etc/gitconfig; the file includes that
# /etc/gitconfig after its lines, so every level the image or the Agent sets wins over it.
COPY --chmod=a+r deploy/harness/gitconfig /opt/jr2/etc/gitconfig

WORKDIR /opt/jr2
ENV NODE_ENV=production

# The package is vendored standalone — this is an image, not a pnpm workspace — so npm resolves its
# manifest directly. The devDependencies are test and script rigging, and one of them is a
# workspace:* link that npm cannot parse outside the workspace (even under --omit=dev), so they are
# all pruned from the vendored manifest first. The runtime deps are exact-pinned where it matters (a
# pi minor can break, ADR-0027).
COPY --chmod=a+rX packages/harness/package.json ./package.json
RUN node -e 'const f="package.json",j=JSON.parse(require("fs").readFileSync(f));delete j.devDependencies;require("fs").writeFileSync(f,JSON.stringify(j,null,2))' \
 && npm install --no-audit --no-fund --omit=dev

# Node 24 strips the types natively — @jr2/harness ships as source, no build step (zero-build,
# ADR-0010). Nothing writes under /opt/jr2 at runtime, so no chown: the worktree root is a pod volume.
# `a+rX` here and on package.json: these two come from the CHECKOUT, whose modes are the host's
# umask (a 077 checkout is 0600), and the mode check below would refuse them.
COPY --chmod=a+rX packages/harness/src ./src

# The MODE check (ADR-0037), last of everything written under /opt/jr2. The `image` volume mounts
# these layers as built: owned by root, and the Sandbox Image may run any uid, so what every uid
# gets is the mode — readable everywhere, directories traversable, and executable wherever the
# build made a file executable. Checked, not restated with a chmod: a chmod here would be one more
# layer duplicating every file it touches, and the check fails the build naming each offender
# instead of shipping a runtime some uid cannot read.
RUN set -eu; \
    bad="$(find /opt/jr2 \( -type d ! -perm -o+rx \) -o \( -type f ! -perm -o+r \) -o \( -type f -perm -u+x ! -perm -o+x \))"; \
    if [ -n "$bad" ]; then \
      echo "jr2: /opt/jr2 must be readable by every uid (ADR-0037) — these lack o+r, o+rx on a directory, or o+x on an executable:" >&2; \
      echo "$bad" | head -n 50 >&2; \
      exit 1; \
    fi

# $HOME, created at build as an image layer. This is the STOCK image's own home; a Sandbox Image
# brings its own (ADR-0037 respects the image's USER and HOME), and one that declares neither gets
# uid 1000 with an emptyDir at /home/jr2 from the operator — which is the value startup.ts falls
# back to, so the two placements name one path. node:24-slim already owns uid 1000 as `node` with
# /home/node; adopting that would make the stock image the odd one out. The attach's first act is
# `git config --global safe.directory '*'`, which writes $HOME/.gitconfig, and an agent's toolchain
# wants ~/.npm, ~/.cargo, ~/.cache regardless.
RUN mkdir -p /home/jr2 && chown 1000:0 /home/jr2 && chmod 0775 /home/jr2
ENV HOME=/home/jr2

# APPENDED, never prepended (ADR-0037), and here for the HUMAN: an interactive `exec` shell in this
# image inherits the image's env, which no process-level setting can reach. The Harness process
# does the same append for itself and its tool children (startup.ts) — that is the copy that counts
# in a Sandbox, where none of this image's env is present. Both may apply at once; the append is
# idempotent.
ENV PATH="${PATH}:/opt/jr2/bin"

USER 1000
ENV PORT=8080
EXPOSE 8080

# Last, and for the HUMAN on `kubectl exec` — where a shell lands in this image. It has no effect
# on the Agent: every Working tool takes an explicit cwd from the definition (`def.cwd ?? "/work"`,
# spec.ts) and the Harness process's own cwd is never read.
WORKDIR /work

# Absolute, so it never depends on WORKDIR — and byte-identical to the command the operator
# overrides a Sandbox Image's primary container with, because both start the same process from the
# same /opt/jr2. tini is PID 1 and the Harness its one child (ADR-0061). The Harness holds the
# Stand-ins in its memory, and below Landlock ABI 6 a process of its Landlock domain can still
# signal it (ADR-0076): `effector nocore` starts it with no core file, and --disable-sigusr1 keeps
# SIGUSR1 from opening Node's inspector. `--harness-env` gives node only the env names that jr2
# composed (JR2_HARNESS_ENV_NAMES and each JR2_ENVFROM_ key), less each name that loads code from a
# path, and the whole start env as data for the domain: an image's NODE_OPTIONS or LD_PRELOAD never
# reaches the Harness process. The same binary is the confiner and the spawner, which the Harness
# starts once (`effector confine <rules> -- effector spawner`).
CMD ["/opt/jr2/bin/tini", "--", "/opt/jr2/bin/effector", "nocore", "--harness-env", "--", "/opt/jr2/bin/node", "--disable-sigusr1", "/opt/jr2/src/main.ts"]
