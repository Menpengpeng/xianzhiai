import test from "node:test";
import assert from "node:assert/strict";

await import("../src/page-utils.js");
const {
  normalizePageTitle,
  trimRecommendationText,
  extractLabeledAttributes
} = globalThis.XianzhiPageUtils;

test("页面标题会移除闲鱼站点后缀", () => {
  assert.equal(
    normalizePageTitle("个人闲置出苹果-Mac mini（2012 年末机型），银色_闲鱼"),
    "个人闲置出苹果-Mac mini（2012 年末机型），银色"
  );
});

test("直接出价仅在建议价为正且低于标价时出现", () => {
  const options = (price) => globalThis.XianzhiPageUtils.negotiationOptions({ pagePrice: 120, suggestedPrice: price });
  assert.match(options(105).find(([name]) => name === "直接出价")[1], /¥105/);
  for (const price of [null, 0, 120, 130]) {
    assert.equal(options(price).length, 3);
    assert.equal(options(price).some(([name]) => name === "直接出价"), false);
  }
});

test("自定义出价支持角分，阻止无效金额和反向加价", () => {
  const { customOffer } = globalThis.XianzhiPageUtils;
  assert.match(customOffer(" 89.95 ", 100).text, /¥89\.95/);
  assert.match(customOffer("60", null).text, /¥60/);
  for (const value of ["", "0", "-1", "89.999", "1e1", "100", "110", "￥90"]) {
    assert.ok(customOffer(value, 100).error);
  }
});

test("商品摘要会在推荐区域之前截断", () => {
  const text = "商品标题\n¥450.00\n品牌：Apple/苹果\n为你推荐\n推荐商品 ¥11492";
  assert.equal(trimRecommendationText(text), "商品标题\n¥450.00\n品牌：Apple/苹果");
  assert.equal(trimRecommendationText(text).includes("11492"), false);
});

test("纵向拆分的商品属性会重新组合", () => {
  const text = [
    "品",
    "牌",
    "：",
    "Apple/苹果",
    "功",
    "能",
    "状",
    "态",
    "：",
    "无拆修，可正常使用"
  ].join("\n");
  assert.equal(
    extractLabeledAttributes(text),
    "品牌：Apple/苹果 · 功能状态：无拆修，可正常使用"
  );
});
