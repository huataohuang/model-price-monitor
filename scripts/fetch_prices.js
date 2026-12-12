/**
 * 每周抓价脚本（动态在架模型版）
 *
 * 数据源：OpenRouter GET /api/v1/models（公开接口，无需密钥）。
 * 与旧版最大的区别：**模型清单不再写死**，每次抓价都从接口实时在架的
 * 全量模型里重新发现、筛选并重建 prices.json 的 models 数组。已下架的模型
 * 自动消失，新上架的主流模型自动出现。prices.json 只是上一次成功运行的结果，
 * 不再有任何写死的模型名参与“决定页面显示什么”。
 *
 * 筛选规则（详见 DEPLOY.md「动态模型清单机制」）：
 *   1. 文本类：排除 `vendor/model~...` 路由变体、`:free`/`:batch`/`:tee`/`:pro`
 *      等后缀变体、pricing.prompt/completion 非正数、以及 output_modalities
 *      不是纯 text 的生成类模型（图像/语音输出不混进文本曲线）。
 *   2. 分国内/国际：按 id 的厂商前缀判定（CN_VENDOR_PREFIXES）。
 *   3. 主流判据：以接口 created（Unix 秒）为准，只保留最近 MAX_AGE_DAYS 天
 *     上架的模型；`-(pro|preview|exp|beta)` 等后缀给小幅度降权。这是客观判据，
 *      不依赖任何手写“新一代型号名单”。
 *   4. 多样性：相同厂商、相同型号家族逐一加惩罚，避免单一厂商刷屏；
 *      每厂商最多 PER_VENDOR_CAP 个，分组各取目标数量（国内/国际各 7 个）。
 *   5. 生成类：从同一接口筛 pricing.image_output / audio_output 为正数的
 *      在架条目，按同样的新鲜度+多样性规则精选 4 个，沿用原有三源抓价逻辑
 *      （本轮全部走 openrouter 源，字段 ×1e6 得「美元/百万 token 输出价」）。
 *   6. history 继承：按 or_model（OpenRouter 原 id）匹配旧清单，仍入选的模型
 *      完整继承其 history；新入选的模型从当天真实快照点开始。history 只存真实值。
 *
 * 失败隔离（极重要）：
 *   接口不可用、返回空清单、或有效模型数为 0 时，**不写任何文件**，保留上次
 *   成功的 prices.json，并在日志用 [错误] 明确报错。单条模型解析失败只跳过
 *   该模型；只有在完全没有有效模型时才整体放弃写入。写盘采用同目录临时文件
 *   + rename 的原子方式，避免半截 JSON 覆盖好数据。
 *   退出码约定：成功 0；失败隔离场景也保持 0（与既有容错策略一致，避免
 *   一次瞬时网络故障让定时工作流红掉），但日志必须明确报错，数据层绝不写空。
 *
 * 原则：不生造。所有模型名、价格、来源都来自 OpenRouter 实时接口。
 * 仓库不存任何密钥：只读环境变量 USD_CNY；OpenRouter 接口是公开的。
 *
 * 用法：node scripts/fetch_prices.js
 */
const fs = require('fs');
const path = require('path');

// 兼容两种布局：本地开发(frontend/prices.json) 与 仓库根目录(prices.json)
const ROOT = path.join(__dirname, '..');
const ROOT_PRICES = path.join(ROOT, 'prices.json');
const FRONTEND_PRICES = path.join(ROOT, 'frontend', 'prices.json');
const PRICES = fs.existsSync(ROOT_PRICES) ? ROOT_PRICES : FRONTEND_PRICES;
const OPENROUTER_API = 'https://openrouter.ai/api/v1/models';
const FX_API = 'https://api.frankfurter.app/latest?from=USD&to=CNY';
const FX_FILE = path.join(ROOT, 'fx-rate.json');
const FETCH_TIMEOUT_MS = 15000;

/**
 * 实时汇率：优先用环境变量 USD_CNY（若显式设置），否则调 Frankfurter 公开接口拿当日 USD→CNY。
 * 接口失败时读取上次成功抓取并缓存的 fx-rate.json；再失败则放弃换算（返回 null），
 * 绝不写死一个数字冒充实时汇率。null 会让国内 CNY 模型无法换算，届时脚本跳过国内模型并在日志说明。
 */
async function getUsdCnyRate() {
  if (process.env.USD_CNY && isFinite(Number(process.env.USD_CNY)) && Number(process.env.USD_CNY) > 0) {
    console.log('汇率：使用环境变量 USD_CNY = ' + process.env.USD_CNY);
    return Number(process.env.USD_CNY);
  }
  try {
    const c = new AbortController();
    const timer = setTimeout(() => c.abort(), FETCH_TIMEOUT_MS);
    let r;
    try { r = await fetch(FX_API, { signal: c.signal }); } finally { clearTimeout(timer); }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const rate = Number(j && j.rates && j.rates.CNY);
    if (!isFinite(rate) || rate <= 0) throw new Error('汇率字段无效');
    fs.writeFileSync(FX_FILE, JSON.stringify({ rate, date: j.date || new Date().toISOString().slice(0, 10), source: 'Frankfurter' }, null, 2) + '\n');
    console.log('汇率：实时 USD/CNY = ' + rate + '（' + (j.date || '当日') + '，Frankfurter）');
    return rate;
  } catch (e) {
    console.warn('[警告] 实时汇率接口不可用（' + e.message + '），尝试读取上次缓存的 fx-rate.json。');
    try {
      const cached = JSON.parse(fs.readFileSync(FX_FILE, 'utf8'));
      if (isFinite(cached.rate) && cached.rate > 0) {
        console.log('汇率：使用缓存值 ' + cached.rate + '（' + (cached.date || '未知日期') + '，非实时）');
        return Number(cached.rate);
      }
    } catch (_) { /* 无缓存 */ }
    console.error('[错误] 无实时汇率且无缓存，国内模型本轮无法换算人民币。');
    return null;
  }
}

