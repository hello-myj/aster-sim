# aster-sim

桌面系统模拟器通过 Python / PySide6 显示固件的 Launcher、下拉设置和首次开机界面，应用由独立进程执行 WASM。它可以安装应用及独立资源、保存虚拟 SD 卡、导出截图和带声音的 MP4。

## 启动系统

当前源码只运行 ABI 5.0 的应用。使用 [SDK 5.0.3](https://github.com/hello-myj/aster-sdk/releases/tag/sdk-v5.0.3) 和配套的 [固件 5.0.1 源码](https://github.com/hello-myj/aster-firmware/tree/firmware-v5.0.1)。此前由 SDK 5.0.x 构建的 ABI 5 应用可继续使用，从 4.x 迁移时须重新编译。WASM 通过六个功能域调用 Aster 服务，原有的 libc 导入仍可使用。已发布的 [模拟器 1.2.0](https://github.com/hello-myj/aster-sim/releases/tag/sim-v1.2.0) 使用旧版 ABI，无法运行这些应用。

应用清单须同时声明 `abi.min` 和 `abi.target`，例如 `{"min":"5.0","target":"5.0.0"}`。两者须与模拟器同主版本，最低版本不能高于目标版本或模拟器版本。加载器在实例化前拒绝 WASM `start` 节和隐式初始化函数导出 `__post_instantiate`、`__wasm_call_ctors`。

若 SDK 导出 `__aster_event_slot`，模拟器直接使用该只读 i32 全局量指向的 56 字节事件槽，地址须非零、按 8 字节对齐且位于线性内存内。没有该导出时，宿主为所有事件分配一块共用缓冲区。

每个域使用同一调用签名，首个参数指定服务、版本和操作编号。把请求发到错误的域会返回 `ASTER_ENOTSUP`。系统时钟直接返回毫秒数，五个参数寄存器都应填零。

| WASM 导入 | 服务 |
| --- | --- |
| `env.aster_sys_call` | 核心、系统、应用管理、时钟、定时器、文件关联、应用间消息和输入法 |
| `env.aster_storage_call` | 文件系统和键值存储 |
| `env.aster_hw_call` | 传感器、相机单拍和连续采集、按键和触摸 |
| `env.aster_gfx_call` | 显示、绘图、图像和图形加速 |
| `env.aster_media_call` | PCM、音频和播放器 |
| `env.aster_net_call` | 网络和 Wi-Fi |

## 通过 SDK 打开桌面

目前使用[验证过的 ABI 5 源码](https://github.com/hello-myj/aster-sim/tree/fd04d322ab03a30a9b6b9460622ce92d115fd5c6)，暂无匹配该 ABI 的桌面模拟器二进制发行包。按[桌面构建说明](desktop/README.md)准备原生核心和依赖。将 `ASTER_SIM_ROOT` 指向受信任的模拟器仓库根目录。SDK 5.0.3 会检查 [SDK 契约快照](src/sdk-compat.json) 中的 ABI，然后通过本机 Node.js 启动桌面。

以下命令在模拟器仓库根目录运行，假定 `aster` 已加入 PATH，`../my-app` 已编译成对应架构的应用包。

```powershell
$env:ASTER_SIM_ROOT = (Get-Location).Path
aster sim --help
aster sim --profile lckfb-s3 --app ../my-app
```

Linux 可执行 `export ASTER_SIM_ROOT="$PWD"` 后运行相同的 `aster sim` 命令。Windows 也可以直接使用仓库内的启动脚本。

```powershell
.\aster-desktop.cmd --profile osptek-p4
.\aster-desktop.cmd --profile lckfb-s3 --app 路径/应用.ast --resources 路径/resources
```

空卡首次联网会读取固件的[ABI 5 资源入口](https://aster-releases.obs.cn-south-1.myhuaweicloud.com/aster-source-v5.json)，下载系统字体和对应架构的商城 0.3.11。使用 `--app` 可在本地调试已构建的应用。

桌面提供鱼鹰光电 P4C5（480×480）、立创实战派（240×320）和自定义尺寸。[独立命令行](docs/replay.md)还可用 `--profile fakepod-s31` 或 `--profile waveshare-35b` 做布局回归。运行录音 APP 时，`node src/cli.js` 的 `--pcm-input` 可提供 44.1 kHz、双声道 S16LE 测试音频，连续采集会按模拟采样时钟循环读取。板型与必需能力在启动时检查。系统播放器后端和经典蓝牙链路需在实机验证；更改模拟分辨率只会改变布局。

图形加速、设备 APP CLI 和系统播放器调用返回 `ASTER_ENOTSUP`。P4C5 配置提供 [PCM 离线设备模型](docs/continuous-audio.md)，可以检查队列、重采样和音效混合后的实际样本，PCM 主流暂未接入桌面声卡和录屏。用 [3D 基准测试](https://github.com/hello-myj/aster-apps/tree/main/GraphicsBench) 检查软件绘制、场景与分辨率切换，设备加速性能在真机测量。

游戏音效与录屏音轨见[音频说明](docs/continuous-audio.md)。固定输入复测可用[命令行回放](docs/replay.md)，包括[权限变更和回收](docs/replay-permissions.md)。

命令行也可选择板型和临时 SD 文件。以下命令在 P4C5 配置中打开文件浏览器，并列出目录中其他安装包提供的打开方式。应用对临时文件的改动只保留在本次会话中。

```sh
node src/cli.js apps/aster.files.ast --apps apps --profile osptek-p4 --sd-file demo.h264=./demo.h264
```

桌面与命令行都支持同一应用目录中的前台交接。安装文件浏览器和匹配的处理应用后，可从共享 SD 目录打开卡带或视频。输入法包使用 `input_method = true` 声明角色，请求方和提供方都要声明 `ime`。短消息两端都需要 `ipc`。模拟器在旧实例正常停止后才交付数据，目标被替换时取消交接。相机连续采集只使用显式提供的模拟图像，不访问电脑摄像头。

## 单独运行 APP

命令行主机需要 Node.js 22 及依赖。以下示例只执行包中的 WASM，并把第 120 帧写入 PNG，适合自动化验证：

```sh
npm ci
node src/cli.js app.ast --resolution 480x480 --headless --frames 120 --screenshot result.png
```

`--state` 指定持久化存储；`--wifi` 提供虚拟 Wi-Fi 状态，`--network` 允许使用主机网络。[输入回放与诊断](docs/replay.md)

## 检查

```bash
npm test
npm run check-sdk -- ../aster-sdk
```

可选集成测试把包路径放进环境变量后再执行 `npm test`：

- `ASTER_SIM_2048_AST`
- `ASTER_SIM_IMUCUBE_AST`
- `ASTER_SIM_BREAKOUT_AST`
- `ASTER_SIM_SCENE_SETTINGS_AST`
- `ASTER_SIM_SCENE_SPRITES_AST`
- `ASTER_SIM_SERVICE_DIR` 指向 SDK 的 `build/services/dist/riscv`，运行 core、deny、mono、stereo 四个探针。

`ASTER_SIM_REQUIRE_PACKAGES=1` 会检查 2048、IMUCube 和 Breakout 三份包。场景测试用 `ASTER_SIM_REQUIRE_SCENE_PACKAGES=1` 检查两份 Scene 包。HTTP、网络测试的输入列表见[集成测试配置](scripts/integration-inputs.js)。设置样例路径后还须准备对应的本地测试服务。

## 再到设备

下例使用应用 ID `com.example.hello`。立创 S3 用 `xtensa`，P4C5 与 FAKE POD S31 用 `riscv`。核对板型和串口身份后替换 `PORT`，并按工程实际 ID 调整文件名。

```text
aster build ../my-app --target xtensa --aot
aster deploy ../my-app/dist/xtensa/com.example.hello.ast --target xtensa --port PORT --run
```

回放和诊断见 [docs/replay.md](docs/replay.md)。`--help` 列出全部参数。

## 输入与音频

确定性回放的 touch 事件可指定 `slot`，省略时使用 slot 0。桌面配置决定可用触点数量。系统提示音、APP 音效和背景音乐可随屏幕录制。连续音效、暂停和恢复的实现边界见 [音频说明](docs/continuous-audio.md)。
