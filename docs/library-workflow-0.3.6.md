# 0.3.6 资料库工作流与性能改进

## 返回作品库

作品库按资料库 ID 分别保存本次会话的类别、状态、年份、季度、标签、关键词、排序、已加载批次和滚动位置。进入详情再返回时恢复这些状态；其他页面进入时会先回到顶部。

首页和日历读取精简的卡片数据，长简介、笔记及链接仍完整保存在数据库中，进入详情或导出时读取。卡片首批显示 120 部，可继续分批加载；筛选、分类数量和搜索覆盖整个资料库。更改筛选时重新从首批开始，返回详情则恢复已加载批次。

## 健康检查与修复

入口为“设置 → 资料库与迁移 → 资料库体检 → 健康检查”。扫描使用独立只读 SQLite 连接及只读事务，文件检查在后台执行，扫描后若资料库已切换则拒绝返回旧结果。

检查包括数据库完整性、重复或无效来源 ID、异常类别与状态、日期与进度、评分、进度单位、本地封面缺失及库外封面、孤立历史记录。结果可按问题类型、标题或作品 ID 筛选，也可导出 JSON。每次页面先显示 50 项；极端情况下报告最多列出一万项，并明确提示截断及全部问题数量。

“查看作品”用于定位记录，“核对并修复”提供可编辑字段及修改前后预览。重复来源按组显示 ID，可选择具体作品核对；不会自动合并或删除作品。

预览不修改数据库或复制资源。确认修复时，后端重新校验资料库 ID、代次、作品版本和预览内容，先生成包含数据库、封面及背景的 `safety-repair-` 快照，再在事务内保存。仅更新实际修改字段，保留笔记、未知历史字段及其他记录。并发修改导致预览失效时，可重新加载并保留本次编辑，再次预览确认。

体检修复中的封面路径只接受当前资料库内已有文件或清空引用。选择新图片应进入作品详情的编辑器；清空失效引用不会删除原文件。结束日期与开始日期等需人工判断的异常保留给用户核对，不自动猜测。

数据库结构继续使用 schema version 1，未新增数据库迁移。

## 性能测量

在同机、相同的合成长简介与笔记资料库上，分别记录一次页面重载及三次读取。结果不是所有机器或每次启动的保证值。

| 作品数 | 首批卡片出现：改动前 → 后 | 列表读取量：改动前 → 后 | 同时渲染卡片：改动前 → 后 |
| --- | --- | --- | --- |
| 1,000 | 395 ms → 118 ms | 17.9 MB → 0.48 MB | 1,000 → 120 |
| 5,000 | 2,330 ms → 201 ms | 89.5 MB → 2.42 MB | 5,000 → 120 |

五千条数据的三次列表读取均值约从 2,197 ms 降至 154 ms。统计页直接接收数据库聚合结果，不再为了计算统计传输完整作品字段；个人评分优先、按集/卷估算及话数不换算卷数的规则保持一致。

原始测量和交互验收见 `outputs/0.3.6-validation.json` 引用的 `performance-comparison.json`、`library-workflow-report.json` 等报告。

## 源码与发布

已将此前验收的 0.3.5 源码整理为本地基线提交 `af01426`，本次 0.3.6 在同一开发分支独立提交。资料库、输出包、缓存、架构说明及本地检查报告仍保留本地，不进入源码提交。

`.github/workflows/ci.yml` 配置 push / pull request 检查：版本一致性、前端测试与构建、Rust 格式、单元测试和严格 Clippy。手动运行时可勾选打包，校验后归档程序与 SHA-256 清单。推送后才能在 GitHub 上执行，本轮本地验证不能替代远端执行结果。工作流使用只读源码权限，不包含自动发布 GitHub Release 的步骤。配置参考官方 [checkout](https://github.com/actions/checkout)、[setup-node](https://github.com/actions/setup-node)、[upload-artifact](https://github.com/actions/upload-artifact) 和 [工作流触发说明](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)。

本地检查与打包：

```powershell
npm run check:release
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
./scripts/package_release.ps1
```

离线开发环境已有依赖和本地 NSIS 工具时，可使用 `./scripts/package_release.ps1 -Offline -LocalNsisTools`。脚本先复制便携程序再打包安装器，并核对包名、各处版本、Windows 可执行文件版本、正式标识、QA 调试参数和 SHA-256。私有资料库迁移测试仍需显式提供工作区副本，不会在 CI 中访问用户机器上的数据。