// ===== 动态清单筛选参数 =====
/** 只保留最近 N 天上架的模型；明显旧型号（gpt-4o 等）自然出局。 */
const MAX_AGE_DAYS = 500;
/** 国内 / 国际文本模型各取多少个（合计 14，落在 12-16 区间）。 */
const TEXT_TARGET_PER_REGION = 7;
/** 生成类模型取多少个。 */
const GEN_TARGET = 4;
/** 同一厂商最多入选几个（满了以后靠多样性惩罚轮换到别家）。 */
const PER_VENDOR_CAP = 2;
/** 同厂商已有 k 个入选时的等效“天数”惩罚，越大越倾向于换厂商。 */
const VENDOR_DIVERSITY_PENALTY_DAYS = 180;
/** 同型号家族已有 k 个入选时的等效“天数”惩罚，避免同代变体刷屏。 */
const FAMILY_DIVERSITY_PENALTY_DAYS = 200;
/** 非旗舰后缀的等效天数降权（轻微，仅影响同一天的多个变体）。 */
const VARIANT_PENALTY = { pro: 20, preview: 10, exp: 10, experimental: 10, beta: 10, mini: 12, nano: 12, lite: 12, light: 12, tiny: 12 };
/** 需排除的路由/档位变体后缀（冒号形式）。 */
const VARIANT_SUFFIXES = ['batch', 'free', 'tee', 'pro', 'nitro', 'thinking', 'extended'];

/** 国内厂商 id 前缀；其余一律按国际处理。 */
const CN_VENDOR_PREFIXES = new Set([
  'qwen', 'deepseek', 'moonshotai', 'z-ai', 'minimax', 'tencent',
  'baidu', '01-ai', 'inclusionai', 'xiaomi', 'stepfun',
  'bytedance', 'bytedance-seed',
]);
/**
 * 主流厂商前缀（需求明确列出的国内/国际大厂）。只要这些厂商里凑得够目标数量，
 * 就只从它们中选，避免某个刚上架的小众条目挤掉 OpenAI/Anthropic/DeepSeek 等
 * 真正的主流在架模型。这是“厂商”层面的偏好，不含任何写死的模型名。
 */
const MAIN_VENDOR_PREFIXES = new Set([
  'openai', 'anthropic', 'google', 'meta', 'meta-llama', 'mistralai', 'x-ai', 'amazon',
  'qwen', 'deepseek', 'moonshotai', 'z-ai', 'minimax', 'tencent', 'baidu', '01-ai',
]);

/** 厂商显示名与固定配色（未列出的厂商由厂商名哈希确定性分配配色）。 */
const VENDOR_META = {
  openai: { label: 'OpenAI', color: '#10a37f' },
  anthropic: { label: 'Anthropic', color: '#ff9f0a' },
  google: { label: 'Google', color: '#0a84ff' },
  meta: { label: 'Meta', color: '#ffd60a' },
  'meta-llama': { label: 'Meta', color: '#ffd60a' },
  mistralai: { label: 'Mistral', color:'#ff6b35' },
  'x-ai': { label: 'xAI', color: '#8e8e93' },
  amazon: { label: 'Amazon', color: '#ff9900' },
  nvidia: { label: 'NVIDIA', color: '#76b900' },
  cohere: { label: 'Cohere', color: '#c377ff' },
  qwen: { label: '阿里', color: '#ff375f' },
  deepseek: { label: '深度求索', color: '#5e5ce6' },
  moonshotai: { label: '月之暗面', color: '#30d158' },
  'z-ai': { label: '智谱', color: '#64d2ff' },
  minimax: { label: 'MiniMax', color: '#bf5af2' },
  tencent: { label: '腾讯', color: '#ff453a' },
  baidu: { label: '百度', color: '#4e8cff' },
  '01-ai': { label: '阶跃星辰', color: '#5ac8fa' },
  inclusionai: { label: 'InclusionAI', color: '#acadd6' },
  xiaomi: { label: '小米', color: '#ff6900' },
  stepfun: { label: '阶跃星辰', color: '#af52de' },
  'bytedance-seed': { label: '字节跳动', color: '#00c8d7' },
  bytedance: { label: '字节跳动', color: '#00c8d7' },
};
const FALLBACK_PALETTE = [
  '#10a37f', '#ff9f0a', '#0a84ff', '#ffd60a', '#5e5ce6', '#ff375f',
  '#30d158', '#64d2ff', '#bf5af2', '#ff453a', '#8e8e93', '#32ade6',
];
const DEFAULT_GEN_PRIORITY = ['openrouter', 'official', 'siliconflow'];
const DEFAULT_GEN_MAX_PRICE = 1e7;
const SOURCE_LABEL = {
  openrouter: 'OpenRouter',
  official: '官网',
  siliconflow: '硅基流动',
};
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; model-price-monitor/1.0; +price-fetch)',
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
};
const PRICES_NOTE = [
  '模型清单由抓价脚本每次从 OpenRouter /api/v1/models 实时在架清单自动发现并重建：下架自动移除、新上架主流模型自动出现，名称/价格/来源全部来自实时接口，无写死模型。',
  '筛选：排除路由变体(~)与 :free/:batch/:tee/:pro 等档位；纯文本输出；按 created 只留最近 ' + MAX_AGE_DAYS + ' 天；主流大厂优先且同厂商最多 ' + PER_VENDOR_CAP + ' 个，国内/国际各 ' + TEXT_TARGET_PER_REGION + ' 个；生成类从 image_output/audio_output 正数条目选 ' + GEN_TARGET + ' 个。',
  '文本价格 = OpenRouter pricing.prompt/completion ×1e6（美元/百万 token，currency=CNY 时按 USD_CNY 换算人民币）；生成类价格 = pricing.image_output/audio_output ×1e6 的「美元/百万 token 输出价」，不是每张图/每条语音的单价。',
  'history 只存脚本真实抓到的快照 {date, price, output?}（文本 price=输入价、output=输出价；生成类 price=输出价）；仍在架且再次入选的模型继承原 history，同日重跑覆盖、不同日追加。',
  'OpenRouter 无历史价 API，前端最近 90 天演示区间由真实当前价确定性生成并明确标注为演示段，不是真实报价。脚本只读环境变量 USD_CNY，不存任何密钥。',
].join(' ');

