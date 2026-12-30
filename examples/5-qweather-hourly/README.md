# 和风天气逐小时预报 · 雨雪提醒脚本

查询未来 6 小时的逐小时天气预报，当某一小时天气为**下雨或下雪**且**降水概率 > 0.4（40%）**时，把符合条件的时段汇总成一张飞书卡片推送。

接口文档：[小时天气预报](https://dev.qweather.com/docs/api/weather/weather-hourly-forecast/)（`GET /weather/v1/hourly/{latitude}/{longitude}?hours=6&localTime=true`）

## 需要配置的任务环境变量

敏感值建议先存到「系统设置 → 全局加密凭据库」，再在任务环境变量里用 `{{SECRET.KEY}}` 引用（日志会自动脱敏）。

| 环境变量 | 必填 | 说明 |
| :--- | :---: | :--- |
| `QWEATHER_HOST` | ✅ | 你的 API Host，例如 `abc123.re.qweatherapi.com`（不要带 `https://`） |
| `QWEATHER_API_KEY` | ✅ | 和风天气 API KEY |
| `FEISHU_WEBHOOK_URL` | ✅ | 飞书自定义机器人 Webhook 地址（不要用 `FEISHU_WEBHOOK` 这个名字，会被前端当成通知字段迁移走） |

脚本也兼容前端把地址存成 `WEBHOOK_URL` + `WEBHOOK_TYPE=feishu` 的情况。

## 可调常量（脚本最开头）

| 常量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `LOCATION_NAME` | `'上海'` | 卡片上显示的地点名称 |
| `LATITUDE` / `LONGITUDE` | `'31.39'` / `'121.41'` | 查询经纬度，最多两位小数 |
| `LANG` | `'zh'` | 返回语言 |
| `FORECAST_HOURS` | `6` | 查询未来几小时（1–240） |
| `MIN_PRECIP_PROBABILITY` | `0.4` | 降水概率阈值（0–1），**大于**该值才提醒 |
| `REQUEST_TIMEOUT_MS` | `10000` | 请求超时毫秒数 |

## 判定逻辑

1. 请求 `/weather/v1/hourly/{lat}/{lon}?hours=6&localTime=true&lang=zh`，请求头带 `X-QW-Api-Key`。
2. 遍历返回的 `hours` 数组，保留同时满足以下两条的时段：
   - 天气现象是雨或雪：`condition.text` 含「雨/雪」（或 rain/snow），或 `precipitation.type` 为 `rain` / `snow` / `mixed`；
   - `precipitation.probability` > 0.4（接口取值为 0–1，脚本也兼容 0–100 的旧格式）。
3. 没有符合条件的时段 → 只记日志，不发送通知。
4. 有符合条件的时段 → 发一张飞书卡片：
   - 标题「未来 6 小时雨雪提醒」，纯雪用青色模板，其余用蓝色模板；
   - 先给出合并后的「雨雪时段」（如 `12-31 14:00 ~ 12-31 18:00`），再逐小时列出天气、降水概率、气温。

> 当前不做去重：只要每次执行时命中条件就会推送。如果定时频率高、不想重复提醒，可以在脚本里用 `state` 记录已通知的时段并跳过。

## 验证

`test/qweather-hourly.test.js` 用 mock `fetch` 覆盖：请求路径/查询参数/`X-QW-Api-Key` 请求头、筛选条件（雨雪 + 概率 > 0.4）、卡片内容与连续时段合并、纯雪模板色、无命中时不发通知。
