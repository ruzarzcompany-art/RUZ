/**
 * المالية ← «خطة التحضير»: ورقة يومية لعمال المطبخ بما يُحضَّر لليوم التالي.
 *
 * الخادم (server/salesInsights.ts) يتوقّع لكل صنف (باسمه العربي) كميته من متوسط اليوم نفسه من
 * الأسبوع (آخر 4) × زخم آخر أسبوع، ويزيد هامش أمان؛ والمواد الخام من استهلاك وصفات فوديكس. هنا تُرسم الورقة للطباعة مع خانتين يكتبهما
 * العامل باليد (المحضَّر فعلاً، المتبقي آخر اليوم). «المكوّنات» تجمع الأصناف في مادة واحدة
 * (ربع دجاج 0.25 حبة + نصف دجاج 0.5 حبة = عدد الدجاج).
 */

import { api, el, setAlert, setBusy, todayIso } from "../api.js";
import { REPORT_CSS } from "./income.js";

const state = { can: () => false, branchId: () => "", data: null };
const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n0 = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");
const q = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 1 }));
/** عدد المواد في البطاقات الكبيرة، وأقصى ما يُعرض من المواد في الورقة. */
const MAIN_MATERIALS = 6;
const MAX_MATERIALS = 40;
const TREND = { up: ["▲ يزيد", "bad"], down: ["▼ ينقص", "good"], flat: ["ثابت", ""] };

