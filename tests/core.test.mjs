import test from "node:test";
import assert from "node:assert/strict";
import {
  buildChatCompletionsUrl,
  buildAnalysisMessages,
  comparisonGroup,
  similarListings,
  listingRisks,
  createDefaultSettings,
  mergeSettings,
  normalizeManualSamples,
  parseManualSamples,
  parseModelResult,
  sanitizeProduct,
  summarizeManualSamples
} from "../src/core.js";

test("补全兼容接口地址", () => {
  assert.equal(buildChatCompletionsUrl("https://api.deepseek.com/"), "https://api.deepseek.com/chat/completions");
  assert.equal(buildChatCompletionsUrl("https://example.com/v1/chat/completions"), "https://example.com/v1/chat/completions");
  assert.throws(() => buildChatCompletionsUrl("example.com/v1"));
});

test("解析带代码围栏的模型 JSON", () => {
  const result = parseModelResult(
    "```json\n" +
    '{"suggestedPrice":930,"priceRange":{"min":1080,"max":880},"confidence":"medium","verdict":"偏高","summary":"成色一般","factors":["年份","成色"],"risks":[],"questions":[],"negotiationText":"可以少一些吗"}' +
    "\n```"
  );
  assert.equal(result.suggestedPrice, 930);
  assert.deepEqual(result.priceRange, { min: 880, max: 1080 });
  assert.equal(result.confidence, "中");
});

test("发送前隐藏手机号与邮箱", () => {
  const product = sanitizeProduct({
    title: "测试商品",
    description: "联系 13800138000 或 seller@example.com",
    price: "¥ 1,299"
  });
  assert.equal(product.price, 1299);
  assert.equal(product.description.includes("13800138000"), false);
  assert.equal(product.description.includes("seller@example.com"), false);
});

test("拒绝负数价格和超出已知边界的建议价", () => {
  for (const [suggestedPrice, min, max] of [
    [-1, null, null], [10, -1, 20], [null, null, -5], [9, 10, 20], [21, null, 20]
  ]) {
    assert.throws(() => parseModelResult({ suggestedPrice, priceRange: { min, max } }), /负数|超出/);
  }
  assert.equal(parseModelResult({ suggestedPrice: 0, priceRange: { min: 0, max: 10 } }).suggestedPrice, 0);
  assert.equal(parseModelResult({ verdict: "信息不足" }).suggestedPrice, null);
});

test("按售卖物选择提示词，去除重复摘要并保留独有内容", () => {
  const description = "iPhone 15 电池健康度为 90%";
  const messages = buildAnalysisMessages({
    title: "iPhone 15", description, visibleSummary: description + " 带原装盒"
  });
  assert.match(messages[0].content, /电池健康/);
  assert.equal(messages[1].content.split(description).length, 2);
  assert.match(messages[1].content, /带原装盒/);
  assert.match(buildAnalysisMessages({ title: "iPhone 手机壳" })[0].content, /不按整机/);
  assert.match(buildAnalysisMessages({ title: "RTX4060 游戏本" })[0].content, /电池循环/);
});

test("识别卖家描述中的非全款、租赁、站外付款和交付风险", () => {
  assert.equal(listingRisks({ description: "仅定金，日租，私下转账，不含主机" }).length, 4);
  assert.deepEqual(listingRisks({ title: "正常自用手机" }), []);
});

test("同型号匹配区分容量、版本、配件和异常报价", () => {
  const group = (title) => comparisonGroup({ title });
  const phone = group("苹果15 Pro Max 256G 自用");
  assert.ok(phone);
  assert.equal(group("iPhone 15 ProMax 256 GB 5G"), phone);
  assert.equal(group("苹果15PM 256G"), phone);
  assert.notEqual(group("苹果15 Pro 256G"), phone);
  assert.notEqual(group("苹果15 Pro Max 128G"), phone);
  assert.notEqual(group("RTX 4070 Ti"), group("RTX4070"));
  for (const title of ["苹果15手机壳", "出租 iPhone15", "RTX4060 游戏本", "手机"]) {
    assert.equal(group(title), "");
  }
  assert.equal(comparisonGroup({ title: "苹果15", description: "仅定金" }), "");
});

test("标价中位数排除自身、重复商品、无效价格及旧版记录", () => {
  const item = (listing, price, group = "demo") => ({ listing, group, product: { price } });
  const current = item("a", 130);
  const entries = [current, item("a", 150), item("b", 120), item("b", 10), item("c", 100),
    item("d", 0), item("e", 50, "other"), item(null, 10)];
  assert.deepEqual(similarListings(current, entries).summary,
    { count: 2, min: 100, max: 120, median: 110, difference: 20 });
  assert.equal(similarListings(current, [...entries, item("f", 1000)]).summary.median, 120);
  assert.equal(similarListings(current, [current]), null);
});

test("损坏设置会与默认值合并", () => {
  const settings = mergeSettings({ activeProvider: "missing", providers: { deepseek: { model: "demo" } } });
  assert.equal(settings.activeProvider, "deepseek");
  assert.equal(settings.providers.deepseek.model, "demo");
  assert.equal(Object.keys(settings.providers).length, Object.keys(createDefaultSettings().providers).length);
});

test("手动同类样本解析、脱敏、上限与中位数统计", () => {
  const parsed = parseManualSamples([
    "95新带盒 ¥3,800",
    "联系 13800138000 自用 3500元",
    "无价格描述行",
    "9成新 0",
    "全新未拆 4200",
    "98新 4000",
    "85新 3100",
    "超出上限 9999"
  ].join("\n"));
  assert.equal(parsed.samples.length, 5);
  assert.equal(parsed.errors.length, 3);
  assert.doesNotMatch(JSON.stringify(parsed.samples), /13800138000/);
  assert.deepEqual(parsed.summary, { count: 5, min: 3100, max: 4200, median: 3800 });
  assert.deepEqual(summarizeManualSamples(parsed.samples, 4000), {
    count: 5, min: 3100, max: 4200, median: 3800, difference: 200
  });
  assert.equal(normalizeManualSamples([{ note: "test@example.com 9成新", price: "3000" }])[0].note.includes("test@example.com"), false);
});

test("卖家模式提示词与结果解析保留换行并脱敏", () => {
  const messages = buildAnalysisMessages(
    { title: "iPhone 15 256G", price: 3900 },
    "原装盒",
    [],
    { mode: "seller", goal: "fast", samples: [{ note: "95新", price: 3800 }] }
  );
  assert.match(messages[0].content, /卖家挂牌策略/);
  assert.match(messages[0].content, /快速出手/);
  assert.match(messages[1].content, /用户手动提供的同类商品样本/);
  assert.match(messages[1].content, /3800/);

  const result = parseModelResult({
    suggestedPrice: 3750,
    priceRange: { min: 3600, max: 3900 },
    confidence: "中",
    verdict: "建议降价",
    summary: "略高于样本参考",
    pricingStrategy: "首发 3799，3 天无咨询调至 3699",
    optimizedTitle: "iPhone 15 256G 95新 带原装盒",
    optimizedDescription: "成色良好\n\n\n联系 13800138000\n电池健康：【请填写】"
  }, { mode: "seller", goal: "fast" });
  assert.equal(result.optimizedTitle, "iPhone 15 256G 95新 带原装盒");
  assert.match(result.optimizedDescription, /成色良好\n\n联系 \[已隐藏手机号\]\n电池健康：【请填写】/);
  assert.match(result.pricingStrategy, /首发 3799/);
  assert.throws(() => parseModelResult({ suggestedPrice: 4000, priceRange: { min: 3600, max: 3900 } }, { mode: "seller" }), /超出/);
});
