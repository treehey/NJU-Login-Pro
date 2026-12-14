# NJU Login Pro v6.5.1

这是一个发布包瘦身、架构模块化与安全稳定性全面升级版本。

## 包体与仓库瘦身

- 移除已退出的旧版四位字符验证码 CNN/Tesseract 运行时、语言包与模型（完整历史保留在 `v6.5.0` 及更早 Git 历史中），不再参与生产运行或正式打包。
- Release ZIP 从约 18.6 MB 缩小到约 4.85 MB，减少约 74%。

## 核心架构与安全升级

- **认证防锁号与并发安全**：独立 `auth-form-controller.js`，增加认证页服务端错误检测与短窗口提交熔断、有界遮罩自动解锁；后台预认证引入两段式串行状态队列。
- **选课监控全面模块化**：将巨石脚本拆解为 `grab-constants.js`、`grab-timer.js`（Dedicated Web Worker 防后台节流 + 温和提示音）、`grab-scope-navigator.js`、`grab-config-store.js`（后台单写者防配置覆盖）、`grab-dom-adapter.js`、`grab-radar-ui.js`（Shadow DOM 强隔离 `grab-radar-ui.css` 与轻量倒计时局部更新）和 `grab-recovery-coordinator.js`。
- **Popup 体验与隐私增强**：样式独立至 `popup.css`，修复主机名判定与打开即写盘问题，新增“仅本次会话保存密码”、一键清除账号、提示音开关、配置 JSON 导入/导出与脱敏诊断复制。
- **工程门禁**：新增跨平台 Node 打包脚本 `scripts/build-package.mjs` 与静态质量门禁 `scripts/verify-code-quality.mjs`。

## 安装

- 手动安装用户请下载本 Release 下的 `NJU-Login-Pro-v6.5.1.zip`，不要下载 GitHub 自动生成的 `Source code`。
- 解压后在浏览器扩展管理页加载该文件夹；Edge 商店用户可等待商店审核后的自动更新。

本版本不会新增浏览器权限，也不会把账号、课程查询内容或登录信息发送到项目自建服务器。