export function prepHtml(d) {
  const b = d.basis;
  const e = d.expected;
  const last = b.yesterday ? b.yesterday.slice(5) : "";
  const materials = d.materials ?? [];
  const rising = d.items.filter((i) => i.trend === "up").slice(0, 8);
  const rows = d.items
    .map((i, k) => {
      const [text, cls] = TREND[i.trend];
      return `<tr><td>${k + 1}</td><td><strong>${esc(i.name)}</strong></td><td class="num">${q(i.yesterday)}</td><td class="num">${q(i.avg7)}</td><td class="num">${q(i.sameWeekday)}</td><td class="num">${q(i.avg30)}</td><td class="num">${q(i.lastMonth)}</td><td class="do">${n0(i.prepare)}</td><td><span class="${cls === "bad" ? "up" : cls === "good" ? "down" : ""}">${text}${i.trend === "flat" ? "" : ` ${Math.abs(i.trendPct)}٪`}</span></td><td>${esc(i.peakHours.join(" · ") || "—")}${i.bestWeekday ? `<br><small style="color:var(--mute)">يزيد ${esc(i.bestWeekday)}</small>` : ""}</td><td class="blank"></td><td class="blank"></td></tr>`;
    })
    .join("");
  const q2 = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }));
  const materialRows = materials
    .slice(MAIN_MATERIALS, MAX_MATERIALS)
    .map((m, k) => `<tr><td>${k + 1}</td><td><strong>${esc(m.name)}</strong></td><td>${esc(m.unit)}</td><td class="num">${q2(m.yesterday)}</td><td class="num">${q2(m.avg7)}</td><td class="do">${q2(m.prepare)}</td><td class="blank"></td><td class="blank"></td></tr>`)
    .join("");
  const momentum = b.momentumPct ? ` × زخم آخر أسبوع (${b.momentumPct > 0 ? "+" : "−"}${Math.abs(b.momentumPct)}٪)` : "";
  return `<article class="mr">
<header class="mr-head"><div><h1>خطة تحضير يوم ${esc(d.weekday)} ${esc(d.target)}</h1><p>${esc(d.branchName ?? "")} · مبنية على ${b.days30} يوم عمل مكتمل${last ? `، آخرها ${esc(last)}` : ""}</p></div><div class="mr-brand">سِجل · صدرت ${esc(d.today ?? "")}</div></header>
<div class="mr-body">
<div class="mr-kpis">
<div class="mr-kpi"><span>المبيعات المتوقعة</span><strong>${n0(e.sales)}</strong><em>ريال · ${n0(e.orders)} طلباً تقريباً</em></div>
<div class="mr-kpi"><span>متوسط ${esc(d.weekday)} (آخر ${b.sameWeekdays.length})</span><strong>${e.sameWeekdaySales === null ? "—" : n0(e.sameWeekdaySales)}</strong><em>ريال</em></div>
<div class="mr-kpi"><span>متوسط آخر 7 أيام</span><strong>${e.avg7Sales === null ? "—" : n0(e.avg7Sales)}</strong><em>ريال</em></div>
<div class="mr-kpi"><span>متوسط 30 يوماً</span><strong>${e.avg30Sales === null ? "—" : n0(e.avg30Sales)}</strong><em>ريال</em></div>
</div>
${materials.length ? `<h2>المواد الرئيسية <small>استهلاك آخر 7 أيام حسب وصفات فوديكس، منسوباً لمبيعات اليوم المتوقعة، مع هامش ${Math.round(b.buffer * 100)}٪</small></h2><div class="mr-big">${materials.slice(0, MAIN_MATERIALS).map((m) => `<div><span>${esc(m.name)}</span><strong>${q2(m.prepare)}</strong><em>${esc(m.unit)} · متوسط 7 أيام ${q2(m.avg7)} · آخر يوم ${q2(m.yesterday)}</em></div>`).join("")}</div>` : ""}
${d.components.length ? `<h2>مكوّناتك المحفوظة <small>مجموع ما تحتاجه الأصناف، مع هامش ${Math.round(b.buffer * 100)}٪</small></h2><div class="mr-big">${d.components.map((c) => `<div><span>${esc(c.name)}</span><strong>${n0(c.prepare)}</strong><em>التوقّع ${q(c.forecast)} · ${esc(c.sources.join(" + "))}</em></div>`).join("")}</div>` : ""}
<h2>ما يُباع من كل صنف <small>عدد المبيع المتوقع من الصنف</small></h2>
<table><thead><tr><th>#</th><th>الصنف</th><th class="num">آخر يوم${last ? ` (${esc(last)})` : ""}</th><th class="num">متوسط 7 أيام</th><th class="num">${esc(d.weekday)} (آخر ${b.sameWeekdays.length})</th><th class="num">متوسط 30 يوماً</th><th class="num">${b.lastMonthDate ? esc(b.lastMonthDate.slice(5)) : "الشهر الماضي"}</th><th>حضّر</th><th>الاتجاه</th><th>ذروة الطلب</th><th>المحضَّر فعلاً</th><th>المتبقي آخر اليوم</th></tr></thead><tbody>${rows || '<tr><td colspan="12" style="color:var(--mute)">لا مبيعات أصناف محفوظة قبل هذا اليوم — اسحب الفواتير من «الرقابة ← فواتير فوديكس».</td></tr>'}</tbody></table>
${materialRows ? `<h2>بقية المواد <small>مرتبة بتكلفتها اليومية</small></h2><table><thead><tr><th>#</th><th>المادة</th><th>الوحدة</th><th class="num">آخر يوم</th><th class="num">متوسط 7 أيام</th><th>جهّز</th><th>المجهَّز فعلاً</th><th>المتبقي آخر اليوم</th></tr></thead><tbody>${materialRows}</tbody></table>` : ""}
${rising.length ? `<h2>أصناف طلبها يزيد هذا الأسبوع</h2><ul class="mr-notes">${rising.map((i) => `<li class="n-warn">${esc(i.name)}: متوسط آخر 7 أيام ${q(i.avg7)} مقابل ${q(i.avg30)} في 30 يوماً (▲ ${i.trendPct}٪) — لا تنقص عن ${n0(i.prepare)}.</li>`).join("")}</ul>` : ""}
<p class="mr-foot">«حضّر» = متوسط ${esc(d.weekday)} في آخر ${b.sameWeekdays.length} أسابيع${momentum}، ثم هامش أمان ${Math.round(b.buffer * 100)}٪ مقرَّباً للأعلى. اليوم الجاري لا يدخل في الحساب لأنه لم يكتمل. المواد = استهلاك آخر 7 أيام في فوديكس (حسب وصفات المنتجات) لكل ريال مبيعات × المبيعات المتوقعة — إن ظهرت مادة بكمية غير معقولة فوصفتها في فوديكس تحتاج تصحيحاً. يكتب العامل «المحضَّر فعلاً» أول اليوم و«المتبقي» آخره؛ إن تكرر متبقٍّ كبير فالتحضير زائد، وإن انقطع صنف قبل الإغلاق فهو ناقص. المناسبات والأعياد والأمطار لا يعرفها التوقّع — زد أو انقص لها بتقديرك.</p>
</div></article>`;
}

function printPlan() {
  if (!state.data) return;
  const w = window.open("", "_blank");
  if (!w) return setAlert(el("prep-alert"), "اسمح بالنوافذ المنبثقة للطباعة.", "warn");
  w.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>خطة التحضير — ${esc(state.data.target)}</title><style>@page{size:A4 landscape;margin:8mm}body{margin:0;background:#fff}${REPORT_CSS}</style></head><body>${prepHtml(state.data)}<script>window.onload=()=>window.print()<\/script></body></html>`);
  w.document.close();
}

