# 工作台服务端流式防断流组件（`wbw-stream-buffer`）

用于在酒馆服务端内存中暂存流式生成响应，防止浏览器/手机 WebView 因网络瞬时波动或切后台暂停而丢包断流。

## 设计范围与边界

- **仅处理传输层波动**：前端断连/切后台恢复后按字节偏移（`offset`）继续向酒馆服务端续拉已收数据，不重复派发请求。
- **不干预模型截断**：只要上游模型/中转站 HTTP 正常结束（无论是否触发 `finish_reason: length` 或省略 `[DONE]`），服务端均按完整结束交付给酒馆原生处理。
- **全接口通用**：支持所有走 `/api/backends/chat-completions/generate` 的流式连接，且同时适用于普通聊天与角色卡批量生成，最多支持单用户 4 路并发请求。
- **无法突破的宿主边界**：无法在酒馆进程被系统彻底杀死、或模型服务商主动掐断上游连接后找回未送达酒馆的内容；刷新网页会丢失正在进行的请求 ID，无法自动接续旧流。

## 安装步骤（PC 与 SillyDroid 通用）

1. 将整个 `server-plugins/wbw-stream-buffer` 目录复制到酒馆根目录的 `plugins/` 下（形成 `plugins/wbw-stream-buffer/index.mjs`）。
2. 在酒馆 `config.yaml` 或设置中开启 `enableServerPlugins: true`（可按需设 `enableServerPluginsAutoUpdate: false`），然后重启酒馆服务。
3. 打开「工作台 → 模块管理」，开启 **「流式防断流」**，进入「防断流」页签确认显示 `✓ 服务端缓冲已就绪` 即可。

## 卸载方法

在工作台「模块管理」关闭「流式防断流」，停止酒馆并删除 `plugins/wbw-stream-buffer` 目录即可。
