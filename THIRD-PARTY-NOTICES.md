# 第三方组件声明

本仓库整体以 **MIT 许可证**发布（见 [LICENSE](LICENSE)）。下列组件是随仓库分发的
**独立第三方程序**，遵循其各自许可证；它们仅作为可选的运行时被启动调用，不与本项目
代码链接、不混入本项目的源码。

## AutoHotkey v1.1.37.02

| 项 | 内容 |
|---|---|
| 位置 | `bin/autohotkey-v1/` |
| 许可证 | GNU General Public License v2.0（见 `bin/autohotkey-v1/license.txt`） |
| 源码 | `bin/autohotkey-v1/AutoHotkey_1.1.37.02_Source.zip`（随仓库提供，满足 GPLv2 源码分发要求） |
| 用途 | 可选的全局热键运行时。IronVault 以独立进程启动它并加载 `assets/hotkey.ahk`，不修改其代码 |
| 上游 | https://www.autohotkey.com/ |

分发包含 `bin/autohotkey-v1/` 的本仓库副本时，需一并保留其许可证与源码归档。

## Windows Hello 助手

Windows Hello 助手的源码在 `tools/hello-signer/`，由本仓库自行构建，
不属于第三方组件，随本项目 MIT 许可证发布。公开仓库只分发源码，
二进制 `bin/ironvault-hello-signer.exe` 由使用者本机 `npm run build:hello` 生成。
