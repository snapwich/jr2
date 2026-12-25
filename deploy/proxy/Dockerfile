# The Kit image `jr2-proxy` (ADR-0005, ADR-0059, ADR-0084): the container `proxy` of each Custodian.
# It holds one static Go program, `jr2-proxy`, and the roots of a CA store, and nothing else: no
# shell, no git and no other program, because `proxy` parses the bytes of Workspace code at the
# network's edge (ADR-0005).
#
# Build context is the KIT repo root:  docker build -f deploy/proxy/Dockerfile -t jr2-proxy:local .
#
# The container runs as uid 65532 with a read-only root filesystem (ADR-0005). Its config is the
# file that JR2_PROXY_CONFIG names, and JR2_KEY_DIR names its memory volume (package proxy). Its
# exec probe is the program itself: `/jr2-proxy healthcheck` asks the `/healthz` of the health
# listener that its config names (`kit.proxy.probe`, ADR-0063), so the probe needs no second program
# and no port written twice.
#
# The roots at /etc/ssl/certs/ca-certificates.crt are Go's fallback store, for a config with no
# `roots` file; `jr2 up` gives the roots of the `jr2-ca` ConfigMap (ADR-0059).

# On the BUILD platform, cross-compiled (deploy/harness/Dockerfile says why). The standard library
# alone (ADR-0005): `GOPROXY=off` stops the build if the program needs a module from outside.
FROM --platform=$BUILDPLATFORM golang:1.26 AS go
ARG TARGETARCH
WORKDIR /custodian
COPY packages/custodian/go.mod ./
COPY packages/custodian/internal ./internal
COPY packages/custodian/cmd/jr2-proxy ./cmd/jr2-proxy
RUN set -eux; \
    GOPROXY=off CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -ldflags="-s -w" -o /out/jr2-proxy ./cmd/jr2-proxy; \
    GODEBUG=asyncpreemptoff=1 /out/jr2-proxy 2>&1 | grep -q '^jr2\.custodian action=exit step=config '

FROM scratch
COPY --from=go /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=go --chmod=0755 /out/jr2-proxy /jr2-proxy
USER 65532:65532
ENTRYPOINT ["/jr2-proxy"]
