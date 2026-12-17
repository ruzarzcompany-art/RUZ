/**
 * المالية ← «خطة التحضير»: ورقة يومية بما يُحضَّر لليوم التالي، تُرسل آلياً لمدير المطعم.
 *
 * الخادم (server/salesInsights.ts) يتوقّع كل بند ثابت (دجاج شواية، دجاج على الفحم، الأرز
 * والإيدامات) من مبيعات اليوم نفسه من الأسبوع في آخر 13 أسبوعاً، ويصحّح نفسه من أخطاء الأيام
 * السابقة. هنا تُرسم الورقة، وتقرير التحضير (المرسَل مقابل المباع والمنتَج والهدر)، وإعداد البنود.
 */

import { api, el, setAlert, setBusy, todayIso } from "../api.js";
import { REPORT_CSS } from "./income.js";

const state = { can: () => false, branchId: () => "", data: null, report: null };
const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n0 = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");
const q = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 1 }));
/** عدد المواد في البطاقات الكبيرة، وأقصى ما يُعرض من المواد في الورقة. */
const MAIN_MATERIALS = 6;
const MAX_MATERIALS = 40;
const q2 = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const TREND = { up: ["▲ يزيد", "bad"], down: ["▼ ينقص", "good"], flat: ["ثابت", ""] };

