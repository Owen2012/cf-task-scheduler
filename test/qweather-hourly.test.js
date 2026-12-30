import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { executeScript } from '../src/runner.js';

const SCRIPT_PATH = fileURLToPath(new URL('../examples/5-qweather-hourly/qweather_hourly.js', import.meta.url));

function hourData(index, text, type, probability, temp = 20) {
  return {
    forecastTime: `2026-12-30T${String(10 + index).padStart(2, '0')}:00+08:00`,
    condition: { text, code: '100' },
    temperature: { value: temp, unit: '°C' },
    precipitation: { probability, type }
  };
}

function weatherResponse(hours) {
  return new Response(JSON.stringify({ metadata: { tag: 't' }, hours }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

async function runWith(hours, envOverride = {}) {
  const script = readFileSync(SCRIPT_PATH, 'utf8');
  const envVars = {
    QWEATHER_HOST: 'abc123.re.qweatherapi.com',
    QWEATHER_API_KEY: 'test-api-key',
    FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
    ...envOverride
  };
  const requests = [];
  const posts = [];
  const mockFetch = async (url, init = {}) => {
    requests.push({ url: String(url), headers: init.headers || {} });
    if (String(url).includes('qweatherapi.com')) return weatherResponse(hours);
    if (String(url).includes('open.feishu.cn')) {
      posts.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ code: 0, msg: 'success' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const result = await executeScript(script, envVars, {}, { mode: 'js', fetch: mockFetch });
  return { result, requests, posts };
}

test('qweather-hourly: filters rain/snow with probability > 0.4 and sends one card', async () => {
  const hours = [
    hourData(0, '晴', 'none', 0, 25),
    hourData(1, '小雨', 'rain', 0.5, 23),
    hourData(2, '中雨', 'rain', 0.7, 22),
    hourData(3, '多云', 'none', 0.3, 21),
    hourData(4, '小雪', 'snow', 0.45, 15),
    hourData(5, '霾', 'none', 0.9, 20)
  ];
  const { result, requests, posts } = await runWith(hours);

  assert.equal(result.success, true, result.output);

  // 请求路径、参数与 API KEY 请求头
  const weatherReq = requests[0];
  assert.equal(
    weatherReq.url,
    'https://abc123.re.qweatherapi.com/weather/v1/hourly/31.39/121.41?hours=6&localTime=true&lang=zh'
  );
  assert.equal(weatherReq.headers['X-QW-Api-Key'], 'test-api-key');
  assert.equal(weatherReq.headers.Authorization, undefined);

  // 只发一张卡片
  assert.equal(posts.length, 1);
  assert.equal(posts[0].msg_type, 'interactive');
  const card = posts[0].card;
  assert.match(card.header.title.content, /未来 6 小时雨雪提醒/);
  assert.equal(card.header.template, 'blue');
  const text = card.elements.map(el => (el.text && el.text.content) || '').join('\n');
  // 命中 11:00 小雨 50%、12:00 中雨 70%、14:00 小雪 45%
  assert.match(text, /雨雪时段：12-30 11:00 ~ 12-30 13:00、12-30 14:00 ~ 12-30 15:00/);
  assert.match(text, /11:00\*\*\s+小雨 · 降水概率 \*\*50%\*\*/);
  assert.match(text, /12:00\*\*\s+中雨 · 降水概率 \*\*70%\*\*/);
  assert.match(text, /14:00\*\*\s+小雪 · 降水概率 \*\*45%\*\*/);
  // 未命中的多云、霾不应出现
  assert.doesNotMatch(text, /多云/);
  assert.doesNotMatch(text, /霾/);
});

test('qweather-hourly: no notification when probability too low or condition not rain/snow', async () => {
  const hours = [
    hourData(0, '小雨', 'rain', 0.4, 20), // 等于阈值不算
    hourData(1, '中雨', 'rain', 0.3, 20),
    hourData(2, '小雪', 'snow', 0.2, 10)
  ];
  const { result, posts } = await runWith(hours);
  assert.equal(result.success, true, result.output);
  assert.equal(posts.length, 0);
  assert.match(result.summary, /"notified":false/);
});

test('qweather-hourly: snow-only uses turquoise template', async () => {
  const hours = [
    hourData(0, '多云', 'none', 0.1, 8),
    hourData(1, '小雪', 'snow', 0.6, 2),
    hourData(2, '中雪', 'snow', 0.8, 0),
    hourData(3, '晴', 'none', 0, 5)
  ];
  const { result, posts } = await runWith(hours);
  assert.equal(result.success, true, result.output);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].card.header.template, 'turquoise');
  assert.match(posts[0].card.header.title.content, /^❄️/);
});
