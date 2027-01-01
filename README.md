# Hitomi 批量下载器

Chrome Manifest V3 扩展，支持从列表页或作品链接建立下载队列，逐部打包 ZIP，并提供重复识别、已下载跳过、失败重试和自定义目录保存。

**[查看操作说明](操作说明.md)**，了解首次安装、筛选与重下、保存路径、结果报告和常见故障。

## 快速开始

1. 在 Chrome 110 或更高版本中打开 `chrome://extensions/`，启用开发者模式。
2. 点「加载已解压的扩展程序」，选择当前含 `manifest.json` 的目录。无需构建或安装依赖。
3. 打开目标页面，点工具栏扩展图标或页面右下角的「批量下载」。核对勾选数量和实际保存位置，再点「开始下载」。

默认路径为 `<浏览器下载目录>/Hitomi/<作者>/<标题>.zip`。下载期间请保持面板打开。列表最多 2000 部，单批最多 1000 部，单部 ZIP32 包须小于 4 GiB。只下载有权保存的内容。

## 检查更新

点击面板左上角的「检查更新」，按数字分段比较当前版本和 [GitHub main](https://github.com/J1nRay/Hitomi-batch-downloader/blob/main/manifest.json) 的 `manifest.json`。同版提交不会触发更新。发现新版后在 Windows 原目录双击 `更新插件.cmd`，确认后备份并覆盖，再到 `chrome://extensions/` 重新加载。手动升级和恢复步骤见[操作说明](操作说明.md)。

维护者应在准备好可用版本时提高 `manifest.json` 的 `version`。扩展只读取远端 JSON，实际安装由独立的本地工具处理。若变更运行文件清单，请同步检查 `update.ps1` 的文件列表和测试。旧工具遇到不兼容的文件布局时会要求手动更新。

## 代码结构

| 文件 | 职责 |
| --- | --- |
| `manifest.json`、`sw.js`、`content.js` | 权限、站点入口、复用面板、为扩展自身的站点请求设置 Referer |
| `manager.html`、`manager.css`、`manager.js` | 选择与筛选、排序去重、设置、进度、失败记录和文本报告 |
| `lib/hitomi.js` | 地址分类、索引与 HTML 解析、作品信息、图片地址、请求超时与重试 |
| `lib/engine.js` | 串行处理作品，单部内并发取图，管理停止、清空和重试 |
| `lib/zip.js` | UTF-8 文件名、CRC32、ZIP32 存储模式，不重复压缩图片 |
| `lib/saver.js` | 浏览器下载与目录直写、文件冲突处理、文件名索引、落盘确认 |
| `lib/update.js`、`更新插件.cmd`、`update.ps1` | GitHub 版本检查、Windows 本地备份与更新 |
| `tests/*.test.js` | 离线回归测试，Windows 额外在临时目录验证覆盖和回滚 |

## 维护要点

- 列表优先使用 `.nozomi` 大端整数索引，失败时回退到 HTML 链接解析。HTML 模式最多请求 40 页，不能保证覆盖由站点脚本动态加载的搜索结果。
- `gg.js` 提供基准路径和分片规则。每页以 `parseInt(hash.slice(-1) + hash.slice(-3, -1), 16)` 得到 `inum`。命中 case 表时使用分片 1，否则使用分片 2。WebP、AVIF 和原图分别使用 `w`、`a` 和空前缀，原图路径另带 `images/`。只缓存成功的 CDN 域名，按页选择格式与分片。
- 同一会话的并发请求共享初始化。403 和 404 可触发候选地址切换，429、服务端错误和网络中断按设置退避重试。请求超时覆盖响应正文。单页失败会中止该部其他图片请求，避免写出缺页 ZIP。
- `hb.settings`、`hb.done`、`hb.failed` 位于 `chrome.storage.local`。成功记录最多 3000 条，失败清单最多 500 条。`hb.session`、`hb.tmpl` 和 `hb.g.<ID>` 分别缓存站点会话、CDN 域名和作品信息。自定义目录句柄由 IndexedDB 保存，重开面板时检查权限。
- 文件名索引基于仍存在的浏览器下载记录，自定义目录模式还会合并目录扫描结果。普通 ZIP 重名时另存，结果报告 `_下载结果.txt` 允许覆盖。文件名比对和首尾页摘要都可能误判，请保留用户的手动选择。

## 本地验证

在本仓库根目录使用 Node.js 22 运行，无需安装第三方包。

```powershell
node --test
```

完整开发工作区另有同级的 `tools/`，只克隆扩展仓库时可能没有该目录。以下命令在同时包含 `hitomi-batch-downloader/` 与 `tools/` 的上级目录执行。

```powershell
node tools/test-hitomi.js
node tools/test-engine.js
node tools/test-zip.js
python -m zipfile -t tools/out-test.zip
node tools/build-preview.js
python -X utf8 tools/test-ui.py
```

- 修改 `manager.html` 后先运行 `build-preview.js`。界面回归通过本地 HTTP 服务和独立的无头 Chrome 配置运行，模拟站点、下载和自定义文件系统。Chrome 路径见 `tools/test-ui.py` 中的 `CHROME`。
- 离线预览页为 `tools/preview.html`。可组合 `?sort`、`?autostart`、`?fs`、`?fail`、`?hangsave`、`?dbg` 和 `?nohint`。例如 `?fs&autostart` 会模拟自定义目录批量保存。`probe` 用于自动化回传测试结果。
- `node tools/make-icons.js` 用于重新生成图标。`node tools/check-live.js <作品ID> <抽样页数>` 会访问真实站点，按页统计请求次数，独立于离线测试。
