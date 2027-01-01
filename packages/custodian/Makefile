# The Go programs of jr2 (ADR-0068, ADR-0084), each a static binary. `effector` and `jr2-guest` link
# google.golang.org/protobuf for the guest protocol (ADR-0088), and the others the standard library
# alone (cmd/links_test.go). `effector` is the `effector` container of a Custodian
# (images/effector). `jr2-guest` is the guest agent of a Sandbox and of a Command pod: it links the
# spawner, the reaper and the memory guard alone, none of the Effector's kinds. `jr2-proxy` is the
# `proxy` container of a Custodian (ADR-0059, ADR-0084): it links the dial guard and package proxy
# alone. `jr2-install` and `jr2-probe` are the guest's installer and the exec probe of jr2's
# containers, and `jr2-launch` is the first program of a query pod (ADR-0089). The same toolchain and lint as packages/operator/.

# Pin the Go toolchain to the version go.mod declares, as packages/operator/ does, so a build matches CI.
GOTOOLCHAIN ?= go$(shell sed -n 's/^go //p' go.mod)
export GOTOOLCHAIN

SHELL = /usr/bin/env bash -o pipefail
.SHELLFLAGS = -ec

LOCALBIN ?= $(shell pwd)/bin
GOLANGCI_LINT ?= $(LOCALBIN)/golangci-lint
GOLANGCI_LINT_VERSION ?= v2.12.2

.PHONY: all
all: build

.PHONY: help
help: ## Display this help.
	@awk 'BEGIN {FS = ":.*##"} /^[a-zA-Z_0-9-]+:.*?##/ { printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

.PHONY: fmt
fmt: ## Run go fmt against code.
	go fmt ./...

.PHONY: vet
vet: ## Run go vet against code.
	go vet ./...

.PHONY: test
test: fmt vet ## Run the tests (loopback only; no docker, no cluster).
# -count=1: Go's cache of results does not see a file outside this module, and some tests read the shared files of
# proto/, of packages/agent-protocol/testdata/ and of packages/cli/testdata/.
	go test ./... -count=1 -coverprofile cover.out

.PHONY: build
build: fmt vet ## Build the static binaries into bin/effector, bin/jr2-guest and bin/jr2-proxy.
	CGO_ENABLED=0 go build -ldflags="-s -w" -o bin/effector ./cmd/effector
	CGO_ENABLED=0 go build -ldflags="-s -w" -o bin/jr2-guest ./cmd/jr2-guest
	CGO_ENABLED=0 go build -ldflags="-s -w" -o bin/jr2-proxy ./cmd/jr2-proxy

.PHONY: lint
lint: golangci-lint ## Run golangci-lint.
	"$(GOLANGCI_LINT)" run

.PHONY: lint-fix
lint-fix: golangci-lint ## Run golangci-lint and apply its fixes.
	"$(GOLANGCI_LINT)" run --fix

.PHONY: lint-config
lint-config: golangci-lint ## Verify the golangci-lint configuration.
	"$(GOLANGCI_LINT)" config verify

$(LOCALBIN):
	mkdir -p "$(LOCALBIN)"

.PHONY: golangci-lint
golangci-lint: $(GOLANGCI_LINT) ## Download golangci-lint locally if necessary.
$(GOLANGCI_LINT): | $(LOCALBIN)
	@[ -f "$(GOLANGCI_LINT)-$(GOLANGCI_LINT_VERSION)" ] || { \
	  set -e; \
	  echo "Downloading golangci-lint $(GOLANGCI_LINT_VERSION)"; \
	  GOBIN="$(LOCALBIN)" go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_LINT_VERSION); \
	  mv "$(LOCALBIN)/golangci-lint" "$(GOLANGCI_LINT)-$(GOLANGCI_LINT_VERSION)"; \
	}
	@ln -sf "$$(realpath "$(GOLANGCI_LINT)-$(GOLANGCI_LINT_VERSION)")" "$(GOLANGCI_LINT)"
