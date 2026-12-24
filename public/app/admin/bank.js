/**
 * المالية ← «البنك والمطابقة».
 *
 * كشف البنك (Excel/CSV) يُقرأ هنا في المتصفح بمكتبة SheetJS، وتُرسل حركاته
 * فقط إلى الخادم. بعدها تُثبَّت أسماء الجهات مرة واحدة، فيطابق الخادم
 * الإيداعات بمستحقات فوديكس والتحويلات بمشتريات الموردين.
 *
 * «الاسم المطابق» يُختار من قائمة: المورد كما في الفواتير (أو «بدون مطابقة»)،
 * طريقة الدفع في فوديكس، ولبقية البنود توجيه اختياري (اسم العهدة، نوع الإيراد…).
 * ولأي حركة بعينها توجيه يدوي من جدول «حركات الكشف».
 */

import { api, el, formatMoney, setAlert, setBusy, todayIso } from "../api.js";

const XLSX_URL = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/xlsx.mjs";
const state = { can: () => false, data: null, branchId: () => "", txFilter: "" };

/** توجيهات مقترحة لكل بند (تُضاف إليها التوجيهات التي سبق استعمالها). */
const DIRECTION_HINTS = {
  credit_card: ["عهدة البطاقة الائتمانية"],
  custody: ["عهدة مشتريات", "عهدة مدير الفرع"],
  other_income: ["دعم حكومي (منشآت)", "استرداد من مورد", "تمويل / قرض", "تحويل من حساب آخر"],
  owner: ["سحب المالك", "إيداع المالك"],
  operating_expenses: ["إيجار المحل", "سكن العمال", "صيانة", "نقل ومواصلات"],
};
let nameControlSeq = 0;

const money = (v) => (v === null || v === undefined ? "—" : formatMoney(v));
const alertBox = () => el("fh-alert");

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c instanceof Node ? c : String(c));
  return node;
}

function badge(text, tone = "") {
  return h("span", { className: `badge ${tone}` }, text);
}

function tile(label, value, tone = "", note = "") {
  return h(
    "div",
    { className: `fin-tile${tone ? ` fin-tile--${tone}` : ""}` },
    h("span", { className: "fin-tile__label" }, label),
    h("strong", { className: "fin-tile__value" }, value),
    note ? h("span", { className: "fin-tile__note" }, note) : null,
  );
}

function table(headers, rows) {
  return h(
    "div",
    { className: "table-wrap" },
    h("table", { className: "table" }, h("thead", {}, h("tr", {}, headers.map((x) => h("th", {}, x)))), h("tbody", {}, rows)),
  );
}

function diffBadge(diff, expected) {
  if (!expected && !diff) return badge("—");
  if (Math.abs(diff) < 0.01) return badge("مطابق", "badge--ok");
  return badge(`${diff < 0 ? "ناقص" : "زائد"} ${formatMoney(Math.abs(diff))}`, diff < 0 ? "badge--disputed" : "badge--warn");
}

/* ── قراءة ملف البنك ─────────────────────────────────────────── */

function toIsoDate(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  return null;
}

