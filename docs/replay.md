# 回放

用固定时钟、种子和输入运行一个包，并写出诊断。源码宿主使用 [ABI 5.0.0](../src/sdk-compat.json)。[能力位列表](../src/replay.js) 用于指定回放中缺失的设备功能。回放执行 WASM，不连接真实网络。

```bash
node src/cli.js <应用>.ast --replay scenario.json --diagnostics report.json --screenshot final.png
```

回放独占内存文件系统，不能同时使用 `--state` 或 `--apps`。`--frames` 可以提前停止，不能超过场景长度。

版本 1 的场景可以选择一种时钟，第一帧均从 0 毫秒开始。

- `"step_ms": 16` 保持原有的固定步长，允许 1 到 1000 的整数毫秒。
- 将 `step_ms` 替换为 `"fps_num": 60, "fps_den": 1` 可按 60 Hz 回放。第 `i` 帧取 `floor(i × 1000 × fps_den / fps_num)` 毫秒，前几帧为 0、16、33、50、66、83。60000/1001 Hz 可写成 `"fps_num": 60000, "fps_den": 1001`。分子和分母均为正整数，分母最多 1,000,000，帧率范围为 1 至 1000 Hz。

回放按场景时钟推进，应用请求的帧率不会改变回放步长。音频回归应选与应用生成样本节奏一致的帧率。诊断中的 `replay` 对固定步长记录 `stepMs`，对有理帧率记录 `fpsNum` 和 `fpsDen`。

指定 `--profile osptek-p4` 会使用 480×480、5 个触点和 P4C5 的设备标识。指定 `--profile lckfb-s3` 使用 240×320 和 2 个触点。两种配置和桌面端读取[同一份设备表](../src/profiles.json)。显式分辨率可以覆盖画布尺寸，单独设置尺寸不会改变板型。回放事件中的 `slot` 从 0 开始。

命令行另有 `fakepod-s31`（460×460、单触点）和 `waveshare-35b`（320×480、双触点）两种布局回归配置。板型影响启动筛选、触点上限、显示尺寸和惯性传感器能力。相机和麦克风仍需显式提供测试输入。所有配置只执行 WASM，不能用于判断硬件吞吐或设备 AOT 速度。

使用 `--sd-file 目标相对路径=本机文件` 可以在虚拟 SD 中预置测试数据。该选项可以重复，启动时将内容复制到当前会话内存中。应用读写副本，源文件不变，重置应用时保留副本。参数中的目标相对于 `/sd/`，不接受绝对路径、保留目录、重复目标或过长的文件名。模拟器在诊断的 `sdInputs` 中按虚拟路径记录输入的 SHA-256。存储限额也计算这些数据。

```sh
node src/cli.js viewer.ast --profile osptek-p4 --sd-file video/demo.h264=./demo.h264 --replay scenario.json --diagnostics report.json
```

```json
{
  "version": 1,
  "frames": 120,
  "step_ms": 34,
  "seed": 2048,
  "epoch_ms": 1767225600000,
  "faults": {
    "storage_bytes": 4096,
    "allocation_fail_at": 20,
    "missing_features": ["wifi"]
  },
  "events": [
    {"frame": 2, "type": "touch", "x": 70, "y": 180, "action": 1},
    {"frame": 8, "type": "pause", "paused": true}
  ]
}
```

事件支持 `touch`（action 1/2/3）、`key`、`sensor`、`pause`、`sensor-noise` 及[运行时权限调整](replay-permissions.md)。

`storage_bytes` 限制内存存储。`allocation_fail_at` 让第 N 次宿主分配失败。`missing_features` 去掉对应能力位，可用来验证可选功能如何降级。对 `requires` 声明的必需项，缺失会在启动时报告。

诊断 JSON 包含应用 ID、Trap、内存、句柄和帧回调耗时。同一 Node、同一模拟器和同一场景下，状态哈希应一致。耗时字段会变化。
