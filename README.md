<h1 align="center">SteveDeck</h1>

<p align="center">
  <strong>Minecraft Java 版多账号挂机控制台</strong><br>
  在手机或电脑上查看 3D 视角、接管移动、操作背包和编排脚本。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Minecraft-1.8--1.21+-brightgreen?logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiI+PHJlY3QgZmlsbD0iIzU1OEIyRiIgd2lkdGg9IjE2IiBoZWlnaHQ9IjE2Ii8+PHJlY3QgZmlsbD0iIzc5QTg0NyIgeD0iMiIgeT0iMiIgd2lkdGg9IjQiIGhlaWdodD0iNCIvPjxyZWN0IGZpbGw9IiM3OUE4NDciIHg9IjEwIiB5PSI4IiB3aWR0aD0iNCIgaGVpZ2h0PSI0Ii8+PC9zdmc+" alt="Minecraft">
  <img src="https://img.shields.io/badge/Node.js-Mineflayer-339933?logo=node.js&logoColor=white" alt="Node.js 与 Mineflayer">
  <a href="packages/engine/native/block-scan"><img src="https://img.shields.io/badge/Rust-Acceleration-b7410e?logo=rust&logoColor=white" alt="Rust 加速模块源码"></a>
  <img src="https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=white" alt="Tauri">
  <img src="https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white" alt="Docker">
  <img src="https://img.shields.io/badge/License-Non--Commercial-orange" alt="License">
</p>

<p align="center">
  <a href="https://github.com/Picadoo/SteveDeck/releases/download/preview-0.1.16/SteveDeck-Preview_0.1.16_arm64-v8a.apk"><strong>Android ARM64 · 0.1.16 Preview</strong></a> ·
  <a href="https://github.com/Picadoo/SteveDeck/releases/download/preview-0.1.16/SteveDeck-Preview_0.1.16_x64-setup.exe"><strong>Windows x64 · 0.1.16 Preview</strong></a> ·
  <a href="https://github.com/Picadoo/SteveDeck/releases/latest">正式版</a> ·
  <a href="docs/USER_GUIDE.md">使用指南</a>
</p>

把引擎放在闲置手机、电脑或自托管服务器上，就可以从另一台设备打开控制台。比如挂机时背包满了，你可以用手机切到 3D 视角，点地面走到箱子旁，存好物品再继续挂机。关闭遥控网页后，远端引擎仍会运行。

> **手机怎么选？** 遥控已有引擎时，用浏览器打开控制台即可。只要远端启用了 Rust 加速，手机就能直接受益。需要在手机上独立挂机时，下载 Android ARM64 安装包，当前 APK 内置 Node 18 和 JavaScript 引擎，不含 Rust 加速模块。

<p align="center">
  <img src="docs/screenshots/实时视角截图.png" alt="3D 实时视角" width="820">
</p>

---

## 选哪个版本