export function prepHtml(d) {
  const b = d.basis;
  const e = d.expected;
  const last = b.yesterday ? b.yesterday.slice(5) : "";
  const materials = d.materials ?? [];
  const groups = (d.groups ?? []).filter((g) => g.prepare > 0);
  const unlinked = (d.groups ?? []).filter((g) => g.missing.length);
  const lastSameDate = groups.find((g) => g.lastSame)?.lastSame.date ?? "";
  const rising = d.items.filter((i) => i.trend === "up").slice(0, 8);
  const rows = d.items
    .map((i, k) => {
      const [text, cls] = TREND[i.trend];
      return `<tr><td>${k + 1}</td><td><strong>${esc(i.name)}</strong></td><td class="num">${q(i.yesterday)}</td><td class="num">${q(i.avg7)}</td><td class="num">${q(i.sameWeekday)}</td><td class="num">${q(i.avg30)}</td><td class="num">${q(i.lastMonth)}</td><td class="do">${n0(i.prepare)}</td><td><span class="${cls === "bad" ? "up" : cls === "good" ? "down" : ""}">${text}${i.trend === "flat" ? "" : ` ${Math.abs(i.trendPct)}٪`}</span></td><td>${esc(i.peakHours.join(" · ") || "—")}${i.bestWeekday ? `<br><small style="color:var(--mute)">يزيد ${esc(i.bestWeekday)}</small>` : ""}</td><td class="blank"></td><td class="blank"></td></tr>`;
    })
    .join("");
  const materialRows = materials
    .slice(MAIN_MATERIALS, MAX_MATERIALS)
    .map((m, k) => `<tr><td>${k + 1}</td><td><strong>${esc(m.name)}</strong></td><td>${esc(m.unit)}</td><td class="num">${q2(m.yesterday)}</td><td class="num">${q2(m.avg7)}</td><td class="do">${q2(m.prepare)}</td><td class="blank"></td><td class="blank"></td></tr>`)
    .join("");
  const momentum = b.momentumPct ? ` × زخم آخر أسبوع (${b.momentumPct > 0 ? "+" : "−"}${Math.abs(b.momentumPct)}٪)` : "";
  return `<article class="mr">
<header class="mr-head"><div><h1>خطة تحضير يوم ${esc(d.weekday)} ${esc(d.target)}</h1><p>${esc(d.branchName ?? "")} · مبنية على ${b.days ?? b.days30} يوم عمل مكتمل${last ? `، آخرها ${esc(last)}` : ""}</p></div><div class="mr-brand">سِجل · صدرت ${esc(d.today ?? "")}</div></header>
<div class="mr-body">
<div class="mr-kpis">
<div class="mr-kpi"><span>المبيعات المتوقعة</span><strong>${n0(e.sales)}</strong><em>ريال · ${n0(e.orders)} طلباً تقريباً</em></div>
<div class="mr-kpi"><span>متوسط ${esc(d.weekday)} (آخر ${b.sameWeekdays.length})</span><strong>${e.sameWeekdaySales === null ? "—" : n0(e.sameWeekdaySales)}</strong><em>ريال</em></div>
<div class="mr-kpi"><span>متوسط آخر 7 أيام</span><strong>${e.avg7Sales === null ? "—" : n0(e.avg7Sales)}</strong><em>ريال</em></div>
<div class="mr-kpi"><span>متوسط 30 يوماً</span><strong>${e.avg30Sales === null ? "—" : n0(e.avg30Sales)}</strong><em>ريال</em></div>
</div>
${groups.length ? `<h2>ما يُحضَّر <small>يُرسل لمدير المطعم · الحد الأعلى = الكمية + ${Math.round(b.buffer * 100)}٪</small></h2><div class="mr-big">${groups.map((g) => `<div><span>${esc(g.name)}${g.stock ? ` · ${esc(g.stock)}` : ""}</span><strong>${q2(g.prepare)}</strong><em>${esc(g.unit)}${g.plates !== null ? ` ≈ ${n0(g.plates)} ${esc(g.countUnit)}` : ""} · الحد الأعلى ${q2(g.limit)}</em></div>`).join("")}</div>
<table><thead><tr><th>البند</th><th class="num">يوم ${esc(d.weekday)} الماضي${lastSameDate ? ` (${esc(lastSameDate.slice(5))})` : ""}</th><th class="num">متوسط آخر 4</th><th class="num">متوسط ${Math.max(...groups.map((g) => g.weeks))} أسبوعاً</th><th>حضّر</th><th>الحد الأعلى</th><th>خطأ التوقّع</th><th>المحضَّر فعلاً</th><th>المتبقي آخر اليوم</th></tr></thead><tbody>${groups.map((g) => `<tr><td><strong>${esc(g.name)}</strong> <small style="color:var(--mute)">${esc(g.countUnit)}</small></td><td class="num">${g.lastSame ? q2(g.lastSame.value) : g.stockBasis ? `${q2(g.stockBasis.yesterday)} <small>آخر يوم</small>` : "—"}</td><td class="num">${g.lastSame ? q2(g.avg4) : g.stockBasis ? `${q2(g.stockBasis.avg7)} <small>7 أيام</small>` : "—"}</td><td class="num">${g.lastSame ? q2(g.avgAll) : "—"}</td><td class="do">${q2(g.prepare)} <small>${esc(g.unit)}</small></td><td class="num">${q2(g.limit)}</td><td class="num">${g.errorPct === null ? "—" : `±${g.errorPct}٪`}</td><td class="blank"></td><td class="blank"></td></tr>`).join("")}</tbody></table>` : ""}
${unlinked.length ? `<ul class="mr-notes">${unlinked.map((g) => (g.prepare > 0 ? `<li class="n-warn">«${esc(g.name)}»: لا مبيعات محفوظة باسم ${esc(g.missing.join("، "))} — إن كان الاسم في فوديكس مختلفاً فصحّحه من «بنود التحضير» أسفل الصفحة.</li>` : `<li class="n-bad">«${esc(g.name)}» غير مربوط فلا يُرسل: لم يُعثر على ${esc(g.missing.join("، "))} — صحّح الاسم من «بنود التحضير» أسفل الصفحة.</li>`)).join("")}</ul>` : ""}
${materials.length ? `<h2>مواد المخزون الرئيسية <small>استهلاك آخر 7 أيام حسب وصفات فوديكس، منسوباً لمبيعات اليوم المتوقعة، مع هامش ${Math.round(b.buffer * 100)}٪</small></h2><div class="mr-big">${materials.slice(0, MAIN_MATERIALS).map((m) => `<div><span>${esc(m.name)}</span><strong>${q2(m.prepare)}</strong><em>${esc(m.unit)} · متوسط 7 أيام ${q2(m.avg7)} · آخر يوم ${q2(m.yesterday)}</em></div>`).join("")}</div>` : ""}
<h2>ما يُباع من كل صنف <small>عدد المبيع المتوقع من الصنف</small></h2>
<table><thead><tr><th>#</th><th>الصنف</th><th class="num">آخر يوم${last ? ` (${esc(last)})` : ""}</th><th class="num">متوسط 7 أيام</th><th class="num">${esc(d.weekday)} (آخر ${b.sameWeekdays.length})</th><th class="num">متوسط 30 يوماً</th><th class="num">${b.lastMonthDate ? esc(b.lastMonthDate.slice(5)) : "الشهر الماضي"}</th><th>المتوقع +${Math.round(b.buffer * 100)}٪</th><th>الاتجاه</th><th>ذروة الطلب</th><th>المحضَّر فعلاً</th><th>المتبقي آخر اليوم</th></tr></thead><tbody>${rows || '<tr><td colspan="12" style="color:var(--mute)">لا مبيعات أصناف محفوظة قبل هذا اليوم — اسحب الفواتير من «الرقابة ← فواتير فوديكس».</td></tr>'}</tbody></table>
${materialRows ? `<h2>بقية المواد <small>مرتبة بتكلفتها اليومية</small></h2><table><thead><tr><th>#</th><th>المادة</th><th>الوحدة</th><th class="num">آخر يوم</th><th class="num">متوسط 7 أيام</th><th>جهّز</th><th>المجهَّز فعلاً</th><th>المتبقي آخر اليوم</th></tr></thead><tbody>${materialRows}</tbody></table>` : ""}
${rising.length ? `<h2>أصناف طلبها يزيد هذا الأسبوع</h2><ul class="mr-notes">${rising.map((i) => `<li class="n-warn">${esc(i.name)}: متوسط آخر 7 أيام ${q(i.avg7)} مقابل ${q(i.avg30)} في 30 يوماً (▲ ${i.trendPct}٪) — لا تنقص عن ${n0(i.prepare)}.</li>`).join("")}</ul>` : ""}
<p class="mr-foot">«حضّر» = مبيعات ${esc(d.weekday)} في آخر 13 أسبوعاً (الأحدث أثقل وزناً، والأيام الشاذة محصورة)${momentum}، مصحَّحاً بمقارنة توقّع آخر 14 يوماً بما بيع فعلاً. اليوم الجاري لا يدخل في الحساب لأنه لم يكتمل. «خطأ التوقّع» متوسط الفرق بين المتوقع والمباع في آخر 14 يوماً. البنود بالكيلو ومواد المخزون = استهلاك آخر 7 أيام في فوديكس (حسب الوصفات) لكل ريال مبيعات × المبيعات المتوقعة — إن ظهرت مادة بكمية غير معقولة فوصفتها في فوديكس تحتاج تصحيحاً. المناسبات والأعياد والأمطار لا يعرفها التوقّع — زد أو انقص لها بتقديرك.</p>
</div></article>`;
}

function printPlan() {
  if (!state.data) return;
  const w = window.open("", "_blank");
  if (!w) return setAlert(el("prep-alert"), "اسمح بالنوافذ المنبثقة للطباعة.", "warn");
  w.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>خطة التحضير — ${esc(state.data.target)}</title><style>@page{size:A4 landscape;margin:8mm}body{margin:0;background:#fff}${REPORT_CSS}</style></head><body>${prepHtml(state.data)}<script>window.onload=()=>window.print()<\/script></body></html>`);
  w.document.close();
}

