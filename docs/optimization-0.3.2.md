# 0.3.2 优化与验收

本次保留数据库结构版本 1，兼容 0.3.1、0.3.0 及更早的已有数据。应用版本和备份清单版本独立管理，JSON 作品交换格式不变。

## 日常使用变化

- 正常启动不再等待常规备份完成。首页显示后延迟 2 秒创建后台任务，复制封面、背景时可以继续编辑作品。数据库升级前的安全快照仍必须成功后才能升级。
- 备份显示阶段、资源复制进度和取消入口。手动与自动备份共用同一任务入口，避免同时复制多份。取消和失败不发布数据库入口；已成功发布的旧备份及当前资料库保留。
- 备份列表包含安全快照、实际占用大小、可用的版本与作品数量。普通备份可确认删除，安全快照单独保护。恢复先检查数据库和文件 SHA-256，再显示当前与备份的作品、动态、会话和设置数量，确认后执行；恢复仍会先备份当前库。
- 首页和日历共享元数据与请求。缓存有效期为 1 小时，跨周强制更新；旧格式缓存可以显示并后台更新。刷新失败保留原内容，错误或不属于当前 API 的缓存会重建。
- 日历先展示条目，封面最多 4 个并发下载，并遵守下载封面开关。离开页面会停止尚未开始的封面任务；切换资料库后不应用旧请求结果。日历缓存和图片使用临时文件原子替换。

备份是一致的时间点副本。后台复制过程中新增的编辑在当前库继续保存；它们不会倒写到已经生成的数据库快照。安全快照需要额外磁盘空间，普通备份的保留数量不会删除安全快照。

## 安装版升级

1. 先退出当前安装版，包括系统托盘中的进程。
2. 使用正式的 `ACG Tracker_0.3.2_x64-setup.exe` 更新原安装目录。当前使用 `D:\ACG Tracker\data` 时，应沿用该目录及已有自定义目录配置。
3. 首次启动检查设置中的资料库目录、作品数量和本地封面。0.3.1 的结构版本已经为 1，无需重复结构升级；0.3.0 等旧库仍按原规则先保留快照再增量升级。
4. 需要搬家时使用“导出完整资料库”，复制整个目录。单个 exe 和 JSON 作品导出均不包含全部资料库资源。

QA 验收包使用独立应用标识和隐藏调试窗口，只用于本地测试；不能作为正式安装包发布。正式包重新使用 `com.acg.tracker` 构建，不包含 QA 的端口配置。

## 回归与隔离安装验收

常规检查：

```powershell
npm test
npm run build
Push-Location src-tauri
cargo test --offline --lib
cargo clippy --offline --all-targets -- -D warnings
cargo fmt --all -- --check
Pop-Location
```

可选的实际资料库迁移检查使用私有副本，不能把正在使用的数据目录作为测试目标。`scripts/safety_backup.py` 通过稳定物理捕获后再在副本上创建 SQLite 快照，避免直接打开实际旧 WAL 数据库所需的旁文件。

安装验收依赖本地 NSIS、Windows WebView2、Node 和 Python，基线文件为 `outputs/ACG-Tracker-0.3.1-portable.exe`：

```powershell
python scripts/installer_acceptance.py init 'outputs/safety-日期/library-1'
$case = Get-Content outputs/active-acceptance.json -Raw | ConvertFrom-Json
npm run tauri -- build --no-bundle --config "$($case.case)\qa-config.json" -- --offline
python scripts/installer_acceptance.py prepare
python scripts/installer_acceptance.py run
# 验收完成后，必须重新构建正式版本
npm run tauri -- build --no-bundle -- --offline
```

脚本为测试包改用唯一的 QA 产品名、注册项、程序名、应用标识及工作区安装目录。实际执行静默安装、升级、备份、取消、恢复确认、托盘关闭、退出和卸载；通过本机回环接口提供可控的日历与图片，验证元数据去重及下载并发数。只复制核心数据库和全部作品资源，不重复复制数百 MB 的历史资源备份和可重建日历缓存；保留一个旧备份条目用于文件保留检查。升级与卸载前后逐文件核对私有测试数据，另检查正式安装版注册项是否变化。

这覆盖真实 NSIS 和 WebView2 的本机流程，仍有明确边界：它不是全新 Windows 虚拟机，不覆盖系统权限差异、缺少 WebView2 的机器或发布签名。需要这些环境时应补充相应机器上的验收。

验收输出在 `outputs/acceptance-*/`：`installer-report.json`、`ui-report.json` 和 `restore-preview.png`。实际数据副本的字段及资源检查另输出独立 JSON 报告；报告中的路径均指向私有副本。失败尝试保留到 `retained-attempt-*`，确认不再需要后可以只清理这些测试产物，原始安全快照不参与清理。