/** 带超时控制的 fetch：单源卡死不会拖垮整轮抓价。 */
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 校验 YYYY-MM-DD 是真实存在的日历日期（含闰年）。 */
function isValidSnapshotDate(date) {
  const s = String(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 把一次真实抓取值写入 history：同日覆盖（幂等）、跨日追加、旧点不删。 */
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

/** 从 pricing 对象按字段解析生成类「每百万 token 输出价」，不合法返回 null。 */
function parseOpenRouterGenPrice(pricing, field, usdCny, minPrice, maxPrice, currency = 'USD') {
  if (!pricing || !field || typeof pricing[field] === 'undefined') return null;
  const usdPerToken = Number(pricing[field]);
  if (!isFinite(usdPerToken) || usdPerToken <= 0) return null;
  // 无真实汇率时拒绝 CNY 换算，不回落到任何写死数字。
  if (currency === 'CNY' && !(isFinite(usdCny) && usdCny > 0)) return null;
  const rate = isFinite(usdCny) && usdCny > 0 ? usdCny : 1;
  const mult = currency === 'CNY' ? rate : 1;
  const value = +(usdPerToken * 1e6 * mult).toFixed(2);
  if (value <= 0) return null;
  const lower = isFinite(minPrice) ? minPrice : 0;
  const upper = isFinite(maxPrice) ? maxPrice : DEFAULT_GEN_MAX_PRICE;
  if (value < lower || value > upper) return null;
  return value;
}

/** 从 HTML 中用正则提取价格（第 1 个捕获组），按币种/倍率换算。 */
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
  // 美元价要转人民币时必须有真实汇率，否则拒绝，不写死 7.2。
  if (currency === 'USD' && !(isFinite(usdCny) && usdCny > 0)) return null;
  const rate = currency === 'USD' ? usdCny : 1;
  const factor = isFinite(scale) && scale > 0 ? scale : 1;
  const value = +(raw * rate * factor).toFixed(4);
  if (value <= 0) return null;
  if (isFinite(minPrice) && value < minPrice) return null;
  if (isFinite(maxPrice) && value > maxPrice) return null;
  return value;
}

/** 拉取 OpenRouter 全量在架模型；失败由调用方捕获并做失败隔离。 */
async function fetchOpenRouterModels() {
  const res = await fetchWithTimeout(OPENROUTER_API, {
    headers: { 'User-Agent': 'model-price-monitor/1.0', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  if (!json || !Array.isArray(json.data)) throw new Error('响应缺少 data 数组');
  return json.data;
}

/** 取 OpenRouter id 的厂商前缀。 */
function vendorOf(orId) {
  return String(orId || '').split('/')[0].toLowerCase();
}

/** 按厂商前缀判定地域：国内清单内的前缀为 cn，其余为 intl。 */
function regionOfVendor(vendor) {
  return CN_VENDOR_PREFIXES.has(String(vendor).toLowerCase()) ? 'cn' : 'intl';
}

/** 厂商展示信息；未知厂商按名称哈希确定性分配配色。 */
function vendorMeta(vendor) {
  const key = String(vendor || 'unknown').toLowerCase();
  if (VENDOR_META[key]) return VENDOR_META[key];
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  const label = key.split('-').map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join(' ');
  return { label, color: FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length] };
}

/** 稳定字符串哈希，用于派生演示曲线形状与 id 去重后缀。 */
function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < String(s).length; i++) {
    h ^= String(s).charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** 型号家族 key：去掉数字版本号与尺寸后缀，用于避免同代变体刷屏。 */
function familyKey(orId) {
  return String(orId || '')
    .toLowerCase()
    .replace(/-(pro|preview|experimental|exp|beta|mini|nano|lite|tiny|flash|air|vl|open|free)$/g, '')
    .replace(/\d+(?:\.\d+)*/g, '#')
    .replace(/-+/g, '-');
}

/** 变体后缀降权：只影响同一天的多个变体，不改变代际排序。 */
function variantPenalty(orId) {
  const tail = String(orId || '').toLowerCase().split('-').pop();
  return VARIANT_PENALTY[tail] || 0;
}

/** 是否带有需要排除的路由/档位后缀（:free/:batch/:tee/:pro 等）。 */
function hasVariantSuffix(orId) {
  const id = String(orId || '');
  if (id.indexOf('~') >= 0) return true;
  const colon = id.lastIndexOf(':');
  if (colon < 0) return false;
  return VARIANT_SUFFIXES.includes(id.slice(colon + 1).toLowerCase());
}

/** 文本类候选：纯文本输出 + 有效正价 + 非变体 + 足够新。 */
function isTextCandidate(m, nowSec) {
  if (!m || typeof m.id !== 'string' || m.id.indexOf('/') < 0) return false;
  if (hasVariantSuffix(m.id)) return false;
  const p = m.pricing || {};
  const prompt = Number(p.prompt);
  const completion = Number(p.completion);
  if (!isFinite(prompt) || prompt <= 0 || !isFinite(completion) || completion <= 0) return false;
  const om = m.architecture && m.architecture.output_modalities;
  if (!Array.isArray(om) || om.length === 0 || om.some((x) => x !== 'text')) return false;
  const created = Number(m.created);
  if (!isFinite(created) || created <= 0) return false;
  const ageDays = (nowSec - created) / 86400;
  return ageDays <= MAX_AGE_DAYS;
}

/** 生成类候选：pricing.image_output / audio_output 为正数的在架非变体模型。 */
function isGenCandidate(m, nowSec) {
  if (!m || typeof m.id !== 'string' || m.id.indexOf('/') < 0) return false;
  if (hasVariantSuffix(m.id)) return false;
  const p = m.pricing || {};
  const hasImage = isFinite(Number(p.image_output)) && Number(p.image_output) > 0;
  const hasAudio = isFinite(Number(p.audio_output)) && Number(p.audio_output) > 0;
  if (!hasImage && !hasAudio) return false;
  const created = Number(m.created);
  if (!isFinite(created) || created <= 0) return false;
  return (nowSec - created) / 86400 <= MAX_AGE_DAYS;
}

/**
 * 按「新鲜度 + 厂商多样性 + 家族多样性」精选模型。
 * 每次都从剩余候选里挑有效分最高的：基础分 = -上架天数 - 变体降权，
 * 同厂商/同家族已有入选者时再叠加惩罚，因此天然倾向换厂商、换代际。
 * @param {Array<Object>} candidates 已通过候选过滤的 OpenRouter 模型
 * @param {number} target 目标数量
 * @param {number} nowSec 当前 Unix 秒
 * @returns {Array<Object>} 入选的 OpenRouter 模型数组
 */
function selectDiverse(candidates, target, nowSec) {
  // 主流厂商优先：只要主流厂商里能凑够目标数量，就只看它们，避免小众新条目刷屏。
  const mainVendors = candidates.filter((m) => MAIN_VENDOR_PREFIXES.has(vendorOf(m.id)));
  const pool = mainVendors.length >= target ? mainVendors : candidates;
  const scored = pool.map((m) => ({
    m,
    base: -((nowSec - Number(m.created)) / 86400) - variantPenalty(m.id),
    vendor: vendorOf(m.id),
    family: familyKey(m.id),
    used: false,
  })).sort((a, b) => b.base - a.base);

  const picked = [];
  const vendorCount = {};
  const familyCount = {};
  while (picked.length < target) {
    let best = null;
    for (const item of scored) {
      if (item.used) continue;
      const vc = vendorCount[item.vendor] || 0;
      if (vc >= PER_VENDOR_CAP) continue;
      const fc = familyCount[item.family] || 0;
      const effective = item.base
        - vc * VENDOR_DIVERSITY_PENALTY_DAYS
        - fc * FAMILY_DIVERSITY_PENALTY_DAYS;
      if (!best || effective > best.effective) best = { item, effective };
    }
    if (!best) break;
    best.item.used = true;
    vendorCount[best.item.vendor] = (vendorCount[best.item.vendor] || 0) + 1;
    familyCount[best.item.family] = (familyCount[best.item.family] || 0) + 1;
    picked.push(best.item.m);
  }
  return picked;
}

/** 接口 name 形如「OpenAI: GPT-6.2 Astra」，去掉厂商前缀冗余部分。 */
function displayName(orModel) {
  const raw = String((orModel && orModel.name) || '');
  return raw.replace(/^[^:]+:\s*/, '').trim() || String((orModel && orModel.id) || '');
}

/** 由 OpenRouter id 生成安全且唯一的前端 id。 */
function safeId(orId, used) {
  const base = String(orId || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'model';
  let id = base;
  let n = 2;
  while (used.has(id)) id = base + '-' + n++;
  used.add(id);
  return id;
}

/** 生成类字段：按哪个定价字段抓价，取决于接口实际给出的正数字段。 */
function genPriceField(orModel) {
  const p = orModel.pricing || {};
  if (isFinite(Number(p.image_output)) && Number(p.image_output) > 0) return 'image_output';
  if (isFinite(Number(p.audio_output)) && Number(p.audio_output) > 0) return 'audio_output';
  return 'request';
}

/** 生成类 unit 文案：按 token 的真实口径标注，不伪装成每张/每条单价。 */
function genUnit(field) {
  return field === 'audio_output'
    ? '美元/百万 token（语音输出）'
    : '美元/百万 token（图像输出）';
}

// ===== 国内官网价源（优先于 OpenRouter，取不到自动回落） =====
// 只接入能公开、无需密钥、可稳定解析的国内厂商官网。
// 每个适配器：抓页面 → 解析出 {input, output}（美元/百万 token）→ 调用方按实时汇率换算人民币。
// 诚实原则：解析不出就返回 null 回落 OpenRouter，绝不臆测或用旧值冒充官网价。
const OFFICIAL_SOURCES = {
  // DeepSeek 官方定价页。页面含 deepseek-chat 与 deepseek-flash 两档，
  // 取 cache-miss 的每 1M input tokens 与每 1M output tokens（off-peak 价）。
  deepseek: {
    url: 'https://api-docs.deepseek.com/quick_start/pricing',
    label: 'DeepSeek 官网',
    orIds: ['deepseek/deepseek-chat', 'deepseek/deepseek-v4.1-flash-1017'],
    parse(html) {
      // 页面结构：1M INPUT TOKENS (CACHE MISS) OFF-PEAK $0.15 $0.66 ... 1M OUTPUT TOKENS OFF-PEAK $0.6 $1.98
      const miss = /1M INPUT TOKENS \(CACHE MISS\) OFF-PEAK \$([\d.]+)/i.exec(html);
      const out = /1M OUTPUT TOKENS OFF-PEAK \$([\d.]+)/i.exec(html);
      if (!miss || !out) return null;
      const input = Number(miss[1]), output = Number(out[1]);
      if (!isFinite(input) || input <= 0 || !isFinite(output) || output <= 0) return null;
      return { input, output }; // 美元/百万 token
    }
  }
};

/** 抓一个官网适配器，成功返回 {inputUSD, outputUSD, label}，失败返回 null。 */
async function fetchOfficialPrice(adapter) {
  try {
    const c = new AbortController();
    const timer = setTimeout(() => c.abort(), FETCH_TIMEOUT_MS);
    let r;
    try { r = await fetch(adapter.url, { signal: c.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }); }
    finally { clearTimeout(timer); }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const html = (await r.text()).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
    const p = adapter.parse(html);
    if (!p) throw new Error('官网价格解析失败');
    return { inputUSD: p.input, outputUSD: p.output, label: adapter.label };
  } catch (e) {
    console.warn('[官网回落] ' + adapter.label + ' 取价失败（' + e.message + '），该厂商模型改用 OpenRouter 价。');
    return null;
  }
}

/**
 * 构建一个文本类模型条目：价格取自接口、history 按 or_model 继承。
 * @returns {Object|null} 解析失败返回 null（调用方跳过，不写空清单）
 */
function buildTextModel(orModel, oldByOrModel, usedIds, usdCny, snapshotDate, officialPrices) {
  const p = orModel.pricing || {};
  let inUSD = Number(p.prompt) * 1e6;
  let outUSD = Number(p.completion) * 1e6;
  if (!isFinite(inUSD) || inUSD <= 0 || !isFinite(outUSD) || outUSD <= 0) return null;
  const vendor = vendorOf(orModel.id);
  const region = regionOfVendor(vendor);
  const currency = region === 'cn' ? 'CNY' : 'USD';
  // 国内模型必须拿到真实汇率才换算；无汇率时跳过该模型，绝不把美元价当人民币价显示（不造假）。
  if (currency === 'CNY' && !(isFinite(usdCny) && usdCny > 0)) return null;
  const mult = currency === 'CNY' ? usdCny : 1;
  const old = oldByOrModel.get(orModel.id);
  const meta = vendorMeta(vendor);
  // 国内模型优先用官网价：官网抓到就用官网美元价，src 标明来源；否则保留 OpenRouter 价。
  let src = 'OpenRouter', priceSource = 'OpenRouter';
  if (currency === 'CNY' && officialPrices) {
    for (const [key, op] of Object.entries(officialPrices)) {
      if (op && OFFICIAL_SOURCES[key] && OFFICIAL_SOURCES[key].orIds.includes(orModel.id)) {
        inUSD = op.inputUSD; outUSD = op.outputUSD;
        src = op.label; priceSource = op.label;
        break;
      }
    }
  }
  const model = {
    id: safeId(orModel.id, usedIds),
    name: displayName(orModel),
    vendor: meta.label,
    region,
    color: meta.color,
    input: +(inUSD * mult).toFixed(2),
    output: +(outUSD * mult).toFixed(2),
    decay: old && isFinite(Number(old.decay)) ? Number(old.decay) : +(1.2 + (hashString(orModel.id) % 12) * 0.1).toFixed(2),
    src,
    price_source: priceSource,
    or_model: orModel.id,
    currency,
    created: Number(orModel.created),
    history: old && Array.isArray(old.history) ? JSON.parse(JSON.stringify(old.history)) : [],
  };
  appendHistorySnapshot(model, snapshotDate, { price: model.input, output: model.output });
  return model;
}

/**
 * 构建一个生成类模型条目：价格取自接口 image_output / audio_output ×1e6。
 * 沿用原有「三源」字段结构（gen_priority / price_min / price_max）。
 * @returns {Object|null} 解析失败返回 null
 */
function buildGenModel(orModel, oldByOrModel, usedIds, usdCny, snapshotDate) {
  const field = genPriceField(orModel);
  const fieldValue = Number((orModel.pricing || {})[field]);
  const price = parseOpenRouterGenPrice(orModel.pricing, field, usdCny, 0.01, DEFAULT_GEN_MAX_PRICE, 'USD');
  if (price === null || !isFinite(fieldValue) || fieldValue <= 0) return null;
  const vendor = vendorOf(orModel.id);
  const meta = vendorMeta(vendor);
  const old = oldByOrModel.get(orModel.id);
  const model = {
    id: safeId(orModel.id, usedIds),
    name: displayName(orModel),
    vendor: meta.label + (field === 'audio_output' ? ' · 语音' : ' · 图像'),
    region: regionOfVendor(vendor),
    color: meta.color,
    price,
    decay: old && isFinite(Number(old.decay)) ? Number(old.decay) : +(1.2 + (hashString(orModel.id) % 8) * 0.1).toFixed(2),
    unit: genUnit(field),
    src: 'OpenRouter',
    kind: 'gen',
    gen_priority: ['openrouter'],
    or_model: orModel.id,
    or_price_field: field,
    currency: 'USD',
    price_min: 0.01,
    price_max: DEFAULT_GEN_MAX_PRICE,
    gen_source: 'OpenRouter',
    created: Number(orModel.created),
    history: old && Array.isArray(old.history) ? JSON.parse(JSON.stringify(old.history)) : [],
  };
  appendHistorySnapshot(model, snapshotDate, { price });
  return model;
}

/**
 * 由实时接口数据重建整个 prices.json 的数据对象（纯函数，便于测试）。
 * 不修改传入的 oldData / allModels。
 * @returns {{data: Object, report: Object}} 新数据与本次入选/继承报告
 */
async function buildDynamicData(oldData, allModels, snapshotDate, usdCny, nowSec) {
  // 国内模型优先取官网价：预抓所有已接入的国内官网适配器（并行、失败只回落）。
  const officialPrices = {};
  await Promise.all(Object.entries(OFFICIAL_SOURCES).map(async ([key, adapter]) => {
    const op = await fetchOfficialPrice(adapter);
    if (op) { officialPrices[key] = op; console.log('[官网优先] ' + adapter.label + ' 取价成功：输入 $' + op.inputUSD + ' / 输出 $' + op.outputUSD + '（每百万 token）'); }
  }));
  const oldModels = Array.isArray(oldData.models) ? oldData.models : [];
  const oldByOrModel = new Map();
  for (const m of oldModels) {
    if (m && m.or_model) oldByOrModel.set(m.or_model, m);
  }
  const usedIds = new Set();

  const textCandidates = allModels.filter((m) => isTextCandidate(m, nowSec));
  const genCandidates = allModels.filter((m) => isGenCandidate(m, nowSec));
  const textPicked = [];
  for (const region of ['cn', 'intl']) {
    const inRegion = textCandidates.filter((m) => regionOfVendor(vendorOf(m.id)) === region);
    textPicked.push(...selectDiverse(inRegion, TEXT_TARGET_PER_REGION, nowSec));
  }
  const genPicked = selectDiverse(genCandidates, GEN_TARGET, nowSec);

  const models = [];
  const skipped = [];
  const inherited = [];
  for (const orModel of textPicked) {
    const built = buildTextModel(orModel, oldByOrModel, usedIds, usdCny, snapshotDate, officialPrices);
    if (!built) { skipped.push(orModel.id + '（文本定价字段非法）'); continue; }
    if (oldByOrModel.has(orModel.id)) inherited.push(built.id);
    models.push(built);
  }
  for (const orModel of genPicked) {
    const built = buildGenModel(orModel, oldByOrModel, usedIds, usdCny, snapshotDate);
    if (!built) { skipped.push(orModel.id + '（生成类定价字段非法）'); continue; }
    if (oldByOrModel.has(orModel.id)) inherited.push(built.id);
    models.push(built);
  }

  // 沿用原有生成类抓价逻辑：三源兜底，单源失败只记日志、不影响其他模型。
  let genResult = { updated: 0, failures: [], kept: [], succeeded: [] };
  if (models.some((m) => m.kind === 'gen')) {
    genResult = await updateGenerationPrices(models, new Map(allModels.map((m) => [m.id, m])), usdCny, snapshotDate);
  }

  const removed = oldModels
    .filter((m) => m && m.or_model && !models.some((n) => n.or_model === m.or_model))
    .map((m) => m.id || m.or_model);

  const data = {
    updated: new Date().toISOString().slice(0, 16).replace('T', ' '),
    launchDate: findLaunchDate(oldData, snapshotDate),
    note: PRICES_NOTE,
    modelSource: 'OpenRouter /api/v1/models（每次抓价动态发现，按需筛选在架主流模型）',
    selection: {
      maxAgeDays: MAX_AGE_DAYS,
      textPerRegion: TEXT_TARGET_PER_REGION,
      genTarget: GEN_TARGET,
      perVendorCap: PER_VENDOR_CAP,
      vendorPenaltyDays: VENDOR_DIVERSITY_PENALTY_DAYS,
      familyPenaltyDays: FAMILY_DIVERSITY_PENALTY_DAYS,
      excludedVariantSuffixes: VARIANT_SUFFIXES,
    },
    models,
    news: Array.isArray(oldData.news) ? oldData.news : [],
  };

  return {
    data,
    report: {
      total: allModels.length,
      textCandidates: textCandidates.length,
      genCandidates: genCandidates.length,
      selected: models.map((m) => ({
        id: m.id, name: m.name, region: m.region, vendor: m.vendor,
        or_model: m.or_model, kind: m.kind || 'text',
        input: m.input, output: m.output, price: m.price, currency: m.currency,
        realPoints: Array.isArray(m.history) ? m.history.length : 0,
      })),
      inherited,
      removed,
      skipped,
      genResult,
    },
  };
}

/** 生成类三源兜底抓价（保持原有逻辑），单源异常全部就地捕获。 */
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
            failures.push({ model: m.id, source: label, reason: '未配置 or_model' });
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
            failures.push({ model: m.id, source: label, reason: 'pricing.' + field + ' 缺失或非法' });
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
            const why = e && e.name === 'AbortError' ? '请求超时' : '网络异常（' + e.message + '）';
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
            failures.push({ model: m.id, source: label, reason: '页面正则未命中或价格超出区间' });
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
      } catch (e) {
        failures.push({ model: m.id, source: label, reason: '解析异常（' + e.message + '）' });
      }
    }
    if (!successSource) kept.push(m.id + '（本轮无真实值，跳过且不写入历史）');
  }
  return { updated, failures, kept, succeeded };
}

