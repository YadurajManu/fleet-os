VERSION ?= 0.8.0
export VERSION
LDFLAGS := -s -w -X main.Version=$(VERSION)
OUT     := dist

# Static binaries with no libc dependency: the install script has to work on
# a Pi running Raspberry Pi OS and on an Alpine VPS without asking questions.
GO_BUILD = CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)"

.PHONY: all build test vet fmt clean dist checksums check-release-version

all: vet test build

build:
	$(GO_BUILD) -o $(OUT)/fleet-agent ./cmd/agent

test:
	go test ./...

vet:
	go vet ./...

fmt:
	gofmt -l -w .

# Only publish versions the agent can compare. Local builds can still use dev.
check-release-version:
	@awk 'BEGIN { exit !(ENVIRON["VERSION"] ~ /^v?[0-9]+\.[0-9]+\.[0-9]+$$/) }' || \
		{ echo "Release VERSION must be X.Y.Z or vX.Y.Z" >&2; exit 1; }

## dist cross-compiles every architecture the control plane schedules onto.
dist: check-release-version
	@mkdir -p $(OUT)
	@rm -f $(OUT)/*
	GOOS=linux   GOARCH=arm64        $(GO_BUILD) -o $(OUT)/fleet-agent-linux-arm64       ./cmd/agent
	GOOS=linux   GOARCH=arm GOARM=7  $(GO_BUILD) -o $(OUT)/fleet-agent-linux-armv7       ./cmd/agent
	GOOS=linux   GOARCH=amd64        $(GO_BUILD) -o $(OUT)/fleet-agent-linux-amd64       ./cmd/agent
	GOOS=darwin  GOARCH=arm64        $(GO_BUILD) -o $(OUT)/fleet-agent-darwin-arm64      ./cmd/agent
	GOOS=darwin  GOARCH=amd64        $(GO_BUILD) -o $(OUT)/fleet-agent-darwin-amd64      ./cmd/agent
	GOOS=windows GOARCH=amd64        $(GO_BUILD) -o $(OUT)/fleet-agent-windows-amd64.exe  ./cmd/agent
	@$(MAKE) checksums
	@ls -lh $(OUT)

# Publish the linker version and hashes together, even when regenerating in place.
checksums: check-release-version
	@set -eu; cd "$(OUT)"; \
		tmp=$$(mktemp .SHA256SUMS.XXXXXX); \
		trap 'rm -f "$$tmp"' EXIT; \
		{ printf '# version=%s\n' "$$VERSION"; shasum -a 256 fleet-agent-*; } > "$$tmp"; \
		chmod 644 "$$tmp"; \
		mv "$$tmp" SHA256SUMS

clean:
	rm -rf $(OUT)