/* ── بنود التحضير والإرسال الآلي ─────────────────────────────────── */

function componentRow(c = { group: "", unit: "حبة", stock: "", product: "", factor: "" }) {
  const tr = document.createElement("tr");
  const input = (value, attrs = {}) => {
    const node = document.createElement("input");
    Object.assign(node, attrs);
    if (attrs.list) node.setAttribute("list", attrs.list);
    node.value = value;
    const td = document.createElement("td");
    td.append(node);
    tr.append(td);
    return node;
  };
  const group = input(c.group, { type: "text", placeholder: "مثال: دجاج شواية" });
  const unit = input(c.unit, { type: "text", placeholder: "حبة أو صحن", size: 6 });
  const stock = input(c.stock, { type: "text", placeholder: "مثال: دجاج 1000", list: "prep-material-names" });
  const product = input(c.product, { type: "text", placeholder: "اسم الصنف كما في فوديكس", list: "prep-item-names" });
  const factor = input(c.factor, { type: "number", min: "0", step: "any", placeholder: "0.25" });
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn btn--ghost btn--xs";
  remove.textContent = "حذف";
  remove.addEventListener("click", () => tr.remove());
  const td = document.createElement("td");
  td.append(remove);
  tr.append(td);
  tr._value = () => ({ group: group.value.trim(), unit: unit.value.trim(), stock: stock.value.trim(), product: product.value.trim(), factor: Number(factor.value) || 0 });
  return tr;
}

