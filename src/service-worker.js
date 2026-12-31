import {
  SETTINGS_KEY,
  SELLER_GOALS,
  buildAnalysisMessages,
  buildChatCompletionsUrl,
  comparisonGroup,
  similarListings,
  listingRisks,
  getChatCompletionText,
  getPublicSettings,
  mergeSettings,
  normalizeApiError,
  normalizeManualSamples,
  parseModelResult,
  previewSummary,
  sanitizeProduct,
  summarizeManualSamples
} from "./core.js";

const controllers = new Map();
const CACHE_KEY = "xianzhiEstimates";
const CACHE_TTL = 24 * 60 * 60 * 1000;
let cacheGeneration = 0;
let cacheQueue = Promise.resolve();

async function digestKey(data) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// 串行更新，避免多个标签页同时写入时互相覆盖。
function accessCache({ key, record, generation = cacheGeneration, clear, remove, signal } = {}) {
  const operation = cacheQueue.then(async () => {
    if (clear) return chrome.storage.local.remove(CACHE_KEY);
    if (generation !== cacheGeneration) return;
    const stored = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
    const now = Date.now();
    const entries = Array.isArray(stored)
      ? stored.filter((item) => item?.key && item.key !== remove && item.savedAt <= now && now - item.savedAt < CACHE_TTL)
      : [];
    if (record) {
      if (signal?.aborted || generation !== cacheGeneration) return;
      const next = [{ key, savedAt: now, ...record }, ...entries.filter((item) => item.key !== key)];
      await chrome.storage.local.set({ [CACHE_KEY]: next.slice(0, 50) });
    } else {
      if (stored?.length > entries.length) await chrome.storage.local.set({ [CACHE_KEY]: entries });
      return key ? entries.find((item) => item.key === key) : entries.filter((item) => item.product && item.result);
    }
  });
  cacheQueue = operation.catch(() => {});
  return operation;
}

const FAVORITES_KEY = "xianzhiFavorites";
let favoritesQueue = Promise.resolve();

async function updateFavorites(message, sender) {
  const history = sender.url === chrome.runtime.getURL("src/history.html");
  const options = sender.url === chrome.runtime.getURL("src/options.html");
  const { action, id } = message;
  if (action === "clear" && (history || options)) {
    await chrome.storage.local.remove(FAVORITES_KEY);
    return { ok: true, items: [] };
  }
  const stored = (await chrome.storage.local.get(FAVORITES_KEY))[FAVORITES_KEY];
  const items = Array.isArray(stored) ? stored : [];
  if (history && action === "list") return { ok: true, items };
  if (typeof id !== "string" || !/^\d{1,30}$/.test(id)) throw new Error("未识别到商品编号");
  if (!history || action !== "remove") {
    const url = new URL(sender.url);
    const currentId = url.searchParams.get("id") || url.pathname.match(/^\/item\/(\d+)\/?$/)?.[1];
    if (!/(^|\.)goofish\.com$|^2\.taobao\.com$/i.test(url.hostname) || currentId !== id) {
      throw new Error("商品已切换，请重新打开侧栏");
    }
  }
  const item = items.find((entry) => entry.id === id);
  if (action === "get") return { ok: true, item };
  if (action === "remove") {
    await chrome.storage.local.set({ [FAVORITES_KEY]: items.filter((entry) => entry.id !== id) });
    return { ok: true };
  }
  if (action === "save" && item) return { ok: true, item };
  if (action === "check" && !item) return { ok: true };
  if (action !== "save" && action !== "check") throw new Error("不支持的收藏操作");
  const { title, price } = sanitizeProduct(message.product);
  if (!title || !(price > 0)) throw new Error("请等商品标题和价格加载完成后再试");
  if (!item && items.length >= 100) throw new Error("已收藏 100 件商品，请先移除部分收藏");
  const updated = { id, title, initial: item?.initial ?? price, latest: price, checkedAt: Date.now() };
  await chrome.storage.local.set({ [FAVORITES_KEY]: [updated, ...items.filter((entry) => entry.id !== id)] });
  return { ok: true, item: updated };
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return mergeSettings(stored[SETTINGS_KEY]);
}

async function saveSettings(settings) {
  const normalized = mergeSettings(settings);
  await chrome.storage.local.set({ [SETTINGS_KEY]: normalized });
  return normalized;
}

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    const settings = await loadSettings();
    await saveSettings(settings);
    if (details.reason === "install") await chrome.runtime.openOptionsPage();
  })();
});

