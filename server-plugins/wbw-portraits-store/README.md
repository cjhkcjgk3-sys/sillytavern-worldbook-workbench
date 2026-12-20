# wbw-portraits-store（工作台角色立绘图库 · 可选服务端插件）

将角色立绘与多皮肤图片保存在酒馆本地硬盘目录 `<user-root>/wbw-portraits/` 下，完全离线私有，不占用浏览器 `IndexedDB`，也不写入 `settings.json` 或聊天记录。

未安装本插件时，前端「角色立绘临时挂载」模块会自动退回浏览器 `IndexedDB`，开箱可用。

## 目录结构

```
data/<user>/wbw-portraits/
  manifest.json                  # 轻量角色/皮肤索引（不含 Base64）
  images/<charId>/<skinId>.webp  # 实际图片文件（支持 webp / jpg / png）
```

## 安装

1. 将整个 `wbw-portraits-store/` 文件夹复制到 SillyTavern 的 `plugins/` 目录。
2. 在 `config.yaml` 中确认 `enableServerPlugins: true`（建议 `enableServerPluginsAutoUpdate: false`）。
3. 重启 SillyTavern 即可生效（`GET /api/plugins/wbw-portraits-store/health` 返回 `200`）。

## 接口

- `GET /health`
- `GET /manifest`
- `POST /characters`
- `DELETE /characters/:charId`
- `PUT /characters/:charId/skins/:skinId`
- `GET /characters/:charId/skins/:skinId`
- `GET /characters/:charId/skins/:skinId/raw`
- `DELETE /characters/:charId/skins/:skinId`
