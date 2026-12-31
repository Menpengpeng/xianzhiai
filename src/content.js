(() => {
  const ROOT_ID = "xianzhi-ai-extension-root";
  const PRODUCT_URL_PATTERN = /\/item(?:\/|\.|$)/i;
  const pageUtils = globalThis.XianzhiPageUtils;
  let app = null;
  let lastKey = productKey();
  let routeTimer;

  function productKey() {
    const url = new URL(location.href);
    return JSON.stringify([url.pathname, url.searchParams.get("id")]);
  }

  function unmountApp() {
    if (!app) return;
    if (app.requestId) {
      void send({ type: "CANCEL_ANALYSIS", requestId: app.requestId }).catch(() => {});
    }
    app.host.remove();
    app = null;
  }

  function send(message) {
    return chrome.runtime.sendMessage(message).then((response) => {
      if (!response?.ok) throw new Error(response?.error || "扩展操作失败");
      return response;
    });
  }

  function clean(value, limit = 5000) {
    return String(value || "")
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[已隐藏邮箱]")
      .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, "[已隐藏手机号]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, limit);
  }

  function meta(name) {
    return document.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.content || "";
  }

  function findProductJsonLd() {
    const nodes = document.querySelectorAll('script[type="application/ld+json"]');
    const products = [];
    for (const node of nodes) {
      try {
        const parsed = JSON.parse(node.textContent || "{}");
        const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
        while (queue.length) {
          const current = queue.shift();
          if (!current || typeof current !== "object") continue;
          const type = Array.isArray(current["@type"]) ? current["@type"] : [current["@type"]];
          if (type.some((item) => /product/i.test(String(item)))) products.push(current);
          if (Array.isArray(current["@graph"])) queue.push(...current["@graph"]);
        }
      } catch {
        // 忽略页面中无效的结构化数据。
      }
    }
    const itemId = new URL(location.href).searchParams.get("id") || location.pathname.match(/^\/item\/(\d+)\/?$/)?.[1];
    const pageTitle = pageUtils?.normalizePageTitle(document.title) || "";

    return products
      .map((product) => {
        const offer = Array.isArray(product.offers) ? product.offers[0] : product.offers || {};
        const name = clean(product.name, 300);
        const ids = [product.url, product["@id"], offer.url].map((value) => {
          if (typeof value !== "string") return null;
          try {
            const url = new URL(value, location.origin);
            if (!PRODUCT_URL_PATTERN.test(url.pathname)) return null;
            return url.searchParams.get("id") || url.pathname.match(/^\/item\/(\d+)\/?$/)?.[1];
          } catch {
            return null;
          }
        }).filter(Boolean);
        if (itemId && ids.length && !ids.includes(itemId)) return null;
        let score = 0;
        if (/^(?:为你推荐|猜你喜欢|相关推荐|相似推荐)$/.test(name)) score -= 200;
        if (itemId && ids.includes(itemId)) score += 120;
        if (name && pageTitle && (pageTitle.includes(name) || name.includes(pageTitle))) score += 80;
        score += Math.min(clean(product.description, 1000).length, 400) / 20;
        score += Math.min(structuredImageCount(product), 20) * 3;
        return { product, score };
      })
      .filter(Boolean)
      .sort((left, right) => right.score - left.score)[0]?.product || {};
  }

  function firstVisibleText(selectors, limit = 500) {
    for (const selector of selectors) {
      const candidates = document.querySelectorAll(selector);
      for (const element of candidates) {
        const text = clean(element.textContent, limit);
        const rect = element.getBoundingClientRect();
        if (text && rect.width > 0 && rect.height > 0) return text;
      }
    }
    return "";
  }

  function findProductPrice(offer) {
    const candidates = [
      { value: offer?.price, allowBare: true, score: 40, priceLike: true },
      { value: meta("product:price:amount"), allowBare: true, score: 35, priceLike: true }
    ];
    const visited = new Set();

    function addElement(element, extraScore = 0) {
      if (!(element instanceof HTMLElement) || visited.has(element)) return;
      visited.add(element);
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number(style.opacity) === 0 ||
        rect.width <= 0 ||
        rect.height <= 0
      ) return;

      const text = clean(element.textContent, 220);
      if (!text) return;
      const marker = [
        element.id,
        typeof element.className === "string" ? element.className : "",
        element.getAttribute("data-testid"),
        element.getAttribute("aria-label")
      ].filter(Boolean).join(" ");
      const priceLike = /price|amount|售价|价格|现价/i.test(marker);
      const descendantFontSizes = Array.from(
        element.querySelectorAll("strong, b, em, span")
      )
        .slice(0, 16)
        .map((child) => Number.parseFloat(getComputedStyle(child).fontSize))
        .filter(Number.isFinite);
      candidates.push({
        text,
        allowBare: priceLike,
        priceLike,
        fontSize: Math.max(Number.parseFloat(style.fontSize) || 0, ...descendantFontSizes),
        score:
          extraScore +
          (element.closest("main, [role='main']") ? 15 : 0) +
          (element.closest("header, nav, footer") ? -40 : 0)
      });
    }

    function visibleRect(element) {
      if (!(element instanceof HTMLElement)) return null;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number(style.opacity) === 0 ||
        rect.width <= 0 ||
        rect.height <= 0
      ) return null;
      return { rect, style };
    }

    const currencyElements = [];
    const numberElements = [];
    for (const element of document.querySelectorAll("span, strong, b, em, i, div")) {
      if (currencyElements.length >= 60 && numberElements.length >= 160) break;
      if (element.children.length) continue;
      const text = element.textContent.trim();
      const currency = currencyElements.length < 60 && /^[¥￥]$/.test(text);
      const number = numberElements.length < 160 && /^\d[\d,]*(?:\.\d{1,2})?$/.test(text);
      if ((!currency && !number) || element.closest("header, nav, footer")) continue;
      const view = visibleRect(element);
      if (!view) continue;
      if (currency) currencyElements.push({ view, text });
      else if (Number.parseFloat(view.style.fontSize) >= 20) numberElements.push({ view, text });
    }

    for (const numberItem of numberElements) {
      const numberRect = numberItem.view.rect;
      const numberCenterY = numberRect.top + numberRect.height / 2;
      let nearest = null;
      for (const currencyItem of currencyElements) {
        const currencyRect = currencyItem.view.rect;
        const currencyCenterY = currencyRect.top + currencyRect.height / 2;
        const verticalDistance = Math.abs(numberCenterY - currencyCenterY);
        const horizontalGap = numberRect.left - currencyRect.right;
        if (
          verticalDistance > Math.max(18, numberRect.height * 0.75) ||
          horizontalGap < -12 ||
          horizontalGap > 90
        ) continue;
        const distance = verticalDistance + Math.abs(horizontalGap);
        if (!nearest || distance < nearest.distance) {
          nearest = { currencyItem, distance };
        }
      }
      if (!nearest) continue;
      candidates.push({
        text: `${nearest.currencyItem.text}${numberItem.text}`,
        priceLike: true,
        fontSize: Number.parseFloat(numberItem.view.style.fontSize),
        score: 150
      });
    }

    document
      .querySelectorAll(
        '[class*="price" i], [id*="price" i], [data-testid*="price" i], [aria-label*="价格"], [aria-label*="售价"]'
      )
      .forEach((element) => addElement(element, 35));

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    let currencyNodes = 0;
    while ((node = walker.nextNode()) && currencyNodes < 80) {
      if (!/[¥￥]|(?:\d[\d,.]*)\s*元/.test(node.nodeValue || "")) continue;
      currencyNodes += 1;
      let element = node.parentElement;
      for (let level = 0; element && level < 8; level += 1) {
        if (/^(?:BODY|HTML)$/.test(element.tagName)) break;
        addElement(element, 30 - level * 5);
        element = element.parentElement;
      }
    }

    return pageUtils?.chooseBestPrice(candidates) ?? null;
  }

  function imageSource(image) {
    return (
      image.currentSrc ||
      image.src ||
      image.getAttribute("data-src") ||
      image.getAttribute("data-lazy-src") ||
      ""
    );
  }

  function imageCountIn(root) {
    if (!root) return 0;
    return pageUtils?.countUniqueImageUrls(
      Array.from(root.querySelectorAll("img")).map(imageSource)
    ) ?? 0;
  }

  function markerFor(element) {
    return [
      element?.id,
      typeof element?.className === "string" ? element.className : "",
      element?.getAttribute?.("data-testid"),
      element?.getAttribute?.("aria-label")
    ].filter(Boolean).join(" ");
  }

  function isNonProductImageArea(element) {
    if (!element) return true;
    if (element.closest("header, nav, footer")) return true;
    return /recommend|guess|similar|related|avatar|logo|icon|comment|seller|user|search|推荐|猜你喜欢|相似/i.test(
      markerFor(element.closest("[class], [id], [data-testid]") || element)
    );
  }

  function structuredImageCount(jsonLd) {
    const values = [];
    const queue = Array.isArray(jsonLd?.image) ? [...jsonLd.image] : [jsonLd?.image];
    for (const item of queue) {
      if (typeof item === "string") values.push(item);
      else if (item && typeof item === "object") {
        values.push(item.url, item.contentUrl, item.thumbnailUrl);
      }
    }
    return pageUtils?.countUniqueImageUrls(values) ?? 0;
  }

  function findProductImageCount(jsonLd) {
    const structuredCount = structuredImageCount(jsonLd);
    const images = Array.from(document.images).filter((image) => {
      if (!imageSource(image) || isNonProductImageArea(image)) return false;
      const rect = image.getBoundingClientRect();
      const style = getComputedStyle(image);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        rect.width >= 60 &&
        rect.height >= 60
      );
    });
    const hero = images
      .map((image) => {
        const rect = image.getBoundingClientRect();
        return { image, area: rect.width * rect.height };
      })
      .sort((left, right) => right.area - left.area)[0]?.image;
    if (!hero) return structuredCount;

    const roots = new Set();
    document
      .querySelectorAll(
        '[class*="gallery" i], [class*="carousel" i], [class*="swiper" i], [class*="slider" i], [class*="thumb" i], [class*="image-list" i], [class*="imagelist" i], [class*="picture-list" i], [data-testid*="gallery" i]'
      )
      .forEach((element) => roots.add(element));
    let ancestor = hero.parentElement;
    for (let level = 0; ancestor && level < 8; level += 1) {
      if (/^(?:MAIN|BODY|HTML)$/.test(ancestor.tagName)) break;
      roots.add(ancestor);
      ancestor = ancestor.parentElement;
    }

    let best = { count: structuredCount, score: structuredCount ? 20 : 0 };
    for (const root of roots) {
      if (!(root instanceof HTMLElement) || isNonProductImageArea(root)) continue;
      const count = imageCountIn(root);
      if (!count || count > 30) continue;
      const marker = markerFor(root);
      const containsHero = root.contains(hero);
      let score = Math.min(count, 20) * 5;
      if (containsHero) score += 35;
      if (/gallery|carousel|swiper|slider|thumb|image-list|imagelist|picture-list/i.test(marker)) {
        score += 45;
      }
      const textLength = clean(root.textContent, 1600).length;
      if (textLength <= 400) score += 12;
      else if (textLength > 1200) score -= 30;
      if (count > 20) score -= 45;
      if (score > best.score) best = { count, score };
    }
    return best.count || structuredCount;
  }

  function extractProduct() {
    const jsonLd = findProductJsonLd();
    const offer = Array.isArray(jsonLd.offers) ? jsonLd.offers[0] : jsonLd.offers || {};
    const productRoot = document.querySelector("main") || document.body;
    const productText = pageUtils?.trimRecommendationText(productRoot?.innerText || "") || "";
    const pageTitle = pageUtils?.normalizePageTitle(document.title) || "";
    const socialTitle = pageUtils?.normalizePageTitle(meta("og:title")) || "";
    const structuredTitle = clean(jsonLd.name, 300);
    const visibleTitle = firstVisibleText(["h1", "[class*='title']", "[class*='Title']"], 300);
    const title = clean(
      [pageTitle, socialTitle, structuredTitle, visibleTitle].find(
        (candidate) => candidate && !/^(?:为你推荐|猜你喜欢|相关推荐|相似推荐)$/.test(candidate)
      ),
      300
    );
    const description = clean(
      jsonLd.description ||
      meta("og:description") ||
      firstVisibleText(
        ["[class*='description']", "[class*='desc']", "[class*='detail']"],
        5000
      ) ||
      productText,
      5000
    );
    const price = findProductPrice(offer);
    const labeledAttributes = pageUtils?.extractLabeledAttributes(productText) || "";
    const selectedAttributes = Array.from(
      document.querySelectorAll(
        "[class*='attribute'], [class*='parameter'], [class*='spec'], [class*='sku']"
      )
    )
      .slice(0, 20)
      .map((element) => element.textContent)
      .join(" · ");
    const attributes = clean(
      [labeledAttributes, selectedAttributes].filter(Boolean).join(" · "),
      2500
    );
    const mainText = clean(productText, 5000);
    const imageCount = findProductImageCount(jsonLd);

    return {
      title,
      description,
      price,
      currency: offer.priceCurrency || "CNY",
      category: clean(jsonLd.category, 120),
      attributes,
      visibleSummary: mainText,
      imageCount: Math.min(imageCount, 30)
    };
  }

  function looksLikeProductPage() {
    return PRODUCT_URL_PATTERN.test(location.pathname) || Boolean(meta("product:price:amount"));
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function formatMoney(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "信息不足";
    return `¥${Number(value).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      textarea.remove();
    }
  }

  function setupPhotos(query, notify) {
    const panel = query("#xz-photos");
    const choices = query("#xz-photo-choices");
    const selected = new Map();
    const status = query("#xz-photo-status");
    let busy = false;

    async function add(source, key) {
      if (busy) return;
      if (selected.has(key)) return notify("已选中这张图片");
      if (selected.size >= 3) return notify("最多选择 3 张图片");
      busy = true;
      status.textContent = "正在处理图片…";
      let bitmap;
      try {
        if (typeof source === "string") {
          const image = new Image();
          image.crossOrigin = "anonymous";
          image.referrerPolicy = "no-referrer";
          image.src = source;
          const timeout = window.setTimeout(() => image.removeAttribute("src"), 10000);
          try {
            await image.decode();
          } finally {
            window.clearTimeout(timeout);
          }
          bitmap = await createImageBitmap(image);
        } else {
          if (!["image/jpeg", "image/png", "image/webp"].includes(source.type) || source.size > 10 * 1024 * 1024) {
            return notify("请选择 10 MB 以内的 JPG、PNG 或 WebP 图片");
          }
          bitmap = await createImageBitmap(source);
        }
        const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
        const canvas = element("canvas");
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext("2d");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL("image/jpeg", 0.82);
        if (data.length > 1600000) return notify("图片过大，请选择更小的图片");
        const button = element("button", "xz-photo", "移除");
        button.type = "button";
        // 将本地预览隔离在封闭的影子根中，避免页面直接读取像素。
        const preview = element("span");
        canvas.style.cssText = "display:block;width:100%;height:80px;object-fit:contain";
        preview.attachShadow({ mode: "closed" }).append(canvas);
        button.prepend(preview);
        button.onclick = () => {
          selected.delete(key);
          button.remove();
          updateCount();
        };
        selected.set(key, data);
        query("#xz-selected").append(button);
      } catch {
        notify("图片无法读取，请改选本地图片");
      } finally {
        bitmap?.close();
        busy = false;
        updateCount();
      }
    }

    function updateCount() {
      status.textContent = selected.size ? `已选 ${selected.size} / 3 张` : "默认仅文字";
    }

    panel.addEventListener("toggle", () => {
      if (!panel.open) return;
      choices.replaceChildren();
      const seen = new Set();
      for (const image of document.images) {
        if (isNonProductImageArea(image) || image.naturalWidth < 100 || image.naturalHeight < 100) continue;
        const src = imageSource(image);
        const key = pageUtils.normalizeImageUrl(src);
        if (!/^https:\/\//i.test(src) || !key || seen.has(key)) continue;
        seen.add(key);
        const button = element("button", "xz-photo");
        button.type = "button";
        button.setAttribute("aria-label", `选择页面图片 ${seen.size}`);
        const thumb = element("canvas");
        const ratio = Math.min(1, 200 / Math.max(image.naturalWidth, image.naturalHeight));
        thumb.width = Math.max(1, Math.round(image.naturalWidth * ratio));
        thumb.height = Math.max(1, Math.round(image.naturalHeight * ratio));
        thumb.getContext("2d").drawImage(image, 0, 0, thumb.width, thumb.height);
        button.append(thumb);
        button.onclick = () => add(src, key);
        choices.append(button);
        if (seen.size >= 12) break;
      }
    });
    query("#xz-local-photo").onclick = () => {
      const input = element("input");
      input.type = "file";
      input.accept = "image/jpeg,image/png,image/webp";
      input.onchange = () => {
        const file = input.files[0];
        if (file) void add(file, file);
      };
      input.click();
    };
    return {
      get busy() { return busy; },
      values: () => Array.from(selected.values()),
      lock(locked) { panel.inert = locked; }
    };
  }

  function mountApp(publicSettings) {
    if (document.getElementById(ROOT_ID)) return app;

    const host = document.createElement("div");
    host.id = ROOT_ID;
    const shadow = host.attachShadow({ mode: "open" });
    const stylesheet = document.createElement("link");
    stylesheet.rel = "stylesheet";
    stylesheet.href = chrome.runtime.getURL("src/content-ui.css");
    shadow.appendChild(stylesheet);

    const shell = document.createElement("div");
    shell.className = "xz-shell";
    shell.innerHTML = `
      <button type="button" class="xz-entry" id="xz-entry" aria-label="打开闲值 AI 估价">
        <span class="xz-entry-logo" aria-hidden="true">闲</span>
        <span id="xz-entry-label">AI 估价</span>
        <span id="xz-drop" hidden></span>
      </button>
      <aside class="xz-drawer" id="xz-drawer" aria-label="闲值 AI 估价侧栏" aria-hidden="true" inert>
        <header class="xz-header">
          <span class="xz-logo" aria-hidden="true">闲</span>
          <span class="xz-brand"><strong>闲值 AI</strong><small>第三方 AI 助手 · 非闲鱼官方</small></span>
          <span class="xz-header-actions">
            <button type="button" class="xz-icon-button" id="xz-settings" aria-label="打开插件设置">⚙</button>
            <button type="button" class="xz-icon-button" id="xz-close" aria-label="关闭侧栏">×</button>
          </span>
        </header>
        <main class="xz-body">
          <section class="xz-card xz-product" aria-label="当前商品">
            <span class="xz-product-thumb" aria-hidden="true">闲</span>
            <span class="xz-product-copy">
              <strong id="xz-product-title">正在识别商品…</strong>
              <small id="xz-product-meta"></small>
            </span>
            <span class="xz-success" id="xz-product-status">读取中</span>
          </section>

          <section id="xz-watch" class="xz-card" hidden>
            <span id="xz-watch-price" role="status"></span>
            <button type="button" id="xz-watch-toggle" disabled>收藏商品</button>
          </section>
          <section class="xz-card xz-provider">
            <label for="xz-provider">本次使用</label>
            <select id="xz-provider" aria-label="模型提供商"></select>
          </section>

          <section class="xz-card xz-mode-card" aria-label="分析模式">
            <div class="xz-mode-tabs" role="radiogroup" aria-label="买家或卖家模式">
              <button type="button" class="xz-mode-tab is-active" data-mode="buyer" role="radio" aria-checked="true">买家估价</button>
              <button type="button" class="xz-mode-tab" data-mode="seller" role="radio" aria-checked="false">卖家挂牌</button>
            </div>
            <div class="xz-provider xz-hidden" id="xz-seller-goal-row">
              <label for="xz-seller-goal">挂牌目标</label>
              <select id="xz-seller-goal" aria-label="卖家挂牌目标">
                <option value="fast">快速出手</option>
                <option value="balanced" selected>均衡定价</option>
                <option value="high">尽量卖高</option>
              </select>
            </div>
          </section>

          <section class="xz-callout xz-hidden" id="xz-setup-callout">
            <strong>先完成模型配置</strong>
            <span>API Key 仅保存在当前浏览器，模型请求不经过插件后端。</span>
            <button type="button" class="xz-secondary" id="xz-open-options">打开设置</button>
          </section>

          <details class="xz-details">
            <summary>补充商品信息</summary>
            <label for="xz-supplemental">可填写配件、维修史、电池健康等页面未展示的信息</label>
            <textarea id="xz-supplemental" rows="3" maxlength="2000" placeholder="例如：带原装电源，无维修，硬盘健康度 92%"></textarea>
          </details>

          <details class="xz-details" id="xz-samples-panel">
            <summary>同类商品样本　<span id="xz-sample-status">可选</span></summary>
            <label for="xz-samples">每行一条“成色或配置说明 + 价格”（最多 5 条），仅发给本次模型参考</label>
            <textarea id="xz-samples" rows="3" maxlength="1000" placeholder="例如：&#10;95新带盒无修 3800&#10;9成新单机 3500"></textarea>
            <div id="xz-sample-preview" class="xz-sample-preview" role="status" aria-live="polite"></div>
          </details>

          <details class="xz-details" id="xz-photos">
            <summary>图片估价　<span id="xz-photo-status">默认仅文字</span></summary>
            <p>请选择支持图片的模型。点击页面图片或添加本地图片，最多 3 张。请避开人脸、地址等隐私信息。</p>
            <div id="xz-photo-choices"></div>
            <button type="button" class="xz-secondary" id="xz-local-photo">添加本地图片</button>
            <div id="xz-selected" aria-label="将发送的图片"></div>
          </details>
          <button type="button" class="xz-primary" id="xz-analyze">开始估价</button>
          <button type="button" class="xz-secondary xz-hidden" id="xz-cancel-analysis">取消分析</button>
          <div class="xz-status" id="xz-status" role="status" aria-live="polite"></div>
          <section class="xz-card xz-progress xz-hidden" id="xz-progress">
            <strong id="xz-stage">等待模型响应</strong>
            <span id="xz-elapsed"></span>
            <div id="xz-preview"></div>
          </section>

          <section class="xz-card xz-empty-result" id="xz-result" aria-live="polite">
            <strong>准备就绪</strong>
            <span>点击“开始估价”后，将由你选择的模型生成价格建议和风险提示。</span>
          </section>

          <button type="button" class="xz-secondary" id="xz-history">收藏、估价记录与对比 →</button>
          <p class="xz-disclaimer" id="xz-disclaimer">AI 建议仅供参考，不代表实时成交价或鉴定结论。</p>
        </main>

        <div class="xz-close-layer xz-hidden" id="xz-close-layer" role="dialog" aria-modal="true" aria-labelledby="xz-close-title">
          <section class="xz-close-dialog">
            <span class="xz-close-title"><strong id="xz-close-title">关闭闲值 AI</strong><small>选择关闭范围，禁用后可从扩展设置重新开启。</small></span>
            <fieldset>
              <legend class="xz-sr-only">关闭范围</legend>
              <label class="xz-radio"><input type="radio" name="xz-close-scope" value="session" checked><span>本次关闭<small>再次访问商品页时恢复</small></span></label>
              <label class="xz-radio"><input type="radio" name="xz-close-scope" value="site"><span>当前网站禁用<small>可从扩展菜单或设置页开启</small></span></label>
              <label class="xz-radio"><input type="radio" name="xz-close-scope" value="always"><span>永久禁用<small>可从扩展菜单或设置页开启</small></span></label>
            </fieldset>
            <span class="xz-close-actions">
              <button type="button" class="xz-secondary" id="xz-close-cancel">取消</button>
              <button type="button" class="xz-primary" id="xz-close-save">保存</button>
            </span>
          </section>
        </div>

        <div class="xz-reward-layer xz-hidden" id="xz-reward-layer" role="dialog" aria-modal="true" aria-labelledby="xz-reward-title" aria-describedby="xz-reward-description">
          <section class="xz-reward-dialog">
            <span class="xz-reward-title">
              <span><strong id="xz-reward-title">赞赏作者</strong><small id="xz-reward-description">如果闲值 AI 对你有帮助，欢迎请作者吃颗糖。</small></span>
              <button type="button" class="xz-reward-close" id="xz-reward-close" aria-label="关闭赞赏码">×</button>
            </span>
            <img class="xz-reward-code" src="${chrome.runtime.getURL("assets/reward-code.png")}" alt="作者微信赞赏码">
            <small class="xz-reward-thanks">感谢你的支持，每一份赞赏都会帮助插件继续完善。</small>
          </section>
        </div>
      </aside>
      <div class="xz-toast" id="xz-toast" role="status" aria-live="polite"></div>
    `;
    shadow.appendChild(shell);
    document.documentElement.appendChild(host);

    const state = {
      host,
      shadow,
      shell,
      publicSettings,
      key: productKey(),
      product: null,
      result: null,
      mode: "buyer",
      resultMode: null,
      providerName: "",
      requestId: null,
      analyzing: false
    };

    const query = (selector) => shadow.querySelector(selector);
    const drawer = query("#xz-drawer");
    const entry = query("#xz-entry");
    const resultRoot = query("#xz-result");
    const providerSelect = query("#xz-provider");
    const closeLayer = query("#xz-close-layer");
    const rewardLayer = query("#xz-reward-layer");
    const sellerGoalRow = query("#xz-seller-goal-row");
    const sellerGoalSelect = query("#xz-seller-goal");
    const samplesInput = query("#xz-samples");
    const samplePreview = query("#xz-sample-preview");
    const sampleStatus = query("#xz-sample-status");
    const modeButtons = Array.from(shadow.querySelectorAll(".xz-mode-tab"));
    let rewardReturnFocus = null;

    function actionLabel() {
      const isSeller = state.mode === "seller";
      if (state.result && state.resultMode === state.mode) {
        return isSeller ? "重新生成挂牌建议" : "重新估价";
      }
      return isSeller ? "生成挂牌建议" : "开始估价";
    }

    function updateSamplePreview() {
      const parsed = pageUtils.parseManualSamples(samplesInput.value);
      sampleStatus.textContent = parsed.samples.length ? `已识别 ${parsed.samples.length} / 5 条` : "可选";
      const lines = [];
      if (parsed.summary) {
        const { count, min, max, median } = parsed.summary;
        lines.push(count === 1
          ? `样本标价 ${formatMoney(median)}`
          : `已识别 ${count} 条 · ${formatMoney(min)}–${formatMoney(max)} · 中位 ${formatMoney(median)}`);
      }
      if (parsed.errors.length) lines.push(parsed.errors.join("；"));
      samplePreview.textContent = lines.join(" · ");
      samplePreview.classList.toggle("is-error", parsed.errors.length > 0);
      return parsed;
    }

    function setMode(nextMode) {
      if (state.analyzing) return;
      state.mode = nextMode === "seller" ? "seller" : "buyer";
      for (const button of modeButtons) {
        const active = button.dataset.mode === state.mode;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-checked", String(active));
      }
      sellerGoalRow.classList.toggle("xz-hidden", state.mode !== "seller");
      query("#xz-analyze").textContent = actionLabel();
    }

    function toast(message) {
      const node = query("#xz-toast");
      node.textContent = message;
      node.classList.add("is-show");
      window.setTimeout(() => node.classList.remove("is-show"), 1800);
    }

    async function openOptions() {
      try {
        await send({ type: "OPEN_OPTIONS" });
      } catch {
        toast("无法打开设置，请点击浏览器工具栏中的闲值 AI 图标");
      }
    }

    const itemId = new URL(location.href).searchParams.get("id") || location.pathname.match(/^\/item\/(\d+)\/?$/)?.[1];
    const watchButton = query("#xz-watch-toggle");
    let favorite;
    let observedPrice = null;

    function showFavorite(item) {
      favorite = item;
      watchButton.textContent = item ? "取消收藏" : "收藏商品";
      watchButton.disabled = false;
      const drop = query("#xz-drop");
      const delta = item && observedPrice > 0 ? Math.round(item.initial * 100) - Math.round(observedPrice * 100) : 0;
      drop.hidden = delta <= 0;
      drop.textContent = delta > 0 ? `降了 ${formatMoney(delta / 100)}` : "";
      const change = observedPrice > 0 ? drop.textContent || (delta < 0 ? "已涨价" : "价格未变") : "等待识别标价";
      query("#xz-watch-price").textContent = item
        ? `收藏价 ${formatMoney(item.initial)} · ${change}`
        : "收藏后再次访问时提醒降价";
    }

    async function watch(action, product) {
      if (app !== state || state.key !== productKey()) return;
      try {
        const response = await send({
          type: "FAVORITES", action, id: itemId,
          product: product && { title: product.title, price: product.price }
        });
        if (app !== state || state.key !== productKey()) return;
        showFavorite(response.item);
        if (action === "get" && response.item) {
          // 只在已收藏商品上补读一次价格，避免每个详情页都扫描布局。
          window.setTimeout(() => {
            if (app !== state || state.key !== productKey() || !favorite) return;
            const current = extractProduct();
            observedPrice = current.price;
            showFavorite(favorite);
            if (current.title && current.price > 0) void watch("check", current);
          }, 1200);
        }
      } catch (error) {
        watchButton.disabled = false;
        if (action !== "check") toast(error.message);
      }
    }

    watchButton.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      watchButton.disabled = true;
      if (favorite) void watch("remove");
      else {
        renderProduct();
        void watch("save", state.product);
      }
    });

    function openDrawer() {
      if (!state.analyzing && !state.result) renderProduct();
      drawer.inert = false;
      drawer.classList.add("is-open");
      drawer.setAttribute("aria-hidden", "false");
      query("#xz-close").focus();
    }

    function closeDrawer() {
      entry.focus();
      drawer.inert = true;
      drawer.classList.remove("is-open");
      drawer.setAttribute("aria-hidden", "true");
    }

    function openReward(trigger) {
      rewardReturnFocus = trigger;
      rewardLayer.classList.remove("xz-hidden");
      query("#xz-reward-close").focus();
    }

    function closeReward() {
      rewardLayer.classList.add("xz-hidden");
      if (rewardReturnFocus?.isConnected) rewardReturnFocus.focus();
    }

    function renderProduct() {
      state.product = extractProduct();
      observedPrice = state.product.price;
      if (favorite) showFavorite(favorite);
      query("#xz-product-title").textContent = state.product.title || "未识别到商品标题";
      query("#xz-product-meta").textContent = [
        state.product.price === null ? "价格未识别" : `页面价 ${formatMoney(state.product.price)}`,
        state.product.imageCount ? `${state.product.imageCount} 张图片` : ""
      ].filter(Boolean).join(" · ");
      query("#xz-product-status").textContent = state.product.title ? "✓ 已识别" : "需补充";
      if (favorite && state.product.price > 0 && state.product.price !== favorite.latest) {
        void watch("check", state.product);
      }
    }

    function renderProviders() {
      const previous = providerSelect.value || state.publicSettings.activeProvider;
      providerSelect.replaceChildren();
      for (const provider of Object.values(state.publicSettings.providers)) {
        const option = document.createElement("option");
        option.value = provider.id;
        option.textContent = `${provider.name}${provider.configured ? ` · ${provider.model}` : " · 待配置"}`;
        providerSelect.appendChild(option);
      }
      providerSelect.value = state.publicSettings.providers[previous]
        ? previous
        : state.publicSettings.activeProvider;
      const configured = state.publicSettings.providers[providerSelect.value]?.configured;
      query("#xz-setup-callout").classList.toggle("xz-hidden", configured);
      query("#xz-analyze").disabled = !configured || state.analyzing;
    }

    function clearResult() {
      state.result = null;
      resultRoot.className = "xz-card xz-empty-result";
      resultRoot.replaceChildren(
        element("strong", "", "准备就绪"),
        element("span", "", "点击“开始估价”后，将由你选择的模型生成价格建议和风险提示。")
      );
      query("#xz-entry-label").textContent = "AI 估价";
    }

    function appendList(parent, title, values) {
      if (!values?.length) return;
      const section = element("section", "xz-result-section");
      section.appendChild(element("strong", "", title));
      const list = element("ul");
      for (const value of values) list.appendChild(element("li", "", value));
      section.appendChild(list);
      parent.appendChild(section);
    }

    function comparisonText(result) {
      return result.mode === "seller"
        ? pageUtils.compareSellerPrice(result.pagePrice, result.suggestedPrice)
        : pageUtils.comparePrice(result.pagePrice, result.suggestedPrice);
    }

    function resultCopyText(result) {
      const isSeller = result.mode === "seller";
      const range = result.priceRange.min === null || result.priceRange.max === null
        ? "信息不足"
        : `${formatMoney(result.priceRange.min)}–${formatMoney(result.priceRange.max)}`;
      return [
        `商品：${state.product.title || "未命名商品"}`,
        isSeller
          ? `AI 建议挂牌价（${pageUtils.sellerGoalLabel(result.goal)}）：${formatMoney(result.suggestedPrice)}`
          : `AI 建议价：${formatMoney(result.suggestedPrice)}`,
        `合理区间：${range}`,
        comparisonText(result),
        `判断：${result.verdict}（${result.confidence}置信度）`,
        result.summary,
        isSeller && result.pricingStrategy ? `挂牌策略：${result.pricingStrategy}` : "",
        isSeller && result.optimizedTitle ? `优化标题：${result.optimizedTitle}` : "",
        isSeller && result.optimizedDescription ? `优化描述：\n${result.optimizedDescription}` : "",
        result.factors.length ? `关键因素：\n- ${result.factors.join("\n- ")}` : "",
        result.risks.length ? `风险与缺失：\n- ${result.risks.join("\n- ")}` : "",
        result.questions.length ? `${isSeller ? "建议补齐信息" : "建议确认"}：\n- ${result.questions.join("\n- ")}` : "",
        result.disclaimer
      ].filter(Boolean).join("\n");
    }

    function renderComparisonCard(parent, heading, summary, footer) {
      if (!summary) return;
      const { count, min, max, median, difference } = summary;
      const section = element("div", "xz-verdict");
      const reference = count === 1 ? "该标价" : "中位价";
      const delta = Number.isFinite(difference)
        ? (difference === 0 ? `与${reference}持平`
          : `比${reference}${difference > 0 ? "高" : "低"} ${formatMoney(Math.abs(difference))}`)
        : "";
      section.append(
        element("strong", "", `${heading} · ${count} 件`),
        element("span", "", count === 1 ? `仅一条参考价 ${formatMoney(median)}`
          : `参考价 ${formatMoney(min)}–${formatMoney(max)} · 中位价 ${formatMoney(median)}`),
        element("span", "", (delta ? `当前页面价${delta}。` : "") + footer)
      );
      parent.appendChild(section);
    }

    function renderResult(result) {
      const isSeller = result.mode === "seller";
      state.result = result;
      state.resultMode = isSeller ? "seller" : "buyer";
      resultRoot.className = "xz-card xz-result";
      resultRoot.replaceChildren();

      const head = element("div", "xz-result-head");
      const priceBlock = element("span", "xz-price-block");
      priceBlock.append(
        element("small", "", isSeller
          ? `AI 建议挂牌价 · ${pageUtils.sellerGoalLabel(result.goal)}`
          : "AI 建议成交价"),
        element("strong", "", formatMoney(result.suggestedPrice))
      );
      head.append(
        priceBlock,
        element("span", "xz-confidence", `${result.confidence}置信度`)
      );
      resultRoot.appendChild(head);

      const range = element("div", "xz-range");
      range.append(
        element("span", "", isSeller ? "建议区间" : "合理区间"),
        element(
          "strong",
          "",
          result.priceRange.min === null || result.priceRange.max === null
            ? "信息不足"
            : `${formatMoney(result.priceRange.min)} – ${formatMoney(result.priceRange.max)}`
        )
      );
      resultRoot.appendChild(range);
      const comparison = comparisonText(result);
      if (comparison) resultRoot.appendChild(element("div", "xz-range", comparison));
      renderComparisonCard(
        resultRoot,
        "手动同类样本",
        result.manualComparison,
        "来自你本次填写的参考样本，请核对成色与配置差异。"
      );
      renderComparisonCard(
        resultRoot,
        "本地相似商品",
        result.localPrices,
        "仅参考近 24 小时本机估价记录，非成交价。"
      );

      const verdict = element("div", "xz-verdict");
      verdict.append(
        element("strong", "", `${isSeller ? "挂牌判断" : "价格判断"}：${result.verdict}`),
        element("span", "", result.summary)
      );
      resultRoot.appendChild(verdict);

      if (isSeller) {
        if (result.pricingStrategy) {
          const strategy = element("section", "xz-result-section");
          strategy.append(element("strong", "", "挂牌与调价策略"), element("div", "xz-range", result.pricingStrategy));
          resultRoot.appendChild(strategy);
        }
        if (result.optimizedTitle) {
          const titleBox = element("section", "xz-result-section");
          const titleHead = element("div", "xz-copy-head");
          const copyTitle = element("button", "xz-mini-copy", "复制标题");
          copyTitle.type = "button";
          copyTitle.addEventListener("click", async () => {
            await copyText(result.optimizedTitle);
            toast("优化标题已复制");
          });
          titleHead.append(element("strong", "", "优化标题"), copyTitle);
          titleBox.append(titleHead, element("div", "xz-copy-box", result.optimizedTitle));
          resultRoot.appendChild(titleBox);
        }
        if (result.optimizedDescription) {
          const descBox = element("section", "xz-result-section");
          const descHead = element("div", "xz-copy-head");
          const copyDesc = element("button", "xz-mini-copy", "复制文案");
          copyDesc.type = "button";
          copyDesc.addEventListener("click", async () => {
            await copyText(result.optimizedDescription);
            toast("优化文案已复制");
          });
          descHead.append(element("strong", "", "优化商品描述"), copyDesc);
          descBox.append(descHead, element("div", "xz-copy-box xz-pre", result.optimizedDescription));
          resultRoot.appendChild(descBox);
        }
        appendList(resultRoot, "定价依据", result.factors);
        appendList(resultRoot, "风险与缺失", result.risks);
        appendList(resultRoot, "建议补齐信息", result.questions);
        const copyButton = element("button", "xz-secondary", "复制完整挂牌建议");
        copyButton.type = "button";
        copyButton.addEventListener("click", async () => {
          await copyText(resultCopyText(result));
          toast("挂牌建议已复制");
        });
        resultRoot.appendChild(copyButton);
      } else {
        appendList(resultRoot, "关键依据", result.factors);
        appendList(resultRoot, "风险与缺失", result.risks);
        appendList(resultRoot, "建议向卖家确认", result.questions);

        const styles = pageUtils.negotiationOptions(result);
        const row = element("div", "xz-provider");
        const label = element("label", "", "议价方式");
        const select = element("select");
        select.id = label.htmlFor = "xz-negotiation";
        for (const [name] of styles) select.appendChild(element("option", "", name));
        const custom = element("option", "", "自定义出价");
        select.appendChild(custom);
        const target = element("input", "xz-target");
        target.inputMode = "decimal";
        target.placeholder = "输入心理价位（元）";
        target.setAttribute("aria-label", "心理价位（元）");
        target.autocomplete = "off";
        target.hidden = true;
        const preview = element("div", "xz-range", styles[0][1]);
        preview.setAttribute("aria-live", "polite");
        row.append(label, select);
        resultRoot.append(row, target, preview);
        const actions = element("div", "xz-result-actions");
        const negotiationButton = element("button", "xz-secondary", "复制议价话术");
        negotiationButton.type = "button";
        function updateOffer() {
          target.hidden = !custom.selected;
          const offer = custom.selected
            ? pageUtils.customOffer(target.value, result.pagePrice)
            : { text: styles[select.selectedIndex][1] };
          preview.textContent = offer.text || offer.error;
          negotiationButton.disabled = !offer.text;
        }
        target.addEventListener("input", updateOffer);
        select.addEventListener("change", () => {
          updateOffer();
          if (custom.selected) target.focus();
        });
        negotiationButton.addEventListener("click", async () => {
          await copyText(preview.textContent);
          toast("议价话术已复制");
        });
        const copyButton = element("button", "xz-secondary", "复制估价结果");
        copyButton.type = "button";
        copyButton.addEventListener("click", async () => {
          await copyText(resultCopyText(result));
          toast("估价结果已复制");
        });
        actions.append(negotiationButton, copyButton);
        resultRoot.appendChild(actions);
      }

      const rewardButton = element("button", "xz-reward-button", "♡ 赞赏作者");
      rewardButton.type = "button";
      rewardButton.setAttribute("aria-haspopup", "dialog");
      rewardButton.addEventListener("click", () => openReward(rewardButton));
      resultRoot.appendChild(rewardButton);

      query("#xz-disclaimer").textContent = `结果由 ${state.providerName} 生成。 ${result.disclaimer}`;
      query("#xz-entry-label").textContent = result.suggestedPrice === null
        ? (isSeller ? "查看挂牌建议" : "查看估价")
        : `${formatMoney(result.suggestedPrice)} ${isSeller ? "建议挂牌" : "建议价"}`;
    }

    const photos = setupPhotos(query, toast);

    async function startAnalysis() {
      if (state.analyzing || state.key !== productKey()) return;
      if (photos.busy) return toast("请等待图片处理完成");
      const providerId = providerSelect.value;
      if (!state.publicSettings.providers[providerId]?.configured) {
        query("#xz-setup-callout").classList.remove("xz-hidden");
        return;
      }
      const images = photos.values();
      const { model, baseUrl } = state.publicSettings.providers[providerId];
      if (images.length) {
        let destination;
        try {
          destination = new URL(baseUrl);
          if (!["http:", "https:"].includes(destination.protocol)) throw new Error();
        } catch {
          return toast("模型地址格式不正确，请检查设置中的 Base URL");
        }
        if (!window.confirm(
          `允许将已选的 ${images.length} 张图片发送到 ${destination.origin} 的 ${model} 模型吗？\n图片可能包含隐私信息并产生额外费用。取消后可移除图片。`
        )) return;
      }
      const mode = state.mode;
      const goal = sellerGoalSelect.value;
      const manualSamples = updateSamplePreview().samples;
      state.analyzing = true;
      photos.lock(true);
      for (const button of modeButtons) button.disabled = true;
      sellerGoalSelect.disabled = true;
      samplesInput.disabled = true;
      const requestId = crypto.randomUUID();
      state.requestId = requestId;
      const progress = query("#xz-progress");
      query("#xz-stage").textContent = "等待模型响应";
      query("#xz-preview").textContent = "";
      query("#xz-elapsed").textContent = "0 秒";
      const started = Date.now();
      const timer = window.setInterval(() => {
        query("#xz-elapsed").textContent = Math.floor((Date.now() - started) / 1000) + " 秒";
      }, 1000);
      progress.classList.remove("xz-hidden");
      resultRoot.classList.add("xz-hidden");
      providerSelect.disabled = true;
      const isCurrent = () => app === state && state.requestId === requestId && state.key === productKey();
      query("#xz-analyze").disabled = true;
      query("#xz-analyze").textContent = mode === "seller" ? "正在生成…" : "正在估价…";
      query("#xz-cancel-analysis").classList.remove("xz-hidden");
      query("#xz-status").textContent = mode === "seller"
        ? "正在生成挂牌策略与优化文案，模型服务可能产生少量费用。"
        : "正在读取商品并生成估价，模型服务可能产生少量费用。";
      query("#xz-entry-label").textContent = mode === "seller" ? "正在生成…" : "正在估价…";
      progress.scrollIntoView({ block: "nearest" });

      try {
        renderProduct();
        const response = await send({
          type: "ANALYZE",
          requestId: state.requestId,
          providerId,
          productKey: state.key,
          mode,
          goal,
          manualSamples,
          forceRefresh: Boolean(state.result && state.resultMode === mode),
          product: state.product,
          images,
          imageConsent: images.length ? { providerId, model, baseUrl } : undefined,
          supplemental: query("#xz-supplemental").value
        });
        if (!isCurrent()) return;
        state.providerName = response.providerName;
        renderResult({
          ...response.result,
          mode: response.mode || mode,
          goal: response.goal || goal,
          pagePrice: state.product.price,
          localPrices: response.comparison,
          manualComparison: response.manualComparison
        });
        if (!drawer.inert) query("#xz-status").scrollIntoView({ block: "start" });
        const doneLabel = mode === "seller" ? "挂牌建议已生成。" : "估价已完成。";
        query("#xz-status").textContent = response.cachedAt
          ? `已使用本地缓存（${new Date(response.cachedAt).toLocaleString("zh-CN")}），重新操作将请求模型。`
          : images.length ? `图文分析已完成（${images.length} 张图）。` : doneLabel;
      } catch (error) {
        if (!isCurrent()) return;
        query("#xz-status").textContent = error.message + (state.result ? " 下方保留上次结果。" : "");
        query("#xz-entry-label").textContent = state.result ? "查看上次结果" : "AI 估价";
        toast(error.message);
      } finally {
        window.clearInterval(timer);
        progress.classList.add("xz-hidden");
        query("#xz-preview").textContent = "";
        resultRoot.classList.remove("xz-hidden");
        providerSelect.disabled = false;
        for (const button of modeButtons) button.disabled = false;
        sellerGoalSelect.disabled = false;
        samplesInput.disabled = false;
        state.analyzing = false;
        photos.lock(false);
        state.requestId = null;
        query("#xz-analyze").disabled = false;
        query("#xz-analyze").textContent = actionLabel();
        query("#xz-cancel-analysis").classList.add("xz-hidden");
        renderProviders();
      }
    }

    entry.addEventListener("click", openDrawer);
    for (const button of modeButtons) {
      button.addEventListener("click", () => setMode(button.dataset.mode));
    }
    samplesInput.addEventListener("input", updateSamplePreview);
    query("#xz-history").addEventListener("click", () => {
      void send({ type: "OPEN_HISTORY" }).catch((error) => toast(error.message));
    });
    query("#xz-close").addEventListener("click", () => {
      closeLayer.classList.remove("xz-hidden");
      closeLayer.querySelector("input:checked")?.focus();
    });
    query("#xz-close-cancel").addEventListener("click", () => {
      closeLayer.classList.add("xz-hidden");
      query("#xz-close").focus();
    });
    closeLayer.addEventListener("click", (event) => {
      if (event.target === closeLayer) {
        closeLayer.classList.add("xz-hidden");
        query("#xz-close").focus();
      }
    });
    query("#xz-reward-close").addEventListener("click", closeReward);
    rewardLayer.addEventListener("click", (event) => {
      if (event.target === rewardLayer) closeReward();
    });
    query("#xz-close-save").addEventListener("click", async () => {
      const scope = closeLayer.querySelector('input[name="xz-close-scope"]:checked')?.value || "session";
      if (scope !== "session") {
        await send({ type: "SET_CLOSE_SCOPE", scope, origin: location.origin });
      }
      if (app === state) unmountApp();
    });
    query("#xz-settings").addEventListener("click", () => void openOptions());
    query("#xz-open-options").addEventListener("click", () => void openOptions());
    query("#xz-analyze").addEventListener("click", (event) => {
      if (event.isTrusted) void startAnalysis();
    });
    query("#xz-cancel-analysis").addEventListener("click", async () => {
      if (!state.requestId) return;
      await send({ type: "CANCEL_ANALYSIS", requestId: state.requestId });
    });
    providerSelect.addEventListener("change", async () => {
      await send({ type: "SET_ACTIVE_PROVIDER", providerId: providerSelect.value });
      state.publicSettings.activeProvider = providerSelect.value;
      renderProviders();
    });
    shadow.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (!rewardLayer.classList.contains("xz-hidden")) {
        closeReward();
      } else if (!closeLayer.classList.contains("xz-hidden")) {
        closeLayer.classList.add("xz-hidden");
        query("#xz-close").focus();
      } else {
        closeDrawer();
      }
    });

    renderProviders();
    clearResult();
    app = state;
    if (/^\d{1,30}$/.test(itemId)) {
      query("#xz-watch").hidden = false;
      state.syncFavorites = (items) => showFavorite(items?.find((item) => item.id === itemId));
      void watch("get");
    }
    return state;
  }

  async function initialize({ forceOpen = false, reopen = false } = {}) {
    const key = productKey();
    if (app && app.key !== key) unmountApp();
    if (!looksLikeProductPage()) return;
    if (app?.host?.isConnected) {
      if (forceOpen) app.shadow.querySelector("#xz-entry")?.click();
      return;
    }
    try {
      const visibility = await send({ type: "GET_VISIBILITY", origin: location.origin });
      if (key !== productKey()) return;
      if (!visibility.visible && !forceOpen) return;
      if (!visibility.visible && forceOpen) {
        await send({ type: "REENABLE", scope: "all", origin: location.origin });
      }
      const response = await send({ type: "GET_PUBLIC_SETTINGS" });
      if (key !== productKey()) return;
      const mounted = mountApp(response.settings);
      if (forceOpen || reopen) mounted?.shadow.querySelector("#xz-entry")?.click();
    } catch {
      // 页面功能不应因扩展初始化失败而受影响。
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "ANALYSIS_PROGRESS") {
      if (app?.analyzing && app.requestId === message.requestId && app.key === productKey()) {
        const root = app.shadow;
        root.querySelector("#xz-stage").textContent = message.retry
          ? "正在重试估价" : message.summary ? "摘要预览 · 待校验" : "正在接收估价";
        root.querySelector("#xz-preview").textContent = message.summary || "";
      }
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "OPEN_PANEL") {
      void initialize({ forceOpen: true }).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (message?.type === "REFRESH_PRODUCT") {
      app?.shadow.querySelector("#xz-entry")?.click();
      sendResponse({ ok: true });
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.xianzhiFavorites) app?.syncFavorites?.(changes.xianzhiFavorites.newValue);
    if (area !== "local" || !changes.xianzhiSettings || !app) return;
    const current = app;
    void send({ type: "GET_PUBLIC_SETTINGS" }).then((response) => {
      if (current !== app) return;
      if (!response.settings.enabled || response.settings.disabledSites.includes(location.origin)) {
        unmountApp();
        return;
      }
      app.publicSettings = response.settings;
      const select = app.shadow.querySelector("#xz-provider");
      if (select) {
        select.replaceChildren();
        for (const provider of Object.values(response.settings.providers)) {
          const option = document.createElement("option");
          option.value = provider.id;
          option.textContent = `${provider.name}${provider.configured ? ` · ${provider.model}` : " · 待配置"}`;
          select.appendChild(option);
        }
        select.value = response.settings.activeProvider;
        const configured = response.settings.providers[select.value]?.configured;
        app.shadow.querySelector("#xz-setup-callout")?.classList.toggle("xz-hidden", configured);
        const analyzeButton = app.shadow.querySelector("#xz-analyze");
        if (analyzeButton) analyzeButton.disabled = !configured || app.analyzing;
      }
    }).catch(() => {});
  });

  function onRouteChange() {
    const key = productKey();
    if (key === lastKey) return;
    lastKey = key;
    const reopen = app?.shadow.querySelector("#xz-drawer")?.classList.contains("is-open");
    unmountApp();
    // 先移除旧商品，再给站点留出更新详情内容的时间。
    window.clearTimeout(routeTimer);
    routeTimer = window.setTimeout(() => void initialize({ reopen }), 300);
  }

  if (window.navigation) {
    window.navigation.addEventListener("currententrychange", onRouteChange);
  } else {
    window.setInterval(onRouteChange, 1500);
  }

  void initialize();
})();
