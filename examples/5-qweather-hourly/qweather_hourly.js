// =============================================================================
// 和风天气逐小时预报 —— 未来 6 小时内出现雨/雪且降水概率 > 0.4 时推送飞书卡片
//
// 用法：在「新建任务 → 在线 JS 脚本」中粘贴本脚本即可（顶部常量按需修改）。
// 依赖的任务环境变量（敏感项建议存全局加密凭据，用 {{SECRET.XXX}} 引用）：
//   QWEATHER_HOST        API Host，例如 abc123.re.qweatherapi.com（不带 https://）
//   QWEATHER_API_KEY     和风天气 API KEY
//   FEISHU_WEBHOOK_URL   飞书自定义机器人 Webhook 地址
// =============================================================================

// ============================== 1. 常量定义 ==============================

// —— 查询位置 ——
const LOCATION_NAME = '上海';
const LATITUDE = '31.39';
const LONGITUDE = '121.41';

// —— 查询参数与预警条件 ——
const LANG = 'zh';
const FORECAST_HOURS = 6;              // 查询未来多少小时（接口支持 1-240）
const MIN_PRECIP_PROBABILITY = 0.4;    // 降水概率阈值：大于 0.4（40%）才提醒
const REQUEST_TIMEOUT_MS = 10000;

// —— 凭证与飞书 Webhook（从任务环境变量读取）——
const API_HOST = String(env.QWEATHER_HOST || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
const API_KEY = String(env.QWEATHER_API_KEY || '').trim();
// 兼容前端把飞书地址迁移成 WEBHOOK_URL + WEBHOOK_TYPE=feishu 的存法
const FEISHU_WEBHOOK_URL = String(
  env.FEISHU_WEBHOOK_URL ||
  env.FEISHU_WEBHOOK ||
  ((!env.WEBHOOK_TYPE || String(env.WEBHOOK_TYPE).toLowerCase() === 'feishu') ? env.WEBHOOK_URL : '') ||
  ''
).trim();

// ============================== 2. 工具函数 ==============================

function assertConfig() {
  const missing = [];
  if (!API_HOST) missing.push('QWEATHER_HOST');
  if (!API_KEY) missing.push('QWEATHER_API_KEY');
  if (!FEISHU_WEBHOOK_URL) missing.push('FEISHU_WEBHOOK_URL');
  if (missing.length > 0) {
    throw new Error('缺少必填任务环境变量: ' + missing.join(', '));
  }
}

// 取降水概率并统一成 0-1（新版接口是 0-1，兼容旧式 0-100 的 pop 字段）
function getProbability(hour) {
  const precip = hour && hour.precipitation;
  let p = Number(precip && precip.probability);
  if (!Number.isFinite(p)) p = Number(hour && hour.pop);
  if (!Number.isFinite(p) || p < 0) p = 0;
  if (p > 1) p = p / 100;
  return p;
}

// 是否下雨或下雪：天气现象文本含「雨/雪」，或降水类型为 rain / snow / mixed
function isRainOrSnow(hour) {
  const text = String((hour && hour.condition && hour.condition.text) || '').toLowerCase();
  const type = String((hour && hour.precipitation && hour.precipitation.type) || '').toLowerCase();
  if (text.indexOf('雨') !== -1 || text.indexOf('雪') !== -1) return true;
  if (text.indexOf('rain') !== -1 || text.indexOf('snow') !== -1) return true;
  return type === 'rain' || type === 'snow' || type === 'mixed';
}

// 2024-05-31T14:00+08:00 -> 05-31 14:00
function fmtTime(t) {
  const s = String(t || '');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return s || '—';
  return m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5];
}

// 当前小时的结束时间（+1 小时），用于展示区间终点：2024-05-31T23:00 -> 06-01 00:00
function nextHourLabel(t) {
  const s = String(t || '');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return s || '—';
  let year = Number(m[1]);
  let month = Number(m[2]);
  let day = Number(m[3]);
  let hour = Number(m[4]) + 1;
  if (hour >= 24) {
    hour -= 24;
    const d = new Date(Date.UTC(year, month - 1, day));
    d.setUTCDate(d.getUTCDate() + 1);
    year = d.getUTCFullYear();
    month = d.getUTCMonth() + 1;
    day = d.getUTCDate();
  }
  const pad = n => (n < 10 ? '0' + n : String(n));
  return pad(month) + '-' + pad(day) + ' ' + pad(hour) + ':' + m[5];
}

