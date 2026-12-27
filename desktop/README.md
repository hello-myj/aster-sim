# Python 系统模拟器

当前使用 [ABI 5.0.0](../src/sdk-compat.json) 和 [SDK 5.0.3](https://github.com/hello-myj/aster-sdk/releases/tag/sdk-v5.0.3)。[模拟器 1.2.0 的发行说明](../release/NOTES.md)记录早期 ABI 4.7 便携包。该包无法加载 ABI 5 应用。调试有独立资源的游戏时，使用与该 AST 同一版的资源目录；从其他板复制的素材可能与本次构建的屏幕布局不同。

请从源码构建。将 `aster-sim` 和 [aster-firmware 5.0.1](https://github.com/hello-myj/aster-firmware/tree/firmware-v5.0.1) 放在同一父目录，下面命令均从 `aster-sim` 根目录运行。

此入口使用 PySide6 原生窗口，不启动网页服务器或 WebView。Launcher、卡片动画、手势、下拉设置、Wi-Fi 设置页、启动画面和首次开机进度页直接编译固件 C/LVGL 源码，通过 `aster_device`、`aster_os`、`aster_services` 端口接入桌面。APP 继续由已有 Node/WASM 运行时执行，独立进程异常或超时后可返回桌面。APP 文本读取虚拟 SD 卡上的 CPFONT v4，与设备使用相同字形、整数宽度和基线。

## 安装与运行（Windows）

需要 Python 3.12、Node.js 22+、WSL Ubuntu-22.04，以及相邻的完整固件仓库（含 LVGL）。首次构建使用 WSL CMake 和 MinGW；构建后的界面核心是 Windows 原生 EXE。

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r desktop/requirements.txt
npm ci
wsl -d Ubuntu-22.04 -- sudo apt-get install cmake gcc-mingw-w64-x86-64-posix ffmpeg
.venv\Scripts\python.exe desktop/build_native.py
.\aster-desktop.cmd
```

完成上述构建后可双击 `aster-desktop.cmd`。FFmpeg 用于录屏：优先采用 Windows PATH 中的版本，否则使用 WSL FFmpeg。Node.js 构建时复制到忽略目录 `.tools/desktop/`；也可以用环境变量 `ASTER_SIM_NODE` 指定路径。

## 安装与运行（Linux）

准备 Python 3.12、Node.js 22+、CMake、C 编译器和 Qt 运行所需的图形与音频库。录屏时需要可执行的 FFmpeg。

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install -r desktop/requirements.txt
npm ci
.venv/bin/python desktop/build_native.py
export ASTER_SIM_ROOT="$PWD"
aster sim --profile osptek-p4
```

## 设备与虚拟 SD 卡

- P4：480×480、RISC-V 商城目录、最多五触点。
- lckfb：240×320、Xtensa 商城目录、最多两触点。APP 声明横屏时自动交换宽高，退出后恢复桌面方向。
- 可修改宽高后点“应用尺寸”，范围 240..1280；倍数 1×/2×/3×只影响窗口显示。准备完某个设备后，也可保留其设备配置修改尺寸来检查布局。

每个配置的卡独立保存在 `state/desktop/<配置名>`。沿用 `p4`、`lckfb` 旧目录时，原来的 4.x 应用仍须用 SDK 5 重编并重新安装。支持 `--state <目录>` 隔离演示数据。安装使用独立目录保存新一代程序和资源，再原子替换注册表。更新保留应用数据。

同一配置目录同时只允许一个桌面窗口使用，避免另一个窗口在应用运行时清除存档。不同设备配置或不同 `--state` 目录可以并行打开。切换失败时原配置仍由当前窗口占用。切换成功或关闭时，模拟器等应用进程和旧界面退出后再释放目录锁。异常退出后重新打开会检查残留锁的进程状态。目录锁只约束模拟器桌面窗口，外部工具仍应避免同时修改配置文件。

### 管理应用与私有数据

在桌面长按已安装的应用，打开“管理应用”。

- 选择“清除数据…”并点击“确认清除”，仅删除存档、设置和缓存。应用、图标、资源和版本都保留，下次启动时重新创建空的私有目录。
- 选择“仅卸载”，移除应用程序和安装资源，保留私有数据。重新安装同一 ID 的应用后仍可使用这些数据。
- 选择“卸载并清除”并点击“确认卸载”，同时移除程序和私有数据。点“取消”不执行操作。

清除范围限于当前配置内该 ID 的 `data`、`cache` 和 `kv`，不会清理 `shared/sd`、`shared/music` 或其他应用的目录。若确认期间应用发生更新，请重新选择。遇到大小写冲突、链接或异常目录时，模拟器会拒绝不安全的操作。此功能仅供系统桌面管理，不增加普通应用的权限。如果磁盘在清理过程中报错，部分文件可能已删除。修复存储后可以重试“清除数据…”。

### APP 画面传输

桌面窗口默认接收压缩的 RGB565 帧。APP 直接写像素、表面与当前屏幕同尺寸且无需缩放时，模拟器按实际宽高传输整帧。横屏 APP 使用旋转后的宽高。方屏、竖屏和自定义奇数宽度都支持。缩放表面、局部画布和系统托管的画布沿用 PNG 合成路径，保留黑边和触摸坐标换算。

在无缩放且未设置特殊标志的表面上，显式提交的绘图矩形只更新对应区域。直接写入屏幕的视频帧会保留矩形外的像素，完整提交时仍以整个画布为准。可用 `node --test test/desktop-frames.test.js` 校验局部刷新。

桌面工作进程按 APP 请求的帧率安排下一帧，扣除执行和编码耗时。窗口长时间挂起后从当前时间继续。需要对照旧的画面传输方式时，启动前设置环境变量 `ASTER_DESKTOP_RGB565=0`；删除该变量可恢复默认。截图仍保存为 PNG，MP4 录制仍要求宽高为偶数。

空卡显示真实首次开机 UI。点“开始设置”后，在桌面输入资源服务器地址，默认源与 CA 读取相邻固件仓库的 `config/distribution.json`。固件 5.0.0 默认使用[独立的 ABI 5 入口](https://aster-releases.obs.cn-south-1.myhuaweicloud.com/aster-source-v5.json)，获取十份系统字体和商城 0.3.11。模拟器使用电脑网络；屏幕热点和二维码是模拟信息，不会创建电脑无线热点。下载支持断点续传、长度/SHA-256 检查和校验成功后替换文件；字体与商城完成后进入 Launcher。`--seed-local` 是开发捷径，复制本地固件字体。要同时导入商城，需在相邻的 `aster-apps/AppStore/dist/<CPU>/` 准备对应架构的 `aster.store.ast`，不进行首次下载。

“安装 APP”可导入包含 WASM 的 `.ast`，并可指定配套外部资源目录；商城可以通过真实 HTTP(S) 下载。P4/lckfb 配置上报对应 board/arch，使商城选取对应硬件目录；桌面执行包中的 WASM，忽略硬件 AOT。纯 AOT 包无法在桌面运行。

本地导入会显示独立的安装进度窗口：检查包、读取资源、复制程序与资源、提交结果；显示百分比、已复制大小、当前文件和用时。成功后保留“安装成功”结果，可点“打开应用”或“完成”；失败显示具体错误，失败的新版本不会覆盖之前的注册表。

## 命令行快速调试

将 SDK 5.0.3 的 `aster` 加入 PATH 后，可使用 `ASTER_SIM_ROOT` 从其他工作目录启动模拟器。传入已编译工程目录时，先查找 `dist/<CPU>/<profile>/<id>.ast`，再查找 `dist/<CPU>/<id>.ast`，并自动导入包旁的 `resources` 目录。以下示例假定相邻应用仓库内的多人版已按对应目标构建。

```powershell
$env:ASTER_SIM_ROOT = (Get-Location).Path
aster sim --profile osptek-p4 --app ../aster-apps/GoldMinerParty
aster sim --profile lckfb-s3 --app ../aster-apps/GoldMinerParty
```

也可以明确指定安装包和资源根目录（选到包含 `assets` 的那层）：

```powershell
$dir = '../aster-apps/GoldMinerParty/dist/riscv'
aster sim --profile osptek-p4 --app "$dir/aster.goldminer.party.ast" --resources "$dir/resources"
```

在 APP 工程当前目录，可写 `--app .`；仅含内嵌资源的包不需要 `--resources`。此命令使用已有构建产物，不自动调用 SDK 编译；修改源码后先重新编译，再执行同一命令会安装新产物。程序和资源会持久保存，更新保留存档。`--app` 调试模式会直接准备本地字体、跳过首次联网准备；不指定 `--app` 则保持正常首次开机流程。需要隔离调试数据时添加 `--state <目录>`。

## 操作和导出

鼠标模拟单指；Windows 触屏提供多指事件。松手、失焦时释放触点。Launcher 的滑动、拉开应用和下拉设置沿用固件手势逻辑。工具栏“主页”或 Escape 可退出 APP；“日志”显示运行错误和 APP 输出。

“截图”导出原始屏幕分辨率 PNG；“录屏”导出 30 FPS H.264 + AAC 立体声 MP4，仅录制屏幕内容，不含工具栏。快捷键 Ctrl+Shift+S / Ctrl+Shift+R。音轨包含模拟器内的系统提示音、APP 音效和背景音乐，遵循系统音量、音乐暂停和跳转；不会采集麦克风或电脑其他程序的声音。没有声音输出设备时也可录制内部音频。

音频按视频使用的单调时钟写入临时 PCM 文件，空闲时补静音，内存不随录像时长增长。结束后后台合成为 48 kHz / 192 kbps AAC，界面显示“正在导出…”，完成后替换目标 MP4；失败保留临时目录供恢复。切换尺寸前应结束录像；APP 改变屏幕方向时自动结束当前片段。推荐偶数宽高，以满足 YUV420 编码要求。

## 验证和边界

```powershell
node --test test/*.test.js
.venv\Scripts\python.exe -m unittest discover -s desktop -p "test_*.py" -v
```

窗口集成测试在 Qt offscreen 环境启动真实 EXE 和 APP 子进程，验证 P4/lckfb 卡隔离、TouchTest 第五触点、返回桌面、自定义尺寸、PNG 和 MP4 导出。音频测试同时播放背景音乐和原生混音器音效，验证重采样、暂停/恢复、导出 AAC 音轨、两路测试频率以及音画时长；还检查静音间隔、音量和时间轴。产物在 `build/desktop-artifacts/`。首次下载测试验证续传、损坏拒绝和 HTTPS 降级拒绝。

这是系统 UI 与 APP 行为模拟器，不是 ESP32 CPU/内核模拟器。电脑 FPS、内存和下载速度不能代表实机；Wi-Fi、IMU、相机及引脚时序也不属于硬件仿真。Wi-Fi 页展示虚拟状态，真实请求使用电脑网络；音频输出设备和系统字体之外的自带位图、解码结果也可能存在平台差异。安装事务使用桌面文件系统，本地导入的进度和结果使用 Qt 窗口，商城内发起的安装阶段仍显示在工具栏状态栏，尚未复用实机的完整安装详情页。首次开机下载页则复用实机 UI。

历史验证记录（2026-11-14）仅适用于当时的配套固件。该版固件已分别在 P4/IDF、lckfb/Zephyr 烧录，自检和 OBS 商城目录加载通过，用户确认两块板的画面、文字和触摸正常。


板型配置使用 `--profile osptek-p4`（鱼鹰光电 P4C5，ST7102，480×480）与 `--profile lckfb-s3`（立创 ESP32-S3 实战派，240×320）。旧 `p4`、`lckfb` 参数仍是这些具体板型的兼容别名，不能用于代表同芯片的新板。
共享 Launcher 的可选电源接口由桌面后端链接；桌面尚未实现的电源/蓝牙能力不对界面宣称支持。