/** 原子写盘：同目录临时文件 + rename，避免半截 JSON 覆盖好数据。 */
function writeAtomic(file, text) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

/** 本次需要同步写入的目标文件（根目录权威 + 存在的本地副本）。 */
function writeTargets() {
  const targets = [PRICES];
  if (PRICES === ROOT_PRICES && fs.existsSync(FRONTEND_PRICES)) targets.push(FRONTEND_PRICES);
  return targets;
}

/** 打印本次入选清单，便于验收核对“全是当前在架主流”。 */
function printReport(report, data) {
  console.log('本次入选模型（全部来自 OpenRouter 实时在架接口）：');
  console.log('  ID | 名称 | 地域 | 厂商 | 输入价 | 输出价 | 币种 | 真实点数');
  for (const s of report.selected) {
    const input = s.kind === 'gen' ? '—' : s.input;
    const output = s.kind === 'gen' ? s.price : s.output;
    console.log('  ' + [s.id, s.name, s.region, s.vendor, input, output, s.currency, s.realPoints].join(' | '));
  }
  console.log('入选合计 ' + report.selected.length + ' 个（文本 ' + report.selected.filter((s) => s.kind === 'text').length
    + ' + 生成类 ' + report.selected.filter((s) => s.kind === 'gen').length + '）；接口全量 ' + report.total
    + '，文本候选 ' + report.textCandidates + '，生成类候选 ' + report.genCandidates + '。');
  console.log('history 继承 ' + report.inherited.length + ' 个：' + (report.inherited.join(', ') || '无'));
  if (report.removed.length) {
    console.log('已从本次动态清单移除（下架或不再入选）: ' + report.removed.join(', '));
  }
  if (report.skipped.length) console.log('[警告] 单模型解析失败已跳过: ' + report.skipped.join(', '));
  if (report.genResult.failures.length) {
    for (const f of report.genResult.failures) {
      console.log('[警告] 生成类源失败 ' + f.model + ' / ' + f.source + ': ' + f.reason);
    }
  }
  console.log('数据时间 ' + data.updated + '；模型来源：' + data.modelSource);
}

