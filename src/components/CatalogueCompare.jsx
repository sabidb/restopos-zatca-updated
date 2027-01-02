// Side-by-side check of this till's products against the shop's account, for
// tills that drifted apart before live product sync existed. The software cannot
// know which of two prices is right, so nothing is pre-selected: a person picks.
import { useEffect, useState } from "react";
import { Modal, Btn } from "./ui.jsx";
import { C } from "../lib/theme.js";
import { loadAllItems, compareCatalogues, overwriteCloudProducts, retryPendingCatalogueWrites } from "../lib/catalogueCloud.js";

const money = v => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) : "—");

export default function CatalogueCompare({ items, licenseKey, onApply, onClose, lang = "en" }) {
  const t = (en, ar) => (lang === "ar" ? ar : en);
  const [diff, setDiff] = useState(null);
  const [pick, setPick] = useState({});
  const [addLocal, setAddLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await retryPendingCatalogueWrites(licenseKey); // this till's own unsent edits first
        const cloud = await loadAllItems();
        if (alive) setDiff(compareCatalogues(items, cloud));
      } catch (e) {
        if (alive) setMsg(t("Could not read the account's products. Check the internet and try again.", "تعذرت قراءة منتجات الحساب. تحقق من الإنترنت وحاول مرة أخرى."));
      }
    })();
    return () => { alive = false; };
  }, []);

  const rows = diff?.different || [];
  const chosen = rows.filter(r => pick[r.local.id]);
  const all = side => setPick(Object.fromEntries(rows.map(r => [r.local.id, side])));
  const nothing = !chosen.length && !(addLocal && diff?.onlyLocal.length) && !diff?.onlyCloud.length;

  async function apply() {
    setBusy(true); setMsg("");
    try {
      const winners = chosen.map(r => (pick[r.local.id] === "till" ? r.local : r.cloud));
      // Both choices are written back: that is what carries them to every other till.
      await overwriteCloudProducts([...winners, ...(addLocal ? diff.onlyLocal : [])]);
      onApply([...winners, ...diff.onlyCloud]);
      onClose();
    } catch (e) {
      setMsg(t("Not saved — check the internet and try again.", "لم يتم الحفظ — تحقق من الإنترنت وحاول مرة أخرى."));
      setBusy(false);
    }
  }

  const cell = { padding: "8px 10px", borderBottom: `1px solid ${C.border}`, fontSize: 13 };
  const option = (r, side, item) => (
    <label style={{ display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
      <input type="radio" name={`p-${r.local.id}`} checked={pick[r.local.id] === side} onChange={() => setPick(p => ({ ...p, [r.local.id]: side }))} />
      <strong>{money(item.price)}</strong>
    </label>
  );

  return (
    <Modal title={t("Compare products with your account", "مقارنة المنتجات مع حسابك")} onClose={onClose} width={720}>
      {!diff && !msg && <div>{t("Comparing…", "جارٍ المقارنة…")}</div>}
      {msg && <div style={{ color: C.danger, marginBottom: 12 }}>{msg}</div>}
      {diff && !rows.length && !diff.onlyCloud.length && !diff.onlyLocal.length &&
        <div>✅ {t("This till and your account have the same products and prices.", "هذا الجهاز وحسابك لديهما نفس المنتجات والأسعار.")}</div>}
      {rows.length > 0 && <>
        <div style={{ fontSize: 13, color: C.textMid, marginBottom: 10 }}>
          {t(`${rows.length} product(s) differ, ${rows.filter(r => r.price).length} of them in price. Choose the correct one for each. Your choice goes to every till. Anything you leave unselected stays as it is.`,
            `${rows.length} منتج مختلف، منها ${rows.filter(r => r.price).length} في السعر. اختر الصحيح لكل منتج. سيصل اختيارك إلى كل الأجهزة، وما لا تختاره يبقى كما هو.`)}
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
          <Btn size="sm" variant="outline" onClick={() => all("till")}>{t("This till is right for all", "هذا الجهاز صحيح للكل")}</Btn>
          <Btn size="sm" variant="outline" onClick={() => all("account")}>{t("Account is right for all", "الحساب صحيح للكل")}</Btn>
        </div>
        <div style={{ maxHeight: "45vh", overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{[t("Product", "المنتج"), t("This till", "هذا الجهاز"), t("Account", "الحساب")].map(h => <th key={h} style={{ ...cell, textAlign: "start" }}>{h}</th>)}</tr></thead>
            <tbody>{rows.map(r => <tr key={r.local.id}>
              <td style={cell}>{r.local.name}{!r.price && <div style={{ fontSize: 11, color: C.textLight }}>{t("Same price; other details differ", "نفس السعر؛ تفاصيل أخرى مختلفة")}</div>}</td>
              <td style={cell}>{option(r, "till", r.local)}</td>
              <td style={cell}>{option(r, "account", r.cloud)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </>}
      {diff?.onlyCloud.length > 0 && <div style={{ fontSize: 13, marginTop: 12 }}>{t(`${diff.onlyCloud.length} product(s) missing from this till will be added.`, `سيتم إضافة ${diff.onlyCloud.length} منتج غير موجود على هذا الجهاز.`)}</div>}
      {diff?.onlyLocal.length > 0 && <label style={{ display: "flex", gap: 8, fontSize: 13, marginTop: 12, cursor: "pointer" }}>
        <input type="checkbox" checked={addLocal} onChange={e => setAddLocal(e.target.checked)} />
        {t(`Also send ${diff.onlyLocal.length} product(s) found only on this till to your account. Leave off if they were deleted on another till.`, `إرسال ${diff.onlyLocal.length} منتج موجود على هذا الجهاز فقط إلى حسابك. لا تحدده إذا حُذفت من جهاز آخر.`)}
      </label>}
      {diff && !nothing && <div style={{ marginTop: 16, display: "flex", justifyContent: "flex-end" }}>
        <Btn onClick={apply} disabled={busy}>{busy ? t("Saving…", "جارٍ الحفظ…") : t("Apply to all tills", "تطبيق على كل الأجهزة")}</Btn>
      </div>}
    </Modal>
  );
}
