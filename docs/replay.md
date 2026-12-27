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

## 按板型排查画布内存

```bash
node src/cli.js app.ast --profile osptek-p4 --headless --frames 1 --diagnostics report.json
```

`diagnostics.memoryBudget` 以字节为单位，记录当前板型对应用堆的估算。指定分辨率只影响显示尺寸，选择 `--profile` 才会应用对应的板型规则。

| 字段 | 含义 |
| --- | --- |
| `policy` | `esp-idf` 为 P4/S31，`zephyr` 为两种 S3 板，`simulator` 为通用模拟 |
| `initialBytes` / `maxBytes` | 初始预算和清单声明的线性内存上限。未声明上限时后者为 `null` |
| `requestedHeapBytes` / `effectiveHeapBytes` | 清单申请值及可用于画布检查的堆上限。申请值为 `null` 表示未指定或为零 |
| `aotLayout` / `alignmentBytes` | 可识别的 WAMR v6 RISC-V 布局与增长对齐预留。无匹配布局时为 `null` 和 0，按便携 WASM 估算 |
| `surfaceBytes` | 当前表面占用的预算合计。真实像素指针按需获取，该数值不能与 `guestBytes` 直接相加 |
| `lastSurfaceFailure` | 最近一次因表面预算不足被拒绝时的申请量、已有占用和是否发生画布回退。没有此类拒绝时为 `null` |

IDF 将堆目标限制在 1 至 2 MiB，初始预算取清单值和 AOT 初始值的较大者。可增长 AOT 额外预留一页 64 KiB。有显式上限时，剩余空间不足会缩小实际预算。IDF 始终将 `PANEL_CANVAS` 回退为普通表面，RGB565 分配量向上对齐至 64 字节后再加 63 字节。S3 按清单申请堆，省略时默认 256 KiB，受显式上限约束。S3 和通用模拟器可授予全屏平台画布，部分画布仍占用应用堆。

例如 480×480 的普通画布在 IDF 上需 460,863 字节。初始 768 KiB、上限 1 MiB 的固定 AOT 应用至多剩下 256 KiB，即使写了 `heap = 524288` 仍不足。应先核实静态数据和栈后调整初始值，或在设备容量允许时调整总上限。模拟器不会为预算预分配整块内存，也无法得知实机最大连续空闲块、碎片或分配器额外开销，最终结果仍需实机确认。
