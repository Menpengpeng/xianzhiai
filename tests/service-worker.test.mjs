import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultSettings } from "../src/core.js";

const settings = createDefaultSettings();
settings.providers.deepseek.apiKey = "test-key";
let messageListener;
let fetchResponses = [];
let requestBodies = [];
const progressEvents = [];
const storage = { xianzhiSettings: settings };

globalThis.chrome = {
  tabs: {
    sendMessage: async (tab, message, frame) => progressEvents.push({ tab, message, frame })
  },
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
  if (content instanceof Response) return content;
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

test("图文请求校验授权、隔离缓存且不重复发送图片", async () => {
  const { model, baseUrl } = settings.providers.deepseek;
  const image = "data:image/jpeg;base64,/9j/AA==";
  const message = {
    type: "ANALYZE", requestId: "visual", productKey: "demo", product: { title: "相机" },
    images: [image], imageConsent: { providerId: "deepseek", model, baseUrl }
  };
  requestBodies = [];
  fetchResponses = ['{"suggestedPrice":100}', '{"suggestedPrice":90}', "无结果"];
  for (const extra of [
    { imageConsent: null }, { imageConsent: { ...message.imageConsent, model: "other" } },
    { imageConsent: { ...message.imageConsent, baseUrl: "https://other.example" } },
    { images: ["https://example.com/demo.jpg"] }, { images: Array(4).fill(image) }
  ]) {
    assert.equal((await dispatch({ ...message, ...extra })).ok, false);
  }
  assert.equal(requestBodies.length, 0);
  assert.equal((await dispatch(message)).result.suggestedPrice, 100);
  assert.ok((await dispatch(message)).cachedAt);
  const content = requestBodies[0].messages[1].content;
  assert.equal(content[0].type, "text");
  assert.deepEqual(content[1], { type: "image_url", image_url: { url: image } });
  assert.equal(storage.xianzhiEstimates[0].imageCount, 1);
  assert.doesNotMatch(JSON.stringify(storage.xianzhiEstimates), /data:image/);
  assert.equal((await dispatch({ ...message, images: [] })).result.suggestedPrice, 90);
  assert.equal(typeof requestBodies[1].messages[1].content, "string");
  const failed = await dispatch({ ...message, images: [image.replace("AA", "AB")] });
  assert.match(failed.error, /未自动重试/);
  assert.equal(requestBodies.length, 3);
  await dispatch({ type: "CLEAR_CACHE" });
});

test("图片测试仅允许设置页发起，验证读图答案且不写入缓存", async (t) => {
  const original = globalThis.OffscreenCanvas;
  t.after(() => {
    if (original) globalThis.OffscreenCanvas = original;
    else delete globalThis.OffscreenCanvas;
  });
  let correct = false;
  let expected;
  globalThis.OffscreenCanvas = class {
    getContext() {
      return {
        fillRect() {},
        fillText(text) {
          expected = text;
          fetchResponses = [correct ? text.split("").join(" ") : "OK"];
        }
      };
    }
    async convertToBlob() { return new Blob([new Uint8Array([255, 216, 255])]); }
  };
  requestBodies = [];
  const message = { type: "TEST_VISION", provider: settings.providers.deepseek };
  const sender = { url: chrome.runtime.getURL("src/options.html") };
  const before = structuredClone(storage);
  assert.equal((await dispatch(message)).ok, false);
  assert.equal(requestBodies.length, 0);
  assert.match((await dispatch(message, sender)).error, /数字不符/);
  correct = true;
  assert.equal((await dispatch(message, sender)).ok, true);
  assert.equal(requestBodies.length, 2);
  const [system, user] = requestBodies[1].messages;
  assert.match(expected, /^\d{4}$/);
  assert.equal((system.content + user.content[0].text).includes(expected), false);
  assert.match(user.content[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.deepEqual(storage, before);
});

test("收藏保留起始价格，隔离商品与估价缓存，不保存跟踪参数", async () => {
  const history = { url: chrome.runtime.getURL("src/history.html") };
  const page = (id) => ({ url: "https://www.goofish.com/item?id=" + id + "&tracking=demo" });
  const watch = (action, id, price, sender = page(id)) => dispatch({
    type: "FAVORITES", action, id, product: { title: "手机 13800138000", price, description: "不保存描述" }
  }, sender);
  const list = async () => (await watch("list", null, null, history)).items;
  assert.equal((await watch("save", "1", 0)).ok, false);
  assert.equal((await watch("save", "1", 100, page("2"))).ok, false);
  assert.equal((await watch("list", "1")).ok, false);
  await Promise.all([watch("save", "1", 100), watch("save", "2", 60)]);
  assert.equal((await watch("save", "1", 80)).item.initial, 100);
  const updated = (await watch("check", "1", 80.5)).item;
  assert.equal(updated.initial, 100);
  assert.equal(updated.latest, 80.5);
  assert.equal((await watch("check", "1", null)).ok, false);
  await dispatch({ type: "CLEAR_CACHE" });
  const saved = await list();
  assert.equal(saved.length, 2);
  assert.equal(saved[0].latest, 80.5);
  assert.doesNotMatch(JSON.stringify(saved), /tracking|13800138000|不保存描述/);
  await watch("remove", "1", null, history);
  await watch("check", "1", 50);
  assert.equal((await list()).length, 1);
  assert.equal((await watch("clear", "2")).ok, false);
  await watch("clear", null, null, { url: chrome.runtime.getURL("src/options.html") });
  assert.deepEqual(await list(), []);
});

test("命中估价缓存时更新本地比价，模型请求不含其他商品信息", async () => {
  await dispatch({ type: "CLEAR_CACHE" });
  requestBodies = [];
  fetchResponses = Array(3).fill('{"suggestedPrice":100}');
  const run = (id, price, suffix = "") => dispatch({
    type: "ANALYZE", productKey: "item-" + id, requestId: id,
    product: { title: "iPhone 15 128G " + suffix, price }
  }, { url: "https://www.goofish.com/item?id=" + id });
  assert.equal((await run("111", 100)).comparison, undefined);
  await run("222", 80, "卖家甲");
  await run("222", 90, "卖家乙");
  const hit = await run("111", 100);
  assert.ok(hit.cachedAt);
  assert.deepEqual(hit.comparison, { count: 1, min: 90, max: 90, median: 90, difference: 10 });
  assert.equal(requestBodies.length, 3);
  assert.doesNotMatch(JSON.stringify(requestBodies[2]), /卖家甲|item-222/);
  await dispatch({ type: "CLEAR_CACHE" });
});

function streamResponse(text) {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

function eventData(content) {
  return "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\r\n\r\n";
}

test("流式估价支持跨字节中文、心跳和普通 JSON 回退，进度只发给原页面", async (t) => {
  settings.providers.deepseek.stream = true;
  t.after(() => { delete settings.providers.deepseek.stream; });
  const message = { type: "ANALYZE", requestId: "live", product: { title: "手机" } };
  const sender = { tab: { id: 14 }, frameId: 3 };
  requestBodies = [];
  progressEvents.length = 0;
  fetchResponses = [
    streamResponse(": ping\n\n" + eventData('{"summary":"成色良好，¥800') +
      eventData('，需要验机","suggestedPrice":800}') + "data: [DONE]\n\n"),
    '{"suggestedPrice":900}'
  ];
  const response = await dispatch(message, sender);
  assert.equal(response.result.summary, "成色良好，¥800，需要验机");
  assert.equal(response.result.suggestedPrice, 800);
  assert.equal(requestBodies[0].stream, true);
  const { tab, frame, message: progress } = progressEvents[0];
  assert.equal(tab, 14);
  assert.equal(frame.frameId, 3);
  assert.equal(progress.requestId, "live");
  assert.match(progress.summary, /成色良好/);
  assert.doesNotMatch(progress.summary, /800|suggestedPrice/);
  assert.equal((await dispatch(message, sender)).result.suggestedPrice, 900);
  assert.equal(requestBodies.length, 2);
});

test("流式中断、错误与取消不触发二次请求或缓存部分回复", async (t) => {
  settings.providers.deepseek.stream = true;
  t.after(() => { delete settings.providers.deepseek.stream; });
  const message = { type: "ANALYZE", productKey: "demo", requestId: "broken", product: { title: "手机" } };
  const before = structuredClone(storage);
  requestBodies = [];
  fetchResponses = [
    streamResponse(eventData('{"suggestedPrice":800}')),
    streamResponse('data: {"error":{"message":"error"}}\n\n'),
    streamResponse("data: malformed\n\n")
  ];
  for (const pattern of [/提前中断/, /回复中断/, /无法解析/]) {
    assert.match((await dispatch(message)).error, pattern);
  }
  const pending = dispatch(message);
  await dispatch({ type: "CANCEL_ANALYSIS", requestId: message.requestId });
  assert.match((await pending).error, /取消/);
  assert.equal(requestBodies.length, 3);
  assert.deepEqual(storage, before);
});

test("在缓存写入排队期间取消，不返回成功也不保存记录", async (t) => {
  const local = chrome.storage.local;
  const original = local.get;
  t.after(() => { local.get = original; });
  const before = structuredClone(storage);
  let resume;
  const waiting = new Promise((resolve) => {
    local.get = async (key) => {
      if (key === "xianzhiEstimates") {
        await new Promise((next) => { resume = next; resolve(); });
      }
      return original(key);
    };
  });
  fetchResponses = ['{"suggestedPrice":90}'];
  const pending = dispatch({
    type: "ANALYZE", requestId: "late", productKey: "late",
    product: { title: "测试商品", price: 100 }, forceRefresh: true
  });
  await waiting;
  await dispatch({ type: "CANCEL_ANALYSIS", requestId: "late" });
  resume();
  assert.match((await pending).error, /已取消/);
  assert.deepEqual(storage, before);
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

test("卖家模式与手动样本按模式、目标和样本隔离缓存且不落盘样本原文", async () => {
  await dispatch({ type: "CLEAR_CACHE" });
  requestBodies = [];
  fetchResponses = [
    JSON.stringify({
      suggestedPrice: 3600,
      priceRange: { min: 3400, max: 3800 },
      confidence: "中",
      verdict: "建议降价",
      summary: "偏高",
      pricingStrategy: "首发 3650",
      optimizedTitle: "iPhone 15 95新",
      optimizedDescription: "自用无修\n带盒",
      factors: ["成色"],
      risks: [],
      questions: []
    }),
    JSON.stringify({ suggestedPrice: 3850, priceRange: { min: 3700, max: 4000 }, confidence: "中", verdict: "当前挂价合适", summary: "可挂高" }),
    JSON.stringify({ suggestedPrice: 3500, priceRange: { min: 3300, max: 3700 }, confidence: "中", verdict: "合理", summary: "买家视角" }),
    JSON.stringify({ suggestedPrice: 3450, priceRange: { min: 3300, max: 3600 }, confidence: "中", verdict: "建议降价", summary: "换了样本" })
  ];
  const base = {
    type: "ANALYZE",
    productKey: "seller-item",
    requestId: "seller-1",
    product: { title: "iPhone 15 256G", price: 3900 },
    manualSamples: [{ note: "卖家隐私备注样本", price: 3500 }, { note: "另一台", price: 3700 }]
  };
  const sellerFast = await dispatch({ ...base, mode: "seller", goal: "fast" });
  assert.equal(sellerFast.ok, true);
  assert.equal(sellerFast.mode, "seller");
  assert.equal(sellerFast.goal, "fast");
  assert.equal(sellerFast.result.optimizedTitle, "iPhone 15 95新");
  assert.equal(sellerFast.result.optimizedDescription, "自用无修\n带盒");
  assert.deepEqual(sellerFast.manualComparison, { count: 2, min: 3500, max: 3700, median: 3600, difference: 300 });
  assert.equal(storage.xianzhiEstimates[0].mode, "seller");
  assert.equal(storage.xianzhiEstimates[0].sampleCount, 2);
  assert.doesNotMatch(JSON.stringify(storage.xianzhiEstimates), /卖家隐私备注样本/);

  const sellerHigh = await dispatch({ ...base, mode: "seller", goal: "high" });
  assert.equal(sellerHigh.result.suggestedPrice, 3850);
  const buyer = await dispatch({ ...base, mode: "buyer" });
  assert.equal(buyer.mode, "buyer");
  assert.equal(buyer.result.suggestedPrice, 3500);
  const differentSamples = await dispatch({
    ...base,
    mode: "seller",
    goal: "fast",
    manualSamples: [{ note: "不同价样本", price: 3400 }]
  });
  assert.equal(differentSamples.result.suggestedPrice, 3450);
  assert.equal(requestBodies.length, 4);
  const hit = await dispatch({ ...base, mode: "seller", goal: "fast" });
  assert.ok(hit.cachedAt);
  assert.equal(requestBodies.length, 4);
  await dispatch({ type: "CLEAR_CACHE" });
});
