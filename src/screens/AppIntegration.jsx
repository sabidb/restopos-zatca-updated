// ═══════════════════════════════════════════════════════════════════
// APP INTEGRATION — the merchant's view of their connected ordering app.
// Shown only for the "integration" business type.
//
//   • Connection: whether RestoPOS has enabled API access, and which
//     branches/tills are live with ZATCA (POST /integration/status).
//   • App orders: live feed of orders, invoices and refunds issued through the
//     integration API, with each customer's invoice link.
//
// Data access is injected (loadStatus / subscribeOrders) so this file holds no
// Firebase or network code of its own.
// ═══════════════════════════════════════════════════════════════════
import { useEffect, useMemo, useState } from "react";
import { C } from "../lib/theme.js";
import { fmtSAR } from "../lib/format.js";
import { TODAY, businessToday } from "../lib/date.js";
import { Card, Btn, Badge } from "../components/ui.jsx";
import { appOrderRows, appBranches, summariseAppOrders, branchLabel, isAppRefund, tillState } from "../lib/appOrders.js";
import { presetRange, rangeProblem, transactionsCsv, branchCsv, statusAlerts } from "../lib/appReport.js";

function downloadCsv(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8;" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const PRESETS = [["today", "Today"], ["yesterday", "Yesterday"], ["7d", "7 days"], ["month", "This month"], ["custom", "Custom"]];
const inputStyle = { padding: "7px 10px", border: `1px solid ${C.border}`, borderRadius: 8, fontFamily: "inherit", fontSize: 13 };
const th = (right) => ({ padding: "8px 12px", textAlign: right ? "right" : "left", fontSize: 11, color: C.textMid, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em", borderBottom: `1px solid ${C.border}`, whiteSpace: "nowrap" });
const td = (right) => ({ padding: "8px 12px", textAlign: right ? "right" : "left", whiteSpace: "nowrap", fontSize: 13 });

// Branch report — figures from the RestoPOS server (the ZATCA archive), so they
// cover every branch and till, any date range, not just the 300 records above.
function BranchReport({ loadReport, branchOptions, lockBranch }) {
  const [preset, setPreset] = useState("today");
  const [range, setRange] = useState(() => presetRange("today", businessToday()));
  const [branch, setBranch] = useState(lockBranch || "all");
  const [state, setState] = useState({ loading: false, error: "", data: null });
  useEffect(() => { if (lockBranch) setBranch(lockBranch); }, [lockBranch]);
  const problem = rangeProblem(range.from, range.to);

  const load = async () => {
    if (problem) return;
    setState((s) => ({ ...s, loading: true, error: "" }));
    try {
      const data = await loadReport({ from: range.from, to: range.to, branchId: branch === "all" ? undefined : branch });
      setState({ loading: false, error: "", data });
    } catch (e) {
      setState({ loading: false, error: e.message || "Could not load the report.", data: null });
    }
  };
  useEffect(() => { load(); }, [range.from, range.to, branch]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (p) => { setPreset(p); const r = presetRange(p, businessToday()); if (r) setRange(r); };
  const d = state.data, sum = d?.summary;
  const alerts = statusAlerts(sum?.byStatus);
  const table = sum ? (branch === "all" ? sum.byBranch : sum.byTill) : [];
  const branches = [...new Set([...(branchOptions || []), ...((sum?.byBranch || []).map((b) => b.key).filter((k) => k !== "Main"))])].sort();
  const tag = `${branch === "all" ? "all-branches" : branch}_${range.from}_${range.to}`;

  return (
    <Card style={{ padding: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
        <div style={{ fontWeight: 700, fontSize: 14 }}>📊 Branch report</div>
        <div style={{ display: "flex", gap: 6 }}>
          <Btn variant="ghost" size="sm" disabled={!sum || !table.length} onClick={() => downloadCsv(`branch-report_${tag}.csv`, branchCsv(sum.byBranch))}>⬇ Branches CSV</Btn>
          <Btn variant="ghost" size="sm" disabled={!d?.transactions?.length} onClick={() => downloadCsv(`transactions_${tag}.csv`, transactionsCsv(d.transactions))}>⬇ Transactions CSV</Btn>
        </div>
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 10 }}>
        {PRESETS.map(([k, l]) => <Btn key={k} size="sm" variant={preset === k ? "primary" : "ghost"} onClick={() => pick(k)}>{l}</Btn>)}
        {preset === "custom" && (
          <>
            <input type="date" aria-label="From" value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} style={inputStyle} />
            <span style={{ color: C.textMid }}>→</span>
            <input type="date" aria-label="To" value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} style={inputStyle} />
          </>
        )}
        <select value={branch} onChange={(e) => setBranch(e.target.value)} aria-label="Report branch" style={inputStyle} disabled={!!lockBranch}>
          <option value="all">All branches</option>
          {[...new Set([...branches, ...(lockBranch ? [lockBranch] : [])])].map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        <Btn variant="ghost" size="sm" onClick={load} disabled={state.loading || !!problem}>{state.loading ? "Loading…" : "↻"}</Btn>
      </div>
      {problem && <div style={{ fontSize: 12, color: C.danger, marginBottom: 8 }}>{problem}</div>}
      {state.error && <div style={{ fontSize: 12, color: C.danger, marginBottom: 8 }}>{state.error}</div>}
      {sum && (
        <>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
            <Stat label="Sales" value={fmtSAR(sum.sales.total)} sub={`${sum.sales.count} invoice${sum.sales.count === 1 ? "" : "s"}`} />
            <Stat label="Refunds" value={fmtSAR(sum.refunds.total)} color={sum.refunds.count ? C.danger : C.text} sub={`${sum.refunds.count} refund${sum.refunds.count === 1 ? "" : "s"}`} />
            <Stat label="Net incl. VAT" value={fmtSAR(sum.total)} color={C.primary} sub={`Excl. VAT ${fmtSAR(sum.net)}`} />
            <Stat label="VAT" value={fmtSAR(sum.vat)} />
          </div>
          {alerts.failed > 0 && <div style={{ fontSize: 12, color: C.danger, marginBottom: 6 }}>⚠ {alerts.failed} invoice{alerts.failed === 1 ? " was" : "s were"} not accepted by ZATCA. Contact RestoPOS support.</div>}
          {alerts.waiting > 0 && <div style={{ fontSize: 12, color: C.warning, marginBottom: 6 }}>{alerts.waiting} invoice{alerts.waiting === 1 ? " is" : "s are"} waiting to be reported to ZATCA — this happens automatically.</div>}
          {sum.withoutAmounts > 0 && <div style={{ fontSize: 12, color: C.textMid, marginBottom: 6 }}>{sum.withoutAmounts} older invoice{sum.withoutAmounts === 1 ? "" : "s"} from before this report existed {sum.withoutAmounts === 1 ? "is" : "are"} counted but not included in the amounts.</div>}
          {d.truncated && <div style={{ fontSize: 12, color: C.warning, marginBottom: 6 }}>Very busy period — totals cover the latest 5,000 documents. Choose a shorter date range for exact figures.</div>}
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr style={{ background: C.bg }}>
                <th style={th()}>{branch === "all" ? "Branch" : "Till"}</th><th style={th(1)}>Sales</th><th style={th(1)}>Refunds</th><th style={th(1)}>VAT</th><th style={th(1)}>Net incl. VAT</th>
              </tr></thead>
              <tbody>
                {table.map((b) => (
                  <tr key={b.key} style={{ borderBottom: `1px solid ${C.border}` }}>
                    <td style={{ ...td(), fontFamily: "monospace", fontWeight: 700 }}>{b.key}</td>
                    <td style={td(1)}>{b.sales}</td>
                    <td style={{ ...td(1), color: b.refunds ? C.danger : C.textMid }}>{b.refunds}</td>
                    <td style={td(1)}>{fmtSAR(b.vat)}</td>
                    <td style={{ ...td(1), fontWeight: 700 }}>{fmtSAR(b.total)}</td>
                  </tr>
                ))}
                {!table.length && <tr><td colSpan={5} style={{ padding: 20, textAlign: "center", color: C.textMid, fontSize: 13 }}>No app sales in this period.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}

const TONES = {
  ok: [C.success, C.successLight],
  warn: [C.warning, C.warningLight],
  bad: [C.danger, C.dangerLight],
  muted: [C.textMid, C.bg],
};

function Stat({ label, value, sub, color = C.text }) {
  return (
    <Card style={{ padding: 14, flex: "1 1 150px", minWidth: 0 }}>
      <div style={{ fontSize: 11, color: C.textMid, fontWeight: 600 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 800, color, marginTop: 2, whiteSpace: "nowrap" }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: C.textLight, marginTop: 2 }}>{sub}</div>}
    </Card>
  );
}

export function AppIntegration({ loadStatus, subscribeOrders, loadReport, lockBranch = null, deviceBranch = null, onSetDeviceBranch = null }) {
  const [status, setStatus] = useState(null);
  const [statusErr, setStatusErr] = useState("");
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [records, setRecords] = useState(null);
  const [feedErr, setFeedErr] = useState("");
  const [day, setDay] = useState(TODAY);
  const [branch, setBranch] = useState(lockBranch || "all");
  useEffect(() => { if (lockBranch) setBranch(lockBranch); }, [lockBranch]);

  const refreshStatus = async () => {
    setLoadingStatus(true);
    setStatusErr("");
    try { setStatus(await loadStatus()); }
    catch (e) { setStatusErr(e.message || "Could not load the connection status."); }
    finally { setLoadingStatus(false); }
  };
  useEffect(() => { refreshStatus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!subscribeOrders) return undefined;
    const unsub = subscribeOrders(
      (rows) => { setRecords(rows); setFeedErr(""); },
      (e) => setFeedErr(e.message || "Live order feed unavailable."),
    );
    return () => { try { unsub && unsub(); } catch (_) { /* already closed */ } };
  }, [subscribeOrders]);

  const branches = useMemo(() => appBranches(records || []), [records]);
  const rows = useMemo(() => appOrderRows(records || [], { date: day || null, branchId: branch }), [records, day, branch]);
  const sum = useMemo(() => summariseAppOrders(rows), [rows]);

  const allUnits = status?.units || [];
  const units = lockBranch ? allUnits.filter((u) => u.branchId === lockBranch) : allUnits;
  const live = units.filter((u) => u.productionReady).length;
  const api = status?.apiAccess;
  const unitBranches = [...new Set(allUnits.filter((u) => !u.legacy && u.branchId).map((u) => u.branchId))].sort();

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", flexWrap: "wrap", gap: 10 }}>
        <div>
          <div style={{ fontSize: 20, fontWeight: 800 }}>🔌 App Orders</div>
          <div style={{ fontSize: 13, color: C.textMid, marginTop: 2 }}>
            Orders from your connected app, invoiced and reported to ZATCA by RestoPOS.
          </div>
        </div>
        <Btn variant="ghost" size="sm" onClick={refreshStatus} disabled={loadingStatus}>{loadingStatus ? "Checking…" : "↻ Refresh status"}</Btn>
      </div>

      {/* ── Connection ─────────────────────────────────────────── */}
      <Card style={{ padding: 16 }}>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", marginBottom: units.length ? 12 : 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14 }}>Connection</div>
          {statusErr ? (
            <Badge color={C.danger} bg={C.dangerLight}>Status unavailable</Badge>
          ) : !status ? (
            <Badge color={C.textMid} bg={C.bg}>Checking…</Badge>
          ) : api?.enabled ? (
            <Badge color={C.success} bg={C.successLight}>API access on · key {api.keyHint}</Badge>
          ) : (
            <Badge color={C.warning} bg={C.warningLight}>API access not enabled yet</Badge>
          )}
          {status && <Badge color={C.zatca} bg={C.zatcaLight}>ZATCA {status.environment}</Badge>}
          {status && <span style={{ fontSize: 12, color: C.textMid }}>{units.length ? `${live} of ${units.length} till${units.length === 1 ? "" : "s"} live` : "No tills set up with ZATCA yet"}</span>}
        </div>
        {statusErr && <div style={{ fontSize: 12, color: C.danger }}>{statusErr}</div>}
        {onSetDeviceBranch && unitBranches.length > 0 && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12, color: C.textMid, marginBottom: 10 }}>
            <span>This device's branch:</span>
            <select value={deviceBranch || ""} onChange={(e) => onSetDeviceBranch(e.target.value || null)} aria-label="This device's branch" style={inputStyle}>
              <option value="">Not set (all branches)</option>
              {[...new Set([...unitBranches, ...(deviceBranch ? [deviceBranch] : [])])].map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
            <span style={{ color: C.textLight }}>Managers and cashiers on this device see only this branch.</span>
          </div>
        )}
        {status && !api?.enabled && (
          <div style={{ fontSize: 12, color: C.textMid, lineHeight: 1.6 }}>
            RestoPOS issues your app's API key and sets up each branch and till with ZATCA. Contact RestoPOS support to switch on access — your developer then uses the key to send orders.
          </div>
        )}
        {units.length > 0 && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(170px,1fr))", gap: 8 }}>
            {units.map((u) => {
              const st = tillState(u);
              const [fg, bg] = TONES[st.tone];
              return (
                <div key={u.unit} style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "8px 10px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "center" }}>
                    <span style={{ fontWeight: 700, fontSize: 13, fontFamily: "monospace" }}>{u.legacy ? "Main" : `${u.branchId} / ${u.tillId}`}</span>
                    <Badge color={fg} bg={bg}>{st.label}</Badge>
                  </div>
                  <div style={{ fontSize: 11, color: C.textMid, marginTop: 3 }}>
                    {u.branchName || "—"}{u.lastIcv ? ` · ${u.lastIcv} invoices` : ""}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {loadReport && <BranchReport loadReport={loadReport} lockBranch={lockBranch} branchOptions={unitBranches} />}

      <div style={{ fontWeight: 700, fontSize: 14, marginTop: 4 }}>Live feed</div>
      {/* ── Filters ────────────────────────────────────────────── */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <input type="date" value={day} onChange={(e) => setDay(e.target.value)} aria-label="Day"
          style={{ padding: "7px 10px", border: `1px solid ${C.border}`, borderRadius: 8, fontFamily: "inherit", fontSize: 13 }} />
        <Btn variant={day === TODAY ? "primary" : "ghost"} size="sm" onClick={() => setDay(TODAY)}>Today</Btn>
        <Btn variant={!day ? "primary" : "ghost"} size="sm" onClick={() => setDay("")}>Recent</Btn>
        <select value={branch} onChange={(e) => setBranch(e.target.value)} aria-label="Branch" disabled={!!lockBranch}
          style={{ padding: "7px 10px", border: `1px solid ${C.border}`, borderRadius: 8, fontFamily: "inherit", fontSize: 13 }}>
          <option value="all">All branches</option>
          {[...new Set([...branches, ...(lockBranch ? [lockBranch] : [])])].map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        {lockBranch && <span style={{ fontSize: 12, color: C.textMid }}>Showing your branch only ({lockBranch})</span>}
      </div>

      {/* ── Totals ─────────────────────────────────────────────── */}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <Stat label="Orders" value={sum.orders} sub={sum.refunds ? `${sum.refunds} refund${sum.refunds === 1 ? "" : "s"}` : null} />
        <Stat label="Sales" value={fmtSAR(sum.gross)} />
        <Stat label="Refunded" value={fmtSAR(sum.refunded)} color={sum.refunded ? C.danger : C.text} />
        <Stat label="Net incl. VAT" value={fmtSAR(sum.net)} color={C.primary} sub={`VAT ${fmtSAR(sum.vat)}`} />
      </div>

      {/* ── Feed ───────────────────────────────────────────────── */}
      <Card style={{ padding: 0, overflow: "hidden" }}>
        {feedErr && <div style={{ padding: 12, fontSize: 12, color: C.danger }}>{feedErr}</div>}
        {records === null && !feedErr ? (
          <div style={{ padding: 32, textAlign: "center", color: C.textMid }}>Loading orders…</div>
        ) : rows.length === 0 ? (
          <div style={{ padding: 32, textAlign: "center", color: C.textMid }}>
            <div style={{ fontSize: 28, marginBottom: 8 }}>🔌</div>
            No app orders {day ? "on this day" : "yet"}{branch !== "all" ? " for this branch" : ""}.
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ background: C.bg }}>
                  {["Time", "Invoice", "Branch / till", "Order ref", "Payment", "Total", ""].map((h) => (
                    <th key={h} style={{ padding: "9px 12px", textAlign: h === "Total" ? "right" : "left", fontSize: 11, color: C.textMid, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em", borderBottom: `1px solid ${C.border}`, whiteSpace: "nowrap" }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const refund = isAppRefund(r);
                  return (
                    <tr key={r.id} style={{ borderBottom: `1px solid ${C.border}` }}>
                      <td style={{ padding: "9px 12px", whiteSpace: "nowrap", color: C.textMid }}>{day ? "" : `${r.date} `}{String(r.time || "").slice(0, 5)}</td>
                      <td style={{ padding: "9px 12px", fontFamily: "monospace", fontSize: 12, whiteSpace: "nowrap" }}>
                        {r.id}
                        {refund && <span style={{ marginLeft: 6 }}><Badge color={C.danger} bg={C.dangerLight}>Refund</Badge></span>}
                        {refund && r.refundOf && <div style={{ fontSize: 11, color: C.textLight }}>for {r.refundOf}</div>}
                      </td>
                      <td style={{ padding: "9px 12px", fontFamily: "monospace", fontSize: 12, whiteSpace: "nowrap" }}>{branchLabel(r)}</td>
                      <td style={{ padding: "9px 12px", fontSize: 12, color: C.textMid }}>{r.orderReference || "—"}</td>
                      <td style={{ padding: "9px 12px", fontSize: 12 }}>{r.payMethod || "—"}</td>
                      <td style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, whiteSpace: "nowrap", color: refund ? C.danger : C.text }}>{fmtSAR(r.total)}</td>
                      <td style={{ padding: "9px 12px", whiteSpace: "nowrap" }}>
                        {r.invoiceUrl && <a href={r.invoiceUrl} target="_blank" rel="noopener noreferrer" style={{ color: C.primary, fontWeight: 600, fontSize: 12, textDecoration: "none" }}>Customer invoice ↗</a>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <div style={{ fontSize: 11, color: C.textLight }}>
        Refunds for app orders are issued from your app (it calls RestoPOS), so the refunded amount is always checked against what the customer paid. Showing the latest 300 records.
      </div>
    </div>
  );
}
