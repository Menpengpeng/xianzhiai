(() => {
  function toPrice(value, allowBare = false) {
    const text = String(value ?? "")
      .replace(/[，,]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const currencyMatch = text.match(/(?:¥|￥|RMB|CNY)\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
    const yuanMatch = text.match(/([0-9]+(?:\.[0-9]{1,2})?)\s*元/);
    const bareMatch = allowBare ? text.match(/([0-9]+(?:\.[0-9]{1,2})?)/) : null;
    const match = currencyMatch || yuanMatch || bareMatch;
    if (!match) return null;
    const price = Number(match[1]);
    return Number.isFinite(price) && price > 0 && price <= 100000000 ? price : null;
  }

  function chooseBestPrice(candidates = []) {
    let best = null;
    for (const candidate of candidates) {
      const text = String(candidate?.text ?? candidate?.value ?? "");
      const directValue = typeof candidate?.value === "number" ? candidate.value : null;
      const value = directValue && Number.isFinite(directValue)
        ? directValue
        : toPrice(candidate?.value ?? text, Boolean(candidate?.allowBare));
      if (value === null || value <= 0 || value > 100000000) continue;

      let score = Number(candidate?.score) || 0;
      if (/[¥￥]|\b(?:RMB|CNY)\b/i.test(text)) score += 60;
      if (/\d\s*元/.test(text)) score += 45;
      if (candidate?.priceLike) score += 35;
      if (Number(candidate?.fontSize) >= 24) score += 25;
      else if (Number(candidate?.fontSize) >= 18) score += 12;
      if (text.length > 0 && text.length <= 40) score += 10;
      if (/原价|划线价|市场价/.test(text)) score -= 35;
      if (text.length > 160) score -= 20;

      if (!best || score > best.score) best = { value, score };
    }
    return best?.value ?? null;
  }

  function normalizeImageUrl(value) {
    const source = String(value || "").trim();
    if (!source || /^(?:data|blob):/i.test(source)) return "";
    try {
      const url = new URL(source, "https://xianzhi.invalid");
      const imagePath = url.pathname.match(/^(.+?\.(?:jpe?g|png|webp|avif))(?:[_!.].*)?$/i);
      const pathname = imagePath?.[1] || url.pathname;
      const host = url.hostname === "xianzhi.invalid" ? "" : url.hostname.toLowerCase();
      return `${host}${pathname}`;
    } catch {
      return "";
    }
  }

  function countUniqueImageUrls(values = []) {
    return new Set(values.map(normalizeImageUrl).filter(Boolean)).size;
  }

  function normalizePageTitle(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .replace(/\s*(?:[_|｜]|-\s*)\s*闲鱼(?:官网)?(?:\s*[-_|｜].*)?$/i, "")
      .trim();
  }

  function trimRecommendationText(value) {
    const text = String(value || "").replace(/\r\n?/g, "\n");
    const marker = /(?:^|\n)\s*(?:为你推荐|猜你喜欢|相关推荐|相似推荐)\s*(?=\n|$)/m.exec(text);
    return (marker ? text.slice(0, marker.index) : text).trim();
  }

  function extractLabeledAttributes(value) {
    const text = String(value || "").replace(/\r\n?/g, "\n");
    const labels = [
      ["品牌", "品\\s*牌"],
      ["型号", "型\\s*号"],
      ["成色", "成\\s*色"],
      ["颜色", "颜\\s*色"],
      ["功能状态", "功\\s*能\\s*状\\s*态"],
      ["存储容量", "存\\s*储\\s*容\\s*量"],
      ["内存容量", "内\\s*存\\s*容\\s*量"],
      ["容量", "容\\s*量"]
    ];
    const results = [];
    const seen = new Set();

    for (const [label, pattern] of labels) {
      const match = new RegExp(`(?:^|\\n)\\s*${pattern}\\s*[：:]?\\s*([^\\n]{1,160})`, "m").exec(text);
      const captured = match?.[1]?.replace(/\s+/g, " ").trim();
      if (!captured || /^(?:品牌|型号|成色|颜色|功能状态|存储容量|内存容量|容量)\s*[：:]?$/.test(captured)) {
        continue;
      }
      const item = `${label}：${captured}`;
      if (!seen.has(item)) {
        seen.add(item);
        results.push(item);
      }
    }
    return results.join(" · ");
  }

  function comparePrice(price, suggested) {
    if (!Number.isFinite(price) || !Number.isFinite(suggested) || price <= 0 || suggested <= 0) return "";
    const suggestedCents = Math.round(suggested * 100);
    if (!suggestedCents) return "";
    const difference = Math.round(price * 100) - suggestedCents;
    if (!difference) return "页面价与建议价相同";
    const percent = (Math.abs(difference) * 100 / suggestedCents).toFixed(1);
    return difference > 0
      ? `页面价高于建议价 ${percent}% · 可尝试议价 ¥${difference / 100}`
      : `页面价低于建议价 ${percent}%`;
  }

  function customOffer(value, pagePrice) {
    const input = value.trim();
    const amount = Number(input);
    if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(input) || amount <= 0) {
      return { error: "请输入大于零的金额，最多保留两位小数。" };
    }
    if (Number.isFinite(pagePrice) && amount >= pagePrice) {
      return { error: "议价金额需低于页面价，请核对后再复制。" };
    }
    return { text: `您好，这件商品我挺喜欢的，¥${amount} 可以出吗？方便再确认一下成色和配件吗？` };
  }

  function negotiationOptions(result) {
    const offer = result.suggestedPrice > 0 && result.pagePrice > result.suggestedPrice;
    return [
      ["模型建议", result.negotiationText],
      ["礼貌询价", "您好，我对这件商品挺感兴趣，请问价格还能优惠一些吗？"],
      ["直接出价", offer && `您好，¥${result.suggestedPrice} 可以出吗？想先确认一下商品情况和配件清单。`],
      ["包邮商量", "您好，请问这个价格包含运费吗？如果不含，可以商量一下包邮吗？"],
      ["同城自提", "您好，方便同城验货自提吗？如果自提，价格能优惠多少？"]
    ].filter(([, text]) => text);
  }

  function compareSellerPrice(price, suggested) {
    if (!Number.isFinite(price) || !Number.isFinite(suggested) || price <= 0 || suggested <= 0) return "";
    const suggestedCents = Math.round(suggested * 100);
    if (!suggestedCents) return "";
    const difference = Math.round(price * 100) - suggestedCents;
    if (!difference) return "当前标价与建议挂牌价相同";
    const percent = (Math.abs(difference) * 100 / suggestedCents).toFixed(1);
    return difference > 0
      ? `当前标价高于建议挂牌价 ${percent}% · 建议下调 ¥${difference / 100}`
      : `当前标价低于建议挂牌价 ${percent}% · 可尝试上调 ¥${Math.abs(difference) / 100}`;
  }

  function sellerGoalLabel(goal) {
    return ({ fast: "快速出手", balanced: "均衡定价", high: "尽量卖高" })[goal] || "均衡定价";
  }

  function parseManualSamples(rawText) {
    const lines = String(rawText || "").replace(/\r\n?/g, "\n").split("\n");
    const samples = [];
    const errors = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line) continue;
      const match = line.match(/^(.*?)[\s,，:：\-—]*(?:¥|￥|RMB|CNY)?\s*([0-9][0-9,，]*(?:\.[0-9]{1,2})?)\s*元?\s*$/i);
      if (!match) {
        errors.push(`第 ${index + 1} 行未识别到价格`);
        continue;
      }
      const price = Number(match[2].replace(/[,，]/g, ""));
      if (!Number.isFinite(price) || price <= 0 || price > 100000000) {
        errors.push(`第 ${index + 1} 行价格无效`);
        continue;
      }
      if (samples.length >= 5) {
        errors.push("最多使用前 5 条有效样本");
        break;
      }
      const note = match[1].replace(/\s+/g, " ").trim().slice(0, 160) || "未注明成色/规格";
      samples.push({ note, price });
    }
    let summary = null;
    if (samples.length) {
      const prices = samples.map((item) => item.price).sort((a, b) => a - b);
      const count = prices.length;
      const mid = Math.floor(count / 2);
      const cents = (index) => Math.round(prices[index] * 100);
      const median = Math.round((cents(mid) + cents(Math.floor((count - 1) / 2))) / 2) / 100;
      summary = { count, min: prices[0], max: prices[count - 1], median };
    }
    return { samples, errors, summary };
  }

  globalThis.XianzhiPageUtils = Object.freeze({
    customOffer,
    negotiationOptions,
    comparePrice,
    compareSellerPrice,
    sellerGoalLabel,
    parseManualSamples,
    toPrice,
    chooseBestPrice,
    normalizeImageUrl,
    countUniqueImageUrls,
    normalizePageTitle,
    trimRecommendationText,
    extractLabeledAttributes
  });
})();
