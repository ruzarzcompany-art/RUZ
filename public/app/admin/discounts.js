/**
 * شيت «فواتير الخصم»: كل فاتورة عليها خصم في فوديكس — رقم الفاتورة، رقم الطلب،
 * الكاشير، مبلغ الخصم — مع لقطات الكاميرات المحدّدة من تسجيل جهاز التسجيل عند
 * وقت الفاتورة نفسه. الكاشير من فوديكس مباشرة، فلا تخمين في اسم صاحب الخصم.
 */

import { api, button, el, formatDateTime, formatMoney, row, setAlert, todayIso } from "../api.js";

const STATUS = {
  done: ["اللقطات محفوظة", "badge--ok"],
  pending: ["بانتظار جهاز التحليل", "badge--warn"],
  failed: ["بلا لقطات", "badge--disputed"],
};

let context = { branchId: "", canManage: false, showShots: () => {} };

function badge(text, kind) {
  const node = document.createElement("span");
  node.className = `badge ${kind}`;
  node.textContent = text;
  return node;
}

async function openShots(invoice) {
  const res = await api(`/control/discount-invoices/${invoice.id}/frames?branchId=${context.branchId}`);
  if (!res.ok || !res.frames?.length) {
    setAlert(el("dinv-result"), res.error ?? "لا توجد لقطات محفوظة لهذه الفاتورة.", "error");
    return;
  }
  context.showShots(`فاتورة ${invoice.invoiceRef || "—"} — طلب ${invoice.orderNumber || "—"} — ${invoice.cashier || "كاشير غير محدد"}`, res.frames);
}

async function retry(invoice) {
  const res = await api(`/control/discount-invoices/${invoice.id}/retry`, {
    method: "POST",
    body: { branchId: Number(context.branchId) },
  });
  setAlert(el("dinv-result"), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
  if (res.ok) await load();
}

async function load() {
  const from = el("dinv-from").value || todayIso();
  const to = el("dinv-to").value || from;
  const res = await api(`/control/discount-invoices?${new URLSearchParams({ branchId: context.branchId, from, to })}`);
  const body = el("dinv-table").querySelector("tbody");
  const cashiers = el("dinv-cashiers").querySelector("tbody");
  body.textContent = "";
  cashiers.textContent = "";
  if (!res.ok) {
    setAlert(el("dinv-result"), res.error, "error");
    return;
  }
  setAlert(el("dinv-result"), "", "ok");
  el("dinv-summary").textContent =
    `${res.totals.count} فاتورة خصم — مجموع الخصومات ${formatMoney(res.totals.amount)}` +
    (res.totals.pending ? ` — ${res.totals.pending} بانتظار اللقطات` : "") +
    (res.cameras ? ` — كاميرات اللقطات: ${res.cameras}` : " — لم تُحدَّد كاميرات للّقطات");

  for (const invoice of res.invoices) {
    const [label, kind] = STATUS[invoice.status] ?? [invoice.status, "badge--submitted"];
    const status = document.createElement("div");
    status.append(badge(label, kind));
    if (invoice.error && invoice.status !== "done") {
      const note = document.createElement("small");
      note.className = "hint";
      note.textContent = ` ${invoice.error}`;
      status.append(document.createElement("br"), note);
    }
    const actions = document.createElement("div");
    actions.className = "row row--wrap";
    if (invoice.shots > 0) actions.append(button(`الصور (${invoice.shots})`, { onClick: () => openShots(invoice) }));
    if (invoice.status === "failed" && context.canManage) {
      actions.append(button("إعادة طلب اللقطات", { onClick: () => retry(invoice) }));
    }
    body.append(
      row([
        formatDateTime(invoice.occurredAt),
        invoice.invoiceRef || "—",
        invoice.orderNumber || "—",
        invoice.cashier || "غير محدد",
        formatMoney(invoice.amount),
        formatMoney(invoice.total),
        status,
        actions,
      ]),
    );
  }
  el("dinv-empty").hidden = res.invoices.length > 0;

  for (const entry of res.cashiers) {
    cashiers.append(row([entry.cashier, String(entry.count), formatMoney(entry.amount)]));
  }
  el("dinv-cashiers-wrap").hidden = res.cashiers.length === 0;
}

/** يرجع إلى تسجيل الكاميرات لفواتير الفترة المختارة التي بلا لقطات أو تنقصها كاميرات. */
async function backfill(node) {
  const from = el("dinv-from").value || todayIso();
  const to = el("dinv-to").value || from;
  node.disabled = true;
  const res = await api("/control/discount-invoices/backfill", {
    method: "POST",
    body: { branchId: Number(context.branchId), from, to },
  });
  node.disabled = false;
  await load();
  setAlert(el("dinv-result"), res.ok ? res.message : res.error, res.ok ? "ok" : "error");
}

let wired = false;

export async function refreshDiscounts(branchId, day, options) {
  context = { branchId, ...options };
  if (!wired) {
    wired = true;
    for (const id of ["dinv-from", "dinv-to"]) el(id).addEventListener("change", load);
    el("dinv-refresh").addEventListener("click", load);
    el("dinv-backfill").addEventListener("click", () => backfill(el("dinv-backfill")));
  }
  if (!el("dinv-from").value) el("dinv-from").value = day;
  if (!el("dinv-to").value) el("dinv-to").value = day;
  await load();
}