// ===== 更新频率策略：上线首月每天更新，之后每 3 天更新 =====
const LAUNCH_WINDOW_DAYS = 30;   // 首月窗口
const REGULAR_INTERVAL_DAYS = 3;  // 之后的更新间隔

function parseDate(s) { const p = String(s).split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); }
function dayDiff(a, b) {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((ua - ub) / 86400000);
}

/**
 * 上线日锚点：优先用显式的 launchDate 字段（部署时可手动设置以精确控制首月起算日）；
 * 否则用 prices.json 里最早的真实快照日期；都没有则用今天。
 * 想让首月从某个具体日期重新起算，直接在 prices.json 顶层写 "launchDate": "YYYY-MM-DD"。
 */
function findLaunchDate(oldData, todayStr) {
  if (oldData.launchDate && /^\d{4}-\d{2}-\d{2}$/.test(oldData.launchDate)) return oldData.launchDate;
  let earliest = null;
  for (const m of (oldData.models || [])) {
    for (const h of (Array.isArray(m.history) ? m.history : [])) {
      if (h && /^\d{4}-\d{2}-\d{2}$/.test(h.date || '') && (!earliest || h.date < earliest)) earliest = h.date;
    }
  }
  return earliest || todayStr;
}

/**
 * 判断本轮是否该抓价。手动触发（FORCE=1）永远抓。
 * 返回 {run:boolean, reason:string, dayIndex:number, phase:string}
 */
