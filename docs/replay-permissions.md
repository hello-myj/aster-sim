# 回放本次实例的权限变化

在[版本 1 的回放文件](replay.md)中加入 `permission` 事件，可以离线模拟 P4C5 可信串口对运行中或暂停中的应用执行一次授权或撤权。模拟器不访问串口，不新增 WASM 接口，浏览器输入和应用内命令也不能修改权限。

下面的场景使用声明了 `fs` 和 `sd` 的文件应用 `aster.files`。将示例保存为 `replay.json`，在模拟器仓库运行命令，按实际位置替换应用包路径。

```json
{
  "version": 1,
  "frames": 6,
  "step_ms": 16,
  "seed": 17,
  "events": [
    {"frame": 1, "type": "pause", "paused": true},
    {"frame": 2, "type": "permission", "app_id": "aster.files", "permission": "sd", "granted": false},
    {"frame": 3, "type": "pause", "paused": false},
    {"frame": 4, "type": "permission", "app_id": "aster.files", "permission": "sd", "granted": true},
    {"frame": 4, "type": "touch", "x": 421, "y": 34, "action": 1},
    {"frame": 4, "type": "touch", "x": 421, "y": 34, "action": 3}
  ]
}
```

```sh
node src/cli.js aster.files.ast --resolution 480x480 --replay replay.json --diagnostics report.json
```

应用启动时拥有清单声明的权限。第 0 步的事件在初始化和启动回调之后执行。每步先按数组顺序执行事件，再运行计时器和帧回调。同一步里，排在撤权之前的按键回调仍能访问资源，之后的回调立即受到限制。暂停期间回放时钟和权限事件继续推进，应用不收到帧回调。

上例在暂停时撤销 `sd`。第 3 步恢复时，应用尝试重新打开目录，日志出现 `aster_fs_opendir: Permission denied`。第 4 步先授回权限再点击“刷新”，应用重新打开目录。六步回放共执行四次帧回调。

## 校验和诊断

- `app_id` 必须精确匹配本次实例。错填另一个应用的 ID 时，回放报错并返回非零退出码，错误信息中的 `-6` 表示找不到目标。
- `permission` 必须是 [SDK 权限表](../src/sdk-compat.json)中的单个名称。授予或撤销清单未声明的权限均会使回放失败，错误信息中会出现 `-4`。未知名称、非法 ID 和非布尔 `granted` 在读取场景时即被拒绝。
- `granted` 取 `false` 撤销，取 `true` 授回。重复设置同一状态无副作用。权限只影响本次实例，不改清单或下次启动的权限。
- `report.json` 中的 `diagnostics.permissions.declared` 和 `effective` 分别列出清单权限和最后生效的权限。命令在回调之间同步完成清理，模拟器没有串口异步操作的等待阶段。

## 撤销后的资源

| 权限 | 行为 |
| --- | --- |
| `sd` | 关闭经 `/sd` 打开的文件、目录和文件播放，取消文件交接。保留 `/data`、`/cache`、`/assets`、`/music` 的资源。 |
| `fs` | 关闭所有区域的文件、目录和文件播放，取消文件交接。访问 `/sd` 同时需要 `fs` 和 `sd`。 |
| `kv`、`appmgr` | 分别禁止键值操作和应用管理。撤销 `appmgr` 还会取消待启动的应用。撤销 `fs`、`kv` 或 `appmgr` 中任意一项都会取消排队安装。 |
| `ipc`、`ime` | 取消对应的未交付或未读取消息、输入请求、结果和一次性回复资格。 |
| `mic`、`camera`、`pcm` | 分别关闭采集流、释放相机流、取消实时播放和剩余样本。 |
| `wifi`、`net` | Wi-Fi 管理被禁止时保留现有模拟连接。撤销 `net` 会关闭该实例的网络会话并清除待发通知。确定性回放始终禁用真实网络。 |
| `cli` | 不会启用模拟器未实现的应用内 CLI。 |

即使同一步立即授回，旧句柄和已取消的交接也无法恢复。应用需要重新打开资源或重新发起请求。已有文件、键值和应用已复制的数据会保留。授权不会新增硬件或补上缺失的设备能力。

运行 `node --test test/replay-permissions.test.js` 可验证事件顺序、资源清理、实际 WASM 回放和错误诊断。网络重连测试单独使用宿主的本机 HTTP 回环服务。
