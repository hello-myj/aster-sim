# Aster 桌面模拟器 1.2.0

> 这是 1.2.0 发行时的历史说明。当前 ABI 5 项目请按[源码使用说明](../README.md)准备桌面核心和依赖，并通过 SDK 5.0.3 的 `ASTER_SIM_ROOT` 选择本地源码。

本版面向 Windows x64，配套 Aster SDK 4.7.0。主要变化是多分辨率画面直传和音效修复。可以在同一个桌面窗口检查应用横竖屏切换、触摸位置和录屏效果。

## 画面与声音

- 对与屏幕同尺寸的 APP 像素缓冲，默认直接传输压缩后的 RGB565 数据。支持 480×480、460×460、240×320、320×480、横屏及自定义尺寸。缩放和局部画布仍使用 PNG 合成，保留黑边与触摸坐标换算。
- 帧调度扣除 APP 执行和编码耗时，窗口长时间挂起后从当前时间继续。需要对照 PNG 传输效果时，在启动前设置 `ASTER_DESKTOP_RGB565=0`。
- 切换背景音乐时保留已加载的音效。切换应用、返回桌面或进程异常退出时清理旧会话，避免音效丢失或串音。
- 修复原生桌面构建缺少共享软键盘模块的问题。同步商城自更新检查和连续麦克风采集模拟。

## 安装与调试

完整解压 `aster-sim-1.2.0-windows-x64.zip`，进入 `aster-sim` 目录并运行 `aster-sim.exe`。原有虚拟 SD 卡和存档请保留。也可在配套 SDK 中执行 `aster sim --profile osptek-p4 --app my-app` 打开已构建的项目。立创实战派使用 `--profile lckfb-s3`。

模拟器运行安装包中的 WASM，支持 ABI 4.7。依赖设备图形加速或受限命令接口时请提供软件回退，模拟器对这些调用返回 `ASTER_ENOTSUP`。硬件帧率、蓝牙音频和真实麦克风效果仍需在开发板上确认。截图保存为 PNG，录制 MP4 时请使用偶数宽高。

[桌面使用说明](https://github.com/hello-myj/aster-sim/blob/sim-v1.2.0/desktop/README.md) · [SDK 4.7.0](https://github.com/hello-myj/aster-sdk/releases/tag/sdk-v4.7.0) · [固件 4.7.0](https://github.com/hello-myj/aster-firmware/releases/tag/firmware-v4.7.0)
