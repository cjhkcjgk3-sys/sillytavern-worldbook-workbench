# 消息统计增强验收（0.9.0 开发候选）

目标：SillyTavern 1.19.0 / 1.19.1；手机 SillyDroid 优先，320/390px 及横屏。复用基座模块动态加载、事件、定时器、设置和卸载；复用宿主异步分词。仓库地址和旧设置标识不变。

## 版本依据

- [ST 1.19.0 context](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/scripts/st-context.js) 与 [1.19.1 context](https://github.com/SillyTavern/SillyTavern/blob/1.19.1/public/scripts/st-context.js)：getTokenCountAsync、getTokenizerModel、chat、eventTypes、powerUserSettings。
- [1.19.0 tokenizers](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/scripts/tokenizers.js)：getTokenCountAsync(str, padding)，空字符串返回 0。
- [1.19.0 message template](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/index.html) 与 [script](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/script.js)、[reasoning](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/scripts/reasoning.js)：原生计数节点、正文与思维链编辑器、消息生命周期事件。DOM 是版本敏感接口，必须实机验证。

## 验收清单（尚未完成）

- [ ] npm run verify（基座和所有既有模块回归、边界检查、消息统计测试）
- [ ] 真酒馆 1.19.0/1.19.1：安装升级、名称、六模块开关，原世界书设置/历史不丢。
- [ ] 同一正文/推理分开计数、四模式、无推理、空正文、用户消息、非流式/流式、停止生成。
- [ ] 正文及思维链编辑中输入、粘贴、清空、保存与取消；备选回复、重新生成、楼层删除/重排、插件改写、聊天切换、分支、重新载入。
- [ ] 按需加载较早消息；点击重算、整段聊天重算、取消、切换分词器及聊天时迟到结果不污染。
- [ ] 统计失败回退与恢复、关闭模块后恢复原生计数、反复启停无残留。
- [ ] 320/390px 与横屏可读、不遮挡原有楼层控件；长聊天数百楼、长文本和远程分词器下的延迟、内存及请求频率。
- [ ] 真实模型服务/真实安卓 WebView：官方 Gemini 及两种兼容渠道，核对实际分词口径，不调用付费模型作为默认测试。

设计预算：仅可见及临近楼层自动计数，800ms 周期，编辑 300ms 防抖；每轮最多四条、启动新任务前检查 250ms 时间预算，分词串行；远程单次请求可能超过预算，不能强制中断宿主分词调用。整段聊天重算显式触发，可取消，弱引用缓存不写存档。不宣称等于 API 账单或隐藏推理 Token。

当前状态：已核对源码，新增离线单测文件，尚未执行完整测试或真实运行。只提交候选分支，不合并主分支，不发布。
