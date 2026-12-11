/**
 * 每周抓价脚本
 *
 * 主源：OpenRouter /api/v1/models（标准接口，字段统一）
 *   文本类：按 prices.json 里的 or_model 映射更新 input/output（美元/百万 token）
 *   国内文本模型按 USD_CNY 汇率换算成人民币
 *
 * 生成类（kind=gen）保留三源框架，按 gen_priority 顺序尝试：
 *   1. openrouter —— 当前 4 个生成类模型全部走此源：or_model + or_price_field
 *      读取 pricing.image_output / audio_output。OpenRouter 对这些字段按 token 计费，
 *      因此 ×1e6 换成「美元/百万 token 输出价」；模型 currency=CNY 时才乘 USD_CNY。
 *      这是字段的真实口径，不换算成「每张图/每条语音」的单价。
 *   2. official   —— 可选兜底：price_url + price_regex（本期模型不配置）
 *   3. siliconflow —— 可选兜底：sf_url + sf_regex（本期模型不配置）
 *
 * 每次成功抓价后向该模型的 history 追加当天真实快照 {date, price, output?}；
 * 同一天重跑覆盖该条（幂等），不同天追加，历史点只增不删。前端优先用真实快照作图。
 *
 * 原则：任何单一源失败（超时/HTTP 错误/正则未命中/字段缺失）都只记录日志，
 *       不让脚本退出码非 0，也不中断其他模型；抓不到就不写入新快照、不展示旧值或演示价，
 *       明确提示并跳过该模型，绝不生造价格。
 * 仓库不存任何密钥：仅读环境变量 USD_CNY；硅基流动需 token 的 /v1/models 不接入。
 *
 * 用法：node scripts/fetch_prices.js
 */
const fs = require('fs');
const path = require('path');

// 兼容两种布局：本地开发(frontend/prices.json) 与 仓库根目录(prices.json)
const ROOT = path.join(__dirname, '..');
const PRICES = fs.existsSync(path.join(ROOT, 'prices.json'))
  ? path.join(ROOT, 'prices.json')
  : path.join(ROOT, 'frontend', 'prices.json');
const USD_CNY = Number(process.env.USD_CNY || 7.2);
const OPENROUTER_API = 'https://openrouter.ai/api/v1/models';
const FETCH_TIMEOUT_MS = 10000;
const DEFAULT_GEN_PRIORITY = ['openrouter', 'official', 'siliconflow'];
// 生成类每百万 token 输出价的宽松默认上限：未配置 price_max 时也拒绝明显异常的高价
const DEFAULT_GEN_MAX_PRICE = 1e7;
const SOURCE_LABEL = {
  openrouter: 'OpenRouter',
  official: '官网',
  siliconflow: '硅基流动',
};

/** 统一的用户代理，避免部分官网直接拒绝无 UA 的请求 */
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; model-price-monitor/1.0; +price-fetch)',
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
};

/**
 * 带超时控制的 fetch：AbortController 保证单源卡死不会拖垮整轮抓价。
 * @param {string} url 目标地址
 * @param {Object} options fetch 选项
 * @param {number} timeoutMs 超时毫秒数，默认 FETCH_TIMEOUT_MS
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 校验 YYYY-MM-DD 不仅是格式正确，还是真实存在的日历日期（含闰年）。
 * @param {string} date 待校验日期
 * @returns {boolean} 合法日历日期返回 true
 */