async function saveComponents(button) {
  const rows = [...el("prep-components").children].map((tr) => tr._value()).filter((x) => x.group && (x.product ? x.factor > 0 : x.stock));
  setBusy(button, true);
  const res = await api("/finance/prep-plan/groups", { method: "PUT", body: { branchId: state.branchId(), rows, auto: el("prep-auto").value === "1", sendTime: el("prep-send-time").value, reportTime: el("prep-report-time").value } });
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
  if (!confirm(`إرسال خطة تحضير ${state.data.weekday} ${state.data.target} واتساب إلى: ${names}؟ تُحفظ الكميات المرسلة ويُقارن بها تقرير اليوم.`)) return;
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
  const options = (id, names) => el(id).replaceChildren(...(names ?? []).map((n) => Object.assign(document.createElement("option"), { value: n })));
  options("prep-item-names", res.itemNames);
  options("prep-material-names", res.materialNames);
  const rows = (res.groupConfig ?? []).flatMap((g) => (g.products.length ? g.products : [{ name: "", factor: "" }]).map((p) => ({ group: g.name, unit: g.unit, stock: g.stock, product: p.name, factor: p.factor })));
  el("prep-components").replaceChildren(...(rows.length ? rows : [undefined]).map((c) => componentRow(c)));
  el("prep-defaults-note").hidden = Boolean(res.groupsSaved);
  el("prep-auto").value = res.settings?.auto === false ? "0" : "1";
  el("prep-send-time").value = res.settings?.sendTime ?? "21:00";
  el("prep-report-time").value = res.settings?.reportTime ?? "09:00";
  if (!state.report) await loadReport();
}

/* ── تقرير التحضير ───────────────────────────────────────────────── */

const verdict = (r) => (r.over === null ? '<span style="color:var(--mute)">بلا خطة</span>' : r.over > 0 ? `<span class="bad">زيادة ${q2(r.over)} ${esc(r.unit)}</span>` : '<span class="good">ضمن الحد</span>');

function dayTable(day) {
  const rows = day.rows
    .filter((r) => r.sent || r.used > 0 || r.waste > 0)
    .map((r) => `<tr><td><strong>${esc(r.name)}</strong> <small style="color:var(--mute)">${esc(r.unit || r.countUnit)}</small></td><td class="num">${r.sent ? q2(r.sent.prepare) : "—"}</td><td class="num">${r.sent ? q2(r.sent.limit) : "—"}</td><td class="num">${q2(r.used)}</td><td class="num">${r.produced > 0 ? q2(r.produced) : "—"}</td><td class="num">${r.waste > 0 ? q2(r.waste) : "—"}</td><td class="num">${q2(r.prepared)}</td><td>${verdict(r)}</td><td class="num">${r.overCost ? q2(r.overCost) : "—"}</td><td class="num">${r.errorPct === null ? "—" : `${r.errorPct > 0 ? "+" : ""}${r.errorPct}٪`}</td></tr>`)
    .join("");
  return `<h2>${esc(day.weekday)} ${esc(day.date)} <small>${day.planSent ? `أُرسلت الخطة إلى ${esc(day.sentTo)}` : "لم تُرسل خطة لهذا اليوم"}${day.overCost > 0 ? ` · زيادة التحضير ${q2(day.overCost)} ريال` : ""}</small></h2>
<table><thead><tr><th>البند</th><th class="num">المرسَل</th><th class="num">الحد الأعلى</th><th class="num">المباع</th><th class="num">المنتَج</th><th class="num">الهدر</th><th class="num">المحضَّر</th><th>النتيجة</th><th class="num">تكلفة الزيادة</th><th class="num">خطأ التوقّع</th></tr></thead><tbody>${rows || '<tr><td colspan="10" style="color:var(--mute)">لا حركة للبنود في هذا اليوم.</td></tr>'}</tbody></table>`;
}

