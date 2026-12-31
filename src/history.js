import { similarListings } from "./core.js";

const $ = (selector) => document.querySelector(selector);
const selected = new Set();
let entries = [];
let visible = [];
let expiryTimer;

function node(tag, text = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

const money = (value) => Number.isFinite(value) ? "¥" + value.toLocaleString("zh-CN") : "信息不足";
const title = (entry) => entry.product.title || "未命名商品";
const time = (entry) => new Date(entry.savedAt).toLocaleString("zh-CN");
const formatMode = (e) => {
  const parts = [];
  if (e.mode === "seller") {
    parts.push(`卖家挂牌 · ${XianzhiPageUtils.sellerGoalLabel(e.goal)}`);
  } else {
    parts.push(e.imageCount ? "买家图文" : "买家文字");
  }
  if (e.imageCount) parts.push(`${e.imageCount} 张图`);
  if (e.sampleCount) parts.push(`参考样本 ${e.sampleCount} 条`);
  return parts.join(" · ");
};
const fields = [
  ["商品", title],
  ["页面价", (e) => money(e.product.price)],
  ["建议价", (e) => money(e.result.suggestedPrice)],
  ["合理区间", ({ result: { priceRange: range } }) =>
    Number.isFinite(range.min) && Number.isFinite(range.max) ? money(range.min) + " – " + money(range.max) : "信息不足"],
  ["价差", (e) => e.mode === "seller"
    ? XianzhiPageUtils.compareSellerPrice(e.product.price, e.result.suggestedPrice)
    : XianzhiPageUtils.comparePrice(e.product.price, e.result.suggestedPrice)],
  ["判断", (e) => e.result.verdict + " · " + e.result.confidence + "置信度"],
  ["摘要", (e) => e.result.summary],
  ["挂牌策略", (e) => e.result.pricingStrategy || ""],
  ["优化标题", (e) => e.result.optimizedTitle || ""],
  ["优化描述", (e) => e.result.optimizedDescription || ""],
  ["关键依据", (e) => e.result.factors.join("\n")],
  ["风险提示", (e) => e.result.risks.join("\n")],
  ["待确认/补齐", (e) => e.result.questions.join("\n")],
  ["分析方式", formatMode],
  ["估价模型", (e) => e.model],
  ["估价时间", time]
];

function matchesMode(entry, mode) {
  if (mode === "all") return true;
  if (mode === "seller") return entry.mode === "seller";
  if (mode === "image") return entry.mode !== "seller" && Boolean(entry.imageCount);
  return entry.mode !== "seller" && !entry.imageCount;
}

function filterRecords() {
  const terms = $("#search").value.trim().toLowerCase().split(/\s+/);
  const mode = $("#mode").value;
  visible = entries.filter((entry) => {
    const text = [title(entry), entry.model].join(" ").toLowerCase();
    return matchesMode(entry, mode) && terms.every((term) => text.includes(term));
  });
  $("#records").replaceChildren(...visible.map(card));
  $("#empty").hidden = !entries.length || visible.length > 0;
  $("#export").disabled = !visible.length;
  $("#export").textContent = `导出筛选结果 CSV（${visible.length}）`;
  compare();
}

function csvCell(value) {
  let text = String(value ?? "");
  // 标题和模型输出来自外部，防止表格软件把它们当作公式执行。
  if (/^\s*[=+@＝＋＠－-]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function exportRecords() {
  const columns = [
    ["商品", title],
    ["页面价（元）", (e) => e.product.price],
    ["建议价（元）", (e) => e.result.suggestedPrice],
    ["区间下限（元）", (e) => e.result.priceRange.min],
    ["区间上限（元）", (e) => e.result.priceRange.max],
    ...fields.slice(4)
  ];
  const rows = [columns.map(([name]) => name), ...visible.map((entry) => columns.map(([, get]) => get(entry)))];
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
  const link = node("a");
  link.href = url;
  link.download = `xianzhi-estimates-${Date.now()}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function compare() {
  const chosen = entries.filter((e) => selected.has(e.key));
  $("#reset").disabled = !chosen.length;
  $("#clear").disabled = !entries.length;
  $("#status").textContent = entries.length
    ? `显示 ${visible.length} / ${entries.length} 条 · 已选 ${chosen.length} / 3`
    : "暂无记录。开启本地缓存后，新生成的估价会显示在这里。";
  for (const box of document.querySelectorAll("article input")) {
    box.checked = selected.has(box.value);
    box.disabled = !box.checked && chosen.length >= 3;
  }
  $("#comparison").replaceChildren();
  if (chosen.length < 2) return;
  const table = node("table");
  for (const [label, get] of fields) {
    const row = table.insertRow();
    row.append(node("th", label));
    for (const entry of chosen) row.append(node(get === title ? "th" : "td", get(entry) || "—"));
  }
  $("#comparison").append(table);
}

function card(entry) {
  const item = node("article");
  const info = node("div");
  const label = node("label");
  const box = node("input");
  box.type = "checkbox";
  box.value = entry.key;
  box.onchange = () => {
    if (box.checked) selected.add(entry.key);
    else selected.delete(entry.key);
    compare();
  };
  label.append(box, title(entry));
  info.append(label, node("small", time(entry) + " · " + entry.model + " · " + formatMode(entry)));
  const remove = node("button", "删除");
  remove.onclick = () => {
    if (confirm("删除该记录及对应缓存？")) refresh("DELETE_HISTORY", entry.key);
  };
  const details = node("details");
  details.append(node("summary", entry.mode === "seller" ? "查看挂牌建议详情" : "查看估价详情"));
  for (const [name, get] of fields.slice(3, -2)) {
    const value = get(entry);
    if (value) details.append(node("p", name + "　" + value));
  }
  const priceLabel = entry.mode === "seller" ? "建议挂牌" : "建议价";
  item.append(info, node("strong", `页面价 ${money(entry.product.price)}　${priceLabel} ${money(entry.result.suggestedPrice)}`), remove, details);
  const local = similarListings(entry, entries);
  if (local) {
    const { count, median } = local.summary;
    const button = node("button", `对比相似商品（${count} 件）`);
    button.onclick = () => {
      selected.clear();
      selected.add(entry.key);
      const nearest = local.matches.sort((a, b) =>
        Math.abs(a.product.price - entry.product.price) - Math.abs(b.product.price - entry.product.price));
      for (const other of nearest.slice(0, 2)) selected.add(other.key);
      compare();
      $("#comparison").scrollIntoView({ block: "start" });
    };
    const row = node("div");
    row.className = "similar";
    row.append(button, node("span", count === 1 ? `另一件标价 ${money(median)}` : `标价中位数 ${money(median)} · 自动勾选价格最接近的两件`));
    item.append(row);
  }
  return item;
}

async function refresh(type = "GET_HISTORY", key) {
  try {
    const response = await chrome.runtime.sendMessage({ type, key });
    if (!response?.ok) throw new Error(response?.error || "读取估价记录失败");
    entries = response.entries || [];
    for (const id of selected) {
      if (!entries.some((e) => e.key === id)) selected.delete(id);
    }
    filterRecords();
    clearTimeout(expiryTimer);
    if (entries.length) {
      const expiry = Math.min(...entries.map((e) => e.savedAt)) + 86400000;
      expiryTimer = setTimeout(() => refresh(), Math.max(1000, expiry - Date.now()));
    }
  } catch (error) {
    $("#status").textContent = error.message;
  }
}

function favoriteCard(item) {
  const card = node("article");
  const info = node("div");
  const link = node("a", item.title);
  link.href = "https://www.goofish.com/item?id=" + encodeURIComponent(item.id);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  info.append(link, node("small", "最近识别于 " + new Date(item.checkedAt).toLocaleString("zh-CN")));
  const delta = Math.round(item.initial * 100) - Math.round(item.latest * 100);
  const price = node("strong", `收藏价 ${money(item.initial)} · 最近 ${money(item.latest)}`);
  if (delta > 0) {
    price.className = "drop";
    price.append(" · 降了 " + money(delta / 100));
  }
  const remove = node("button", "取消收藏");
  remove.onclick = () => {
    if (confirm("取消收藏并删除该商品的价格记录？")) updateFavorites("remove", item.id);
  };
  card.append(info, price, remove);
  return card;
}

async function updateFavorites(action = "list", id) {
  try {
    const response = await chrome.runtime.sendMessage({ type: "FAVORITES", action, id });
    if (!response?.ok) throw new Error(response?.error || "读取收藏失败");
    if (action !== "list") return;
    const items = response.items;
    const drops = items.filter((item) => item.latest < item.initial).length;
    $("#favorites-heading").textContent = `我的收藏（${items.length}）` + (drops ? ` · ${drops} 件降价` : "");
    $("#clear-favorites").disabled = !items.length;
    $("#favorites").replaceChildren(...items.map(favoriteCard));
    if (!items.length) $("#favorites").textContent = "在商品侧栏点击“收藏商品”，即可跟踪价格。";
  } catch (error) {
    $("#favorites").textContent = error.message;
  }
}

$("#clear-favorites").onclick = () => {
  if (confirm("清空全部收藏和对应的价格记录？估价缓存将保留。")) updateFavorites("clear");
};
$("#search").oninput = filterRecords;
$("#mode").onchange = filterRecords;
$("#export").onclick = exportRecords;
$("#reset").onclick = () => {
  selected.clear();
  compare();
};
$("#clear").onclick = () => {
  if (confirm(`清空全部 ${entries.length} 条估价记录和本地缓存？包含筛选后未显示的记录。`)) refresh("CLEAR_CACHE");
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.xianzhiEstimates) refresh();
  if (area === "local" && changes.xianzhiFavorites) updateFavorites();
});
updateFavorites();
refresh();
