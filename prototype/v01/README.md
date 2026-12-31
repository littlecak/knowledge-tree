# MVP-01 / V01
仅验证本地Workspace、Category/Topic、目录映射与稳定UUID，不是完整V1.0软件。
## 运行
Windows 11 x64，Node.js、Rust stable MSVC、Visual Studio C++及Windows SDK、WebView2。
在本目录执行：
```powershell
npm ci
npm run tauri dev
```
若Rust安装时未修改PATH，当前终端先执行 `$env:Path="$env:USERPROFILE\.cargo\bin;$env:Path"`。
创建知识库时输入“现有父目录下尚不存在的新目录”的绝对路径；打开时输入已有根目录。类型由用户明确选择，Topic下Category由Rust拒绝。
前端不读写知识库文件；Rust维护单进程活动会话。请勿使用正式资料或同时运行多实例。
## 检查
```powershell
npm run build
cargo test --manifest-path src-tauri/Cargo.toml --no-default-features
npm run tauri -- build --debug --no-bundle
```
数据字段与Schema来自冻结T0-02，复制在src-tauri/schemas/contracts.json。当前只初始化空正文/空资源清单，不提供正文/资源编辑。
接口：workspace_create/open/close、scanner_refresh、node_create、node_rename，输入sessionId和业务ID，错误结构含code/message/path/details。
V01特意未实现跨进程权限、监控、索引、managed-state或完整恢复。扫描遇缺失/损坏元数据报警并保持原件，不自动登记未知外部目录；后续V05/V06再接对应机制。

## MVP-01 / V02 双布局验证

在本工程上增量加入 React Flow 画布，保留上面的 V01 创建、扫描、重命名操作。界面左侧操作真实知识库，中央切换树形/思维导图，右侧查看真实 NodeDto；选择节点后可“定位选中”。

- 树形：`@dagrejs/dagre`，支持 TB/LR。
- 思维导图：`d3-hierarchy`，根分支交替左右排列。
- 两种布局直接复用 Rust Snapshot；NodeId 用作 React Flow ID。位置、缩放、选择仅在内存中，不写业务文件。
- 节点宽高先由 React Flow 实际测量，再交给 Web Worker 布局。布局返回携带 sessionId/epoch/revision/模式/方向，过期结果丢弃。
- Style 读取既有 Schema 字段。本次不提供样式编辑、自由拖拽改层级或位置持久化。

新增源码位于 `src/tree/`；纯布局测试位于 `tests/layout.test.ts`。未增加 V03～V06 功能。

### V02 检查与证据复现

Node.js 24 环境中执行：

```powershell
npm run test:layout
npm run build
cargo test --manifest-path src-tauri/Cargo.toml --no-default-features
npm run tauri -- build --debug --no-bundle
```

