import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultSettings } from "../src/core.js";

const settings = createDefaultSettings();
settings.providers.deepseek.apiKey = "test-key";
let messageListener;
let fetchResponses = [];
let requestBodies = [];
const storage = { xianzhiSettings: settings };

globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => ({ [key]: storage[key] }),
      set: async (data) => Object.assign(storage, data),
      remove: async (key) => { delete storage[key]; }
    }
  },
  runtime: {
    getURL: (path) => "chrome-extension://test/" + path,
    onInstalled: { addListener: () => {} },
    onMessage: {
      addListener: (listener) => {
        messageListener = listener;
      }
    },
    openOptionsPage: async () => {}
  }
};

globalThis.fetch = async (_url, options) => {
  requestBodies.push(JSON.parse(options.body));
  const content = fetchResponses.shift();
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
};

await import("../src/service-worker.js");

function dispatch(message, sender = {}) {
  return new Promise((resolve) => {
    messageListener(message, sender, resolve);
  });
}

test("DeepSeek 使用 JSON 模式并在空内容后自动重试", async () => {
  fetchResponses = [
    "",
    JSON.stringify({
      suggestedPrice: 930,
      priceRange: { min: 880, max: 980 },
      confidence: "中",
      verdict: "合理",
      summary: "价格合理",
      factors: ["型号"],
      risks: [],
      questions: [],
      negotiationText: "可以优惠一些吗"
    })
  ];
  requestBodies = [];

  const response = await dispatch({
    type: "ANALYZE",
    providerId: "deepseek",
    requestId: "retry-success",
    product: { title: "Mac mini", price: 930 }
  });

  assert.equal(response.ok, true);
  assert.equal(response.result.suggestedPrice, 930);
  assert.equal(requestBodies.length, 2);
  assert.deepEqual(requestBodies[0].response_format, { type: "json_object" });
  assert.deepEqual(requestBodies[1].response_format, { type: "json_object" });
  assert.match(requestBodies[1].messages.at(-1).content, /重新完成同一个估价任务/);
});

test("异常价格触发重试，两次请求均不发送商品链接和编号", async () => {
  fetchResponses = ['{"suggestedPrice":-20}', '{"suggestedPrice":100}'];
  requestBodies = [];
  const response = await dispatch({
    type: "ANALYZE",
    requestId: "retry-price",
    product: { title: "测试商品", id: "private-id", url: "https://example.com/item?tracking=demo" }
  });
  assert.equal(response.result.suggestedPrice, 100);
  assert.equal(requestBodies.length, 2);
  for (const body of requestBodies) {
    const text = JSON.stringify(body.messages);
    assert.match(text, /测试商品/);
    assert.doesNotMatch(text, /private-id|example\.com|tracking=demo/);
  }
});

test("缓存按商品、配置和请求内容隔离，支持刷新、过期、关闭和清空", async () => {
  const message = {
    type: "ANALYZE", requestId: "cache", productKey: "item-1",
    product: { title: "手机", price: 150, description: "仅定金" }
  };
  fetchResponses = Array.from({ length: 12 }, (_, i) => JSON.stringify({ suggestedPrice: 100 + i }));
  requestBodies = [];
  const run = async (extra = {}) => {
    const response = await dispatch({ ...message, ...extra });
    assert.equal(response.ok, true, response.error);
    return response.result.suggestedPrice;
  };
  assert.equal(await run(), 100);
  const hit = await dispatch(message);
  assert.ok(hit.cachedAt);
  assert.match(hit.result.risks[0], /全款/);
  assert.equal(requestBodies.length, 1);
  assert.doesNotMatch(JSON.stringify(storage.xianzhiEstimates), /item-1|test-key|仅定金/);
  assert.equal(await run({ forceRefresh: true }), 101);
  assert.equal(await run(), 101);
  assert.equal(await run({ productKey: "item-2" }), 102);
  assert.equal(await run({ supplemental: "屏幕破损" }), 103);
  assert.equal(await run({ product: { ...message.product, price: 180 } }), 104);
  storage.xianzhiEstimates.forEach((entry) => { entry.savedAt -= 86400000; });
  assert.equal(await run(), 105);
  const originalModel = settings.providers.deepseek.model;
  settings.providers.deepseek.model = "another";
  assert.equal(await run(), 106);
  settings.providers.deepseek.model = originalModel;
  settings.cacheEnabled = false;
  assert.equal(await run(), 107);
  settings.cacheEnabled = true;
  assert.equal(await run(), 105);
  await dispatch({ type: "CLEAR_CACHE" });
  assert.equal(storage.xianzhiEstimates, undefined);
});

test("记录页隔离访问、脱敏、删除及过期清理", async () => {
  const sender = { url: chrome.runtime.getURL("src/history.html") };
  const read = () => dispatch({ type: "GET_HISTORY" }, sender);
  fetchResponses = ['{"suggestedPrice":100}', '{"suggestedPrice":200}'];
  for (const price of [120, 220]) {
    await dispatch({
      type: "ANALYZE", requestId: "history", productKey: "item-" + price,
      product: { title: "手机 13800138000", price, description: "仅定金，未拆封" }
    });
  }
  assert.equal((await dispatch({ type: "GET_HISTORY" })).ok, false);
  const { entries } = await read();
  assert.deepEqual(entries.map((e) => e.product.price), [220, 120]);
  assert.doesNotMatch(JSON.stringify(entries), /13800138000|未拆封|test-key|item-220/);
  assert.match(entries[0].result.risks[0], /全款/);
  const remove = { type: "DELETE_HISTORY", key: entries[0].key };
  assert.equal((await dispatch(remove)).ok, false);
  assert.equal((await dispatch(remove, sender)).entries.length, 1);
  storage.xianzhiEstimates[0].savedAt -= 86400000;
  assert.deepEqual((await read()).entries, []);
});

test("连续两次非 JSON 时返回可操作的错误", async () => {
  fetchResponses = ["暂时无法判断", "仍然无法判断"];
  requestBodies = [];

  const response = await dispatch({
    type: "ANALYZE",
    providerId: "deepseek",
    requestId: "retry-failed",
    product: { title: "测试商品", price: 100 }
  });

  assert.equal(response.ok, false);
  assert.match(response.error, /已自动重试一次/);
  assert.equal(requestBodies.length, 2);
});