const num = (v) => {
  if (typeof v === "number") return v;
  const n = Number(String(v ?? "").replace(/[,\s]/g, "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

/** يجد صف العناوين (Date/التاريخ، Credit/دائن ...) ثم يقرأ الحركات تحته. */
function rowsFromSheet(matrix) {
  const find = (cells, words) => cells.findIndex((c) => words.some((w) => String(c ?? "").trim().toLowerCase() === w));
  let header = -1;
  let col = {};
  for (let i = 0; i < Math.min(matrix.length, 40); i++) {
    const cells = matrix[i] ?? [];
    const date = find(cells, ["date", "التاريخ", "تاريخ العملية", "transaction date"]);
    const credit = find(cells, ["credit", "دائن", "إيداع", "ايداع"]);
    const debit = find(cells, ["debit", "مدين", "سحب"]);
    if (date >= 0 && credit >= 0 && debit >= 0) {
      header = i;
      col = {
        date,
        credit,
        debit,
        desc: find(cells, ["description", "الوصف", "البيان", "details"]),
        balance: find(cells, ["balance", "الرصيد"]),
      };
    }
    if (header >= 0 && i > header) break;
  }
  if (header < 0) throw new Error("لم أجد أعمدة (التاريخ، دائن، مدين) في الملف.");
  const out = [];
  for (const r of matrix.slice(header + 1)) {
    const date = toIsoDate(r?.[col.date]);
    if (!date) continue;
    const credit = Math.abs(num(r[col.credit]));
    const debit = Math.abs(num(r[col.debit]));
    if (!credit && !debit) continue;
    out.push({
      date,
      description: col.desc >= 0 ? String(r[col.desc] ?? "") : "",
      credit,
      debit,
      balance: col.balance >= 0 ? num(r[col.balance]) : null,
    });
  }
  return out;
}

/* كشف البطاقة الائتمانية: تاريخ العملية، المبلغ، الوصف، المبلغ (DR/CR)، تاريخ القيد، الحالة */

const cellText = (c) => String(c ?? "").trim().toLowerCase();

/** موضع أعمدة كشف البطاقة، أو null إن لم تكن الورقة كشف بطاقة. */
function cardHeader(matrix) {
  for (let i = 0; i < Math.min(matrix.length, 40); i++) {
    const cells = (matrix[i] ?? []).map(cellText);
    const post = cells.findIndex((c) => c === "process date" || c === "posting date" || c === "تاريخ القيد");
    const date = cells.findIndex((c) => c === "transaction date" || c === "تاريخ العملية");
    if (post < 0 || date < 0) continue;
    const amounts = cells.map((c, k) => (c === "amount" || c === "المبلغ" ? k : -1)).filter((k) => k >= 0);
    if (!amounts.length) continue;
    return {
      row: i,
      date,
      post,
      amounts,
      desc: cells.findIndex((c) => c === "description" || c === "الوصف"),
      status: cells.findIndex((c) => c === "status" || c === "الحالة"),
    };
  }
  return null;
}

/**
 * عمليات كشف البطاقة: DR شراء (مدين)، CR سداد وارد أو مرتجع (دائن).
 * الكشف يعرض تاريخين؛ الأسبق هو يوم الشراء والأحدث يوم القيد. «غير مفوتر» مقيَّدة فتُقبل، والمعلّقة تُترك حتى تُقيَّد.
 */
export function cardRowsFromSheet(matrix, col) {
  const out = [];
  let pending = 0;
  for (const r of matrix.slice(col.row + 1)) {
    const a = toIsoDate(r?.[col.date]);
    const b = toIsoDate(r?.[col.post]);
    if (!a && !b) continue;
    // عمود المبلغ الذي يحمل DR/CR هو المعتمد؛ وإلا فأول عمود مبلغ (مدين)
    const marked = col.amounts.map((k) => String(r[k] ?? "")).find((v) => /\b(DR|CR)\b/i.test(v));
    const raw = marked ?? String(r[col.amounts[0]] ?? "");
    const amount = Math.abs(num(raw));
    if (!amount) continue;
    const status = col.status >= 0 ? String(r[col.status] ?? "") : "";
    if (/pending|معلّ?ق/i.test(status)) {
      pending++;
      continue;
    }
    const isCredit = /\bCR\b/i.test(raw);
    const dates = [a, b].filter(Boolean).sort();
    out.push({
      date: dates[0],
      postDate: dates[dates.length - 1],
      description: col.desc >= 0 ? String(r[col.desc] ?? "") : "",
      credit: isCredit ? amount : 0,
      debit: isCredit ? 0 : amount,
      balance: null,
    });
  }
  return { rows: out, pending };
}

async function readBankFile(file, account) {
  const XLSX = await import(XLSX_URL);
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array", cellDates: true });
  const sheets = wb.SheetNames.map((name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: "" }));
  const cardSheets = sheets.map((m) => ({ m, col: cardHeader(m) })).filter((x) => x.col);
  // الكشفان لا يختلطان: ملف البطاقة لا يُقبل في الحساب الأساسي ولا العكس
  if (account === "card") {
    if (!cardSheets.length) throw new Error("هذا ليس كشف بطاقة ائتمانية (لا أجد «تاريخ العملية» و«تاريخ القيد»). إن كان كشف الحساب الأساسي فاختر «الحساب الأساسي».");
    let rows = [];
    let pending = 0;
    for (const { m, col } of cardSheets) {
      const res = cardRowsFromSheet(m, col);
      rows = rows.concat(res.rows);
      pending += res.pending;
    }
    if (!rows.length) throw new Error("الملف لا يحوي عمليات مقيّدة.");
    return { rows, pending };
  }
  if (cardSheets.length) throw new Error("هذا كشف البطاقة الائتمانية — اختر «البطاقة الائتمانية (عهدة)» من خانة الحساب ثم ارفعه، حتى لا يختلط بالحساب الأساسي.");
  let rows = [];
  let lastError = null;
  for (const matrix of sheets) {
    try {
      rows = rows.concat(rowsFromSheet(matrix));
    } catch (e) {
      lastError = e;
    }
  }
  if (!rows.length) throw lastError ?? new Error("الملف لا يحوي حركات.");
  return { rows, pending: 0 };
}

async function upload(event) {
  event.preventDefault();
  const input = el("bank-file");
  const file = input.files?.[0];
  if (!file) return setAlert(alertBox(), "اختر ملف كشف البنك أولاً.", "error");
  if (/\.pdf$/i.test(file.name)) return setAlert(alertBox(), "ملف PDF لا يُقرأ هنا بعد — صدّر الكشف من البنك بصيغة Excel.", "error");
  const button = event.target.querySelector("button[type=submit]");
  setBusy(button, true);
  try {
    const account = el("bank-account").value === "card" ? "card" : "main";
    const { rows, pending } = await readBankFile(file, account);
    const res = await api("/bank/import", { method: "POST", body: { branchId: state.branchId(), account, rows, pendingSkipped: pending, fileName: file.name } });
    setAlert(alertBox(), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
    if (res.ok) {
      input.value = "";
      if (res.from) el("bank-from").value = res.from;
      if (res.to) el("bank-to").value = res.to;
      await loadBank();
    }
  } catch (e) {
    setAlert(alertBox(), `تعذّر قراءة الملف: ${e.message}`, "error");
  } finally {
    setBusy(button, false);
  }
}

/* ── العرض ─────────────────────────────────────────────────────── */

/**
 * خانة «الاسم المطابق» حسب البند:
 *   مورد   ← قائمة بأسماء الموردين كما في الفواتير + «بدون مطابقة»
 *   مبيعات ← قائمة بطرق الدفع في فوديكس
 *   غيرهما ← توجيه اختياري يُكتب أو يُختار (اسم العهدة، نوع الإيراد…) ويجوز تركه فارغاً
 */
function nameControl(d, { category, value, suggested = "", disabled = false }) {
  const pick = (options, current) => {
    const node = h("select", { disabled, className: "bank-name" }, options.map(([v, text]) => h("option", { value: v }, text)));
    node.value = current;
    return node;
  };
  const withCurrent = (names, current, missingNote) => {
    const opts = names.map((n) => [n, n]);
    if (current && !names.includes(current)) opts.unshift([current, `${current} ${missingNote}`]);
    return opts;
  };
  const supplierValue = category === "supplier" ? suggested || value : "";
  const supplier = pick([["", "— بدون مطابقة (لا فاتورة لها) —"], ...withCurrent(d.supplierNames, supplierValue, "(لا فواتير بهذا الاسم)")], supplierValue);
  const salesValue = category === "sales_provider" ? value : "";
  const sales = pick([["", "— اختر طريقة الدفع —"], ...withCurrent(d.methodNames, salesValue, "(غير موجودة في فوديكس)")], salesValue);
  const listId = `bank-dir-${++nameControlSeq}`;
  const list = h("datalist", { id: listId });
  const free = h("input", { type: "text", className: "bank-name", list: listId, placeholder: "التوجيه (اختياري)", disabled });
  free.value = category === "supplier" || category === "sales_provider" ? "" : value;
  const node = h("span", {}, supplier, sales, free, list);
  const sync = (c) => {
    supplier.hidden = c !== "supplier";
    sales.hidden = c !== "sales_provider";
    free.hidden = c === "supplier" || c === "sales_provider";
    const names = [...new Set([...(DIRECTION_HINTS[c] ?? []), ...(d.directionNames?.[c] ?? [])])];
    list.replaceChildren(...names.map((n) => h("option", { value: n })));
    free.placeholder = c === "credit_card" || c === "custody" ? "اسم العهدة (اختياري)" : c === "other_income" ? "نوع الإيراد (اختياري)" : "التوجيه (اختياري)";
  };
  sync(category);
  return {
    node,
    sync,
    value: (c) => (c === "supplier" ? supplier.value : c === "sales_provider" ? sales.value : free.value.trim()),
  };
}

function partiesCard(d) {
  const cats = d.categoryLabels;
  const editable = state.can("settlements.manage");
  let suggestions = 0;
  const rows = d.parties.map((p) => {
    const cat = h(
      "select",
      { disabled: !editable },
      Object.entries(cats).map(([k, v]) => h("option", { value: k, selected: k === p.rule.category }, v)),
    );
    const name = nameControl(d, { category: p.rule.category, value: p.rule.mappedName, suggested: p.suggestedName, disabled: !editable });
    const lag = h("input", { type: "number", min: "0", max: "30", step: "1", value: String(p.rule.lagDays), style: "width:4.5em", disabled: !editable });
    const sync = () => {
      name.sync(cat.value);
      lag.hidden = cat.value !== "sales_provider";
    };
    cat.addEventListener("change", sync);
    sync();
    // مورد اسمه ليس في الفواتير: إما اقتراح بأقرب اسم ينتظر التثبيت، أو يحتاج اختياراً
    let status = p.rule.confirmed ? badge("مثبّت", "badge--ok") : badge("مقترح", "badge--warn");
    if (p.rule.category === "supplier" && !p.nameFound) {
      if (p.suggestedName) suggestions++;
      status = p.suggestedName ? badge("اقتراح مورد — راجعه ثم ثبّت", "badge--warn") : badge("اختر المورد", "badge--warn");
    }
    const tr = h(
      "tr",
      {},
      h("td", {}, p.counterparty),
      h("td", {}, p.direction === "in" ? badge("وارد", "badge--ok") : badge("صادر")),
      h("td", {}, String(p.count)),
      h("td", {}, money(p.total)),
      h("td", {}, cat),
      h("td", {}, name.node),
      h("td", {}, lag),
      h("td", {}, status),
    );
    tr._rule = () => ({ counterparty: p.counterparty, category: cat.value, mappedName: name.value(cat.value), lagDays: Number(lag.value) || 0 });
    return tr;
  });
  const save = h("button", { type: "button", className: "btn btn--primary btn--sm" }, "تثبيت الأسماء");
  save.addEventListener("click", async () => {
    setBusy(save, true);
    const res = await api("/bank/rules", { method: "PUT", body: { branchId: state.branchId(), rules: rows.map((r) => r._rule()) } });
    setBusy(save, false);
    setAlert(alertBox(), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
    if (res.ok) await loadBank();
  });
  return h(
    "section",
    { className: "card" },
    h("h3", { className: "card__title card__title--sm" }, `تثبيت الجهات (${d.totals.unconfirmed} بانتظار التثبيت)`),
    h(
      "p",
      { className: "hint" },
      "اختر لكل جهة بندها واسمها المطابق ثم اضغط «تثبيت الأسماء»؛ الكشوف القادمة توزَّع تلقائياً. المورد يُختار باسمه كما في الفواتير (أو «بدون مطابقة» لدفعة لا فاتورة لها)، وسداد البطاقة والعهد والإيراد يُكتب لها توجيه اختياري أو تُترك فارغة. مهلة الوصول = بعد كم يوم يصل مبلغ اليوم للبنك (1 لفودكس باي والشبكة، 0 للتطبيقات التي تحوّل على دفعات).",
    ),
    suggestions ? h("p", { className: "hint" }, `اقترح البرنامج أقرب اسم مورد في الفواتير لـ${suggestions} جهة — راجع الاقتراح ثم اضغط «تثبيت الأسماء» ليُعتمد.`) : null,
    table(["الجهة في كشف البنك", "الاتجاه", "عدد", "المبلغ", "البند", "الاسم المطابق", "مهلة الوصول (يوم)", "الحالة"], rows),
    editable ? h("div", { className: "row" }, save) : null,
  );
}

function salesCard(d) {
  const detail = h("div");
  const rows = d.sales.map((s) =>
    h(
      "tr",
      {},
      h("td", {}, s.provider),
      h("td", {}, s.senders.length ? s.senders.join("، ") : badge("لا توجد جهة في البنك", "badge--warn")),
      h("td", {}, money(s.expected)),
      h("td", {}, money(s.received)),
      h("td", {}, diffBadge(s.difference, s.expected)),
      h("td", {}, s.feeRate === null ? "—" : `${s.feeRate}%`),
      h(
        "td",
        {},
        s.days.length || s.deposits.length
          ? h("button", { type: "button", className: "btn btn--ghost btn--xs", onclick: () => showSalesDetail(detail, s) }, "تفاصيل")
          : "",
      ),
    ),
  );
  return h(
    "section",
    { className: "card" },
    h("h3", { className: "card__title card__title--sm" }, "مطابقة المبيعات: مستحقات فوديكس ↔ الإيداعات"),
    d.firstSalesDay && d.firstSalesDay > d.from
      ? h("p", { className: "hint" }, `فواتير فوديكس المحفوظة تبدأ من ${d.firstSalesDay}؛ ما قبله يظهر «ناقص» لأن المستحق صفر. اسحب الفواتير السابقة من «الرقابة ← فواتير فوديكس» لتكتمل المطابقة.`)
      : null,
    table(["طريقة الدفع (فوديكس)", "الجهة في البنك", "المستحق", "الواصل", "الفرق", "العمولة", ""], rows),
    h("p", { className: "hint" }, "الفرق السالب الصغير (نحو 1–2٪) عمولة الجهة عادةً؛ الفرق الكبير أو يوم بلا إيداع يحتاج مراجعة. التطبيقات تحوّل على دفعات، فتُقارن بمجموع الفترة."),
    detail,
  );
}

function showSalesDetail(box, s) {
  const parts = [h("h4", { className: "card__title card__title--xs" }, `تفاصيل ${s.provider}`)];
  if (s.days.length) {
    parts.push(
      table(
        ["يوم المبيعات", "المستحق", "يوم الإيداع", "الواصل", "الفرق", "العمولة"],
        s.days.map((r) =>
          h(
            "tr",
            {},
            h("td", {}, r.salesDate),
            h("td", {}, money(r.expected)),
            h("td", {}, r.depositDate),
            h("td", {}, money(r.received)),
            h("td", {}, diffBadge(r.difference, r.expected)),
            h("td", {}, r.feeRate === null ? "—" : `${r.feeRate}%`),
          ),
        ),
      ),
    );
  } else {
    parts.push(table(["تاريخ الإيداع", "المبلغ"], s.deposits.map((x) => h("tr", {}, h("td", {}, x.date), h("td", {}, money(x.amount))))));
  }
  box.replaceChildren(...parts);
}

/* ── مطابقة المشتريات: مربع بفلاتر (مورد، مدة، تاريخ، مبلغ) وطباعة ── */

const pur = { filters: { supplier: "", kind: "", period: "", from: "", to: "", min: "", max: "" }, size: 10, page: 1 };

function isoShift(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** حدود «المدة» السريعة داخل الفترة المعروضة. */
function periodBounds(period, d) {
  const today = todayIso();
  if (period === "7") return [isoShift(today, -6), today];
  if (period === "30") return [isoShift(today, -29), today];
  if (period === "month") return [`${today.slice(0, 8)}01`, today];
  if (period === "prev") {
    const first = new Date(`${today.slice(0, 8)}01T12:00:00Z`);
    const lastPrev = new Date(first.getTime() - 86_400_000).toISOString().slice(0, 10);
    return [`${lastPrev.slice(0, 8)}01`, lastPrev];
  }
  return [d.from, d.to];
}

function filteredPurchases(d) {
  const f = pur.filters;
  const [pFrom, pTo] = periodBounds(f.period, d);
  const from = f.from || pFrom;
  const to = f.to || pTo;
  const min = f.min === "" ? null : Number(f.min);
  const max = f.max === "" ? null : Number(f.max);
  const lines = (d.purchaseLines ?? []).filter(
    (l) =>
      (!f.supplier || l.supplier === f.supplier) &&
      (!f.kind || l.kind === f.kind) &&
      (!from || !l.date || l.date >= from) &&
      (!to || !l.date || l.date <= to) &&
      (min === null || l.amount >= min) &&
      (max === null || l.amount <= max),
  );
  const map = new Map();
  for (const l of lines) {
    const s = map.get(l.supplier) ?? { supplier: l.supplier, invoices: 0, net: 0, invoiceCount: 0, paid: 0, payments: 0, unlinked: false, vatExempt: exemptSet(d).has(l.supplier) };
    if (l.kind === "invoice") {
      s.invoices += l.amount;
      s.net += l.net ?? l.amount;
      s.invoiceCount++;
    } else {
      s.paid += l.amount;
      s.payments++;
      if (l.unlinked) s.unlinked = true;
    }
    map.set(l.supplier, s);
  }
  const summary = [...map.values()]
    .map((s) => ({ ...s, invoices: Math.round(s.invoices * 100) / 100, net: Math.round(s.net * 100) / 100, paid: Math.round(s.paid * 100) / 100, difference: Math.round((s.paid - s.invoices) * 100) / 100 }))
    .sort((a, b) => Math.max(b.invoices, b.paid) - Math.max(a.invoices, a.paid));
  return { lines, summary, from, to };
}

/** الموردون المعلَّمون «بلا ضريبة» في هذه المطابقة. */
const exemptSet = (d) => (d._exempt ??= new Set((d.purchases ?? []).filter((p) => p.vatExempt).map((p) => p.supplier)));

/** فرق تقريب الضريبة (ريال أو 0.2٪ من الفواتير) لا يُعدّ خللاً. */
const isRounding = (s) => Math.abs(s.difference) <= Math.max(1, s.invoices * 0.002);

function purchaseResult(s) {
  // «بدون مطابقة» مثبّتة عمداً لا تُعدّ خللاً؛ غيرها يحتاج اختيار المورد في «تثبيت الجهات»
  if (!s.invoiceCount) return s.unlinked ? badge("بلا فاتورة — مثبّتة") : badge("دفعة بلا فاتورة — اختر المورد في «تثبيت الجهات»", "badge--warn");
  if (!s.payments) return badge("فاتورة لم تُدفع من البنك ولا البطاقة", "");
  if (Math.abs(s.difference) >= 0.01 && isRounding(s)) return badge(`مطابق (فرق تقريب ${formatMoney(Math.abs(s.difference))})`, "badge--ok");
  return diffBadge(s.difference, s.invoices);
}

function printPurchases(d) {
  const { lines, summary, from, to } = filteredPurchases(d);
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const f = pur.filters;
  const totalInv = summary.reduce((a, s) => a + s.invoices, 0);
  const totalPaid = summary.reduce((a, s) => a + s.paid, 0);
  const resultText = (s) => (!s.invoiceCount ? (s.unlinked ? "بلا فاتورة (مثبّتة)" : "دفعة بلا فاتورة") : !s.payments ? "لم تُدفع من البنك ولا البطاقة" : isRounding(s) ? "مطابق" : `${s.difference < 0 ? "ناقص" : "زائد"} ${money(Math.abs(s.difference))}`);
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>مطابقة المشتريات</title>
<style>@page{size:A4;margin:12mm}body{font-family:Tahoma,Arial,sans-serif;color:#111}h1{font-size:18px;margin:0 0 4px}h3{font-size:14px;margin:16px 0 6px}.meta{font-size:12px;color:#444}
table{width:100%;border-collapse:collapse;font-size:11px}th,td{border:1px solid #999;padding:4px;text-align:right}th{background:#eee}tfoot td{font-weight:bold;background:#f6f6f6}</style></head>
<body><h1>مطابقة المشتريات: فواتير الموردين ↔ التحويلات</h1>
<div class="meta">الفترة ${esc(from)} إلى ${esc(to)}${f.supplier ? ` · المورد: ${esc(f.supplier)}` : " · كل الموردين"}${f.kind ? ` · ${f.kind === "invoice" ? "الفواتير فقط" : "التحويلات فقط"}` : ""}${f.min !== "" ? ` · من مبلغ ${esc(f.min)}` : ""}${f.max !== "" ? ` · إلى مبلغ ${esc(f.max)}` : ""}</div>
<h3>الملخّص حسب المورد</h3>
<table><thead><tr><th>المورد</th><th>الفواتير قبل الضريبة</th><th>الفواتير بالضريبة</th><th>العدد</th><th>المدفوع (بنك + بطاقة)</th><th>العدد</th><th>النتيجة</th></tr></thead>
<tbody>${summary.map((s) => `<tr><td>${esc(s.supplier)}${s.vatExempt ? " (بلا ضريبة)" : ""}</td><td>${esc(money(s.net))}</td><td>${esc(money(s.invoices))}</td><td>${s.invoiceCount}</td><td>${esc(money(s.paid))}</td><td>${s.payments}</td><td>${esc(resultText(s))}</td></tr>`).join("") || '<tr><td colspan="7">لا نتائج.</td></tr>'}</tbody>
<tfoot><tr><td>الإجمالي</td><td></td><td>${esc(money(totalInv))}</td><td></td><td>${esc(money(totalPaid))}</td><td></td><td>${esc(money(totalPaid - totalInv))}</td></tr></tfoot></table>
<h3>التفصيل (${lines.length} سطر)</h3>
<table><thead><tr><th>التاريخ</th><th>المورد</th><th>النوع</th><th>المبلغ</th><th>قبل الضريبة</th><th>المرجع</th><th>المصدر</th></tr></thead>
<tbody>${lines.map((l) => `<tr><td>${esc(l.date)}</td><td>${esc(l.supplier)}</td><td>${l.kind === "invoice" ? "فاتورة" : "دفعة"}</td><td>${esc(money(l.amount))}</td><td>${l.kind === "invoice" && l.net !== undefined && l.net !== l.amount ? esc(money(l.net)) : "—"}</td><td>${esc(l.reference)}</td><td>${esc(l.source)}</td></tr>`).join("") || '<tr><td colspan="7">لا نتائج.</td></tr>'}</tbody></table>
<script>window.onload=()=>window.print()</script></body></html>`;
  const w = window.open("", "_blank");
  if (!w) return setAlert(alertBox(), "اسمح بالنوافذ المنبثقة للطباعة.", "warn");
  w.document.write(html);
  w.document.close();
}

function purchasesCard(d) {
  const card = h("section", { className: "card" });
  const f = pur.filters;
  const suppliers = [...new Set((d.purchaseLines ?? []).map((l) => l.supplier))].sort((a, b) => a.localeCompare(b, "ar"));
  if (f.supplier && !suppliers.includes(f.supplier)) f.supplier = "";

  const field = (label, control) => h("label", { className: "field field--sm" }, h("span", { className: "field__label" }, label), control);
  const select = (key, options) => {
    const node = h("select", {}, options.map(([value, text]) => h("option", { value }, text)));
    node.value = f[key];
    node.addEventListener("change", () => {
      f[key] = node.value;
      if (key === "period") {
        f.from = "";
        f.to = "";
      }
      pur.page = 1;
      draw();
    });
    return node;
  };
  const input = (key, type, attrs = {}) => {
    const node = h("input", { type, ...attrs });
    node.value = f[key];
    node.addEventListener("change", () => {
      f[key] = node.value;
      pur.page = 1;
      draw();
    });
    return node;
  };

  const body = h("div", {});
  function draw() {
    const { lines, summary, from, to } = filteredPurchases(d);
    const totalInv = summary.reduce((a, s) => a + s.invoices, 0);
    const totalPaid = summary.reduce((a, s) => a + s.paid, 0);
    const last = Math.max(1, Math.ceil(lines.length / pur.size));
    pur.page = Math.min(Math.max(1, pur.page), last);
    const start = (pur.page - 1) * pur.size;
    const sizeSelect = h("select", { className: "pager__select" }, [5, 10, 25, 100].map((n) => h("option", { value: String(n) }, String(n))));
    sizeSelect.value = String(pur.size);
    sizeSelect.addEventListener("change", () => {
      pur.size = Number(sizeSelect.value);
      pur.page = 1;
      draw();
    });
    const nav = (text, step, disabled) => h("button", { type: "button", className: "btn btn--ghost btn--xs pager__nav", disabled, onClick: () => ((pur.page += step), draw()) }, text);
    body.replaceChildren(
      h("p", { className: "hint" }, `المعروض: ${from} إلى ${to}${f.supplier ? ` — ${f.supplier}` : ""}`),
      h(
        "div",
        { className: "fin-tiles" },
        tile("الفواتير (بالضريبة)", money(totalInv), "", `${lines.filter((l) => l.kind === "invoice").length} فاتورة`),
        tile("المدفوع (بنك + بطاقة)", money(totalPaid), "", `${lines.filter((l) => l.kind === "payment").length} دفعة`),
        tile("الفرق", money(Math.abs(totalPaid - totalInv)), totalPaid - totalInv < -0.01 ? "warn" : "good", totalPaid - totalInv < -0.01 ? "فواتير لم تُدفع بعد من البنك أو البطاقة" : totalPaid - totalInv > 0.01 ? "مدفوع أكثر من الفواتير المسجّلة" : "مطابق"),
        tile("الموردون", String(summary.length)),
      ),
      table(
        ["المورد", "الفواتير قبل الضريبة", "الفواتير بالضريبة (العدد)", "المدفوع من البنك والبطاقة (العدد)", "النتيجة", "بلا ضريبة"],
        summary.map((s) =>
          h(
            "tr",
            {},
            h("td", {}, h("button", { type: "button", className: "btn btn--ghost btn--xs", title: "عرض هذا المورد فقط", onClick: () => ((f.supplier = f.supplier === s.supplier ? "" : s.supplier), (pur.page = 1), rebuild()) }, s.supplier)),
            h("td", {}, s.invoiceCount ? money(s.net) : "—"),
            h("td", {}, s.invoiceCount ? `${money(s.invoices)} (${s.invoiceCount})` : "—"),
            h("td", {}, s.payments ? `${money(s.paid)} (${s.payments})` : "—"),
            h("td", {}, purchaseResult(s)),
            h("td", {}, s.invoiceCount ? vatToggle(s) : ""),
          ),
        ),
      ),
      h("h3", { className: "card__title card__title--xs" }, `تفصيل الفواتير والتحويلات (${lines.length} سطر)`),
      table(
        ["التاريخ", "المورد", "النوع", "المبلغ", "قبل الضريبة", "المرجع", "المصدر"],
        lines.slice(start, start + pur.size).map((l) =>
          h("tr", {}, h("td", {}, l.date || "—"), h("td", {}, l.supplier), h("td", {}, badge(l.kind === "invoice" ? "فاتورة" : "دفعة", l.kind === "invoice" ? "" : "badge--ok")), h("td", {}, money(l.amount)), h("td", {}, l.kind === "invoice" && l.net !== undefined && l.net !== l.amount ? money(l.net) : "—"), h("td", {}, l.reference || "—"), h("td", {}, l.source)),
        ),
      ),
      lines.length
        ? h(
            "div",
            { className: "pager" },
            h("span", { className: "pager__range" }, `${start + 1}–${Math.min(lines.length, start + pur.size)} من ${lines.length}`),
            h("div", { className: "pager__pages" }, nav("السابق", -1, pur.page <= 1), nav("التالي", 1, pur.page >= last)),
            h("label", { className: "pager__size" }, h("span", {}, "عدد السطور"), sizeSelect),
          )
        : h("p", { className: "empty" }, "لا فواتير ولا تحويلات بهذه الفلاتر."),
    );
  }
  function rebuild() {
    card.replaceWith(purchasesCard(d));
  }
  /** مورد فواتيره بلا ضريبة: لا يُزاد على فواتيره 15٪. يُحفظ فوراً ثم تُعاد المطابقة. */
  function vatToggle(s) {
    const box = h("input", { type: "checkbox", disabled: !state.can("settlements.manage"), title: "علّمه إن كانت فواتير هذا المورد بلا ضريبة قيمة مضافة" });
    box.checked = s.vatExempt;
    box.addEventListener("change", async () => {
      box.disabled = true;
      const res = await api("/bank/vat-exempt", { method: "PUT", body: { branchId: state.branchId(), supplier: s.supplier, exempt: box.checked } });
      setAlert(alertBox(), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
      if (res.ok) await loadBank();
      else {
        box.checked = !box.checked;
        box.disabled = false;
      }
    });
    return box;
  }

  card.append(
    h("h3", { className: "card__title card__title--sm" }, "مطابقة المشتريات: فواتير الموردين ↔ التحويلات"),
    h(
      "div",
      { className: "row row--wrap" },
      field("المورد", select("supplier", [["", "كل الموردين"], ...suppliers.map((x) => [x, x])])),
      field("النوع", select("kind", [["", "فواتير وتحويلات"], ["invoice", "الفواتير فقط"], ["payment", "التحويلات فقط"]])),
      field("المدة", select("period", [["", "كل الفترة المعروضة"], ["7", "آخر 7 أيام"], ["30", "آخر 30 يوماً"], ["month", "هذا الشهر"], ["prev", "الشهر الماضي"]])),
      field("من تاريخ", input("from", "date")),
      field("إلى تاريخ", input("to", "date")),
      field("المبلغ من", input("min", "number", { min: "0", step: "any", placeholder: "0" })),
      field("المبلغ إلى", input("max", "number", { min: "0", step: "any" })),
      h("button", { type: "button", className: "btn btn--ghost btn--xs", onClick: () => ((pur.filters = { supplier: "", kind: "", period: "", from: "", to: "", min: "", max: "" }), (pur.page = 1), rebuild()) }, "مسح الفلاتر"),
      h("button", { type: "button", className: "btn btn--ghost btn--xs", onClick: () => printPurchases(d) }, "طباعة"),
    ),
    body,
    h("p", { className: "hint" }, "الفواتير من مشتريات فوديكس (بتاريخ الفاتورة) واستلام البضاعة غير النقدي، والدفعات من كشف البنك ومن كشف البطاقة الائتمانية (للتاجر المثبّت مورده). فواتير فوديكس مسجّلة قبل الضريبة، فتُقارن هنا بعد إضافة 15٪؛ المورد الذي فواتيره بلا ضريبة علّمه في عمود «بلا ضريبة». فرق التقريب (ريال أو 0.2٪) يُعدّ مطابقاً. الفلاتر تعمل داخل الفترة المحمّلة أعلى الصفحة («من / إلى» ثم «عرض»). اختر اسم المورد في «تثبيت الجهات» من قائمة أسماء الفواتير حتى تلتقي الدفعة بفاتورتها، أو «بدون مطابقة» إن لم تكن لها فاتورة."),
  );
  draw();
  return card;
}

/** العهد وسداد البطاقة الائتمانية ↔ فواتير الموردين التي لم يخرج لها تحويل من البنك. */
function custodyCard(d) {
  const c = d.custody;
  if (!c || !c.accounts.length) return null;
  const diff = c.difference;
  return h(
    "section",
    { className: "card" },
    h("h3", { className: "card__title card__title--sm" }, "العهد وسداد البطاقة الائتمانية"),
    h(
      "div",
      { className: "fin-tiles" },
      tile("المحوّل للبطاقة والعهد", money(c.funded), "", `${c.accounts.reduce((a, x) => a + x.count, 0)} حركة`),
      tile("فواتير لم تُدفع من البنك", money(c.unpaidTotal), "", `${c.unpaidSuppliers.length} مورد`),
      tile(
        "الفرق",
        money(Math.abs(diff)),
        Math.abs(diff) < 0.01 ? "good" : "warn",
        Math.abs(diff) < 0.01 ? "مطابق" : diff > 0 ? "مسدَّد للعهد أكثر من الفواتير — مصروف بلا فاتورة مسجّلة" : "فواتير أكثر من المسدَّد — دُفعت نقداً أو لم تُسدَّد بعد",
      ),
    ),
    table(
      ["العهدة", "البند", "المحوّل لها", "المردود منها", "عدد الحركات"],
      c.accounts.map((a) => h("tr", {}, h("td", {}, a.name), h("td", {}, d.categoryLabels[a.category] ?? a.category), h("td", {}, money(a.funded)), h("td", {}, a.returned ? money(a.returned) : "—"), h("td", {}, String(a.count)))),
    ),
    c.unpaidSuppliers.length
      ? [
          h("h4", { className: "card__title card__title--xs" }, "فواتير موردين بلا تحويل بنكي (المرجَّح أنها دُفعت بالبطاقة أو العهدة أو نقداً)"),
          table(
            ["المورد", "الفواتير", "العدد"],
            c.unpaidSuppliers.map((u) => h("tr", {}, h("td", {}, u.supplier), h("td", {}, money(u.invoices)), h("td", {}, String(u.invoiceCount)))),
          ),
        ]
      : null,
    h("p", { className: "hint" }, "المقارنة هنا بالمجموع: ما حُوِّل من البنك للبطاقة والعهد مقابل فواتير الموردين التي لم يخرج لها تحويل بنكي في الفترة. لتحويل أي جهة إلى عهدة اختر لها بند «عهدة» في «تثبيت الجهات» واكتب اسم العهدة."),
  );
}

/* ── حساب البطاقة الائتمانية (عهدة) ───────────────────────────── */

const cardView = { status: "", size: 10, page: 1 };
const CARD_STATUS = {
  matched: ["مطابقة لفاتورة", "badge--ok"],
  no_invoice: ["لا فاتورة مقابلة", "badge--disputed"],
  no_invoice_ok: ["بلا فاتورة — مثبّتة", ""],
  directed: ["موجّهة", "badge--ok"],
  pending: ["تحتاج تثبيتاً", "badge--warn"],
};

function printCard(d) {
  const c = d.card;
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
  const t = c.totals;
  const items = c.charges.filter((x) => !cardView.status || x.status === cardView.status);
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>كشف عهدة البطاقة الائتمانية</title>
<style>@page{size:A4;margin:12mm}body{font-family:Tahoma,Arial,sans-serif;color:#111}h1{font-size:18px;margin:0 0 4px}h3{font-size:14px;margin:16px 0 6px}.meta{font-size:12px;color:#444}
table{width:100%;border-collapse:collapse;font-size:11px}th,td{border:1px solid #999;padding:4px;text-align:right}th{background:#eee}.sign{margin-top:28px;font-size:12px;display:flex;justify-content:space-between}</style></head>
<body><h1>كشف عهدة البطاقة الائتمانية${c.custodian ? ` — ${esc(c.custodian)}` : ""}</h1>
<div class="meta">الفترة ${esc(d.from)} إلى ${esc(d.to)}${cardView.status ? ` · ${esc(CARD_STATUS[cardView.status][0])}` : ""}</div>
<h3>الملخّص</h3>
<table><tbody>
<tr><th>المسدَّد للبطاقة من الحساب الأساسي</th><td>${esc(money(t.funded))}</td><th>المصروف بالبطاقة</th><td>${esc(money(t.spent))}</td></tr>
<tr><th>مطابق لفواتير الموردين</th><td>${esc(money(t.matched))}</td><th>موجّه كمصروف</th><td>${esc(money(t.directed))}</td></tr>
<tr><th>يحتاج فاتورة أو توجيهاً (على العهدة)</th><td>${esc(money(t.open))} (${t.openCount})</td><th>مرتجعات للبطاقة</th><td>${esc(money(t.refunds))}</td></tr>
</tbody></table>
<h3>العمليات (${items.length})</h3>
<table><thead><tr><th>تاريخ الشراء</th><th>التاجر</th><th>المبلغ</th><th>البند / المورد</th><th>الفاتورة المقابلة</th><th>الحالة</th></tr></thead>
<tbody>${items.map((x) => `<tr><td>${esc(x.date)}</td><td>${esc(x.merchant)}</td><td>${esc(money(x.amount))}</td><td>${esc(x.mappedName || x.categoryLabel)}</td><td>${esc(x.invoices.map((i) => `${i.date} ${i.reference}`).join(" + ") || "—")}</td><td>${esc(CARD_STATUS[x.status][0])}</td></tr>`).join("") || '<tr><td colspan="6">لا عمليات.</td></tr>'}</tbody></table>
<div class="sign"><span>المسؤول عن البطاقة: ....................</span><span>المالك: ....................</span></div>
<script>window.onload=()=>window.print()</script></body></html>`;
  const w = window.open("", "_blank");
  if (!w) return setAlert(alertBox(), "اسمح بالنوافذ المنبثقة للطباعة.", "warn");
  w.document.write(html);
  w.document.close();
}

/**
 * قسم كشف البطاقة: السداد ↔ تحويلات الحساب الأساسي، تثبيت التجّار على الموردين،
 * والعمليات ↔ الفواتير. ما بقي بلا فاتورة ولا توجيه يبقى على عهدة المسؤول.
 */
function cardCard(d) {
  const c = d.card;
  if (!c) return null;
  const t = c.totals;
  const editable = state.can("settlements.manage");
  const who = c.custodian || "المسؤول عن البطاقة";

  const custodian = h("input", { type: "text", className: "bank-name", placeholder: "مثال: صالح — مدير الفرع", disabled: !editable });
  custodian.value = c.custodian;
  const saveCustodian = h("button", { type: "button", className: "btn btn--ghost btn--xs" }, "حفظ");
  saveCustodian.addEventListener("click", async () => {
    setBusy(saveCustodian, true);
    const res = await api("/bank/card-custodian", { method: "PUT", body: { branchId: state.branchId(), name: custodian.value.trim() } });
    setBusy(saveCustodian, false);
    setAlert(alertBox(), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
    if (res.ok) await loadBank();
  });

  // السداد
  const fundingRows = [
    ...c.funding.map((f) =>
      h("tr", {}, h("td", {}, f.date), h("td", {}, money(f.amount)), h("td", {}, f.transferDate ? [badge("مطابق", "badge--ok"), ` تحويل ${f.transferDate}`] : badge("لا تحويل مقابل في كشف الحساب الأساسي", "badge--disputed"))),
    ),
    ...c.transfersOnly.map((x) => h("tr", {}, h("td", {}, x.date), h("td", {}, money(x.amount)), h("td", {}, badge("تحويل من الحساب الأساسي لم يصل البطاقة", "badge--disputed")))),
  ];

  // التجّار
  let suggestions = 0;
  const merchantRows = c.merchants.map((m) => {
    const cat = h("select", { disabled: !editable }, Object.entries(d.categoryLabels).map(([k, v]) => h("option", { value: k, selected: k === m.rule.category }, v)));
    const name = nameControl(d, { category: m.rule.category, value: m.rule.mappedName, suggested: m.suggestedName, disabled: !editable });
    cat.addEventListener("change", () => name.sync(cat.value));
    if (m.suggestedName) suggestions++;
    const status = m.rule.confirmed ? badge("مثبّت", "badge--ok") : m.suggestedName ? badge("اقتراح مورد بتطابق المبالغ — راجعه", "badge--warn") : badge("يحتاج تثبيتاً", "badge--warn");
    const tr = h("tr", {}, h("td", {}, m.counterparty), h("td", {}, String(m.count)), h("td", {}, money(m.total)), h("td", {}, cat), h("td", {}, name.node), h("td", {}, status));
    tr._rule = () => ({ counterparty: m.counterparty, category: cat.value, mappedName: name.value(cat.value), lagDays: 0 });
    return tr;
  });
  const saveMerchants = h("button", { type: "button", className: "btn btn--primary btn--sm" }, "تثبيت التجّار");
  saveMerchants.addEventListener("click", async () => {
    setBusy(saveMerchants, true);
    const res = await api("/bank/rules", { method: "PUT", body: { branchId: state.branchId(), rules: merchantRows.map((r) => r._rule()) } });
    setBusy(saveMerchants, false);
    setAlert(alertBox(), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
    if (res.ok) await loadBank();
  });

  // العمليات
  const list = h("div");
  const headers = ["تاريخ الشراء", "التاجر", "المبلغ", "البند / المورد", "الفاتورة المقابلة", "الحالة", ...(editable ? [""] : [])];
  const statusSelect = h("select", {}, h("option", { value: "" }, "كل العمليات"), Object.entries(CARD_STATUS).map(([k, v]) => h("option", { value: k }, v[0])));
  statusSelect.value = cardView.status;
  const sizeSelect = h("select", { className: "pager__select" }, [5, 10, 25, 100].map((n) => h("option", { value: String(n) }, String(n))));
  sizeSelect.value = String(cardView.size);
  const draw = () => {
    const items = c.charges.filter((x) => !cardView.status || x.status === cardView.status);
    const last = Math.max(1, Math.ceil(items.length / cardView.size));
    cardView.page = Math.min(Math.max(1, cardView.page), last);
    const start = (cardView.page - 1) * cardView.size;
    const nav = (text, step, disabled) => h("button", { type: "button", className: "btn btn--ghost btn--xs pager__nav", disabled, onClick: () => ((cardView.page += step), draw()) }, text);
    list.replaceChildren(
      table(
        headers,
        items.slice(start, start + cardView.size).map((x) => {
          const [text, tone] = CARD_STATUS[x.status];
          const tr = h(
            "tr",
            { title: x.postDate && x.postDate !== x.date ? `تاريخ القيد ${x.postDate}` : "" },
            h("td", {}, x.date),
            h("td", {}, x.merchant),
            h("td", {}, money(x.amount)),
            h("td", {}, x.mappedName ? `${x.categoryLabel} — ${x.mappedName}` : x.categoryLabel, x.overridden ? [" ", badge("موجّهة يدوياً", "badge--ok")] : null),
            h("td", {}, x.invoices.length ? x.invoices.map((i) => `${i.date}${i.reference ? ` · ${i.reference}` : ""} · ${money(i.amount)}`).join(" + ") : "—"),
            h("td", {}, badge(text, tone)),
          );
          if (editable) {
            const edit = h("button", { type: "button", className: "btn btn--ghost btn--xs", title: "توجيه هذه العملية وحدها لبند أو مورد غير قاعدة تاجرها" }, "توجيه");
            edit.addEventListener("click", () => {
              if (tr.nextSibling?._editorFor === x.id) return tr.nextSibling.remove();
              const row = directionEditor(d, { ...x, credit: 0, debit: x.amount }, headers.length);
              row._editorFor = x.id;
              tr.after(row);
            });
            tr.append(h("td", {}, edit));
          }
          return tr;
        }),
      ),
      items.length
        ? h(
            "div",
            { className: "pager" },
            h("span", { className: "pager__range" }, `${start + 1}–${Math.min(items.length, start + cardView.size)} من ${items.length}`),
            h("div", { className: "pager__pages" }, nav("السابق", -1, cardView.page <= 1), nav("التالي", 1, cardView.page >= last)),
            h("label", { className: "pager__size" }, h("span", {}, "عدد السطور"), sizeSelect),
          )
        : h("p", { className: "empty" }, "لا عمليات بهذه الحالة."),
    );
  };
  statusSelect.addEventListener("change", () => ((cardView.status = statusSelect.value), (cardView.page = 1), draw()));
  sizeSelect.addEventListener("change", () => ((cardView.size = Number(sizeSelect.value)), (cardView.page = 1), draw()));
  draw();

  return h(
    "section",
    { className: "card" },
    h("h3", { className: "card__title card__title--sm" }, `حساب البطاقة الائتمانية — عهدة ${who}`),
    h("div", { className: "row row--wrap" }, h("label", { className: "field field--sm" }, h("span", { className: "field__label" }, "المسؤول عن البطاقة (العهدة عليه)"), custodian), editable ? saveCustodian : null),
    h(
      "div",
      { className: "fin-tiles" },
      tile("المسدَّد للبطاقة", money(t.funded), "", `${c.funding.length} دفعة سداد`),
      tile("المصروف بالبطاقة", money(t.spent), "", `${c.charges.length} عملية`),
      tile("مطابق لفواتير الموردين", money(t.matched), "good"),
      tile("موجّه كمصروف", money(t.directed)),
      tile("يحتاج فاتورة أو توجيهاً", money(t.open), t.open > 0.01 ? "bad" : "good", t.open > 0.01 ? `${t.openCount} عملية على عهدة ${who}` : "لا شيء معلّق"),
      tile("صافي الفترة", money(Math.abs(t.net)), "", Math.abs(t.net) < 0.01 ? "المصروف = المسدَّد" : t.net > 0 ? "صُرف أكثر مما سُدّد (باقٍ على البطاقة)" : "سُدّد أكثر مما صُرف"),
    ),
    h("h4", { className: "card__title card__title--xs" }, "سداد البطاقة ↔ التحويلات من الحساب الأساسي"),
    fundingRows.length ? table(["التاريخ", "المبلغ", "المطابقة"], fundingRows) : h("p", { className: "empty" }, "لا سداد للبطاقة في هذه الفترة."),
    h("h4", { className: "card__title card__title--xs" }, `تثبيت تجّار البطاقة (${t.unconfirmed} بانتظار التثبيت)`),
    h("p", { className: "hint" }, "اسم التاجر في كشف البطاقة بالإنجليزية، فاختر له المورد كما في الفواتير مرة واحدة ثم «تثبيت التجّار»؛ بعدها تُطابق كل عملية بفاتورتها تلقائياً. ما ليس مورداً (وقود، مصروف…) اختر له بنده واكتب توجيهه."),
    suggestions ? h("p", { className: "hint" }, `اقترح البرنامج المورد لـ${suggestions} تاجر لأن مبالغ عملياته تطابق فواتيره — راجع الاقتراح ثم ثبّت.`) : null,
    table(["التاجر في كشف البطاقة", "عدد", "المبلغ", "البند", "المورد / التوجيه", "الحالة"], merchantRows),
    editable ? h("div", { className: "row" }, saveMerchants) : null,
    h("div", { className: "card__head" }, h("h4", { className: "card__title card__title--xs" }, `عمليات البطاقة ↔ الفواتير (${c.charges.length})`), h("div", { className: "row row--wrap" }, statusSelect, h("button", { type: "button", className: "btn btn--ghost btn--xs", onClick: () => printCard(d) }, "طباعة كشف العهدة"))),
    list,
    c.invoicesWithoutCharge.length
      ? [
          h("h4", { className: "card__title card__title--xs" }, `فواتير موردي البطاقة بلا عملية مقابلة (${c.invoicesWithoutCharge.length})`),
          table(
            ["التاريخ", "المورد", "المبلغ", "المرجع", "المصدر"],
            c.invoicesWithoutCharge.map((i) => h("tr", {}, h("td", {}, i.date), h("td", {}, i.supplier), h("td", {}, money(i.amount)), h("td", {}, i.reference || "—"), h("td", {}, i.source))),
          ),
          h("p", { className: "hint" }, "فاتورة مسجّلة لمورد يُدفع له بالبطاقة ولم تظهر لها عملية بمبلغها (مع الضريبة): دُفعت نقداً أو بتحويل، أو مبلغها يختلف عن المخصوم، أو لم تُدفع بعد."),
        ]
      : null,
    h("p", { className: "hint" }, "المطابقة بالمبلغ وأقرب تاريخ (الفاتورة حتى 4 أيام قبل الشراء أو يومين بعد القيد)، وكل فاتورة لعملية واحدة. فواتير فوديكس مسجّلة قبل الضريبة والبطاقة تُخصم شاملةً لها، فتُعدّ الفاتورة مطابقة إن ساوى مبلغها + 15٪ المخصوم (بهامش تقريب ريال أو 0.2٪)؛ المبلغ الظاهر بجانب الفاتورة هو قبل الضريبة. العمليات «غير المفوترة» في الكشف تُترك حتى تُقيَّد."),
  );
}

function categoriesCard(d) {
  return h(
    "section",
    { className: "card" },
    h("h3", { className: "card__title card__title--sm" }, "البنود"),
    table(
      ["البند", "وارد", "صادر", "عدد الحركات"],
      d.categories.flatMap((c) => [
        h("tr", {}, h("td", {}, c.label), h("td", {}, c.credit ? money(c.credit) : "—"), h("td", {}, c.debit ? money(c.debit) : "—"), h("td", {}, String(c.count))),
        ...(c.directions ?? []).map((x) => h("tr", {}, h("td", {}, `↳ ${x.name}`), h("td", {}, x.credit ? money(x.credit) : "—"), h("td", {}, x.debit ? money(x.debit) : "—"), h("td", {}, String(x.count)))),
      ]),
    ),
  );
}

/** محرّر توجيه حركة واحدة: بند واسم يغلبان قاعدة جهتها، أو إرجاعها للقاعدة. */
function directionEditor(d, t, colSpan) {
  const cat = h("select", {}, Object.entries(d.categoryLabels).map(([k, v]) => h("option", { value: k }, v)));
  cat.value = t.category;
  const name = nameControl(d, { category: t.category, value: t.mappedName });
  cat.addEventListener("change", () => name.sync(cat.value));
  const send = async (button, body) => {
    setBusy(button, true);
    const res = await api(`/bank/transactions/${t.id}/direction`, { method: "PUT", body: { branchId: state.branchId(), ...body } });
    setBusy(button, false);
    setAlert(alertBox(), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
    if (res.ok) await loadBank();
  };
  const save = h("button", { type: "button", className: "btn btn--primary btn--xs" }, "حفظ التوجيه");
  save.addEventListener("click", () => send(save, { category: cat.value, mappedName: name.value(cat.value) }));
  const reset = h("button", { type: "button", className: "btn btn--ghost btn--xs" }, "إرجاع لقاعدة الجهة");
  reset.addEventListener("click", () => send(reset, { category: "" }));
  const row = h("tr", {});
  const cancel = h("button", { type: "button", className: "btn btn--ghost btn--xs" }, "إلغاء");
  cancel.addEventListener("click", () => row.remove());
  row.append(
    h(
      "td",
      { colspan: String(colSpan) },
      h("div", { className: "row row--wrap" }, h("span", { className: "hint" }, `توجيه هذه الحركة وحدها (${t.date} · ${money(t.credit || t.debit)}):`), cat, name.node, save, t.overridden ? reset : null, cancel),
    ),
  );
  return row;
}

function transactionsCard(d) {
  const list = h("div");
  const editable = state.can("settlements.manage");
  const filter = h(
    "select",
    {},
    h("option", { value: "" }, "كل البنود"),
    Object.entries(d.categoryLabels).map(([k, v]) => h("option", { value: k }, v)),
  );
  filter.value = state.txFilter in d.categoryLabels ? state.txFilter : "";
  const headers = ["التاريخ", "الجهة", "البند", "وارد", "صادر", "الرصيد", ...(editable ? [""] : [])];
  const render = () => {
    state.txFilter = filter.value;
    const items = d.transactions.filter((t) => !filter.value || t.category === filter.value);
    list.replaceChildren(
      table(
        headers,
        items.map((t) => {
          const label = `${t.categoryLabel}${t.mappedName ? ` — ${t.mappedName}` : ""}`;
          const tr = h(
            "tr",
            { title: t.description },
            h("td", {}, t.date),
            h("td", {}, t.counterparty),
            h("td", {}, t.confirmed ? label : `${label} (مقترح)`, t.overridden ? [" ", badge("موجّهة يدوياً", "badge--ok")] : null),
            h("td", {}, t.credit ? money(t.credit) : ""),
            h("td", {}, t.debit ? money(t.debit) : ""),
            h("td", {}, money(t.balance)),
          );
          if (editable) {
            const edit = h("button", { type: "button", className: "btn btn--ghost btn--xs", title: "توجيه هذه الحركة وحدها لبند أو اسم غير قاعدة جهتها" }, "توجيه");
            edit.addEventListener("click", () => {
              if (tr.nextSibling?._editorFor === t.id) return tr.nextSibling.remove();
              const row = directionEditor(d, t, headers.length);
              row._editorFor = t.id;
              tr.after(row);
            });
            tr.append(h("td", {}, edit));
          }
          return tr;
        }),
      ),
    );
  };
  filter.addEventListener("change", render);
  render();
  return h(
    "section",
    { className: "card" },
    h("div", { className: "card__head" }, h("h3", { className: "card__title card__title--sm" }, `حركات الكشف (${d.transactions.length})`), filter),
    editable ? h("p", { className: "hint" }, "زر «توجيه» يغيّر بند حركة واحدة واسمها دون بقية حركات جهتها (مثلاً تحويل واحد للمالك هو إيجار والآخر سحب).") : null,
    list,
  );
}

export async function loadBank() {
  if (!el("bank-from").value) el("bank-from").value = `${todayIso().slice(0, 8)}01`;
  if (!el("bank-to").value) el("bank-to").value = todayIso();
  const q = new URLSearchParams({ from: el("bank-from").value, to: el("bank-to").value });
  if (state.branchId()) q.set("branchId", state.branchId());
  const box = el("bank-body");
  box.replaceChildren(h("p", { className: "hint" }, "جاري المطابقة…"));
  const res = await api(`/bank/reconcile?${q}`);
  if (!res.ok) {
    box.replaceChildren();
    setAlert(alertBox(), res.error ?? "تعذّر تحميل المطابقة", "error");
    return;
  }
  state.data = res;
  if (res.startDate && el("bank-from").value < res.startDate) el("bank-from").value = res.startDate;
  const t = res.totals;
  if (!t.transactions) {
    // كشف البطاقة وحده مرفوع: يُعرض قسمه، والمطابقة مع الحساب الأساسي تكتمل برفع كشفه
    box.replaceChildren(
      ...[h("p", { className: "empty" }, "لا حركات للحساب الأساسي في هذه الفترة — ارفع كشف الحساب أعلاه."), cardCard(res)].filter(Boolean),
    );
    return;
  }
  const salesExpected = res.sales.reduce((s, x) => s + x.expected, 0);
  const salesReceived = res.sales.reduce((s, x) => s + x.received, 0);
  const cards = [
    res.startDate ? h("p", { className: "hint" }, `بداية الحسابات: ${res.startDate} — الحركات قبلها محفوظة ولا تدخل المطابقة.`) : null,
    h(
      "div",
      { className: "fin-tiles" },
      tile("الوارد", money(t.credits), "", `${t.transactions} حركة`),
      tile("الصادر", money(t.debits)),
      tile("الرصيد في آخر الفترة", money(t.closingBalance)),
      tile("مستحقات فوديكس", money(salesExpected), "", `الواصل منها ${formatMoney(salesReceived)}`),
      tile("جهات بانتظار التثبيت", String(t.unconfirmed), t.unconfirmed ? "bad" : "good"),
    ),
    partiesCard(res),
    salesCard(res),
    purchasesCard(res),
    cardCard(res),
    custodyCard(res),
    categoriesCard(res),
    transactionsCard(res),
  ];
  box.replaceChildren(...cards.filter(Boolean));
}

async function removePeriod(button) {
  const from = el("bank-from").value;
  const to = el("bank-to").value;
  const account = el("bank-account").value === "card" ? "card" : "main";
  const what = account === "card" ? "عمليات كشف البطاقة الائتمانية" : "حركات الحساب الأساسي";
  if (!confirm(`حذف ${what} من ${from} إلى ${to}؟ (أسماء الجهات المثبّتة تبقى)`)) return;
  setBusy(button, true);
  const q = new URLSearchParams({ from, to, account });
  if (state.branchId()) q.set("branchId", state.branchId());
  const res = await api(`/bank/transactions?${q}`, { method: "DELETE" });
  setBusy(button, false);
  setAlert(alertBox(), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
  if (res.ok) await loadBank();
}

export function initBankPanel({ can, branchId }) {
  state.can = can;
  state.branchId = branchId;
  el("bank-upload-form").addEventListener("submit", upload);
  el("bank-load").addEventListener("click", loadBank);
  el("bank-delete").addEventListener("click", (e) => removePeriod(e.currentTarget));
  for (const node of document.querySelectorAll("[data-bank-manage]")) node.hidden = !can("settlements.manage");
}