function buildCard(matched) {
  let hasSnow = false;
  let hasRain = false;
  for (const item of matched) {
    if (item.isSnow) hasSnow = true;
    else hasRain = true;
  }
  const template = (hasSnow && !hasRain) ? 'turquoise' : 'blue';
  const title = (hasSnow && !hasRain ? '❄️' : '☔') + ` 未来 ${FORECAST_HOURS} 小时雨雪提醒`;

  // 连续的小时合并成一段，如 14:00 ~ 18:00
  const ranges = [];
  let current = null;
  for (const item of matched) {
    if (current && item.index === current.lastIndex + 1) {
      current.end = item.forecastTime;
      current.lastIndex = item.index;
    } else {
      current = { start: item.forecastTime, end: item.forecastTime, lastIndex: item.index };
      ranges.push(current);
    }
  }
  const rangeText = ranges
    .map(r => fmtTime(r.start) + ' ~ ' + nextHourLabel(r.end))
    .join('、');

  const lines = [];
  for (const item of matched) {
    let line = `• **${fmtTime(item.forecastTime)}**  ${item.label} · 降水概率 **${Math.round(item.probability * 100)}%**`;
    if (item.temperature !== null) line += ` · 气温 ${item.temperature}°C`;
    lines.push(line);
  }

  const elements = [];
  elements.push({
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: `**${LOCATION_NAME}** 未来 ${FORECAST_HOURS} 小时内有 ${matched.length} 个时段可能出现雨雪天气\n**雨雪时段：${rangeText}**`
    }
  });
  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'div',
    text: { tag: 'lark_md', content: lines.join('\n') }
  });
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: '数据来源：和风天气 · CF Task Scheduler 自动推送' }]
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: title }
    },
    elements
  };
}

async function sendFeishuCard(matched) {
  const card = buildCard(matched);
  const resp = await http.post(FEISHU_WEBHOOK_URL, {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: { msg_type: 'interactive', card },
    timeout: REQUEST_TIMEOUT_MS
  });
  if (!resp.ok) {
    throw new Error(`飞书 Webhook 请求失败 HTTP ${resp.status}: ${String(resp.text || '').slice(0, 300)}`);
  }
  const body = resp.data;
  const ok = body && (body.code === 0 || body.StatusCode === 0);
  if (!ok) {
    throw new Error('飞书 Webhook 返回错误: ' + String(resp.text || '').slice(0, 300));
  }
}

// ============================== 3. 主流程 ==============================

assertConfig();

const apiUrl = `https://${API_HOST}/weather/v1/hourly/${LATITUDE}/${LONGITUDE}?hours=${FORECAST_HOURS}&localTime=true&lang=${encodeURIComponent(LANG)}`;
log(`[1/3] 查询未来 ${FORECAST_HOURS} 小时逐小时天气: ${apiUrl}`);
const resp = await http.get(apiUrl, {
  headers: { 'X-QW-Api-Key': API_KEY, Accept: 'application/json' },
  timeout: REQUEST_TIMEOUT_MS
});
if (!resp.ok) {
  throw new Error(`天气接口请求失败 HTTP ${resp.status}: ${String(resp.text || '').slice(0, 300)}`);
}
const data = resp.data;
if (!data || typeof data !== 'object' || !Array.isArray(data.hours)) {
  throw new Error('天气接口返回格式异常: ' + String(resp.text || '').slice(0, 300));
}

const hours = data.hours.slice(0, FORECAST_HOURS);
log(`[1/3] 接口返回 ${hours.length} 个时段`);

const matched = [];
for (let i = 0; i < hours.length; i++) {
  const hour = hours[i];
  const probability = getProbability(hour);
  if (probability <= MIN_PRECIP_PROBABILITY) continue;
  if (!isRainOrSnow(hour)) continue;

  const text = String((hour.condition && hour.condition.text) || '');
  const type = String((hour.precipitation && hour.precipitation.type) || '').toLowerCase();
  const textLower = text.toLowerCase();
  let label = text || '雨雪';
  if (text.indexOf('雨') === -1 && text.indexOf('雪') === -1 && textLower.indexOf('rain') === -1 && textLower.indexOf('snow') === -1) {
    if (type === 'snow') label = '雪';
    else if (type === 'rain') label = '雨';
    else if (type === 'mixed') label = '雨夹雪';
  }
  const tempValue = hour.temperature && Number(hour.temperature.value);
  const temperature = Number.isFinite(tempValue) ? Math.round(tempValue) : null;

  matched.push({
    index: i,
    forecastTime: hour.forecastTime,
    label,
    probability,
    temperature,
    isSnow: text.indexOf('雪') !== -1 || textLower.indexOf('snow') !== -1 || type === 'snow'
  });
}

if (matched.length === 0) {
  log(`[2/3] 未来 ${FORECAST_HOURS} 小时无「雨/雪且降水概率 > ${MIN_PRECIP_PROBABILITY}」的时段，不发送通知`);
  return { notified: false, matchedHours: 0 };
}

log(`[2/3] 发现 ${matched.length} 个时段可能雨雪（降水概率 > ${MIN_PRECIP_PROBABILITY}），发送飞书卡片...`);
await sendFeishuCard(matched);

log('[3/3] 飞书卡片已发送');
return { notified: true, matchedHours: matched.length };
