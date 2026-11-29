# 0.3.9 弹窗定位与构建清理

## 弹窗

所有 GlassModal 弹窗通过 React Portal 挂到 document.body，避免父卡片的 backdrop-filter、动画或滚动位置改变固定定位参照。

弹窗限制在当前视口内，标题和底部操作栏独立保留，内容区可以滚动。原有作品编辑表单继续保留内部的固定操作栏。支持 Esc、焦点限制、关闭后恢复原焦点与背景滚动状态；忙碌时仍按原规则阻止关闭。设置中的表格样式随弹窗保留。

回归覆盖从详情页较低位置打开作品关联，在 960×640、1280×840／1.5 倍像素密度、1920×1000 下检查完整边界，并通过真实鼠标坐标点击取消和保存按钮，不依靠程序直接触发 click。

## 自动清理

- `npm run build` 完成后清理前端临时配置、Vite 预构建缓存和 TypeScript 构建状态；保留 dist 作为前端构建结果。
- `npm run tauri -- build ...`、`npm run tauri -- bundle ...` 在命令退出后清理本项目的 Rust 中间库、临时对象、调试符号、测试可执行文件、增量目录和本项目的构建缓存。失败退出也会清理已生成的本项目中间文件。
- `scripts/package_release.ps1` 使用相同命令，所以离线发布和 CI 发布同样执行清理。构建过程关闭 Rust 增量缓存，减少空间增长。
- 需要单独清理时运行 `npm run clean:build`。

保留：源码、node_modules 依赖、可复用的第三方 Rust 依赖编译缓存、NSIS 工具、dist、主程序 exe、安装包、安装脚本及校验报告。不会递归删除整个 target 或 outputs，也不会清理资料库、封面、背景、历史备份和验收证据。

清理只使用预定义路径和本项目产物名称。路径必须解析到当前工作区内；遇到 junction／符号链接或目录内的资料库标识会跳过，防止跟随链接或误删自定义资料库。清理日志写入 `outputs/build-cleanup-last.json` 与 `outputs/build-cleanup-history.jsonl`。

清理后本项目自身的 Rust 文件需要重新编译，第三方依赖缓存仍可复用。直接调用 cargo 或绕过项目脚本调用 Tauri CLI 不会经过这些 npm 包装命令，需要自行执行 `npm run clean:build`。

本次不更改数据库结构，继续使用 schema version 3。
