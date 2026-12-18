<div align="center">

# new-api-sync

**Keep a [new-api](https://github.com/QuantumNous/new-api) gateway's channels, models and prices in sync with its upstreams**

English · [中文](./README.zh.md)

[![Release](https://img.shields.io/github/v/release/unorouter/new-api-sync?color=0ea5e9)](https://github.com/unorouter/new-api-sync/releases)
[![Bun](https://img.shields.io/badge/Bun-runtime-000?logo=bun)](https://bun.sh)
[![License](https://img.shields.io/github/license/unorouter/new-api-sync?color=22c55e)](./LICENSE)

</div>

---

> Friends: [LINUX DO](https://linux.do/) - 新的理想型社区

A reconciler for new-api. It reads what every upstream serves, probes each model live, prices it under the canonical retail price, then makes the gateway's channels, models and option maps match. A partial run never touches what is out of its scope.

- **Many upstreams.** Other new-api instances, OpenRouter, NVIDIA NIM and any OpenAI compatible API, with per model failover when several serve the same name.
- **Probed before published.** Every model passes HTTP, streaming, tool call and authenticity checks ([ai-model-verifier](https://github.com/unorouter/ai-model-verifier)) before users see it.
- **Never above retail.** Prices are voted from public sources and a lane that would cost more than list is dropped.
- **CLI and dashboard.** Single file binaries for Linux, macOS and Windows, no Bun needed on the target.

## Quick start

```bash
bun install
cp config.example.yml config.yml        # target gateway plus your providers
bun sync run --dry-run                  # show the diff, change nothing
bun sync run                            # apply
bun sync run --only myrelay --models "claude-*"
bun ui                                  # dashboard on http://localhost:3000
```

Or grab a binary from [Releases](https://github.com/unorouter/new-api-sync/releases) and run `./new-api-sync-linux-x64 ui`.

## Commands

| Command          | What it does                                                               |
| ---------------- | -------------------------------------------------------------------------- |
| `sync run`       | Discover, probe, price and apply. `--only`, `--models`, `--type` narrow it |
| `sync metadata`  | Refresh model metadata and prices without probing                          |
| `sync reset`     | Delete everything the sync created                                         |
| `sync balance`   | Upstream account balances                                                  |
| `sync reconcile` | Upstream usage logs against the gateway's, exit 1 on unaccounted usage     |
| `sync catalog`   | Read only, what an upstream lists against what is published                |
| `sync ui`        | The dashboard                                                              |

## Configuration

`config.example.yml` documents every field. The parts most setups touch are below.

| Key                            | Purpose                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| `target`                       | Gateway URL, access token and user id                                                   |
| `providers`                    | One block per upstream (`newapi`, `openrouter`, `nvidia`, `openai-compatible` and more) |
| `blacklist`                    | Model globs to skip, `provider/glob` scopes one to a provider                           |
| `modelMapping`, `groupMapping` | Rename models, or fragments of upstream group labels                                    |
| `priceAdjustment`              | Markup or discount per provider, vendor, model glob or type                             |
| `channelParamOverride`         | Extra `param_override` operations for channels matching a glob                          |
| `verdictStore`                 | Optional S3 bucket so several machines share one probe cache                            |

`config.global.yml` (optional) holds settings shared by every named config, like locale, theme and a shared blacklist.

## How it works

1. **Discover** what each provider serves, filtered by vendor, blacklist and globs.
2. **Probe** each model end to end and cache the verdict.
3. **Price** by vote across public sources, capped at retail.
4. **Diff** the desired state against the gateway.
5. **Apply** channels, models and option maps, then clean up orphans.

It also works against upstream new-api. A vanilla gateway is detected on first use and the fork only routes (orphan cleanup, model metadata) are skipped.

## License

[MIT](./LICENSE)
