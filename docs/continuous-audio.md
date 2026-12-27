# 桌面模拟器的音效与录屏

源码按 [ABI 5.0.0](../src/sdk-compat.json) 链接应用。游戏可以使用 `audio-effects` 和 `audio-effects-memory` 播放音效。关闭音频会影响设备上报的能力。录音测试可通过 `node src/cli.js` 的 `--pcm-input` 提供输入。

Python / PySide6 桌面把音频送往系统默认输出设备。录制 MP4 时，模拟器将生成的 PCM 音频与屏幕帧一起交给录制流程。要验证游戏音效，先在桌面运行带音频的应用，再录制包含可听操作的一段。[桌面运行与录屏](../desktop/README.md)

命令行回放适合检查触摸、帧事件和音效状态；实机 I²S 输出、蓝牙接收和蓝牙音箱延迟需在相应开发板验证。源码模拟器未提供 `audio-stream` 或 `media-player` 后端。应用声明其为必需能力时会在启动检查阶段收到不支持结果。[回放](replay.md)

## P4C5 离线 PCM

选择 `--profile osptek-p4`（设备标识 `osptek-p4-st7102`）并启用 `audio-out` 后，媒体域支持 PCM 1.0 服务。查询不需要权限，打开主流需在清单中声明 `pcm`。其他板型、默认命令行配置和关闭音频时，PCM 查询及操作返回 `ASTER_ENOTSUP`。单独更改分辨率不会改变板型。

主流接收 16、24、32、44.1 或 48 kHz 的单声道或双声道 S16LE 数据。每次最多写 4096 字节。根据实际返回的字节数推进输入，短写时保留剩余数据，收到 `ASTER_EAGAIN` 后等下一次事件再试。容量、预填、排队、接受和消费均以输入帧计数。欠载会回到预填状态。调用 `finish` 后等到 `DRAINED` 再关闭，提前关闭会取消队列和播放中的音效。

Node 测试可向 `Host` 传入 `deviceProfile: { board: 'osptek-p4-st7102' }`、毫秒时钟 `clock` 和同步回调 `pcmOutput(data, firstFrame)`。模拟时钟在帧事件及媒体调用时推进音频，暂停期间冻结。回调接收 48 kHz 双声道 S16LE 缓冲区和首帧在模拟时钟上的位置。模型先将左右输入取平均，再线性重采样，叠加应用音效后限幅。排空时停止循环音效并等待有限尾音结束。回调数据位于设备音量控制之前，不包含系统 UI 提示音。PCM 主流尚未送往 PySide6 声卡或 MP4，模型不模拟 I²S 缓冲延迟。

构建 SDK 探针后，在模拟器目录执行以下测试。默认只跑合成样本，设置环境变量后还会加载四个正常退出的实际包。

```powershell
$env:ASTER_SIM_SERVICE_DIR = '../aster-sdk/build/services/dist/riscv'
node --test test/pcm.test.js
```