function shouldRunToday(oldData, todayStr, force) {
  if (force) return { run: true, reason: '手动强制触发', dayIndex: -1, phase: 'manual' };
  const launch = findLaunchDate(oldData, todayStr);
  const dayIndex = dayDiff(parseDate(todayStr), parseDate(launch)); // 距上线天数
  if (dayIndex < 0) dayIndex = 0;
  if (dayIndex < LAUNCH_WINDOW_DAYS) {
    return { run: true, reason: '上线首月（第 ' + (dayIndex + 1) + ' 天），每天更新', dayIndex, phase: 'first-month' };
  }
  // 首月之后：以上次成功更新的 updated 日期为基准，满 3 天才抓
  const last = (oldData.updated || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(last)) {
    return { run: true, reason: '无上次更新时间记录，本轮先抓一次建立基准', dayIndex, phase: 'regular' };
  }
  const since = dayDiff(parseDate(todayStr), parseDate(last));
  if (since >= REGULAR_INTERVAL_DAYS) {
    return { run: true, reason: '稳定期，距上次更新 ' + since + ' 天（≥' + REGULAR_INTERVAL_DAYS + '）', dayIndex, phase: 'regular' };
  }
  return { run: false, reason: '稳定期，距上次更新仅 ' + since + ' 天（<' + REGULAR_INTERVAL_DAYS + '），本轮跳过', dayIndex, phase: 'regular' };
}