function assertProvider(provider) {
  if (!provider) throw new Error("没有找到模型提供商配置");
  if (!provider.apiKey?.trim()) throw new Error("请先配置 API Key");
  if (!provider.model?.trim()) throw new Error("请填写模型名称或推理接入点 ID");
  if (!provider.baseUrl?.trim()) throw new Error("请填写 Base URL");
}

function supportsJsonMode(provider) {
  try {
    return provider.id === "deepseek" || new URL(provider.baseUrl).hostname === "api.deepseek.com";
  } catch {
    return provider.id === "deepseek";
  }
}

function buildFormatRetryMessages(messages, previousText) {
  const retryInstruction = [
    "上一条回复为空、格式错误或价格不合理。价格不得为负数，建议价须在合理区间内。",
    "请重新完成同一个估价任务，只输出一个完整 JSON 对象。",
    "不要输出 Markdown、代码围栏、思考过程、前言或结尾。"
  ].join("\n");
  const previous = String(previousText || "").trim().slice(0, 4000);
  return [
    ...messages,
    ...(previous ? [{ role: "assistant", content: previous }] : []),
    { role: "user", content: retryInstruction }
  ];
}

async function readStream(response, progress, signal) {
  if (!response.body) throw new Error("模型没有返回数据流");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let output = "";
  let finished = false;
  let lastUpdate = -Infinity;
  function consume(event) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n").trim();
    if (!data) return false;
    if (data === "[DONE]") return true;
    let packet;
    try {
      packet = JSON.parse(data);
    } catch {
      throw new Error("无法解析流式回复，请关闭流式显示后重试。");
    }
    if (packet.error) throw new Error("模型流式回复中断，请检查服务状态。");
    const choice = packet.choices?.[0];
    if (choice?.finish_reason === "stop") finished = true;
    if (choice?.finish_reason === "length") throw new Error("模型输出达到长度限制，估价结果不完整。");
    const chunk = choice?.delta?.content;
    if (typeof chunk === "string" && chunk) {
      output += chunk;
      if (output.length > 100000) throw new Error("模型回复过长，已停止读取。");
      if (Date.now() - lastUpdate >= 100) {
        lastUpdate = Date.now();
        progress(previewSummary(output));
      }
    }
    return false;
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      buffer += value;
      if (buffer.length > 1000000) throw new Error("流式数据异常，已停止读取。");
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const event of events) {
        if (consume(event)) return output;
      }
    }
    if (consume(buffer) || finished) return output;
    throw new Error("流式回复提前中断，未保存本次估价。");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function callProvider(
  provider,
  messages,
  controller,
  { testOnly = false, jsonMode = false, progress } = {}
) {
  assertProvider(provider);
  const timeout = setTimeout(
    () => controller.abort(new DOMException("请求超时", "TimeoutError")),
    Math.max(5000, Math.min(180000, Number(provider.timeoutMs) || 60000))
  );

  try {
    const body = {
      model: provider.model.trim(),
      messages,
      temperature: testOnly ? 0 : Math.max(0, Math.min(2, Number(provider.temperature) || 0)),
      max_tokens: testOnly ? 12 : 2200,
      stream: Boolean(progress)
    };
    if (jsonMode) body.response_format = { type: "json_object" };

    const response = await fetch(buildChatCompletionsUrl(provider.baseUrl), {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${provider.apiKey.trim()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      redirect: Array.isArray(messages[1]?.content) ? "error" : "follow",
      signal: controller.signal
    });

    if (response.ok && progress && /text\/event-stream/i.test(response.headers.get("content-type") || "")) {
      return await readStream(response, progress, controller.signal);
    }
    const text = await response.text();
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { message: text.slice(0, 300) };
    }

    if ([400, 413, 415, 422].includes(response.status) && Array.isArray(messages[1]?.content)) {
      throw new Error("图片请求被拒绝，请确认模型支持图像输入、减少图片数量或移除图片后再试。");
    }
    if (!response.ok) throw new Error(normalizeApiError(response.status, payload));
    controller.signal.throwIfAborted();
    return getChatCompletionText(payload);
  } catch (error) {
    if (controller.signal.reason?.name === "TimeoutError") throw new Error("估价请求超时，请检查网络或调高超时时间。");
    if (controller.signal.aborted || error?.name === "AbortError") throw new Error("请求已取消。");
    if (error instanceof TypeError) {
      throw new Error("无法连接模型服务。请检查网络、Base URL 与站点权限。");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function analyzeWithRetry(provider, baseMessages, controller, progress, parseOptions) {
  const jsonMode = supportsJsonMode(provider);
  let messages = baseMessages;
  let previousText = "";

  for (let attempt = 0; attempt < 2; attempt += 1) {
    previousText = await callProvider(
      provider,
      messages,
      controller,
      { jsonMode, progress }
    );
    try {
      return parseModelResult(previousText, parseOptions);
    } catch (error) {
      if (Array.isArray(baseMessages[1].content)) {
        throw new Error("图片估价返回格式异常。为避免重复发送图片，未自动重试。");
      }
      if (attempt === 1) {
        throw new Error("模型返回格式异常，已自动重试一次。请稍后重试或切换模型。");
      }
      progress?.("", true);
      messages = buildFormatRetryMessages(baseMessages, previousText);
    }
  }
  throw new Error("模型返回格式异常。");
}

async function testVision(provider) {
  // 数字只绘制在图片中，提示词不包含答案。
  const digits = String(1000 + Math.floor(Math.random() * 9000));
  const canvas = new OffscreenCanvas(384, 192);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#111";
  context.font = "bold 108px monospace";
  context.textAlign = "center";
  context.fillText(digits, 192, 134);
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const url = "data:image/jpeg;base64," + btoa(String.fromCharCode(...bytes));
  const answer = await callProvider(provider, [
    { role: "system", content: "只回答图片中从左到右的四位阿拉伯数字，不要解释。" },
    { role: "user", content: [
      { type: "text", text: "请读出图中的数字。" },
      { type: "image_url", image_url: { url } }
    ] }
  ], new AbortController(), { testOnly: true });
  if (answer.normalize("NFKC").replace(/\s/g, "") !== digits) {
    throw new Error("模型回复与图片数字不符，未能确认图片识别能力。请检查模型配置或使用文字估价。");
  }
}

async function handleMessage(message, sender) {
  const type = message?.type;

  if (type === "GET_PUBLIC_SETTINGS") {
    return { ok: true, settings: getPublicSettings(await loadSettings()) };
  }

  if (type === "OPEN_OPTIONS") {
    await chrome.runtime.openOptionsPage();
    return { ok: true };
  }

  if (type === "GET_VISIBILITY") {
    const settings = await loadSettings();
    const origin = String(message.origin || "");
    const siteDisabled = settings.disabledSites.includes(origin);
    return {
      ok: true,
      visible: settings.enabled && !siteDisabled,
      reason: !settings.enabled ? "global" : siteDisabled ? "site" : null
    };
  }

  if (type === "SET_CLOSE_SCOPE") {
    const settings = await loadSettings();
    if (message.scope === "site" && message.origin) {
      settings.disabledSites = [...new Set([...settings.disabledSites, String(message.origin)])];
    }
    if (message.scope === "always") settings.enabled = false;
    await saveSettings(settings);
    return { ok: true };
  }

  if (type === "REENABLE") {
    const settings = await loadSettings();
    if (message.scope === "global" || message.scope === "all") settings.enabled = true;
    if ((message.scope === "site" || message.scope === "all") && message.origin) {
      settings.disabledSites = settings.disabledSites.filter((origin) => origin !== message.origin);
    }
    await saveSettings(settings);
    return { ok: true, settings: getPublicSettings(settings) };
  }

  if (type === "SET_GLOBAL_ENABLED") {
    const settings = await loadSettings();
    settings.enabled = Boolean(message.enabled);
    await saveSettings(settings);
    return { ok: true, settings: getPublicSettings(settings) };
  }

  if (type === "SET_ACTIVE_PROVIDER") {
    const settings = await loadSettings();
    if (!settings.providers[message.providerId]) throw new Error("未知的模型提供商");
    settings.activeProvider = message.providerId;
    await saveSettings(settings);
    return { ok: true, settings: getPublicSettings(settings) };
  }

  if (type === "FAVORITES") {
    const operation = favoritesQueue.then(() => updateFavorites(message, sender));
    favoritesQueue = operation.catch(() => {});
    return operation;
  }

  if (type === "OPEN_HISTORY") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("src/history.html") });
    return { ok: true };
  }

  if (type === "GET_HISTORY" || type === "DELETE_HISTORY") {
    if (sender.url !== chrome.runtime.getURL("src/history.html")) throw new Error("请从估价记录页操作");
    const entries = await accessCache({ remove: type === "DELETE_HISTORY" ? message.key : undefined });
    return { ok: true, entries: entries || [] };
  }

  if (type === "CLEAR_CACHE") {
    cacheGeneration += 1;
    await accessCache({ clear: true });
    return { ok: true };
  }

  if (type === "ANALYZE") {
    const controller = new AbortController();
    controllers.set(message.requestId, controller);
    const generation = cacheGeneration;
    try {
      const settings = await loadSettings();
      const providerId = message.providerId || settings.activeProvider;
      const provider = settings.providers[providerId];
      assertProvider(provider);
      const images = message.images ?? [];
      if (images.length && (message.imageConsent?.baseUrl !== provider.baseUrl ||
          message.imageConsent?.model !== provider.model || message.imageConsent?.providerId !== providerId)) {
        throw new Error("请确认当前模型和图片发送地址后重试");
      }
      const mode = message.mode === "seller" ? "seller" : "buyer";
      const goal = SELLER_GOALS[message.goal] ? message.goal : "balanced";
      const samples = normalizeManualSamples(message.manualSamples);
      const analysisOptions = { mode, goal, samples };
      const messages = buildAnalysisMessages(message.product, message.supplemental, images, analysisOptions);
      const key = settings.cacheEnabled && message.productKey
        ? await digestKey(JSON.stringify([message.productKey, provider.id, provider.baseUrl, provider.model, provider.temperature, messages])) : null;
      const entry = key && !message.forceRefresh
        ? await accessCache({ key, generation }).catch(() => null) : null;
      const hit = Array.isArray(entry?.result?.risks) ? entry : null;
      if (controller.signal.aborted) throw new Error("请求已取消。");
      const progress = provider.stream === true ? (summary, retry = false) => {
        if (sender.tab?.id == null || controller.signal.aborted) return;
        void chrome.tabs.sendMessage(sender.tab.id, {
          type: "ANALYSIS_PROGRESS", requestId: message.requestId, summary, retry
        }, { frameId: sender.frameId ?? 0 }).catch(() => {});
      } : undefined;
      if (progress && !hit) messages[0].content += "\n先输出 summary 字段，用一句话概括商品情况，不含金额或联系方式，再输出其他字段。";
      const result = hit ? hit.result : await analyzeWithRetry(provider, messages, controller, progress, { mode, goal });
      const risks = [...new Set([...listingRisks(message.product), ...result.risks])];
      const product = sanitizeProduct(message.product);
      const manualComparison = summarizeManualSamples(samples, product.price) || undefined;
      let comparison;
      if (key && !controller.signal.aborted) {
        const { title, price } = product;
        const page = sender.url ? new URL(sender.url) : null;
        const id = page?.searchParams.get("id") || page?.pathname.match(/^\/item\/(\d+)\/?$/)?.[1];
        const listing = /^\d{1,30}$/.test(id) ? await digestKey("item:" + id) : null;
        const group = listing ? comparisonGroup(product) : "";
        const record = {
          product: { title, price },
          listing,
          group,
          model: provider.model,
          imageCount: images.length,
          ...(mode === "seller" ? { mode: "seller", goal } : {}),
          ...(samples.length ? { sampleCount: samples.length } : {}),
          result: { ...result, risks }
        };
        if (!hit) await accessCache({ key, record, generation, signal: controller.signal }).catch(() => {});
        if (group) {
          const entries = await accessCache({ generation }).catch(() => null);
          comparison = similarListings(record, entries || [])?.summary;
        }
      }
      if (controller.signal.aborted) throw new Error("请求已取消。");
      return {
        ok: true, providerId, providerName: provider.name,
        mode,
        ...(mode === "seller" ? { goal } : {}),
        cachedAt: hit?.savedAt || null,
        comparison,
        manualComparison,
        result: { ...result, risks }
      };
    } finally {
      controllers.delete(message.requestId);
    }
  }

  if (type === "CANCEL_ANALYSIS") {
    controllers.get(message.requestId)?.abort();
    return { ok: true };
  }

  if (type === "TEST_VISION") {
    if (sender.url !== chrome.runtime.getURL("src/options.html")) throw new Error("请从设置页测试图片识别");
    assertProvider(message.provider);
    await testVision(message.provider);
    return { ok: true };
  }

  if (type === "TEST_PROVIDER") {
    const provider = {
      ...message.provider,
      apiKey: String(message.provider?.apiKey || "")
    };
    await callProvider(
      provider,
      [
        { role: "system", content: "只回答 OK。" },
        { role: "user", content: "连接测试" }
      ],
      new AbortController(),
      { testOnly: true }
    );
    return { ok: true };
  }

  throw new Error("不支持的扩展消息");
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleMessage(message, sender)
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse({ ok: false, error: error?.message || "操作失败" }));
  return true;
});
