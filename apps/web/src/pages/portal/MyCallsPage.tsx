import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { History, PhoneCall, PhoneIncoming, PhoneMissed, PhoneOutgoing } from "lucide-react";
import { acknowledgeMissed } from "../../lib/acknowledge-missed";
import { api } from "../../lib/api";
import { callPeer } from "../../lib/call-peer";
import { Button, PageHeader, SectionCard } from "../../components/ui";
import { LoadError } from "../../components/feedback";
import { fmtDateTime } from "../../lib/datetime";

type Tab = "all" | "inbound" | "outbound" | "missed";

export function MyCallsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("all");

  const me = useQuery({
    queryKey: ["me"],
    queryFn: () => api.get<{ number: string }>("/api/v1/me"),
  });

  const list = useQuery({
    queryKey: ["my-calls"],
    queryFn: () =>
      api.get<
        Array<{
          id: string;
          startedAt: string;
          direction: string;
          caller: string;
          callee: string;
          disposition: string;
        }>
      >("/api/v1/me/calls"),
  });

  const missed = useQuery({
    queryKey: ["my-missed"],
    queryFn: () =>
      api.get<
        Array<{
          id: string;
          number: string;
          target: string | null;
          status: string;
          seen?: boolean;
          at: string;
        }>
      >("/api/v1/me/missed-calls"),
  });

  // Looking at Missed clears the phone-menu count. The rows stay in the list.
  useEffect(() => {
    if (tab !== "missed") return;
    acknowledgeMissed(qc);
  }, [tab, missed.data, qc]);

  const filtered = (list.data ?? []).filter((c) => {
    if (tab === "inbound") return c.direction === "inbound";
    if (tab === "outbound") return c.direction === "outbound";
    if (tab === "missed") return c.disposition !== "ANSWERED";
    return true;
  });

  const tabs: Array<{ id: Tab; label: string }> = [
    { id: "all", label: t("portal.callsAll") },
    { id: "inbound", label: t("portal.callsInbound") },
    { id: "outbound", label: t("portal.callsOutbound") },
    { id: "missed", label: t("portal.callsMissed") },
  ];

  /** Call results and callback states arrive as codes; unknown ones are shown as sent. */
  const statusLabel = (code: string) => t(`portal.callStatus.${code}`, { defaultValue: code });

  return (
    <div className="space-y-4">
      <PageHeader icon={PhoneCall} title={t("nav.myCalls")} tone="blue" />
      <div className="call-filters">
        {tabs.map((x) => (
          <Button
            key={x.id}
            type="button"
            variant={tab === x.id ? "solid" : "soft"}
            onClick={() => setTab(x.id)}
          >
            {x.label}
          </Button>
        ))}
      </div>
      {tab === "missed" && (missed.data ?? []).length > 0 && (
        <SectionCard title={t("portal.callsPendingMissed")} icon={History} tone="blue">
          <ul className="call-list">
            {missed.data?.map((m) => (
              <li key={m.id} className="call-row">
                <div className="call-row-main">
                  <span className="call-row-peer font-mono">{m.number}</span>
                  <span className="call-row-meta">
                    {fmtDateTime(m.at)} · {statusLabel(m.status)}
                  </span>
                </div>
                <Button
                  className="shrink-0"
                  type="button"
                  onClick={() => navigate(`/?dial=${encodeURIComponent(m.number)}`)}
                >
                  {t("portal.dial")}
                </Button>
              </li>
            ))}
          </ul>
        </SectionCard>
      )}
      {list.isError ? (
        // A failed request is not "no calls": say so and offer another try.
        <LoadError onRetry={() => void list.refetch()} />
      ) : list.isFetched && filtered.length === 0 ? (
        <div className="vm-empty" role="status">
          <span className="vm-empty-mark" aria-hidden="true">
            <History size={22} strokeWidth={2.25} />
          </span>
          <span className="vm-empty-log" aria-hidden="true">
            <span><PhoneIncoming size={14} /></span>
            <span><PhoneOutgoing size={14} /></span>
            <span><PhoneMissed size={14} /></span>
          </span>
          <p>{t("portal.callsEmpty")}</p>
        </div>
      ) : filtered.length === 0 ? null : (
        <SectionCard title={t("portal.callsHistory")} icon={History} tone="blue">
          <ul className="call-list">
            {filtered.map((c) => {
              const num = callPeer(c, me.data?.number);
              return (
                <li key={c.id} className="call-row">
                  <div className="call-row-main">
                    <span className="call-row-peer">
                      <span className="font-mono">{c.caller}</span>
                      <span aria-hidden="true"> → </span>
                      <span className="font-mono">{c.callee}</span>
                    </span>
                    <span className="call-row-meta">
                      {fmtDateTime(c.startedAt)} · {statusLabel(c.disposition)}
                    </span>
                  </div>
                  {num && (
                    <Button
                      className="shrink-0"
                      type="button"
                      onClick={() => navigate(`/?dial=${encodeURIComponent(num)}`)}
                    >
                      {t("portal.dial")}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </SectionCard>
      )}
    </div>
  );
}