/** 主流程：失败隔离优先——任何导致“没有有效模型”的情况都不写文件。 */
async function main() {
  let oldData = null;
  try {
    oldData = JSON.parse(fs.readFileSync(PRICES, 'utf8'));
  } catch (e) {
    console.error('[错误] 读取现有 prices.json 失败（' + e.message + '），为避免清空数据，本轮不写入任何文件。');
    return;
  }

  // 更新频率判断（首月每天 / 之后每 3 天）；手动强制触发跳过此判断
  const todayStr = new Date().toISOString().slice(0, 10);
  const force = process.env.FORCE === '1';
  const decision = shouldRunToday(oldData, todayStr, force);
  console.log('[频率] ' + decision.reason + '（上线日 ' + findLaunchDate(oldData, todayStr) + '，第 ' + (decision.dayIndex < 0 ? '手动' : decision.dayIndex + 1) + ' 天）');
  if (!decision.run) {
    console.log('[跳过] 本轮不抓价、不写文件，数据保持上次结果。需要立即更新可在 Actions 手动 Run workflow。');
    return;
  }

  let allModels = [];
  try {
    allModels = await fetchOpenRouterModels();
    if (!allModels.length) throw new Error('接口返回空模型清单');
  } catch (e) {
    console.error('[错误] OpenRouter 实时模型接口不可用（' + e.message + '），保留上次成功的 prices.json，本轮不写入任何文件。');
    return;
  }

  const rate = await getUsdCnyRate();
  const snapshotDate = new Date().toISOString().slice(0, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  let built = null;
  try {
    built = await buildDynamicData(oldData, allModels, snapshotDate, rate, nowSec);
  } catch (e) {
    console.error('[错误] 动态清单重建异常（' + e.message + '），保留上次成功的 prices.json，本轮不写入任何文件。');
    return;
  }

  const { data, report } = built;
  if (!data.models.length) {
    console.error('[错误] 本次筛选后没有任何有效模型（文本候选 ' + report.textCandidates
      + '、生成类候选 ' + report.genCandidates + '），判定为接口数据异常，保留上次成功的 prices.json，本轮不写入任何文件。');
    return;
  }

  const text = data.models.filter((m) => m.kind !== 'gen').length;
  if (text < 2) {
    console.error('[错误] 本次文本类有效模型仅 ' + text + ' 个，疑似接口数据结构变化，保留上次成功的 prices.json，本轮不写入任何文件。');
    return;
  }

  try {
    const payload = JSON.stringify(data, null, 2) + '\n';
    for (const target of writeTargets()) {
      writeAtomic(target, payload);
    }
  } catch (e) {
    console.error('[错误] 写盘失败（' + e.message + '），原文件未被覆盖。');
    return;
  }

  printReport(report, data);
  console.log('已写入 ' + writeTargets().join(' 与 ') + '（文本 ' + text + ' + 生成类 ' + (data.models.length - text) + '）。');
}

module.exports = {
  fetchWithTimeout,
  isValidSnapshotDate,
  findLaunchDate,
  shouldRunToday,
  appendHistorySnapshot,
  parseOpenRouterGenPrice,
  parsePagePrice,
  updateGenerationPrices,
  fetchOpenRouterModels,
  vendorOf,
  regionOfVendor,
  vendorMeta,
  familyKey,
  hasVariantSuffix,
  isTextCandidate,
  isGenCandidate,
  selectDiverse,
  buildTextModel,
  buildGenModel,
  buildDynamicData,
  writeAtomic,
  main,
};

if (require.main === module) {
  main().catch((e) => { console.error('[错误] 未捕获异常：' + e.message); process.exit(1); });
}
