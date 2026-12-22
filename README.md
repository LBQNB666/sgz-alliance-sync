# sgz-alliance-sync

《三国志战略版》同盟数据云端抓取脚本：GitHub Actions 启动无头 Chromium，读取官方社区页面已发出的接口数据，回传到 Cloudflare Pages 的 `/api/alliance/snapshot`。

这个仓库只包含抓取脚本与工作流，不包含任何同盟成员数据或密钥。

## 配置

在仓库 Settings → Secrets and variables → Actions 中配置：

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `SNS_STORAGE_STATE_B64` | Secret | 官方社区登录态 `login-state.json` 的 base64 |
| `SYNC_UPLOAD_TOKEN` | Secret | 与 Cloudflare 端一致的同步上传密钥 |

Variables（可选，默认值已指向当前部署）：

| 名称 | 默认值 |
| --- | --- |
| `SNAPSHOT_UPLOAD_URL` | `https://sgz-law-pages.pages.dev/api/alliance/snapshot` |
| `ALLIANCE_GUILD_ID` | `6b13710bafacf100e916bab1` |
| `ALLIANCE_CIRCLE_ID` | `6ab5c6f15980e94408073832` |
| `ALLIANCE_NAME` | `问鼎丨九霄` |

## 触发

由 Cloudflare 定时任务（每 2 小时）或手机端「手动抓取」调用 GitHub `workflow_dispatch` 触发；也可以在 Actions 页面手动 Run workflow。