[English](README.md) · 简体中文

# Browsen 实时浏览器视图（Orca 插件）

**Browsen** 浏览器扩展的 Orca 侧边栏配套插件。可直接在 Orca 内实时显示已连接到 Browsen 的 Chrome、Brave 或其他 Chromium 浏览器标签页，并支持可选的鼠标键盘接管、智能体光标追踪和紧急停止命令。

> 本插件只是**配套查看器**，不会替代 Browsen。你需要在同一台电脑上预先安装 Browsen 的本地宿主程序（native host）和浏览器扩展。

## 预览

![预览](assets/preview.png)

## 主要特性

- 在 Orca 右侧边栏实时串流标签页画面（通过零拷贝 `ArrayBuffer` 帧在主线程外解码）。
- 可选的 **60 FPS** 分屏标签页视图，通过本地回环 WebSocket（`127.0.0.1`）在 Orca 内置浏览器中打开。
- 支持**跟随模式**（自动切换到智能体正在操作的标签页）和手动接管控制（鼠标、滚轮、键盘、输入法 IME 及粘贴）。
- 提供紧急停止按钮和命令（`Browsen: Emergency Stop`），可立即暂停智能体操作。
- 当未安装 Browsen、后台服务未启动、没有已连接浏览器或扩展中关闭了实时视图时，会显示清晰的状态提示。
- **支持 9 种语言**：自动检测系统语言，也可通过 `language` 设置手动指定（`en`、`zh-CN`、`es`、`ja`、`ko`、`pt-BR`、`de`、`fr`、`ru`）。

## 环境要求

- **Orca** `>= 1.4.300`
- 已在本地安装 **Browsen**，并启用其本地宿主程序与浏览器扩展：
  - **Windows：** `%LOCALAPPDATA%\Browsen\native-host`
  - **macOS / Linux：** `~/.browsen/native-host`
- 在 Browsen 扩展弹窗中，将 **Live Viewer** 设为 **Agent tabs only** 或 **All tabs**。

## 平台支持

| 组件 | Windows | macOS | Linux |
| :--- | :--- | :--- | :--- |
| 本地宿主程序查找 | `%LOCALAPPDATA%\Browsen\native-host`（回退到 `~/.browsen/native-host`） | `~/.browsen/native-host` | `~/.browsen/native-host` |
| 60 FPS 标签页启动（`orca` CLI） | `ORCA_CLI_COMMAND`、`%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe` 或 `PATH` | `ORCA_CLI_COMMAND`、`/Applications/Orca.app/...`、`~/Applications/Orca.app/...` 或 `PATH` | `ORCA_CLI_COMMAND`、`~/.local/bin/orca`、`/usr/local/bin/orca` 或 `PATH` |

## 使用方法

1. 启动浏览器并确认 Browsen 扩展处于启用状态。
2. 在 Orca 侧边栏打开 **Browser** 面板。
3. 使用工具栏操作：
   - 选择已连接的浏览器/配置文件和标签页。
   - 切换 **Follow**，自动跟随智能体当前活动的标签页。
   - 点击 **Control**，向该标签页发送鼠标和键盘操作。
   - 点击 **60 FPS**，在 Orca 分屏浏览器标签页中打开同一实时画面。
   - 点击 **Stop**（或执行 `Browsen: Emergency Stop` 命令）暂停智能体。

## 安装

```sh
orca plugin install https://github.com/gomez5757/orca-plugin-browsen-visor
```

本地验证与开发运行：

```sh
orca plugin validate .
orca plugin dev watch .
```

## 权限与命令

- `storage:own` — 保存视图偏好设置（所选浏览器、跟随模式、适配方式与缩放比例）。
- `settings:own` — 读取插件自身的 `language` 设置（`auto`、`en`、`zh-CN`、`es`、`ja`、`ko`、`pt-BR`、`de`、`fr`、`ru`）。
- 面板：`viewer`（**Browser**）
- 命令：`stop`（**Browsen: Emergency Stop**）

## 许可证

MIT © 2026 gomez5757
