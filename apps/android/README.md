# @mcbot/android — SteveDeck 安卓独立挂机版（APK）

面向**云手机**（红手指、雷电云手机、星界、摩尼卡等）与闲置挂机安卓设备的**自包含挂机 APK**。

安装打开即可直接在手机本地运行精简版 Minecraft 挂机引擎（内置 `nodejs-mobile` v18.20.4 + 精简 `@mcbot/engine` + 完整 Web UI），无需额外电脑或 Docker 服务器。

## 特性与设计取舍

- **自研轻量引擎**：已彻底移除 `prismarine-viewer` / `three` / `canvas`，3D 视角改用自研单端口二进制压缩流与轻量图集，大幅降低 APK 体积与云手机内存占用。
- **独立 `:engine` 进程 + 前台服务**：Node 引擎跑在独立进程 `EngineService`（含 `PARTIAL_WAKE_LOCK` + `WifiLock`），关闭/切换界面不断线，重启引擎可干净重建 V8 运行时。
- **不内置厂商保活偏方**：7×24 保活交由云手机/挂机设备本身处理，软件只使用标准 Android 前台服务。
- **可选局域网遥控**：默认仅监听本机 `127.0.0.1:8723`；顶部栏点击「局域网」即可一键切换为 `0.0.0.0:8723`，用电脑或主力机浏览器直接管理该挂机机上的所有机器人。
- **内置日志查看**：顶部栏「日志」直接查看 `engine.log`（自动限制 2 MB 轮转）。

## 本地构建

环境需求：JDK 17/21、Android SDK（含 `ndk;26.3.11579264`、`cmake;3.22.1`、platform 36）。

```bash
# 1. 构建 protocol / engine / ui
pnpm build

# 2. 部署 nodejs-mobile 预编译运行时（默认 arm64-v8a；可用 --abis=arm64-v8a,armeabi-v7a,x86_64 或 all）
node apps/android/scripts/prepare-node-mobile.mjs --abis=arm64-v8a

# 3. 打包精简引擎 + Web UI -> app/src/main/assets/engine-bundle.zip
node apps/android/scripts/prepare-bundle.mjs

# 4. 恢复 pnpm 工作区依赖（deploy 会重写工作区状态）
pnpm install --frozen-lockfile

# 5. 编译 APK（默认 arm64-v8a；多架构可传 -PstevedeckAbis=arm64-v8a,armeabi-v7a）
cd apps/android
./gradlew :app:assembleRelease
# 产物：app/build/outputs/apk/release/app-release.apk
```

> 正式发布签名通过环境变量注入：`ANDROID_KEYSTORE_PATH`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`；未配置时 `assembleRelease` 自动使用 debug 签名以便直接侧载测试。
