# AiCode 签到网关

多站点签到与余额管理插件，包含本机 OpenAI 兼容模型转发、加密凭据存储、收益账本、WebDAV 加密备份和悬浮窗状态面板。

## 开发

要求 Node.js 20 或更新版本；构建和测试只使用 Node.js 内置模块。

```sh
npm run check
```

源码位于 `src/`，构建产物位于 `dist/`。构建脚本会将 `plugin.json` 版本、构建时间和源码 SHA-256 写入 `dist/build-info.json`，并嵌入运行时与界面诊断信息。

## 测试

```sh
npm test
```

自动化 fixture 覆盖重复签到、面板令牌刷新、状态接口 404 回退、429 重试、自动签到失败、损坏数据恢复，以及 relay 上游用量和延迟回调。

## 安装包

发布资产名按 AiCode 插件约定使用 `{id}_{version}.zip`。安装包根目录包含 `plugin.json`、`dist/`、`schemas/`、`icons/` 和 `skills/`；`src/` 与 `tests/` 保留在源码仓库。

## 安全说明

只配置本人拥有或有权管理的站点。签到凭据和模型 API Key 分开加密保存；不要在 Issue、日志或聊天中粘贴令牌。插件不会读取浏览器存储、绕过验证码或跨站重试签到。
