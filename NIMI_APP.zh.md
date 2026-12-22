# Parchment 互动小说

Parchment 是面向 Nimi Desktop 与 Hosted Web 的经典互动小说（Interactive Fiction）阅读播放器，完整支持 Z-Machine（`.z3`、`.z4`、`.z5`、`.z8`、`.zblorb`）、Glulx（`.ulx`、`.gblorb`）、TADS 2/3（`.gam`、`.t3`）、Hugo（`.hex`）与 ADRIFT 4（`.taf`）故事文件。访客预览模式下无需登录即可直接打开本地故事文件或故事链接开始游玩与本地存档；需要辅助时，可随时展开可折叠的 **Nimi 故事助手（Story Companion）** 侧边栏，获得剧透安全的谜题提示、中英双语翻译与生词表、自然语言转经典解析器指令、可选的场景插画与旁白朗读，以及显式的 Nimi PC 冒险日志与存档同步。

## 快速开始

1. 打开 Parchment 后，可直接点击 **Play Colossal Cave Adventure (Bundled Story)** 离线体验内置经典 Z-Machine 互动小说（`advent.z5`），或点击选择本地故事文件（拖放故事文件至窗口、输入故事文件 URL）立即开玩——游玩本地与内置故事、切换浅色/深色阅读主题以及使用内置浏览器 `SAVE` / `RESTORE` 存档均无需登录或连接 Nimi PC。
2. 游玩过程中随时点击右上角 **Companion** 按钮展开故事助手侧边栏。助手会自动读取当前可见的故事文本，不会干扰经典命令行输入框的焦点与键盘操作。
3. 在故事助手中，可使用 **剧透安全提示**、**双语翻译与词汇表**、**自然语言指令助手**（例如输入“看看桌子上有什么”，获得解释并一键复制/填入/发送 `examine table`）以及 **冒险日志与地图回顾**；也可以在 **场景与语音** 标签页生成当前场景插画或朗读最新段落，在 **日志与同步** 标签页将冒险日志与本地存档备份到 Nimi PC。

## 模型与配置

所有 AI 模型路由与凭据均由 Nimi PC 上的 Nimi Center 统一管理，Parchment 不会索要或保存任何第三方服务商的 API Key。

- **AI 故事助手（`companion`，AI 功能必需）：** 基于当前可见故事文本流式生成不剧透的渐进式提示、中英双语译文与经典文学词汇注解、自然语言转经典英文解析器指令建议，以及冒险日志与地图线索整理。
- **场景插画师（`art`，可选）：** 根据当前房间描写生成氛围场景插画，支持侧栏预览与 PNG 下载。
- **旁白朗读（`voice`，可选）：** 通过 Nimi Runtime 语音合成朗读最新故事段落，支持播放与随时停止。

## 数据与存储说明

- **访客预览模式（未连接 Nimi）：** 故事游玩状态、Parchment 内置 `SAVE` / `RESTORE` 浏览器存档与访客本地冒险日志均仅保存在本地浏览器存储中，**不会**同步到 Nimi PC。
- **已连接 Nimi PC 模式：** 可在 **日志与同步** 标签页点击显式的 **保存到 Nimi PC** 与 **从 Nimi PC 恢复**，将冒险日志与 Parchment 存档备份至 Nimi Runtime 托管存储（`storage.json`，较大存档包自动转存至 `storage.assets`）。
- **账号数据隔离：** 本地浏览器冒险日志与从 Nimi PC 恢复的私人缓存严格隔离。连接或发生短暂网络断开时不会打断当前故事会话，也不会清空本地笔记；你可以随时在 **日志与同步** 标签页显式点击 **保存到 Nimi PC** 或 **从 Nimi PC 恢复**。退出登录或撤销授权后，会立即取消进行中的 AI 请求与朗读任务并清空私人 Nimi PC 内存缓存。

## 已知限制

- **远程故事链接与离线使用：** 从本地设备上传的故事文件可完全离线游玩；通过 URL 加载远程故事文件依赖网络连接及目标站点的 CORS 策略。
- **当前会话 AI 任务：** 流式文本回答、场景插画生成与语音合成均在当前活动窗口会话内运行，关闭或刷新页面会干净取消未完成任务。
- **运行载体存储分区：** Nimi Desktop（`managed-web`）与 Hosted Web（`web`）使用各自独立的 Nimi Runtime 应用存储分区；也可以通过 Parchment 内置文件对话框直接导出 `.glksave` 或 `.txt` 文件。

## 帮助与源码

- Nimi 适配仓库：https://github.com/nimiplatform/parchment
- 问题反馈与支持：https://github.com/nimiplatform/parchment/issues
- 上游项目（MIT）：https://github.com/curiousdannii/parchment
- Interactive Fiction Database（经典互动小说库）：https://ifdb.org/