真实桌面测试使用本机 WebView2 的 CDP，不能用普通浏览器模拟 Rust IPC。先按上面的命令构建，单独启动测试程序：

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222'
$env:WEBVIEW2_USER_DATA_FOLDER=Join-Path $env:TEMP ('knowledge-tree-v02-webview-'+[guid]::NewGuid())
Start-Process -FilePath "$PWD\src-tauri\target\debug\knowledge-tree-v01.exe" -WindowStyle Hidden
node scripts/v02-desktop-verify.mjs exercise
```

同一时刻仅保留一个带 9222 调试端口的测试实例。`exercise` 从既有 V01 验证库复制独立测试数据，加入合法样式及 24 个真实节点，检查两种布局、20 次切换、文件哈希和画布交互；不会修改原 V01 验证库。测试结果写入 `../../docs/MVP-01/evidence-v02/`，因此脚本工作目录必须是本工程目录。

正常关闭该测试窗口并启动新的进程后，执行 `node scripts/v02-desktop-verify.mjs reopen` 验证同一测试库的身份及文件持久性。原有 `scripts/desktop-verify.mjs` 保持不变，仍可用于 V01 回归。

验证结论、环境和限制见 `../../docs/MVP-01/V02验证报告.md`。本原型不代表 V1.0 最终验收通过。

## MVP-01 / V03 正文编辑验证

当前工程已增量包含 V01、V02、V03。上面的 V01/V02 范围说明记录对应阶段，并非当前工程不具备正文编辑。

通过知识树或左侧列表选择真实节点，页面下方自动显示正文面板。提供富文本、Markdown、阅读三种状态；手动保存按钮或 Ctrl+S 写入当前节点 content.json。V03 没有自动保存、文件监控或完整三版本冲突处理。

- 正文外层继续遵守 src-tauri/schemas/contracts.json 中的 Document；不更改正式 Schema。
- Tiptap 内部默认属性先经过适配，再做正式格式和语义校验，不直接透传全部内部 JSON。
- Markdown 通过有限 Adapter 与共同 JSON 状态衔接。未知 HTML、复杂表格、下划线等无法安全表达的内容会阻断转换；可以显式放弃源码修改返回富文本。
- 当前模式各自支持普通撤销/重做。加载和安全模式切换重建撤销边界，普通保存保留富文本撤销栈。
- 切换节点/知识库及关闭前，未保存内容会要求确认；取消则保留当前编辑。
- 图片仅通过 sessionId + nodeId + resourceId 读取已有节点清单，V03 不提供图片导入或资源管理 UI。

### V03 验证命令

在本目录运行（Rust 的 PATH 处理同前）：

~~~powershell
npm run test:document
npm run test:layout
cargo test --manifest-path src-tauri/Cargo.toml --no-default-features
npm run tauri -- build --debug --no-bundle
~~~

使用真实桌面测试的 9222 调试实例，运行：

~~~powershell
node --experimental-strip-types scripts/v03-desktop-verify.mjs exercise
~~~

脚本创建 docs/MVP-01/evidence-v03/test-data 下的独立知识库，预置合法正文和图片资源，再用真实 UI/IPC 测试编辑、转换、保存及异常保护。故意损坏/删除的文件也仅存在于该测试库内。它不使用 V01/V02 原证据目录保存结果。

正常关闭该 Tauri 进程，重新启动新的测试进程，然后执行：

~~~powershell
node --experimental-strip-types scripts/v03-desktop-verify.mjs reopen
~~~

报告：../../docs/MVP-01/V03验证报告.md。新增核心代码位于 src/editor/ 与 src-tauri/src/document.rs。V04 及后续验证尚未实施。

V03 补充工具栏插入测试：先完成 exercise，再执行 node --experimental-strip-types scripts/v03-desktop-verify.mjs insertions。该模式仅重置 exercise 生成的“普通主题”测试正文，验证两类公式和 2×3 表格实际插入、保存及 Rust 重读，不用于正式资料。
## MVP-01 / V04 资源清单及引用验证

当前工程增量包含 V01～V04。前面的阶段说明记录各阶段完成时的范围。

选择节点后，正文下方显示“当前节点资料”。可点击“选择图片/附件”，或在原型源路径框填写本地文件的完整路径，再点击“导入图片/附件”。Rust 将文件复制到当前节点的 __kg_resources/images 或 attachments，以新 ResourceId 登记 .kg-resources.json；源文件保持原样。

- 当前验证图片类型为 PNG/JPEG；普通附件已实测 PDF、DOCX、TXT，附件内容不作预览解析。
- 资源查询始终使用 sessionId + nodeId + resourceId。ResourceId 仅要求节点内唯一，不同节点可有相同 ID。
- 图片可预览或插入当前富文本正文，正文保存的仍是 ResourceId。插入后通过保存按钮或 Ctrl+S 持久化。
- 节点内资源清单损坏、丢失或有重复 ID 时提示并保留原件，不自动重建。
- 资源处理期间暂时阻止切换节点、知识库及关闭窗口，避免异步操作归属混淆。
- V04 只验证单文件导入和引用。重命名/删除资源、完整附件管理、监控、自动保存、多进程权限及完整日志恢复留待对应阶段。
- 原生文件选择对话框已实际弹出；本次自动化未完成原生对话框内选取确认。实际导入和全部资源数据验证使用源路径输入入口。PNG/JPEG 预览沿用 20 MiB 原型预算，不表示 V1.0 产品上限。

### V04 复现

所有命令均从本工程目录运行。测试只使用 docs/MVP-01/evidence-v04 下新建的独立知识库。

~~~powershell
cd <项目根目录>\prototype\v01
$env:Path="$env:USERPROFILE\.cargo\bin;$env:Path"
cargo test --manifest-path src-tauri/Cargo.toml --no-default-features
npm run test:document
npm run test:layout
npm run tauri -- build --debug --no-bundle
~~~

按照上文方法启动唯一的带 9222 调试端口的测试实例，然后运行：

~~~powershell
node scripts/v04-desktop-verify.mjs exercise
~~~

正常关闭测试程序并启动新的 Tauri 进程，再运行：

~~~powershell
node scripts/v04-desktop-verify.mjs reopen
~~~

脚本通过真实 WebView2/Rust IPC 验证 PNG/JPEG、同名不同文件、PDF/DOCX/TXT、双节点同 ResourceId、正文插图、Markdown 往返、15 类异常、节点改名及关闭后的整库复制。测试夹具中的蓝色/橙色小图用于区分文件字节及节点归属。

补充的不可写目录测试由 node scripts/v04-unwritable-verify.mjs 单独执行，使用本机 PowerShell 7 临时修改其自建测试目录的权限，并在 finally 中恢复。该脚本会创建并关闭自己的测试会话，应在专用测试实例中运行。

证据及结论见 [V04 验证报告](../../docs/MVP-01/V04验证报告.md)。本次未开始 V05。


## MVP-01 / V05 文件扫描与基础同步

当前工程已增量包含 V01～V05。正常启动采用 notify 9.0.0 的 Windows ReadDirectoryChangesW 后端。打开知识库先建立事件缓冲并完成只读扫描，随后仅为确认的新目录登记 Topic；节点正文/清单等已有证据存在时不猜测新身份。

- 事件以 8192 容量缓冲，250 ms 防抖，连续变化最多等待 2 秒；按实际目录核验，不根据通知次数创建节点。
- 打开、手动刷新及事件丢失执行完整扫描。普通事件核验相关父目录，新增或移动分支才遍历该分支。
- 30 分钟轻量核验只检查根身份、当前节点管理文件与当前节点一层目录，不轮转全库。
- 外部重命名/移动保留 NodeId；非法层级报警；确认删除移出树，未保存正文仍可保留，旧路径拒写。
- 当前会话管理文件指纹用于识别 App 已提交更新与外部变化；完整离线 A13 凭据尚未实施。
- content.json 有效外改在 Clean 时重载，Dirty 时保留本地并拒绝未确认覆盖。仍为手动保存，没有完整 A04 或自动保存。
- 图片文件变化通过当前节点 ResourceId 重新读取，不清除 Dirty。
- 一个活动知识库拥有一组监听/调度任务，切换和关闭时停止旧任务。

正常运行命令与前文一致，不需要任何测试配置。

### V05 验证

在本工程目录运行：

~~~powershell
$env:Path="$env:USERPROFILE\.cargo\bin;$env:Path"
cargo test --manifest-path src-tauri/Cargo.toml --no-default-features
npm run test:document
npm run test:layout
npm run tauri -- build --debug --no-bundle
~~~

真实桌面主矩阵需要独立测试构建，才能使用受控事件丢失注入及短周期测试时钟：

~~~powershell
npm run tauri -- build --debug --no-bundle --features v05-test
$env:KG_V05_TEST_INTERVAL_MS='1000'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222'
$env:WEBVIEW2_USER_DATA_FOLDER=Join-Path $env:TEMP ('kg-v05-'+[guid]::NewGuid())
Start-Process -FilePath "$PWD/src-tauri/target/debug/knowledge-tree-v01.exe" -WindowStyle Hidden
node scripts/v05-desktop-verify.mjs
node scripts/v05-native-regression.mjs
~~~

测试仅使用 docs/MVP-01/evidence-v05 新建数据。目录权限负向案例使用 PowerShell 7，并在 finally 恢复自建目录的 ACL。v05-native-regression.mjs 先读取本次 v04-regression 的成功 descriptor，需要先完成对应旧资源脚本回归；不会修改其原库。

KG_V05_FIXTURES=1 仅用于独立测试构建运行原 V01～V04 脚本：这些旧脚本会在线修改管理文件作为夹具，故该模式停用 V05 自动登记/事件核验。它不用于 V05 主矩阵，也不属于产品配置。标准构建忽略上述测试环境变量，且不注册 v05_test_loss。scripts/v05-default-smoke.mjs 实际验证这一点。

sync_status 提供内存中最近 64 轮读取范围及计数；sync_current 读取缓存快照，不触发扫描。数据契约仍为原 Workspace/Node/Document/Resource，未引入 SQLite。报告见 [V05验证报告](../../docs/MVP-01/V05验证报告.md)。本次未实施 V06。



## V06 权限、保存和 SQLite 验证

同一 WorkspaceId 的 Windows 互斥锁按会话持有。首个取得锁的进程为 Writer，其余为 Reader。Reader 可以浏览树、正文、资源及已有索引。Writer 退出后，Reader 需要先关闭知识库再重新打开，才会重新申请写角色。

Writer 正文在最后一次编辑后空闲 30 秒保存，也支持 Ctrl+S、按钮和离开前保存。保存失败保留当前编辑。有效外改会重载 Clean 正文。Dirty 正文外改会在 .kg/drafts 中保留 Base、Local、External，提供使用外部、保留本地和手动处理。冲突未解决时暂停正式正文写入。节点目录被确认删除时，可以在核验临时材料后明确选择保留材料并离开。

最小 SQLite 索引位于 .kg/index.sqlite，包含 nodes_index 与 resources_index。使用 Windows SDK 的 winsqlite3.lib 和系统 winsqlite3.dll。Reader 通过真正只读连接查询，缺失、异常或锁忙时返回状态，节点和正文仍按权威文件读取。完整搜索、离线管理文件防篡改、操作日志恢复、回收及备份仍属于后续开发。

### 复现本轮验证

在 prototype/v01 运行，使用 Windows 11、NTFS、WebView2、Windows SDK、MSVC、Rust 和 Node.js。下列桌面脚本在临时目录创建独立 Workspace。两个 V06 真实进程使用单独的调试端口和缓存。旧回归固定使用空闲的 9222 端口，输出也在新测试目录。

~~~powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$runDir = Join-Path $env:TEMP ('kg-v06-reproduce-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $runDir | Out-Null
$standardExe = Join-Path $runDir 'kg-standard.exe'
$isolatedExe = Join-Path $runDir 'kg-isolated.exe'
$debugExe = 'src-tauri/target/debug/knowledge-tree-v01.exe'

cargo test --manifest-path src-tauri/Cargo.toml --no-default-features
npm.cmd run test:document
npm.cmd run test:layout
npm.cmd run tauri -- build --debug --no-bundle
Copy-Item -LiteralPath $debugExe -Destination $standardExe
npm.cmd run tauri -- build --debug --no-bundle --features v05-test,v06-test
Copy-Item -LiteralPath $debugExe -Destination $isolatedExe
Copy-Item -LiteralPath $standardExe -Destination $debugExe

node scripts/v06-desktop-verify.mjs $runDir $standardExe
node scripts/v06-desktop-verify.mjs (Join-Path $runDir 'isolated') $isolatedExe isolated
node scripts/v06-regression.mjs $runDir $standardExe $isolatedExe
~~~

标准构建使用 30000 ms 正文空闲周期和 1800000 ms 轻量核验周期。隔离测试版提供保存回包延时、ReplaceFileW 之前的屏障及 V05 测试时钟。旧 V01～V04 的夹具兼容设置只用于安排历史测试数据。V06 的角色门禁在两种构建和夹具模式下都启用。

本轮结果见 [V06 验证报告](../../docs/MVP-01/V06验证报告.md) 和 [V06 证据目录](../../docs/MVP-01/evidence-v06)。后续节点为 T0-04 技术验证评审。


## V1.0 阶段一 · D1-01

本目录是 V1.0 正式开发的起始工程，承接已归档的 V06。当前工作标识为 D1-01，npm、Cargo 和 Tauri 包版本仍为 0.1.0。工程依赖以 package-lock.json 和 Cargo.lock 为准，现有安装可按原命令构建。阶段一文件位于 docs/V1.0/阶段一。

Rust 新建库在写入前验证规范化父路径、祖先归属以及重解析点。已有知识库和节点内部的创建返回 WORKSPACE_NESTED，路径经过 Junction 或符号链接则拒绝。Reader 可以在独立位置新建库。打开、扫描及关闭期间，Rust 暂停业务 IPC 与旧监控处理，目标准备失败后原活动会话继续工作。Reader 保持显式关闭再重开的角色规则。

~~~powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$runDir = Join-Path $env:TEMP ('kg-d1-01-reproduce-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $runDir | Out-Null
$standardExe = Join-Path $runDir 'kg-d1-01-standard.exe'
$isolatedExe = Join-Path $runDir 'kg-d1-01-isolated.exe'
$debugExe = 'src-tauri/target/debug/knowledge-tree-v01.exe'

cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features
npm.cmd run test:document
npm.cmd run test:layout
npm.cmd run tauri -- build --debug --no-bundle
Copy-Item -LiteralPath $debugExe -Destination $standardExe
npm.cmd run tauri -- build --debug --no-bundle --features v05-test,v06-test,d1-01-test
Copy-Item -LiteralPath $debugExe -Destination $isolatedExe
Copy-Item -LiteralPath $standardExe -Destination $debugExe

node scripts/d1-01-desktop-verify.mjs (Join-Path $runDir 'd1-standard') $standardExe standard
node scripts/d1-01-desktop-verify.mjs (Join-Path $runDir 'd1-isolated') $isolatedExe isolated
node scripts/v06-desktop-verify.mjs (Join-Path $runDir 'v06-standard') $standardExe
node scripts/v06-desktop-verify.mjs (Join-Path $runDir 'v06-isolated') $isolatedExe isolated
node scripts/v06-regression.mjs (Join-Path $runDir 'v01-v05') $standardExe $isolatedExe
~~~

在 prototype/v01 执行以上命令。标准构建是正常运行入口。隔离构建在 debug 模式下启用 D1-01 扫描屏障以及旧 V05/V06 测试设施。扫描屏障只用于捕获阶段和注入初始化失败，Rust 写权限在两种构建中均启用。桌面测试创建临时知识库并为进程分配独立 WebView2 缓存。原 V01～V05 桌面回归脚本使用空闲的 9222 端口。

[D1-01 开发报告](../../docs/V1.0/阶段一/D1-01开发报告.md) · [D1-01 测试结果](../../docs/V1.0/阶段一/D1-01测试结果.md)


## V1.0 阶段一 · D1-02

当前工程工作标识为 D1-02。Writer 先核验已有身份及受管指纹，再允许创建、改名、外部目录登记和资源导入提交。已登记节点的相对路径和 NodeId 通过 `.kg/logs/managed-state.json` 关联。可疑目录保留原件并报告路径。Reader 同样核验身份与日志，操作只更新内存快照。

`.kg/operation-journal.json` 记录当前操作意图与必要的前后校验。重开时 Writer 可以清理明确未开始的记录，或确认文件已精确到达目标状态。待核实的操作保留现场并隔离。正文仍使用原有 30 秒空闲保存和 A04 三版本机制，阶段五完成系统化恢复。

在本目录运行。标准运行入口仍使用默认构建。隔离版本的测试断点只随对应 debug 特性启用，复用上一节的构建和归档方式。

~~~powershell
npm.cmd run tauri -- build --debug --no-bundle
Copy-Item -LiteralPath $debugExe -Destination $standardExe
npm.cmd run tauri -- build --debug --no-bundle --features v05-test,v06-test,d1-01-test,d1-02-test
Copy-Item -LiteralPath $debugExe -Destination $isolatedExe
Copy-Item -LiteralPath $standardExe -Destination $debugExe

node scripts/d1-02-desktop-verify.mjs (Join-Path $runDir 'd1-02-standard') $standardExe standard
node scripts/d1-02-desktop-verify.mjs (Join-Path $runDir 'd1-02-isolated') $isolatedExe isolated
~~~

D1-01 基线程序可作为同一桌面脚本 `baseline` 模式的输入，复现离线换 ID 的旧行为。桌面验证使用独立临时知识库。既有 Rust、Document、Layout、D1-01 和 V01～V06 回归命令沿用上一节。

[D1-02 开发报告](../../docs/V1.0/阶段一/D1-02开发报告.md) · [D1-02 测试结果](../../docs/V1.0/阶段一/D1-02测试结果.md)


## V1.0 阶段一 · D1-03

当前默认工程使用 Windows SDK 的 `winsqlite3.lib`，Windows 运行时从系统提供 `winsqlite3.dll`。SQLite 继续作为可重建查询索引。Writer 使用 DELETE、FULL、外键及 1000 ms 忙等待。Reader 使用 `SQLITE_OPEN_READONLY`、URI `mode=ro`、`query_only=ON`，异常索引保留且仍可读取权威知识文件。

Windows 11 Home x64 25H2 `26200.9974` 的系统 SQLite 3.53.4 实测通过。当前开发使用系统方式，最低支持与正式分发批准等待第二个 Windows 环境及干净安装复测。备用方案的静态 SQLite 3.54.1 已在独立 Rust 工程验证。

在本目录运行，测试使用临时知识库和数据库。原生脚本需要 x64 Python，桌面脚本使用 Node、项目现有 Playwright 依赖及标准 Tauri 构建。

~~~powershell
npm.cmd run tauri -- build --debug --no-bundle
$evidence = Join-Path $env:TEMP ('kg-d1-03-evidence-' + [guid]::NewGuid())
python scripts/d1-03-sqlite-runtime.py --output (Join-Path $evidence 'sqlite-runtime-system.json')
node scripts/d1-03-index-desktop.mjs $evidence 'src-tauri/target/debug/knowledge-tree-v01.exe' python
~~~

[开发报告](../../docs/V1.0/阶段一/D1-03开发报告.md) · [测试结果](../../docs/V1.0/阶段一/D1-03测试结果.md)


## V1.0 阶段一 · D1-04

新建或打开后可在本机登记列表再次选择知识库。登记保留实际路径，同一 WorkspaceId 的多个位置由用户明确选择。节点管理提供移动、类型修改、回收与原位恢复，重复身份支持分支预览和人工重生成。索引采用系统 SQLite、DELETE Journal、真只读连接与 `KGT1/2` 六类基础查询表。P1-05 的跨系统与发行批准转至阶段六。

在 `prototype/v01` 执行以下 PowerShell 命令。桌面验证使用本机 WebView2、项目 Playwright、独立测试库和本机配置目录。SQLite 热日志夹具需要 x64 Python，整库迁移脚本使用 Windows Shell.Application。

~~~powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$runDir = Join-Path $env:TEMP ('kg-d1-04-reproduce-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $runDir | Out-Null
$env:KG_LOCAL_CONFIG_DIR = Join-Path $runDir 'app-local-config'
$standardExe = Join-Path $runDir 'kg-d1-04-standard.exe'
$isolatedExe = Join-Path $runDir 'kg-d1-04-isolated.exe'
$debugExe = 'src-tauri/target/debug/knowledge-tree-v01.exe'

cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features
npm.cmd run test:document
npm.cmd run test:layout
npm.cmd run tauri -- build --debug --no-bundle
Copy-Item -LiteralPath $debugExe -Destination $standardExe
npm.cmd run tauri -- build --debug --no-bundle --features v05-test,v06-test,d1-01-test,d1-02-test
Copy-Item -LiteralPath $debugExe -Destination $isolatedExe
Copy-Item -LiteralPath $standardExe -Destination $debugExe

node scripts/d1-04-desktop.mjs (Join-Path $runDir 'integration') $standardExe standard
node scripts/d1-04-desktop.mjs (Join-Path $runDir 'interruptions') $isolatedExe isolated
node scripts/d1-04-registry-desktop.mjs (Join-Path $runDir 'registry') $standardExe
node scripts/d1-04-desktop.mjs (Join-Path $runDir 'performance') $standardExe performance
python scripts/d1-03-sqlite-runtime.py --output (Join-Path $runDir 'sqlite-runtime-system.json')
node scripts/d1-03-index-desktop.mjs (Join-Path $runDir 'sqlite') $standardExe python 2

node scripts/d1-01-desktop-verify.mjs (Join-Path $runDir 'd1-01-standard') $standardExe standard
node scripts/d1-01-desktop-verify.mjs (Join-Path $runDir 'd1-01-isolated') $isolatedExe isolated
node scripts/d1-02-desktop-verify.mjs (Join-Path $runDir 'd1-02-standard') $standardExe standard
node scripts/d1-02-desktop-verify.mjs (Join-Path $runDir 'd1-02-isolated') $isolatedExe isolated
node scripts/v06-desktop-verify.mjs (Join-Path $runDir 'v06-standard') $standardExe
node scripts/v06-desktop-verify.mjs (Join-Path $runDir 'v06-isolated') $isolatedExe isolated
node scripts/v06-regression.mjs (Join-Path $runDir 'v01-v05') $standardExe $isolatedExe
~~~

性能脚本默认生成 100、1,000 与 10,000 个节点，可在 `performance` 后传指定节点数重测。启动至主窗口显示、打开后的基础界面、首次树数据、完整扫描、初始化与索引耗时分别记录。隔离构建用于启动及操作中断断点，正常桌面程序使用标准构建。

[D1-04 开发报告](../../docs/V1.0/阶段一/D1-04开发报告.md) · [测试结果](../../docs/V1.0/阶段一/D1-04测试结果.md) · [阶段一综合验收](../../docs/V1.0/阶段一/阶段一综合验收报告.md) · [批准延期记录](../../docs/V1.0/阶段一/阶段一开发准入及延期验收记录.md)


## V1.0 阶段二 · D2-01

本任务在阶段一（`c47dc88`）基础上补齐双布局完整交互、任意分支展开/折叠与可见子图裁剪、节点右键菜单、`Ctrl+0` 适配、隐藏节点定位自动展开、合规拖动与分布局状态持久化，严格复用冻结 `src-tauri/schemas/contracts.json`，不新增依赖。

- **后端写接口**：新增 `workspace_set_view`（持久化 `workspace.json` 的 `defaultLayout` 与 `viewState.tree/mindmap`）、`node_set_view`（单节点或批量持久化 `viewState.tree.collapsed` 与 `viewState.mindmap` 的 `collapsed`/`x`/`y`/`positionMode`）、`node_set_order`（严格校验同父、无重复、无跨父移动后更新兄弟节点 `sortOrder`）。全部统一经由 Writer 权限、会话/阶段与 A13 受管状态校验，采用 Schema 校验 + 原子替换并同步更新 `managed-state.json` 与 `epoch`。
- **前端画布交互与合规拖动**：折叠分支的所有后代不传入 React Flow 与布局 Worker；仅 Writer 持久化视图状态（用户平移/缩放防抖落盘并在切库/关窗前排空，自动打开初始化不触发误写），Reader 全部交互仅保留在内存且禁止拖动与写菜单项；树形布局支持同级拖动重排并拒绝跨父拖动；思维导图支持自由拖动保存 `manual` 坐标、增量排布保留手动位置，并提供经明确确认后重置的「重新自动排布」入口。

### D2-01 复现命令

在 `prototype/v01` 下使用 Windows 11 x64、MSVC / Windows SDK、Rust、Node.js 与本机 WebView2 运行（测试全部使用独立临时 NTFS 夹具、临时 WebView2 缓存及 `KG_LOCAL_CONFIG_DIR` 隔离本机配置）：

~~~powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features
npm.cmd run test:layout
npm.cmd run test:document
npm.cmd run build
npm.cmd run tauri -- build --debug --no-bundle

$runDir = Join-Path $env:TEMP ('kg-d2-01-reproduce-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $runDir | Out-Null
$exe = (Resolve-Path 'src-tauri/target/debug/knowledge-tree-v01.exe').Path
$env:KG_LOCAL_CONFIG_DIR = Join-Path $runDir 'app-local-config'

node scripts/d2-01-desktop-verify.mjs (Join-Path $runDir 'd2-01') $exe
node scripts/d1-04-desktop.mjs (Join-Path $runDir 'd1-04-standard') $exe standard
node scripts/d1-01-desktop-verify.mjs (Join-Path $runDir 'd1-01-standard') $exe standard
~~~

注：历史 `scripts/v02-desktop-verify.mjs` 编写于 V05 自动登记及 D2-01 `workspace.json` 视图持久化之前，且直接读写 `../../docs/MVP-01/evidence-v02`。复跑时须在独立临时工作目录中执行（不要污染 `docs/MVP-01/`），并参考 `docs/V1.0/阶段二/D2-01测试结果.md` 中关于标准构建适配的说明。

[D2-01 开发报告](../../docs/V1.0/阶段二/D2-01开发报告.md) · [D2-01 测试结果](../../docs/V1.0/阶段二/D2-01测试结果.md)


## V1.0 阶段二 · D2-02

本任务在 D2-01 基础上补齐 M04 完整节点样式体系、父子样式继承机制、样式复制/粘贴与明确多选目标批量样式应用，严格复用冻结 `src-tauri/schemas/contracts.json`，不新增依赖，并收口了 D2-01 复核的三项细节（切方向前清理待落盘防抖计时器、`mapNodes` 同步 `canWrite` 拖动开关、树形拖动 `node_set_order` 纳入串行写队列，以及头部阶段标更新为 `V1.0 · 阶段二`）。

- **后端受控样式写入口**：新增并注册 `node_set_style`（单节点 11 项样式字段局部更新、恢复默认 `resetStyle`、`styleInheritance` 切换、`childStyleDefaults` 设置/清空）与 `node_apply_styles`（仅接受非空、无重复的明确 `nodeIds` 列表，默认仅应用外观样式不覆盖自定义宽高，可选 `includeDimensions` 同步覆盖尺寸，返回逐项结果与最新快照；全局门禁写前拒绝，单节点异常保留原件并如实回报）。全部经由 `Node` Schema 校验、`ReplaceFileW` 原子替换、A13 `managed-state.json` 更新、`epoch` 递增与 SQLite 索引同步。
- **前端样式管理与异尺寸避让**：右侧补齐 11 项样式编辑区与来源标注（自身/继承父级/默认），节点右键新增「修改样式」入口；支持父节点默认子样式实时继承与子节点独立隔离（`none`）；支持会话内样式复制/粘贴与 `Ctrl`/`Shift` 画布明确多选批量应用（严守 SRS T68/T69，无全库/自动选子树/其他批量写入口）；异尺寸（含圆形直径取宽高较大值、大字号与粗边框）可靠触发重新测量与双布局零重叠排布；Reader 会话全部样式写控件禁用，后端兜底返回 `READ_ONLY`。

### D2-02 复现命令

在 `prototype/v01` 下使用 Windows 11 x64、MSVC / Windows SDK、Rust、Node.js 与本机 WebView2 运行（全部桌面脚本采用独立临时 NTFS 夹具、独立 WebView2 缓存与 `KG_LOCAL_CONFIG_DIR` 隔离本机配置）：

~~~powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features
npm.cmd run test:layout
npm.cmd run test:document
npm.cmd run build
npm.cmd run tauri -- build --debug --no-bundle

$runDir = Join-Path $env:TEMP ('kg-d2-02-reproduce-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $runDir | Out-Null
$exe = (Resolve-Path 'src-tauri/target/debug/knowledge-tree-v01.exe').Path
$env:KG_LOCAL_CONFIG_DIR = Join-Path $runDir 'app-local-config'

node scripts/d2-02-desktop-verify.mjs (Join-Path $runDir 'd2-02') $exe
node scripts/d2-01-desktop-verify.mjs (Join-Path $runDir 'd2-01') $exe
node scripts/d1-04-desktop.mjs (Join-Path $runDir 'd1-04-standard') $exe standard
~~~

[D2-02 开发报告](../../docs/V1.0/阶段二/D2-02开发报告.md) · [D2-02 测试结果](../../docs/V1.0/阶段二/D2-02测试结果.md)


## V1.0 阶段二 · D2-03（目标规模性能调优与阶段二综合验收）

本任务完成阶段二目标规模（100 / 300 / 500 可见节点及 10,000 节点折叠库）的前后端全链路性能调优、D2-02 复核三项收口，以及阶段二综合验收与全量回归取证，严格复用冻结 `src-tauri/schemas/contracts.json`，不新增依赖。

- **前端渲染与大库优化**：`KnowledgeTree.tsx` 消除平移/缩放期间 60fps 整组件重渲染（直接同步 `graph-state` 数据集与引用）、选区切换仅克隆状态真正变化的节点以保护 `KnowledgeNode` `memo`、大于等于 200 可见节点时启用 React Flow 视口裁剪并预填 `estimateNodeSize` 防止离屏节点阻塞 Worker 布局、合并连续 `workspace_set_view` 写请求；`layoutModel.ts`/`nodeMapper.ts`/`StylePanel.tsx` 将样式解析收敛为可见子图 O(visible) 与单节点祖先链 O(depth)；`mindMapLayout.ts` 引入 2D 空间哈希网格加速混合手动/自动避让；`App.tsx`/`NodeManagement.tsx` 对超大规模侧栏节点列表与目标下拉框实施按需分页筛选与 `memo` 隔离。
- **后端热路径优化**：`index.rs`/`sync.rs`/`view_ops.rs` 对仅修改 `.kg-node.json` 视图/排序/样式字段的写入采用增量 `UPDATE nodes_index`（避免万节点全库重建 SQLite），`managed.rs` 在路径与键集合未变化时走增量指纹更新，`sync.rs` 识别 Writer 自身已提交且无告警的 `.kg-node.json` 跳过冗余父目录回扫，`watcher.rs`/`desktop.rs` 在 `notify` 回调入口过滤 `EventKind::Access(_)` 并在权威 `finish_open` 全扫前清理前置只读阶段陈旧监听积压。
- **D2-02 复核收口**：消除 `src-tauri/src/sync.rs` 未使用导入编译告警（桌面构建零警告）；规范化 `App.tsx` 的 `selectNode` 不在状态更新器回调内执行副作用；补齐 `StylePanel.tsx`「父节点默认子样式」全部 11 项契约字段控件。

### D2-03 复现命令

在 `prototype/v01` 下使用 Windows 11 x64、MSVC / Windows SDK、Rust、Node.js、x64 Python 与本机 WebView2 运行（全部桌面验证使用独立本地 NTFS 临时夹具、独立临时 WebView2 目录及 `KG_LOCAL_CONFIG_DIR` 隔离本机配置；`d1-01` standard、`d1-02` standard 与 `tests/resource.rs` 的 NTFS Junction / ACL 用例需在具备普通 NTFS Junction 与 ACL 权限的本机终端执行）：

~~~powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$runDir = Join-Path $env:TEMP ('kg-d2-03-reproduce-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $runDir | Out-Null
$env:KG_LOCAL_CONFIG_DIR = Join-Path $runDir 'app-local-config'
$standardExe = Join-Path $runDir 'kg-d2-03-standard.exe'
$isolatedExe = Join-Path $runDir 'kg-d2-03-isolated.exe'
$debugExe = 'src-tauri/target/debug/knowledge-tree-v01.exe'

cargo test --locked --manifest-path src-tauri/Cargo.toml --no-default-features
npm.cmd run test:layout
npm.cmd run test:document
npm.cmd run build

npm.cmd run tauri -- build --debug --no-bundle
Copy-Item -LiteralPath $debugExe -Destination $standardExe
npm.cmd run tauri -- build --debug --no-bundle --features v05-test,v06-test,d1-01-test,d1-02-test
Copy-Item -LiteralPath $debugExe -Destination $isolatedExe
Copy-Item -LiteralPath $standardExe -Destination $debugExe

# D2-03 目标规模性能压测、万节点折叠、双进程 Reader 零写、扫描期断点与 V1 排除边界审计
node scripts/d2-03-performance-and-acceptance.mjs (Join-Path $runDir 'd2-03') $standardExe $isolatedExe

# 阶段二与阶段一核心桌面回归
node scripts/d2-01-desktop-verify.mjs (Join-Path $runDir 'reg-d2-01') $standardExe
node scripts/d2-02-desktop-verify.mjs (Join-Path $runDir 'reg-d2-02') $standardExe
node scripts/d1-01-desktop-verify.mjs (Join-Path $runDir 'reg-d1-01-standard') $standardExe standard
node scripts/d1-01-desktop-verify.mjs (Join-Path $runDir 'reg-d1-01-isolated') $isolatedExe isolated
node scripts/d1-02-desktop-verify.mjs (Join-Path $runDir 'reg-d1-02-standard') $standardExe standard
node scripts/d1-04-desktop.mjs (Join-Path $runDir 'reg-d1-04-standard') $standardExe standard
node scripts/d1-04-registry-desktop.mjs (Join-Path $runDir 'reg-d1-04-registry') $standardExe
node scripts/d1-03-index-desktop.mjs (Join-Path $runDir 'reg-d1-03-sqlite') $standardExe python 2
node scripts/v06-desktop-verify.mjs (Join-Path $runDir 'reg-v06-standard') $standardExe
~~~

[D2-03 开发报告](../../docs/V1.0/阶段二/D2-03开发报告.md) · [D2-03 测试结果](../../docs/V1.0/阶段二/D2-03测试结果.md) · [阶段二综合验收报告](../../docs/V1.0/阶段二/阶段二综合验收报告.md) · [阶段二遗留问题与后续承接清单](../../docs/V1.0/阶段二/阶段二遗留问题与后续承接清单.md)
