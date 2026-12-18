<div align="center">

# new-api-sync

**让 [new-api](https://github.com/QuantumNous/new-api) 网关的渠道、模型和价格与上游保持同步**

[English](./README.md) · 简体中文

[![Release](https://img.shields.io/github/v/release/unorouter/new-api-sync?color=0ea5e9)](https://github.com/unorouter/new-api-sync/releases)
[![Bun](https://img.shields.io/badge/Bun-runtime-000?logo=bun)](https://bun.sh)
[![License](https://img.shields.io/github/license/unorouter/new-api-sync?color=22c55e)](./LICENSE)

</div>

---

> 友情链接：[LINUX DO](https://linux.do/) - 新的理想型社区

new-api 的状态同步器。它读取每个上游提供的模型，逐个实测，按不高于官方零售价的价格定价，然后让网关的渠道、模型和选项与之保持一致。部分运行不会改动范围之外的任何内容。

- **多种上游**：其他 new-api 实例、OpenRouter、NVIDIA NIM 以及任意 OpenAI 兼容接口。多个上游提供同名模型时自动故障转移。
- **先测后上架**：每个模型都要通过 HTTP、流式、工具调用和真实性检测（[ai-model-verifier](https://github.com/unorouter/ai-model-verifier)）才会对用户可见。
- **不高于零售价**：价格由多个公开来源投票得出，超过官方价的渠道直接丢弃。
- **命令行与控制台**：提供 Linux、macOS、Windows 单文件可执行程序，目标机器无需安装 Bun。

## 快速开始

```bash
bun install
cp config.example.yml config.yml        # 目标网关和你的上游
bun sync run --dry-run                  # 只显示差异，不做改动
bun sync run                            # 执行同步
bun sync run --only myrelay --models "claude-*"
bun ui                                  # 控制台 http://localhost:3000
```

也可以从 [Releases](https://github.com/unorouter/new-api-sync/releases) 下载可执行文件，运行 `./new-api-sync-linux-x64 ui`。

## 命令

| 命令             | 作用                                                                 |
| ---------------- | -------------------------------------------------------------------- |
| `sync run`       | 发现、实测、定价并应用。可用 `--only`、`--models`、`--type` 缩小范围 |
| `sync metadata`  | 不实测，只刷新模型元数据和价格                                       |
| `sync reset`     | 删除同步创建的全部内容                                               |
| `sync balance`   | 查看上游账户余额                                                     |
| `sync reconcile` | 对账上游与网关的用量日志，有无法解释的用量时退出码为 1               |
| `sync catalog`   | 只读，对比上游列表与已上架模型                                       |
| `sync ui`        | 启动控制台                                                           |

## 配置

全部字段见 `config.example.yml`，常用部分如下。

| 键                             | 用途                                                                     |
| ------------------------------ | ------------------------------------------------------------------------ |
| `target`                       | 网关地址、访问令牌和用户 ID                                              |
| `providers`                    | 每个上游一段（`newapi`、`openrouter`、`nvidia`、`openai-compatible` 等） |
| `blacklist`                    | 要跳过的模型通配符，`provider/glob` 只作用于某个上游                     |
| `modelMapping`、`groupMapping` | 重命名模型或上游分组标签中的片段                                         |
| `priceAdjustment`              | 按上游、厂商、模型通配符或类型加价或打折                                 |
| `channelParamOverride`         | 为名称匹配的渠道追加 `param_override` 操作                               |
| `verdictStore`                 | 可选的 S3 存储桶，让多台机器共享同一份实测缓存                           |

`config.global.yml`（可选）存放所有命名配置共用的设置，如语言、主题和共享黑名单。

## 工作原理

1. **发现**：读取每个上游的模型，按厂商、黑名单和通配符过滤。
2. **实测**：端到端测试每个模型并缓存结果。
3. **定价**：多个公开来源投票，封顶于零售价。
4. **比对**：将期望状态与网关当前状态比对。
5. **应用**：写入渠道、模型和选项，并清理孤立数据。

也支持原版 new-api。首次连接时会自动识别，并跳过仅分支版本才有的接口（孤立模型清理、模型元数据）。

## 许可证

[MIT](./LICENSE)
