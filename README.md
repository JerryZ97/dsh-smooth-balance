# dsh-smooth-balance · DeepSeek 余额推送到 Smooth

把当前登录的 DeepSeek 账户余额写入本地 JSON 文件，供 Smooth 的任务栏余额挂件读取。插件通过 DSH 已登录的 DeepSeek 账户查询余额，不需要额外的 API Key，也不会调用模型或消耗模型 token。

> Put your signed-in DeepSeek account balance on the Smooth taskbar through a local JSON file. No API key, no model calls, no model-token usage.

## 安装分享版

源码仓库：<https://github.com/JerryZ97/dsh-smooth-balance>

在 **插件控制台 → 插件市场** 搜索 `dsh-smooth-balance` 并添加到本地；仓库带有 `dsh-plugin` 标签后，插件控制台会自动收录。也可以在 DSH 插件管理器中从 GitHub 仓库 `JerryZ97/dsh-smooth-balance` 安装该 bundle。

首次安装后需要完全退出并重新打开 DSH，让 Host 插件生效。

## 使用

1. 在 DSH 的插件管理器中启用本插件（`smooth-balance`）。
2. 保持 DSH 已登录 DeepSeek 账户，等待几秒让第一次余额查询完成。
3. 在 Smooth 打开 **Settings → AI limits → Something else**，填入默认输出文件：

   ```text
   %LOCALAPPDATA%\Smooth\deepseek-balance.json
   ```

   在中文界面中该入口位于 Smooth 的 AI 额度设置页；标签可能随 Smooth 版本翻译略有不同。
4. 文件更新后 Smooth 会自动重新读取，不需要反复询问助手。

插件默认写入当前用户本机的 `%LOCALAPPDATA%\Smooth\deepseek-balance.json`。文件是一个余额数组，每个币种一项，例如：

```json
[
  { "name": "DeepSeek", "maker": "DeepSeek", "balance": 123.45, "currency": "CNY" }
]
```

`balance` 是该币种的充值余额与赠金余额之和。文件只含余额数字与币种，不含登录凭据、Cookie 或 API Key。

## 更新周期

默认策略：

- DSH 启动后约 3 秒查询一次。
- DSH 有会话活动时，最多每 30 分钟查询一次。
- 超过 15 分钟没有会话活动时，降到每 60 分钟查询一次。
- 查询失败或未登录时保留上次成功生成的 JSON，并按每 5 分钟重试。
- 接口明确返回 `ready` 但钱包列表为空时，写入 `[]`，避免继续显示旧的正余额。
- DSH 关闭后不再查询；下次启动会重新生成。

Smooth 显示的是**最近一次成功写入的快照**。如果 DSH 长时间关闭或查询失败，数字可能滞后；可查看 `%LOCALAPPDATA%\Smooth\deepseek-balance.json` 的修改时间判断新鲜度。

这些查询只访问 DeepSeek 账户的余额接口，不进入模型对话，也不计入模型 token 消耗。更新频率可以在插件配置中调整；默认值已写入 bundle 的补丁，要覆盖时在 profile 的 `cordis.patch.yml` 为 `smooth-balance` 行写 `config`：

```yaml
- id: smooth-balance
  name: dsh-smooth-balance
  config:
    intervalMinutes: 15
    idleAfterMinutes: 15
    idleIntervalMinutes: 60
    retryMinutes: 5
    startupDelaySeconds: 3
```

| 配置项 | 默认值 | 说明 |
|---|---:|---|
| `intervalMinutes` | `30` | 活跃时刷新间隔（分钟） |
| `idleAfterMinutes` | `15` | 多久无会话活动后进入空闲模式 |
| `idleIntervalMinutes` | `60` | 空闲时刷新间隔（分钟） |
| `retryMinutes` | `5` | 查询失败后的重试间隔（分钟） |
| `startupDelaySeconds` | `3` | 启用后首次查询延迟（秒） |
| `outputPath` | 空 | 自定义输出路径；支持 `~` 和 `%ENV%`，留空则使用 `%LOCALAPPDATA%\Smooth\deepseek-balance.json` |
| `clientVersion` | `0.4.0-rc.1` | 传给账户服务的客户端版本标识 |

## 隐私与边界

- 余额来自 DSH 的 `deepseekAccount.getBalance()`，使用 DSH 已保存的账户授权；插件不读取、不保存也不输出授权凭据。
- 查询目标是 DSH 配置的 DeepSeek Platform 账户接口。本地读取由 Smooth 完成，但查询真实余额本身需要联网。
- 插件不包含任何 UI 面板或注入脚本；它只维护一个本地 JSON 文件。
- 关闭插件会停止定时查询并保留最后一次成功写入的文件。删除文件可随时撤销展示，重新启用后会再次生成。
- Smooth 任务栏上的居中/图标样式由 Smooth 自身绘制，插件只提供余额数据。

## 开发验证

```sh
node --test tests/plugin.test.mjs
```

在受限沙箱中如果测试运行器无法创建子进程，可改用：

```sh
node --test --test-isolation=none tests/plugin.test.mjs
```

测试使用假账户服务与临时目录，不会访问真实余额。

## License

MIT