function componentRow(c = { name: "", match: "", factor: "" }) {
  const tr = document.createElement("tr");
  const input = (value, attrs = {}) => {
    const node = document.createElement("input");
    Object.assign(node, attrs);
    for (const [k, v] of Object.entries(attrs)) if (k === "list") node.setAttribute("list", v);
    node.value = value;
    const td = document.createElement("td");
    td.append(node);
    tr.append(td);
    return node;
  };
  const name = input(c.name, { type: "text", placeholder: "مثال: دجاج (حبة)" });
  const match = input(c.match, { type: "text", placeholder: "اسم الصنف أو جزء منه", list: "prep-item-names" });
  const factor = input(c.factor, { type: "number", min: "0", step: "any", placeholder: "0.25" });
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn btn--ghost btn--xs";
  remove.textContent = "حذف";
  remove.addEventListener("click", () => tr.remove());
  const td = document.createElement("td");
  td.append(remove);
  tr.append(td);
  tr._value = () => ({ name: name.value.trim(), match: match.value.trim(), factor: Number(factor.value) || 0 });
  return tr;
}

async function saveComponents(button) {
  const items = [...el("prep-components").children].map((tr) => tr._value()).filter((x) => x.name && x.match && x.factor > 0);
  setBusy(button, true);
  const res = await api("/finance/prep-plan/components", { method: "PUT", body: { branchId: state.branchId(), items } });
  setBusy(button, false);
  setAlert(el("prep-alert"), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
  if (res.ok) await loadPrep();
}

/** يرسل نص الخطة واتساب لمستلمي مستوى «مدير المطعم» بعد تأكيد صريح بالأسماء. */
async function sendPlan(button) {
  if (!state.data) return;
  const q0 = new URLSearchParams();
  if (state.branchId()) q0.set("branchId", state.branchId());
  const who = await api(`/finance/prep-plan/recipients?${q0}`);
  if (!who.ok) return setAlert(el("prep-alert"), who.error ?? "تعذّر قراءة المستلمين", "error");
  if (!who.managers.length) return setAlert(el("prep-alert"), "لا يوجد مستلم بمستوى «مدير المطعم» لهذا الفرع — أضفه من «الرقابة والكاميرات» ← «المستلمون والتصعيد».", "warn");
  const names = who.managers.map((m) => `${m.name} (…${m.phoneTail})`).join("، ");
  if (!confirm(`إرسال خطة تحضير ${state.data.weekday} ${state.data.target} واتساب إلى: ${names}؟`)) return;
  setBusy(button, true);
  const res = await api("/finance/prep-plan/send", { method: "POST", body: { branchId: state.branchId(), date: state.data.target } });
  setBusy(button, false);
  setAlert(el("prep-alert"), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
}

export async function loadPrep() {
  const date = el("prep-date");
  if (!date.value) {
    const d = new Date(`${todayIso()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    date.value = d.toISOString().slice(0, 10);
  }
  const params = new URLSearchParams({ date: date.value });
  if (state.branchId()) params.set("branchId", state.branchId());
  const box = el("prep-body");
  box.textContent = "جاري إعداد الخطة…";
  const res = await api(`/finance/prep-plan?${params}`);
  if (!res.ok) {
    box.textContent = "";
    setAlert(el("prep-alert"), res.error ?? "تعذّر إعداد الخطة", "error");
    return;
  }
  state.data = res;
  box.innerHTML = `<style>${REPORT_CSS}</style>${prepHtml(res)}`;
  const list = el("prep-item-names");
  list.replaceChildren(...(res.itemNames ?? []).map((n) => Object.assign(document.createElement("option"), { value: n })));
  // بلا إعداد محفوظ تُعرض المكوّنات المقترحة ليعدّلها المالك ثم يحفظها
  const shown = res.savedComponents?.length ? res.savedComponents : [];
  el("prep-components").replaceChildren(...(shown.length ? shown : [undefined]).map((c) => componentRow(c)));
  el("prep-defaults-note").hidden = !res.usingDefaults;
}

export function initPrepPanel({ can, branchId }) {
  state.can = can;
  state.branchId = branchId;
  el("prep-load").addEventListener("click", loadPrep);
  el("prep-date").addEventListener("change", loadPrep);
  el("prep-print").addEventListener("click", printPlan);
  el("prep-send").addEventListener("click", (e) => sendPlan(e.currentTarget));
  el("prep-send").hidden = !can("settlements.manage");
  el("prep-component-add").addEventListener("click", () => el("prep-components").append(componentRow()));
  el("prep-component-save").addEventListener("click", (e) => saveComponents(e.currentTarget));
  for (const node of document.querySelectorAll("[data-prep-manage]")) node.hidden = !can("settlements.manage");
}