export function reportHtml(d) {
  const s = d.summary;
  const monthly = d.from !== d.to;
  const summary = monthly
    ? `<h2>مجموع الشهر لكل بند <small>${s.daysWithPlan} يوماً أُرسلت خطته من ${s.days}</small></h2><table><thead><tr><th>البند</th><th class="num">أيام بخطة</th><th class="num">المرسَل</th><th class="num">المباع</th><th class="num">المحضَّر</th><th class="num">الهدر</th><th class="num">الزيادة</th><th class="num">أيام الزيادة</th><th class="num">تكلفة الزيادة</th><th class="num">متوسط خطأ التوقّع</th></tr></thead><tbody>${s.rows.map((r) => `<tr><td><strong>${esc(r.name)}</strong> <small style="color:var(--mute)">${esc(r.unit)}</small></td><td class="num">${r.days}</td><td class="num">${q2(r.sent)}</td><td class="num">${q2(r.used)}</td><td class="num">${q2(r.prepared)}</td><td class="num">${q2(r.waste)}</td><td class="num">${r.over > 0 ? `<span class="bad">${q2(r.over)}</span>` : "0"}</td><td class="num">${r.overDays}</td><td class="num">${q2(r.overCost)}</td><td class="num">${r.avgErrorPct === null ? "—" : `±${r.avgErrorPct}٪`}</td></tr>`).join("")}</tbody></table>`
    : "";
  return `<article class="mr">
<header class="mr-head"><div><h1>تقرير التحضير — ${monthly ? `شهر ${esc(d.month)}` : esc(d.from)}</h1><p>${esc(d.branchName ?? "")} · المرسَل لمدير المطعم مقابل الفعلي من فوديكس</p></div><div class="mr-brand">سِجل · صدر ${esc(d.today ?? "")}</div></header>
<div class="mr-body">
<div class="mr-kpis"><div class="mr-kpi"><span>تكلفة زيادة التحضير</span><strong>${q2(s.overCost)}</strong><em>ريال</em></div><div class="mr-kpi"><span>أيام أُرسلت خطتها</span><strong>${s.daysWithPlan}</strong><em>من ${s.days} يوماً</em></div></div>
${summary}
${d.days.length ? d.days.map(dayTable).join("") : '<p style="color:var(--mute)">لا أيام مكتملة في هذه الفترة.</p>'}
<p class="mr-foot">المحضَّر = المنتَج المسجَّل في فوديكس، وإن لم يُسجَّل إنتاج فالمباع + الهدر المسجَّل. الزيادة = المحضَّر − الأكبر من (الحد الأعلى، المباع): ما بيع لا يُحسب زيادة ولو تجاوز الحد. تكلفة الزيادة بسعر الوحدة في المخزون، وهي للمراجعة والمساءلة لا للخصم: قد يكون سببها خارجاً عن مدير المطعم. الهدر غير المسجَّل في فوديكس لا يظهر هنا — يكشفه الجرد. خطأ التوقّع: موجب = توقّعنا أكثر مما بيع.</p>
</div></article>`;
}

async function loadReport() {
  const params = new URLSearchParams();
  if (el("prep-report-month").value) params.set("month", el("prep-report-month").value);
  else if (el("prep-report-date").value) params.set("date", el("prep-report-date").value);
  if (state.branchId()) params.set("branchId", state.branchId());
  const box = el("prep-report-body");
  box.textContent = "جاري إعداد التقرير…";
  const res = await api(`/finance/prep-report?${params}`);
  if (!res.ok) {
    box.textContent = res.error ?? "تعذّر إعداد التقرير";
    return;
  }
  state.report = res;
  if (!el("prep-report-month").value && !el("prep-report-date").value) el("prep-report-date").value = res.from;
  box.innerHTML = `<style>${REPORT_CSS}</style>${reportHtml(res)}`;
}

function printHtml(title, html) {
  const w = window.open("", "_blank");
  if (!w) return setAlert(el("prep-alert"), "اسمح بالنوافذ المنبثقة للطباعة.", "warn");
  w.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${esc(title)}</title><style>@page{size:A4 landscape;margin:8mm}body{margin:0;background:#fff}${REPORT_CSS}</style></head><body>${html}<script>window.onload=()=>window.print()<\/script></body></html>`);
  w.document.close();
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
  el("prep-report-load").addEventListener("click", loadReport);
  el("prep-report-date").addEventListener("change", () => {
    el("prep-report-month").value = "";
    loadReport();
  });
  el("prep-report-month").addEventListener("change", loadReport);
  el("prep-report-print").addEventListener("click", () => state.report && printHtml("تقرير التحضير", reportHtml(state.report)));
  for (const node of document.querySelectorAll("[data-prep-manage]")) node.hidden = !can("settlements.manage");
}