| 安装包 | 适合谁 | 源码分支 |
|---|---|---|
| [0.1.16 Preview](https://github.com/Picadoo/SteveDeck/releases/tag/preview-0.1.16) | 想使用多号统一调度、脚本后台菜单或 Windows 本地 Rust 加速的用户 | [`main`](https://github.com/Picadoo/SteveDeck/tree/main) |
| [0.1.14 正式版](https://github.com/Picadoo/SteveDeck/releases/tag/v0.1.14) | 希望沿用当前正式版、桌面自动更新或 Docker `latest` 的用户 | [`legacy/node-engine`](https://github.com/Picadoo/SteveDeck/tree/legacy/node-engine) |

支持 Rust 加速的引擎已进入默认分支 `main`。GitHub Releases 的 `Latest` 仍指向 0.1.14 正式版。要使用 0.1.16，请从本页顶部手动下载安装包。

两个版本都使用引擎协议 `2`。预览版与正式版分开存储本地数据，可以并存。已安装 0.1.15 Preview 的用户可以直接升级。Android 预览版使用测试签名，Windows 预览版未做代码签名。[下载 SHA-256 校验值](https://github.com/Picadoo/SteveDeck/releases/download/preview-0.1.16/SHA256SUMS.txt)

升级前可在「设置 → 配置备份 / 迁移」导出配置。**备份可能包含明文密码，请勿分享。** 使用两套引擎时，避免同时登录同一个游戏账号。

## 从手机或电脑开始

| 你想怎样使用 | 如何开始 | 引擎运行在哪里 |
|---|---|---|
| 闲置手机独立挂机 | 在 64 位 ARM 设备上安装 APK，启动本机引擎，允许前台服务持续运行 | Android 内置 Node 18 和 JS 引擎，预览版默认端口 `8724` |
| 电脑本地挂机 | 安装 Windows x64 客户端，启动内置引擎，添加游戏账号 | 电脑本机，预览版默认启用 Rust 加速 |
| 手机遥控已有引擎 | 用手机浏览器打开引擎网页并输入访问令牌，或在客户端扫码配对 | 远端主机，能否使用 Rust 取决于远端引擎 |

浏览器首次访问时从引擎加载网页。连接后，网页通过 HTTP 和 Socket.IO 发送操作、接收状态与 3D 数据。引擎负责连接游戏服和执行脚本。**访问令牌和配对二维码都能用于控制引擎，请勿公开分享。** 外网访问请先阅读[远程访问指南](docs/REMOTE_ACCESS.md)。

## 0.1.16 Preview 的变化

- **多号错峰运行**　物理休眠、状态同步、背包比对、区块裁剪和断线检查共享一个计时器。定时指令按需加入。战斗、移动和协议心跳保留原有节奏。
- **弱网重连**　同一连接路线的账号错开登录，减少网络延迟导致的集中重试。多个账号同时直连同一服务器时，可合并相同的版本探测。
- **脚本后台操作**　脚本和自动任务打开的菜单在后台处理，手动打开的箱子和菜单照常显示。预览版移除了内置 AI 生成入口，保留可视化编辑、录制回放和自定义 JS。
- **按服务器查看信息**　可以为不同服务器自定义日志分栏，查看 TAB 玩家列表，在切换世界后刷新附近实体。

### Rust 加速了什么

Node.js 和 Mineflayer 负责游戏连接、世界状态、脚本和多号调度。Rust 原生模块负责支持的 3D 区块编码、DEFLATE 压缩，以及 1.12 至 1.12.2 标准世界中的部分挖矿和农场方块查询。遇到不支持的布局或原生模块不可用时，引擎沿用 JS 和 Node.js 的实现。

| 本地测试 | 结果 |
|---|---|
| 模拟 50 个账号，每号 5 项后台检查 | 250 项检查共用 1 个调度计时器，首轮分 10 批执行 |
| 模拟 20 个视角移动，合计接收 1,000 列区块 | 旧版与优化版收齐时间的中位数分别为 6.96 秒和 4.08 秒 |

区块测试包含发送队列、编码和压缩的改动，使用本机模拟接收端。结果不能单独归因于 Rust，也不能用来估算一台手机或服务器能挂多少个账号。[查看测试条件、复现命令与限制](docs/PERFORMANCE.md)

## 实时交互

- **3D 实时视角** — 自研轻量 WebGL1 浏览器内 Minecraft 画面（单端口二进制压缩流，第一 / 第三人称切换，点击地面走位，实体名牌与皮肤渲染）
- **键盘直控** — WASD 移动、空格跳跃、Shift 潜行，像在玩 MC
- **背包管理** — 完整背包界面，拖拽 / 丢弃 / 使用物品 / 装备武器防具，不改主手还原
- **GUI 窗口** — 打开箱子、村民交易、服务器菜单，点击槽位操作，支持按名字/Lore 搜索按钮
- **模组界面适配** — DragonCore 1.12.2 的配置/按键/槽位协议，以及显式配置的 VexView 菜单；按服务器端点启用，支持可视化脚本。[开发说明](docs/DRAGONCORE.md)
- **聊天字幕** — 聊天消息和 ActionBar 浮在 3D 视角上方，像游戏内 HUD
- **告示牌 / 书本** — 读取告示牌内容、翻阅成书

服务器玩法通过[独立适配接口](docs/SERVER_ADAPTERS.md)扩展。公开框架不附带具体服务器的账号、地址、地图坐标、兑换规则或挂机脚本。DragonCore 支持有明确的版本与静态解析范围，不等同于完整客户端渲染器。

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/screenshots/背包界面截图.png" alt="背包管理"><br><sub>背包管理 · 拖拽 / 装备 / 使用 / 潜行使用</sub></td>
    <td align="center" width="50%"><img src="docs/screenshots/概览界面截图.png" alt="概览界面"><br><sub>概览 · 状态 / 坐标 / 实时指标</sub></td>
  </tr>
</table>

---

## 自动化模块

| 模块 | 说明 |
|---|---|
| **自动挖矿** | 矿脉跟随、Baritone 式区域选取 (sel1/sel2)、搭方块脱困、Find 探矿模式 |
| **追怪系统** | 关键词 / 全部怪物两种模式，RPG 全息名牌识别，矩形区域限定，玩家在旁自动装死 |
| **自动农场** | 收割 · 补种 · 骨粉催熟，六种作物 |
| **自动钓鱼** | 持杆自动抛竿收竿 |
| **自动战斗** | 杀戮光环，PVP/PVE 可切 |
| **跟随** | 类 Baritone follow，按玩家名 / 关键词 / 最近 |
| **垃圾清理** | 自动丢弃腐肉等垃圾 |
| **日志监听** | 自定义规则匹配聊天 / 系统消息，触发提醒或动作 |
| **挂机通知** | 死亡 / 被踢 / 掉线时 Webhook 推送到手机——Server酱 / 钉钉 / 飞书 / 企业微信 / Discord / Bark |

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/screenshots/内置模块截图.png" alt="模块面板"><br><sub>托管模块 · 一键开关 + 运行统计</sub></td>
    <td align="center" width="50%"><img src="docs/screenshots/日志监听规则截图.png" alt="日志监听规则"><br><sub>日志监听 · 自定义匹配规则</sub></td>
  </tr>
</table>

---

## 积木脚本

只想在点击后执行一次，就关闭循环，不添加自动触发器。需要自动响应时，可以从「背包满自动存箱」「低血量自动回家」「两点巡逻」等模板开始，修改地点和条件后再保存。

- 血量低于阈值 → 自动回家 / 吃药
- 背包满了 → 去指定箱子存物品
- 被攻击 → 装备武器反击
- 定时 → 跳一下防踢 / 执行命令
- 保命触发器（血量 / 受伤）**可以抢占**正在运行的脚本
- 支持调整步骤顺序、插入动作、设置条件和调用子脚本
- 支持录制操作，录制结束后可在编辑器中调整步骤并回放
- 支持自定义 JS 脚本（进阶）

<p align="center">
  <img src="docs/screenshots/脚本编辑器截图.png" alt="积木脚本" width="820">
</p>

---

## 批量管理与轻量模式

- **轻量模式** — 保留登录、防挂机踢、视角与背包，减少常驻模块。需要战斗、采集或脚本时请选择普通模式
- **批量起名** — 可为一组轻量账号生成不同风格的名称
- **登录服支持** — 首次进服自动注册、之后自动登录（AuthMe 等）
- **先试连后批量** — 首个账号连接成功后，再创建其余账号
- **按服管理** — 侧栏折叠分组，批量上线 / 下线 / 删除按服务器粒度

<p align="center">
  <img src="docs/screenshots/添加假人界面截图.png" alt="批量假人" width="640">
</p>

---

## 添加账号与连接设置

在控制台添加机器人，填写 Minecraft 服务器地址和登录方式。地址支持 `host:port`，游戏版本留空可自动识别。连接远程引擎时使用引擎地址和访问令牌，游戏账号单独配置。

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/screenshots/添加机器人界面截图.png" alt="添加机器人"><br><sub>添加机器人 · 离线 / 微软正版 / Forge</sub></td>
    <td align="center" width="50%"><img src="docs/screenshots/总设置截图.png" alt="设置"><br><sub>设置 · 主题 / 连接 / 引擎</sub></td>
  </tr>
</table>

---

## 从源码运行

开发环境使用 Node.js 22 和 pnpm 11.5.0。以下命令从 `main` 启动本机引擎，默认使用 JS，无需安装 Rust。

```bash
git clone https://github.com/Picadoo/SteveDeck.git
cd SteveDeck
pnpm install --frozen-lockfile
pnpm build
pnpm start:engine
```

打开 `http://127.0.0.1:8723/`，使用交互式终端显示的访问令牌连接。若终端只显示指纹，可在私密终端中设置 `ENGINE_PRINT_TOKEN=1` 后重新启动。

如需单独保留 0.1.14 的源码，可在上级目录执行 `git clone --branch legacy/node-engine https://github.com/Picadoo/SteveDeck.git SteveDeck-legacy`。

<details>
<summary>在 Windows 开发机上为 main 启用 Rust 加速</summary>

先完成上面的依赖安装和构建，停止已启动的引擎。在已配置 Rust 和 MSVC 的 PowerShell 中，从仓库根目录执行以下命令。

```powershell
cargo fetch --locked --manifest-path packages/engine/native/block-scan/Cargo.toml
pnpm --filter @mcbot/engine build:scan
$env:STEVEDECK_VIEWER_PACK = "rust"
$env:STEVEDECK_BLOCK_SCAN = "rust"
pnpm start:engine
```

普通源码构建默认使用 JS。原生模块需要与运行引擎的操作系统和 CPU 架构匹配。关闭此 PowerShell 窗口后，临时设置的环境变量随之清除。

</details>

<details>
<summary>在本机使用 Docker Compose</summary>

在仓库根目录创建 `.env`，设置随机生成的 `ENGINE_TOKEN`。需要其他设备连接时，将 `ENGINE_PUBLIC_HOST` 设为它们能访问的主机地址。Compose 默认映射 `8723` 端口，请限制访问来源。

```bash
docker compose --env-file .env -f docker/docker-compose.yml up -d --build
```

默认 Docker 构建使用 JS 引擎。预览版安装包不会更新 Docker 的 `latest` 标签。

</details>

## 项目结构

```
SteveDeck/
├── packages/
│   ├── protocol/    # 共享 TS 类型与事件常量
│   ├── engine/      # Node.js + Mineflayer，引擎、脚本和 HTTP / Socket.IO 接口
│   │   └── native/block-scan/  # Rust 区块编码、压缩与方块扫描
│   └── ui/          # React + Vite + Tailwind 共享界面
├── apps/
│   ├── desktop/     # Tauri 2 → Windows
│   ├── android/     # 自包含挂机 APK（内置 Node 精简引擎 + 前台服务，面向云手机）
│   └── mobile/      # Tauri 2 → Android 远程遥控壳
└── docker/          # Docker 镜像与 compose
```

---

## 文档

- [使用指南](docs/USER_GUIDE.md) — 部署、连接、功能说明
- [远程访问 / 内网穿透](docs/REMOTE_ACCESS.md) — 家里主机跑引擎，手机在外网遥控
- [构建指南](docs/BUILD.md) — 引擎 / Docker / 桌面 / Android
- [服务器适配](docs/SERVER_ADAPTERS.md) — 独立适配接口与规则扩展
- [性能说明](docs/PERFORMANCE.md) — 引擎与客户端优化

---

## 🙏 致谢

SteveDeck 站在 [PrismarineJS](https://github.com/PrismarineJS) 生态的肩膀上，引擎核心由这些优秀的开源项目驱动：

- [**mineflayer**](https://github.com/PrismarineJS/mineflayer) — 强大的 Minecraft 机器人框架，本项目的引擎基石
- [**mineflayer-pathfinder**](https://github.com/PrismarineJS/mineflayer-pathfinder) — A* 寻路
- [**minecraft-data**](https://github.com/PrismarineJS/minecraft-data) — 跨版本游戏数据

桌面端由 [Tauri](https://tauri.app) 构建。感谢这些项目的维护者们。

本项目的架构设计、编码、调试与文档由多位 AI 编程助手协作完成 —— 感谢 Anthropic 的 [Claude Code](https://claude.com/claude-code)（**Claude Opus 4.8** 与 **Fable 5**）、Google DeepMind 的 **Antigravity (Gemini)**，以及 OpenAI 的 **Codex / GPT**。

## 📝 License

**[非商业许可](LICENSE)** — 个人 / 学习 / 研究 / 非营利用途免费使用、修改、分发；**商业用途需事先取得作者书面授权**（销售、付费产品/服务、商业盈利运营等）。商业授权请通过本仓库联系作者。

> 第三方依赖（mineflayer、mineflayer-pathfinder 等）各自采用其原有开源协议（多为 MIT），本协议不改变这些组件的授权条款。
