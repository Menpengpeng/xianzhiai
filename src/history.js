const $ = (selector) => document.querySelector(selector);
const selected = new Set();
let entries = [];
let expiryTimer;

function node(tag, text = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

const money = (value) => Number.isFinite(value) ? "¥" + value.toLocaleString("zh-CN") : "信息不足";
const title = (entry) => entry.product.title || "未命名商品";
const time = (entry) => new Date(entry.savedAt).toLocaleString("zh-CN");
const fields = [
  ["商品", title],
  ["页面价", (e) => money(e.product.price)],
  ["建议价", (e) => money(e.result.suggestedPrice)],
  ["合理区间", ({ result: { priceRange: range } }) =>
    Number.isFinite(range.min) && Number.isFinite(range.max) ? money(range.min) + " – " + money(range.max) : "信息不足"],
  ["价差", (e) => XianzhiPageUtils.comparePrice(e.product.price, e.result.suggestedPrice)],
  ["判断", (e) => e.result.verdict + " · " + e.result.confidence + "置信度"],
  ["摘要", (e) => e.result.summary],
  ["关键依据", (e) => e.result.factors.join("\n")],
  ["风险提示", (e) => e.result.risks.join("\n")],
  ["待确认", (e) => e.result.questions.join("\n")],
  ["估价模型", (e) => e.model],
  ["估价时间", time]
];

function compare() {
  const chosen = entries.filter((e) => selected.has(e.key));
  $("#reset").disabled = !chosen.length;
  $("#clear").disabled = !entries.length;
  $("#status").textContent = entries.length
    ? `共 ${entries.length} 条记录 · 已选 ${chosen.length} / 3`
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
  info.append(label, node("small", time(entry) + " · " + entry.model));
  const remove = node("button", "删除");
  remove.onclick = () => {
    if (confirm("删除该记录及对应缓存？")) refresh("DELETE_HISTORY", entry.key);
  };
  const details = node("details");
  details.append(node("summary", "查看估价详情"));
  for (const [name, get] of fields.slice(3, -2)) {
    const value = get(entry);
    if (value) details.append(node("p", name + "　" + value));
  }
  item.append(info, node("strong", `页面价 ${money(entry.product.price)}　建议价 ${money(entry.result.suggestedPrice)}`), remove, details);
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
    $("#records").replaceChildren(...entries.map(card));
    compare();
    clearTimeout(expiryTimer);
    if (entries.length) {
      const expiry = Math.min(...entries.map((e) => e.savedAt)) + 86400000;
      expiryTimer = setTimeout(() => refresh(), Math.max(1000, expiry - Date.now()));
    }
  } catch (error) {
    $("#status").textContent = error.message;
  }
}

$("#reset").onclick = () => {
  selected.clear();
  compare();
};
$("#clear").onclick = () => {
  if (confirm("清空所有估价记录和本地估价缓存？")) refresh("CLEAR_CACHE");
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.xianzhiEstimates) refresh();
});
refresh();
