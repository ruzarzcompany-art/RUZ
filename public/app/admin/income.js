/**
 * المالية ← «تقرير الشهر»: قائمة دخل شهرية مصمّمة للقراءة والطباعة.
 *
 * الخادم يحسب الأرقام (server/incomeStatement.ts)، وهنا تُرسم ورقة واحدة: النتيجة،
 * أين ذهبت كل 100 ريال، القائمة مع الشهر السابق، الموردون، تفصيل المصاريف، وقراءة الشهر.
 * الورقة نفسها تُطبع كما تُعرض. البنود الدورية (إيجار، رخص عمل…) تُضبط من أسفل الصفحة.
 */

import { api, el, setAlert, setBusy, todayIso } from "../api.js";

const state = { can: () => false, branchId: () => "", data: null };
const MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n0 = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");
const n2 = (v) => (Number(v) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pc = (v) => (v === null || v === undefined ? "—" : `${v < 0 ? "−" : ""}${Math.abs(v).toFixed(1)}٪`);
export const monthTitle = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;

export const REPORT_CSS = `
.mr{--ink:#1b1a14;--mute:#6f6a5c;--line:#e4dfd2;--paper:#fffdf8;--saffron:#c98a1e;--good:#2f7d4f;--bad:#b3402b;--warn:#b7791f;--soft:#f6f1e4;
  direction:rtl;font-family:"Segoe UI",Tahoma,"Noto Naskh Arabic",Arial,sans-serif;color:var(--ink);background:var(--paper);border-radius:14px;overflow:hidden;line-height:1.55;font-size:14px}
.mr *{box-sizing:border-box}
.mr-head{background:var(--ink);color:#f3ecd9;padding:22px 26px;display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;border-bottom:4px solid var(--saffron)}
.mr-head h1{margin:0;font-size:24px;font-weight:700}
.mr-head p{margin:2px 0 0;color:#cfc5ab;font-size:13px}
.mr-head .mr-brand{text-align:left;font-size:13px;color:#cfc5ab}
.mr-body{padding:22px 26px 26px}
.mr-verdict{display:flex;gap:18px;align-items:center;flex-wrap:wrap;padding:16px 18px;border-radius:12px;background:var(--soft);border-inline-start:6px solid var(--good)}
.mr-verdict.is-bad{border-inline-start-color:var(--bad)}
.mr-verdict .big{font-size:34px;font-weight:800;font-variant-numeric:tabular-nums;color:var(--good);white-space:nowrap}
.mr-verdict.is-bad .big{color:var(--bad)}
.mr-verdict .lbl{font-size:13px;color:var(--mute)}
.mr-verdict .txt{flex:1;min-width:220px;font-size:15px}
.mr-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin:16px 0 6px}
.mr-kpi{border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:#fff}
.mr-kpi span{display:block;font-size:12px;color:var(--mute)}
.mr-kpi strong{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.mr-kpi em{font-style:normal;font-size:11.5px;color:var(--mute)}
.mr h2{font-size:15px;margin:22px 0 8px;padding-bottom:5px;border-bottom:2px solid var(--ink);display:flex;justify-content:space-between;align-items:baseline}
.mr h2 small{font-weight:400;color:var(--mute);font-size:12px}
.mr-bar{display:flex;height:30px;border-radius:8px;overflow:hidden;border:1px solid var(--line)}
.mr-bar i{display:block;height:100%}
.mr-legend{display:flex;flex-wrap:wrap;gap:6px 16px;margin-top:8px;font-size:12.5px}
.mr-legend b{display:inline-block;width:10px;height:10px;border-radius:3px;margin-inline-end:5px}
.mr table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.mr th,.mr td{padding:6px 8px;text-align:right;border-bottom:1px solid var(--line)}
.mr th{font-size:12px;color:var(--mute);font-weight:600}
.mr td.num,.mr th.num{text-align:left;white-space:nowrap}
.mr tr.sub td{color:var(--mute);font-size:12.5px;padding-top:3px;padding-bottom:3px;border-bottom-style:dotted}
.mr tr.sub td:first-child{padding-inline-start:22px}
.mr tr.tot td{font-weight:700;background:var(--soft);border-top:2px solid var(--ink)}
.mr tr.res td{font-weight:800;font-size:15px;background:var(--ink);color:#f3ecd9}
.mr .up{color:var(--bad)}.mr .down{color:var(--good)}.mr .good{color:var(--good)}.mr .bad{color:var(--bad)}
.mr-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:0 26px}
.mr-sup{display:grid;grid-template-columns:1fr auto;gap:2px 10px;align-items:center;margin-bottom:7px;font-size:13px}
.mr-sup .track{grid-column:1/-1;height:7px;background:var(--soft);border-radius:4px;overflow:hidden}
.mr-sup .track i{display:block;height:100%;background:var(--saffron)}
.mr-notes{list-style:none;margin:0;padding:0}
.mr-notes li{padding:7px 12px;margin-bottom:6px;border-radius:8px;background:var(--soft);border-inline-start:4px solid var(--mute)}
.mr-notes li.n-good{border-inline-start-color:var(--good)}.mr-notes li.n-bad{border-inline-start-color:var(--bad)}.mr-notes li.n-warn{border-inline-start-color:var(--warn)}
.mr-advice{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px}
.mr-adv{border:1px solid var(--line);border-top:4px solid var(--mute);border-radius:10px;padding:10px 12px;background:#fff}
.mr-adv.n-good{border-top-color:var(--good)}.mr-adv.n-bad{border-top-color:var(--bad)}.mr-adv.n-warn{border-top-color:var(--warn)}.mr-adv.n-info{border-top-color:var(--saffron)}
.mr-adv h3{margin:0 0 4px;font-size:13.5px}.mr-adv p{margin:0;font-size:13px}
.mr-big{display:flex;flex-wrap:wrap;gap:10px;margin:6px 0 4px}
.mr-big div{flex:1;min-width:150px;border:2px solid var(--ink);border-radius:10px;padding:8px 12px;background:#fff}
.mr-big span{display:block;font-size:12.5px;color:var(--mute)}.mr-big strong{font-size:28px;font-variant-numeric:tabular-nums}.mr-big em{display:block;font-style:normal;font-size:11px;color:var(--mute)}
.mr td.do{font-weight:800;font-size:16px;background:var(--soft);text-align:center}.mr td.blank{min-width:64px;border-inline-start:1px solid var(--line)}
.mr-foot{margin-top:18px;padding-top:10px;border-top:1px solid var(--line);font-size:11.5px;color:var(--mute)}
@media print{.mr{border-radius:0}.mr-adv,.mr-big div,.mr td.do,.mr-head,.mr tr.res td,.mr-bar i,.mr-legend b,.mr-verdict,.mr-notes li,.mr tr.tot td,.mr-sup .track,.mr-sup .track i{-webkit-print-color-adjust:exact;print-color-adjust:exact}.mr h2{break-after:avoid;margin-top:14px}.mr tr,.mr-notes li,.mr-sup,.mr-verdict,.mr-kpis,.mr-adv{break-inside:avoid}.mr-adv p{font-size:11.5px}.mr{font-size:11.5px}.mr-head{padding:14px 18px}.mr-head h1{font-size:19px}.mr-body{padding:14px 18px}.mr-kpis{grid-template-columns:repeat(5,1fr);gap:6px;margin:10px 0 2px}.mr-kpi strong{font-size:16px}.mr-verdict .big{font-size:26px}.mr th,.mr td{padding:3.5px 6px}.mr-notes li{padding:5px 10px;margin-bottom:4px}}
`;

function delta(cur, prev, costLike) {
  if (prev === null || prev === undefined) return "";
  const d = cur - prev;
  if (Math.abs(d) < 0.5) return `<span>—</span>`;
  const cls = costLike ? (d > 0 ? "up" : "down") : d > 0 ? "down" : "up";
  return `<span class="${cls}">${d > 0 ? "▲" : "▼"} ${n0(Math.abs(d))}</span>`;
}

/** ورقة التقرير كاملةً (HTML). */
export function reportHtml(d) {
  const c = d.current;
  const p = d.previous;
  const t = c.totals;
  const bad = t.operating < 0;
  const groupTotal = (s, key) => s?.groups.find((g) => g.key === key)?.total ?? 0;
  const salaries = groupTotal(c, "salaries");
  const commissions = groupTotal(c, "commissions");
  const otherExp = Math.max(0, t.expenses - salaries - commissions);

  // أين ذهبت كل 100 ريال من المبيعات
  const base = c.sales.net || 1;
  const parts = [
    ["المشتريات", c.purchases.net, "#c98a1e"],
    ["الرواتب", salaries, "#5b6b8c"],
    ["العمولات", commissions, "#8a5a83"],
    ["مصاريف أخرى", otherExp, "#8c8572"],
    ["بنود دورية (إيجار، رخص…)", t.accruals, "#4f7d74"],
  ];
  if (t.operating > 0) parts.push(["الربح", t.operating, "#2f7d4f"]);
  const spent = parts.reduce((a, x) => a + x[1], 0);
  const scale = Math.max(spent, base);
  const bar = parts.map(([name, v, color]) => `<i title="${esc(name)}" style="width:${((v / scale) * 100).toFixed(2)}%;background:${color}"></i>`).join("");
  const legend = parts.map(([name, v, color]) => `<span><b style="background:${color}"></b>${esc(name)} ${((v / base) * 100).toFixed(1)} ريال</span>`).join("");

  const row = (label, cur, prev, { cls = "", costLike = true, sign = "" } = {}) =>
    `<tr class="${cls}"><td>${esc(label)}</td><td class="num">${sign}${n0(cur)}</td>${p ? `<td class="num">${prev === null || prev === undefined ? "—" : n0(prev)}</td><td class="num">${delta(cur, prev, costLike)}</td>` : ""}</tr>`;
  const groupRows = c.groups
    .map((g) => row(g.label, g.total, p ? groupTotal(p, g.key) : null, { sign: "−" }))
    .join("");
  const accrualRows = c.accruals.map((a) => row(`${a.name} (${c.partial ? `نصيب ${c.days} يوماً` : "نصيب الشهر"})`, a.monthly, p ? (p.accruals.find((x) => x.name === a.name)?.monthly ?? 0) : null, { sign: "−" })).join("");

  const details = c.groups
    .filter((g) => g.lines.length && g.key !== "commissions")
    .map(
      (g) =>
        `<tr><td><strong>${esc(g.label)}</strong></td><td class="num"><strong>${n2(g.total)}</strong></td></tr>` +
        g.lines
          .slice(0, 8)
          .map((l) => `<tr class="sub"><td>${esc(l.name)}</td><td class="num">${n2(l.amount)}</td></tr>`)
          .join("") +
        (g.lines.length > 8 ? `<tr class="sub"><td>و${g.lines.length - 8} بنود أخرى</td><td class="num">${n2(g.lines.slice(8).reduce((a, l) => a + l.amount, 0))}</td></tr>` : ""),
    )
    .join("");

  const suppliers = c.purchases.suppliers
    .slice(0, 7)
    .map((s) => `<div class="mr-sup"><span>${esc(s.name)} <small style="color:var(--mute)">(${s.count} فاتورة)</small></span><span>${n0(s.net)} · ${pc(s.share)}</span><span class="track"><i style="width:${s.share ?? 0}%"></i></span></div>`)
    .join("");

  const f = c.flags;
  const flagRows = [
    ...f.unlinkedPayments.map((u) => `<tr><td>دفعة بنكية بلا فاتورة: ${esc(u.name)}</td><td class="num">${n2(u.amount)}</td></tr>`),
    f.cardOpen.count ? `<tr><td>عمليات بطاقة بلا فاتورة ولا توجيه (${f.cardOpen.count})</td><td class="num">${n2(f.cardOpen.amount)}</td></tr>` : "",
    f.ownerDraws ? `<tr><td>سحوبات المالك من البنك (ليست مصروفاً)</td><td class="num">${n2(f.ownerDraws)}</td></tr>` : "",
    f.advancesTotal ? `<tr><td>سلف موظفين من الدرج (${(f.advances ?? []).length}) — تُخصم من الرواتب</td><td class="num">${n2(f.advancesTotal)}</td></tr>` : "",
  ].join("");

  return `<article class="mr">
<header class="mr-head"><div><h1>التقرير الشهري — ${esc(monthTitle(c.month))}</h1><p>${esc(d.branchName ?? "")} · ${c.days} يوم عمل مقفل${p ? ` · مقارنة بـ${esc(monthTitle(p.month))}` : ""}</p></div><div class="mr-brand">سِجل · صدر ${esc(d.today ?? "")}</div></header>
<div class="mr-body">
<section class="mr-verdict${bad ? " is-bad" : ""}"><div><div class="lbl">${bad ? "خسارة التشغيل" : "ربح التشغيل"}</div><div class="big">${bad ? "−" : ""}${n0(Math.abs(t.operating))} <small style="font-size:15px">ريال</small></div></div><div class="txt">${esc(c.notes[c.days ? 0 : 1]?.text ?? "")}${t.otherIncome ? ` ومع الإيرادات الأخرى (${n0(t.otherIncome)}) يصير الصافي <strong class="${t.net < 0 ? "bad" : "good"}">${t.net < 0 ? "−" : ""}${n0(Math.abs(t.net))}</strong> ريال.` : ""}</div></section>
<div class="mr-kpis">
<div class="mr-kpi"><span>المبيعات بلا ضريبة</span><strong>${n0(c.sales.net)}</strong><em>بالضريبة ${n0(c.sales.gross)} · يومياً ${n0(c.kpis.avgDailySales)}</em></div>
<div class="mr-kpi"><span>المشتريات من المبيعات</span><strong class="${c.kpis.foodCost > 38 ? "bad" : "good"}">${pc(c.kpis.foodCost)}</strong><em>المعتاد 30–38٪</em></div>
<div class="mr-kpi"><span>الرواتب من المبيعات</span><strong>${pc(c.kpis.payroll)}</strong><em>المعتاد 20–30٪</em></div>
<div class="mr-kpi"><span>العمولات من مبيعات الشبكة والتطبيقات</span><strong>${pc(c.kpis.commissions)}</strong><em>${n0(commissions)} ريال</em></div>
<div class="mr-kpi"><span>هامش التشغيل</span><strong class="${bad ? "bad" : "good"}">${pc(c.kpis.margin)}</strong><em>من المبيعات بلا ضريبة</em></div>
</div>
<h2>أين ذهبت كل 100 ريال من المبيعات</h2>
<div class="mr-bar">${bar}</div><div class="mr-legend">${legend}</div>
<h2>قائمة الدخل <small>بالريال، بلا ضريبة للمبيعات والمشتريات</small></h2>
<table><thead><tr><th>البند</th><th class="num">${esc(monthTitle(c.month))}</th>${p ? `<th class="num">${esc(monthTitle(p.month))}</th><th class="num">التغيّر</th>` : ""}</tr></thead><tbody>
${row("المبيعات", c.sales.net, p?.sales.net, { costLike: false })}
<tr class="sub"><td>نقد ${n0(c.sales.cash)} · شبكة ${n0(c.sales.card)} · تطبيقات ${n0(c.sales.delivery)} (بالضريبة) · خصومات ${n0(c.sales.discounts)} · مرتجعات ${n0(c.sales.refunds)}</td><td></td>${p ? "<td></td><td></td>" : ""}</tr>
${row(`المشتريات (${c.purchases.count} فاتورة)`, c.purchases.net, p?.purchases.net, { sign: "−" })}
${row("مجمل الربح", t.grossProfit, p?.totals.grossProfit, { cls: "tot", costLike: false })}
${groupRows}${accrualRows}
${row("نتيجة التشغيل", t.operating, p?.totals.operating, { cls: "res", costLike: false })}
${c.otherIncome.map((o) => row(`إيراد آخر: ${o.name}`, o.amount, null, { costLike: false, sign: "+" })).join("")}
${t.otherIncome ? row("الصافي بعد الإيرادات الأخرى", t.net, p?.totals.net, { cls: "tot", costLike: false }) : ""}
</tbody></table>
<div class="mr-cols">
<div><h2>الموردون <small>${n0(c.purchases.net)} ريال قبل الضريبة</small></h2>${suppliers || '<p style="color:var(--mute)">لا فواتير مشتريات في الشهر.</p>'}</div>
<div><h2>تفصيل المصاريف <small>كما دُفعت</small></h2><table><tbody>${details || '<tr><td style="color:var(--mute)">لا مصاريف مسجّلة.</td></tr>'}</tbody></table></div>
</div>
<h2>قراءة الشهر</h2>
<ul class="mr-notes">${c.notes.map((x) => `<li class="n-${x.tone}">${esc(x.text)}</li>`).join("")}</ul>
${(c.advice ?? []).length ? `<h2>نصائح الشهر <small>محسوبة من مبيعاتك بالساعة واليوم ومن مصاريفك</small></h2><div class="mr-advice">${c.advice.map((x) => `<div class="mr-adv n-${x.tone}"><h3>${esc(x.title)}</h3><p>${esc(x.text)}</p></div>`).join("")}</div>` : ""}
<div class="mr-cols">
<div><h2>الضريبة والسيولة</h2><table><tbody>
<tr><td>ضريبة المبيعات</td><td class="num">${n2(c.vat.output)}</td></tr>
<tr><td>ضريبة المشتريات (تُخصم)</td><td class="num">−${n2(c.vat.input)}</td></tr>
<tr class="tot"><td>المستحق للزكاة والدخل تقريباً</td><td class="num">${n2(c.vat.due)}</td></tr>
<tr><td>رصيد البنك آخر حركة في الشهر</td><td class="num">${c.liquidity.bankBalance === null ? "—" : n2(c.liquidity.bankBalance)}</td></tr>
<tr><td>صافي الصندوق النقدي (إقفال الشهر)</td><td class="num">${n2(c.liquidity.cashNet)}</td></tr>
</tbody></table></div>
<div><h2>خارج النتيجة — يحتاج مراجعة</h2><table><tbody>${flagRows || '<tr><td style="color:var(--mute)">لا شيء معلّق.</td></tr>'}</tbody></table>
${c.accruals.length ? `<h2>البنود الدورية</h2><table><thead><tr><th>البند</th><th class="num">نصيب الشهر</th><th class="num">المدفوع هذا الشهر</th></tr></thead><tbody>${c.accruals.map((a) => `<tr><td>${esc(a.name)}</td><td class="num">${n2(a.monthly)}</td><td class="num">${a.paid ? n2(a.paid) : "—"}</td></tr>`).join("")}</tbody></table>` : ""}</div>
</div>
<p class="mr-foot">المبيعات من تقفيلات اليوم، والمشتريات من فواتير فوديكس بتاريخ الفاتورة (ما اشتُري لا ما استُهلك — فرق المخزون غير محسوب). المصاريف بمبالغها المدفوعة من البنك والبطاقة والدرج، والبنود الدورية بنصيبها الشهري بدل المبلغ المدفوع دفعة واحدة. تقرير إداري تقريبي وليس قوائم مالية مدققة.</p>
</div></article>`;
}

function printReport() {
  if (!state.data) return;
  const w = window.open("", "_blank");
  if (!w) return setAlert(el("inc-alert"), "اسمح بالنوافذ المنبثقة للطباعة.", "warn");
  w.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>التقرير الشهري — ${esc(monthTitle(state.data.current.month))}</title><style>@page{size:A4;margin:9mm}body{margin:0;background:#fff}${REPORT_CSS}</style></head><body>${reportHtml(state.data)}<script>window.onload=()=>window.print()<\/script></body></html>`);
  w.document.close();
}

function accrualRow(a = { name: "", monthly: "", keywords: [] }) {
  const tr = document.createElement("tr");
  const cell = (node) => {
    const td = document.createElement("td");
    td.append(node);
    return td;
  };
  const input = (value, attrs = {}) => {
    const node = document.createElement("input");
    Object.assign(node, attrs);
    node.value = value;
    return node;
  };
  const name = input(a.name, { type: "text", placeholder: "مثال: إيجار المحل" });
  const monthly = input(a.monthly, { type: "number", min: "0", step: "any", placeholder: "نصيب الشهر" });
  const keywords = input((a.keywords ?? []).join("، "), { type: "text", placeholder: "كلمات تدلّ على دفعته، بفاصلة" });
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn btn--ghost btn--xs";
  remove.textContent = "حذف";
  remove.addEventListener("click", () => tr.remove());
  tr.append(cell(name), cell(monthly), cell(keywords), cell(remove));
  tr._value = () => ({ name: name.value.trim(), monthly: Number(monthly.value) || 0, keywords: keywords.value.split(/[،,]/).map((k) => k.trim()).filter(Boolean) });
  return tr;
}

function drawAccruals(items) {
  const body = el("inc-accruals");
  body.replaceChildren(...(items.length ? items : [undefined]).map((a) => accrualRow(a)));
}

async function saveAccruals(button) {
  const items = [...el("inc-accruals").children].map((tr) => tr._value()).filter((x) => x.name);
  setBusy(button, true);
  const res = await api("/finance/income-statement/accruals", { method: "PUT", body: { branchId: state.branchId(), items } });
  setBusy(button, false);
  setAlert(el("inc-alert"), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
  if (res.ok) await loadIncome();
}

export async function loadIncome() {
  const month = el("inc-month");
  if (!month.value) {
    // الافتراضي: آخر شهر مكتمل
    const t = todayIso();
    const d = new Date(`${t.slice(0, 8)}01T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - 1);
    month.value = d.toISOString().slice(0, 7);
  }
  const q = new URLSearchParams({ month: month.value });
  if (state.branchId()) q.set("branchId", state.branchId());
  const box = el("inc-body");
  box.textContent = "جاري إعداد التقرير…";
  const res = await api(`/finance/income-statement?${q}`);
  if (!res.ok) {
    box.textContent = "";
    setAlert(el("inc-alert"), res.error ?? "تعذّر إعداد التقرير", "error");
    return;
  }
  state.data = res;
  box.innerHTML = `<style>${REPORT_CSS}</style>${reportHtml(res)}`;
  drawAccruals(res.accruals ?? []);
}

export function initIncomePanel({ can, branchId }) {
  state.can = can;
  state.branchId = branchId;
  el("inc-load").addEventListener("click", loadIncome);
  el("inc-month").addEventListener("change", loadIncome);
  el("inc-print").addEventListener("click", printReport);
  el("inc-accrual-add").addEventListener("click", () => el("inc-accruals").append(accrualRow()));
  el("inc-accrual-save").addEventListener("click", (e) => saveAccruals(e.currentTarget));
  for (const node of document.querySelectorAll("[data-inc-manage]")) node.hidden = !can("settlements.manage");
}