function isValidSnapshotDate(date) {
  const s = String(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * 把一次真实抓取值写入模型 history：同日期覆盖（幂等），不同日期追加，旧点不删。
 * 文本类 price 字段表示输入价，output 字段单独记录输出价；生成类只记 price。
 * @param {Object} model prices.json 中的单个模型对象（就地修改）
 * @param {string} date 快照日期 YYYY-MM-DD
 * @param {{price?: number, output?: number}} values 本次真实抓到的数值
 * @returns {boolean} 是否成功写入一条真实快照
 */
function appendHistorySnapshot(model, date, values) {
  if (!model || !isValidSnapshotDate(date) || !values) return false;
  const entry = { date: String(date) };
  for (const key of ['price', 'output']) {
    const v = Number(values[key]);
    if (isFinite(v) && v > 0) entry[key] = v;
  }
  if (Object.keys(entry).length < 2) return false;
  if (!Array.isArray(model.history)) model.history = [];
  const idx = model.history.findIndex((h) => h && h.date === entry.date);
  if (idx >= 0) model.history[idx] = { ...model.history[idx], ...entry };
  else model.history.push(entry);
  model.history.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return true;
}

/**
 * 从 OpenRouter pricing 对象按字段解析生成类「每百万 token 输出价」。
 * OpenRouter 的 image_output / audio_output 等字段按 token 计费（美元/token），
 * ×1e6 得到美元/百万 token；仅当 currency='CNY' 时按 USD_CNY 换算人民币。
 * 不把每 token 价格伪装成「每张图/每条语音」的单价——那属于生造口径。
 * @param {Object} pricing OpenRouter pricing 对象
 * @param {string} field 定价字段名（image_output / audio_output / request 等）
 * @param {number} usdCny 美元兑人民币汇率
 * @param {number} minPrice 合法价格下界，缺省为 0（仅接受正数）
 * @param {number} maxPrice 合法价格上界，缺省用宽松默认上限 DEFAULT_GEN_MAX_PRICE
 * @param {string} currency 目标币种，'CNY' 时乘汇率，其余视为 USD（默认 USD）
 * @returns {number|null} 每百万 token 输出价，无法解析或超出区间返回 null
 */
function parseOpenRouterGenPrice(pricing, field, usdCny, minPrice, maxPrice, currency = 'USD') {
  if (!pricing || !field || typeof pricing[field] === 'undefined') return null;
  const usdPerToken = Number(pricing[field]);
  if (!isFinite(usdPerToken) || usdPerToken <= 0) return null;
  const rate = isFinite(usdCny) && usdCny > 0 ? usdCny : 7.2;
  const mult = currency === 'CNY' ? rate : 1;
  const value = +(usdPerToken * 1e6 * mult).toFixed(2);
  if (value <= 0) return null;
  const lower = isFinite(minPrice) ? minPrice : 0;
  const upper = isFinite(maxPrice) ? maxPrice : DEFAULT_GEN_MAX_PRICE;
  if (value < lower || value > upper) return null;
  return value;
}

/**
 * 从 HTML 中用正则提取价格（取第 1 个捕获组的数字），按币种/倍率换算成人民币元。
 * @param {string} html 页面文本
 * @param {string} regexSource 正则表达式源码，必须有且只有一个价格捕获组
 * @param {string} currency 页面价格币种，USD 时按汇率换算，其余视为 CNY
 * @param {number} scale 单位倍率（如页面按 1k 字符计价而目标按 1 条计价时使用）
 * @param {number} usdCny 美元兑人民币汇率
 * @param {number} minPrice 合法价格下界，防止误抓无关数字
 * @param {number} maxPrice 合法价格上界，防止误抓无关数字
 * @returns {number|null} 人民币单价，无法解析返回 null
 */
function parsePagePrice(html, regexSource, currency, scale, usdCny, minPrice, maxPrice) {
  if (!regexSource || !html) return null;
  let match = null;
  try {
    match = new RegExp(regexSource, 'i').exec(html);
  } catch (e) {
    return null;
  }
  if (!match || !match[1]) return null;
  const raw = Number(match[1]);
  if (!isFinite(raw) || raw <= 0) return null;
  const rate = currency === 'USD' ? (isFinite(usdCny) && usdCny > 0 ? usdCny : 7.2) : 1;
  const factor = isFinite(scale) && scale > 0 ? scale : 1;
  const value = +(raw * rate * factor).toFixed(4);
  if (value <= 0) return null;
  if (isFinite(minPrice) && value < minPrice) return null;
  if (isFinite(maxPrice) && value > maxPrice) return null;
  return value;
}

/**
 * 更新所有生成类模型的价格。单源异常全部就地捕获并记录，函数不抛错。
 * @param {Array<Object>} models prices.json 的 models 数组（就地修改）
 * @param {Map<string, Object>} byId OpenRouter 模型 id -> 模型对象
 * @param {number} usdCny 美元兑人民币汇率
 * @param {string} date 本次快照日期 YYYY-MM-DD
 * @returns {{updated: number, failures: Array<{model:string, source:string, reason:string}>, kept: Array<string>, succeeded: Array<string>}}
 */
async function updateGenerationPrices(models, byId, usdCny, date) {
  const failures = [];
  const kept = [];
  const succeeded = [];
  let updated = 0;

  for (const m of models) {
    if (m.kind !== 'gen') continue;
    const priority = Array.isArray(m.gen_priority) && m.gen_priority.length
      ? m.gen_priority
      : DEFAULT_GEN_PRIORITY;
    let successSource = '';

    for (const source of priority) {
      const label = SOURCE_LABEL[source] || source;
      if (successSource) break;
      try {
        let price = null;

        if (source === 'openrouter') {
          if (!m.or_model) {
            failures.push({ model: m.id, source: label, reason: '未配置 or_model（OpenRouter 当前未上架该生成类模型）' });
            continue;
          }
          const hit = byId.get(m.or_model);
          if (!hit || !hit.pricing) {
            failures.push({ model: m.id, source: label, reason: 'OpenRouter 无此模型或无 pricing 字段' });
            continue;
          }
          const field = m.or_price_field || 'request';
          price = parseOpenRouterGenPrice(
            hit.pricing, field, usdCny, m.price_min, m.price_max, m.currency || 'USD'
          );
          if (price === null) {
            failures.push({ model: m.id, source: label, reason: 'pricing.' + field + ' 字段缺失、数值非法或超出区间' });
            continue;
          }
        } else if (source === 'official' || source === 'siliconflow') {
          const isOfficial = source === 'official';
          const url = isOfficial ? m.price_url : m.sf_url;
          if (!url) {
            failures.push({ model: m.id, source: label, reason: '未配置公开价格页 URL' });
            continue;
          }
          let res = null;
          try {
            res = await fetchWithTimeout(url, { headers: BROWSER_HEADERS });
          } catch (e) {
            const why = e && e.name === 'AbortError' ? '请求超时（' + FETCH_TIMEOUT_MS + 'ms）' : '网络异常（' + e.message + '）';
            failures.push({ model: m.id, source: label, reason: why });
            continue;
          }
          if (!res.ok) {
            failures.push({ model: m.id, source: label, reason: 'HTTP ' + res.status });
            continue;
          }
          const html = await res.text();
          price = parsePagePrice(
            html,
            isOfficial ? m.price_regex : m.sf_regex,
            isOfficial ? (m.price_currency || 'USD') : (m.sf_currency || 'CNY'),
            isOfficial ? m.price_scale : m.sf_scale,
            usdCny,
            m.price_min,
            m.price_max
          );
          if (price === null) {
            failures.push({ model: m.id, source: label, reason: '页面正则未命中价格或数值超出合理区间' });
            continue;
          }
        } else {
          failures.push({ model: m.id, source: label, reason: '未知数据源配置' });
          continue;
        }

        m.price = price;
        m.src = label;
        m.gen_source = label;
        appendHistorySnapshot(m, date, { price });
        successSource = label;
        succeeded.push(m.id);
        updated++;
        const detail = source === 'openrouter'
          ? ' OpenRouter.pricing.' + (m.or_price_field || 'request') + ' ×1e6'
          : ' ' + label;
        console.log('  ✓ ' + m.id + ' ←' + detail + ' = ' + price + ' ' + (m.unit || '每百万 token'));
      } catch (e) {
        failures.push({ model: m.id, source: label, reason: '解析异常（' + e.message + '）' });
      }
    }

    if (!successSource) kept.push(m.id + '（本轮无真实值，跳过且不写入历史）');
  }

  return { updated, failures, kept, succeeded };
}

/**
 * 主流程：先抓 OpenRouter（失败亦容错），再更新文本类（原逻辑），最后更新生成类。
 */
async function main() {
  const data = JSON.parse(fs.readFileSync(PRICES, 'utf8'));
  // 快照日期与 data.updated 同用 UTC，保证同一天重跑幂等覆盖同一条历史点。
  const snapshotDate = new Date().toISOString().slice(0, 10);

  // OpenRouter 主源抓取也做容错：失败只记日志，不让脚本退出码非 0。
  const byId = new Map();
  try {
    const res = await fetchWithTimeout(OPENROUTER_API, {
      headers: { 'User-Agent': 'model-price-monitor/1.0' },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    for (const m of json.data || []) byId.set(m.id, m);
    console.log('OpenRouter 主源可用，共 ' + byId.size + ' 个模型。');
  } catch (e) {
    console.log('[警告] OpenRouter 主源不可用（' + e.message + '），本轮不写入新快照、不展示旧值，脚本继续。');
  }

  // ===== 文本类：保持原有更新逻辑不变 =====
  let updated = 0;
  const misses = [];
  for (const m of data.models) {
    if (m.kind === 'gen' || !m.or_model) continue;
    const hit = byId.get(m.or_model);
    if (!hit || !hit.pricing) { misses.push(m.or_model); continue; }
    const p = hit.pricing;
    const inUSD = Number(p.prompt) * 1e6;
    const outUSD = Number(p.completion) * 1e6;
    if (!isFinite(inUSD) || !isFinite(outUSD)) { misses.push(m.or_model); continue; }
    const mult = m.currency === 'CNY' ? USD_CNY : 1;
    m.input = +(inUSD * mult).toFixed(2);
    m.output = +(outUSD * mult).toFixed(2);
    m.src = 'OpenRouter';
    appendHistorySnapshot(m, snapshotDate, { price: m.input, output: m.output });
    updated++;
  }

  // ===== 生成类：三源兜底，单源失败不影响整体 =====
  let genResult = { updated: 0, failures: [], kept: [], succeeded: [] };
  try {
    genResult = await updateGenerationPrices(data.models, byId, USD_CNY, snapshotDate);
    updated += genResult.updated;
  } catch (e) {
    console.log('[警告] 生成类更新整体异常（' + e.message + '），本轮不写入新快照，脚本继续。');
  }

  data.updated = new Date().toISOString().slice(0, 16).replace('T', ' ');
  fs.writeFileSync(PRICES, JSON.stringify(data, null, 2) + '\n');

  console.log(`已更新 ${updated} 个模型价格（文本 ${updated - genResult.updated} + 生成 ${genResult.updated}），新增/覆盖 ${snapshotDate} 真实快照，时间 ${data.updated}`);
  if (misses.length) console.log('文本类未匹配到（本轮无真实值，跳过且不写入历史）: ' + misses.join(', '));
  if (genResult.failures.length) {
    console.log('生成类各源失败明细（不影响其他模型）:');
    for (const f of genResult.failures) {
      console.log('  - [' + f.model + '] ' + f.source + ': ' + f.reason);
    }
  }
  if (genResult.kept.length) {
    console.log('生成类本轮无真实快照（不展示旧值/演示价）: ' + genResult.kept.join(', '));
  } else {
    console.log('生成类全部成功更新并写入真实快照。');
  }
}

module.exports = {
  fetchWithTimeout,
  isValidSnapshotDate,
  appendHistorySnapshot,
  parseOpenRouterGenPrice,
  parsePagePrice,
  updateGenerationPrices,
  main,
};

if (require.main === module) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
