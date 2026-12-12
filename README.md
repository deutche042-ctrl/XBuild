# XBuild

简洁且神秘的桌面端编码代理


## 架构

```
Renderer
   │  window.desktop.call / onEvent / terminal
Tauri
   │  stdio
xbuild-host 
   core-manager
   │  Codex v2 JSON-RPC
xbuild-pi-core
```

依赖方向单向
Renderer-host-pi-core-Pi SDK。

## 环境要求
这里是暂时的环境要求 Tauri是跨平台框架支持编译二进制到其他平台
macOS为我的开发环境 你可以自己添加其他编译目标
- macOS Apple Silicon
- Node ≥ 22.19（`nvm` 安装 24.x）
- Rust stable（`rustup`）
- Xcode Command Line Tools

## 致谢
XBuild使用了如下仓库的代码
[OpenClaudeDesktop](https://github.com/oleyyu/OpenClaudeDesktop) 
[Pi](https://github.com/earendil-works/pi)
