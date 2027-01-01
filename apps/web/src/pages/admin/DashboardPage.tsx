import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  Cable,
  Clock3,
  Headphones,
  LayoutDashboard,
  PhoneCall,
  PhoneMissed,
  PhoneOutgoing,
  Trash2,
  Tv,
  Users,
} from "lucide-react";
import { api } from "../../lib/api";
import { Button, PageHeader, SectionCard, SelectInput, StatTile, usePendingAction } from "../../components/ui";
import { LiveDot } from "../../components/motion";
import { tr } from "../../i18n";
import { LoadError } from "../../components/feedback";

/** Presence words (server: lib/presence.ts) — DND comes from the extensions table. */
const PRESENCE_LABEL: Record<string, string> = {
  online: "Online",
  busy: "On a call",
  dnd: "Do not disturb",
  offline: "Offline",
};

export function DashboardPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = usePendingAction();
  const [tv, setTv] = useState(false);
  const [wsNote, setWsNote] = useState("…");
  const [listenerExt, setListenerExt] = useState("100");
  // Set once the admin picks a listener, so an explicit "100" is not replaced.
  const [listenerPicked, setListenerPicked] = useState(false);

  const live = useQuery({
    queryKey: ["live"],
    queryFn: () =>
      api.get<{
        asteriskConnected: boolean;
        calls: Array<{
          id: string;
          name?: string;
          caller: string;
          callee: string;
          state: string;
          tech?: string;
        }>;
        extensions: Array<{ number: string; name?: string; dnd?: boolean; state: string }>;
        queues: Array<{ number: string; name: string; members: number; paused: number; waiting: number }>;
        trunks?: Array<{ id: string; name: string; host: string; state: string }>;
      }>("/api/v1/admin/live/calls"),
    refetchInterval: tv ? 2000 : 4000,
  });
  const summary = useQuery({
    queryKey: ["report-summary"],
    queryFn: () =>
      api.get<{ total: number; answered: number; missed: number; avgDuration: number }>(
        "/api/v1/admin/reports/summary",
      ),
  });
  const health = useQuery({
    queryKey: ["health"],
    queryFn: () => api.get<{ ok: boolean; db: boolean; asterisk: boolean }>("/api/v1/health"),
    refetchInterval: 10000,
  });
  const extensions = useQuery({
    queryKey: ["extensions"],
    queryFn: () =>
      api.get<Array<{ id: string; number: string; name: string }>>("/api/v1/admin/extensions"),
  });

  useEffect(() => {
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${window.location.host}/ws`);
    ws.onopen = () => setWsNote("live");
    ws.onclose = () => setWsNote("offline");
    ws.onmessage = () => {
      void qc.invalidateQueries({ queryKey: ["live"] });
    };
    return () => ws.close();
  }, [qc]);

  useEffect(() => {
    const online = (live.data?.extensions ?? [])
      // Presence words from the server: online / busy / dnd / offline.
      .filter((e) => e.state === "online" || e.state === "busy")
      .map((e) => e.number);
    const registered = online[0] ?? extensions.data?.[0]?.number;
    if (!registered) return;
    // Prefer an online listener; avoid defaulting to offline 100
    const stillOk =
      online.includes(listenerExt) ||
      (extensions.data ?? []).some((e) => e.number === listenerExt);
    if (!stillOk || (!listenerPicked && listenerExt === "100")) {
      const prefer = online.find((n) => n !== "101") ?? online[0] ?? registered;
      if (prefer) setListenerExt(prefer);
    }
  }, [extensions.data, live.data?.extensions, listenerExt, listenerPicked]);

  // TV mode covers the whole app, including the navigation: Escape is the way out
  // a viewer expects from any full-screen view.
  useEffect(() => {
    if (!tv) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTv(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tv]);

  async function spy(id: string, mode: "listen" | "whisper" | "barge") {
    try {
      await api.post(`/api/v1/admin/live/calls/${id}/spy`, {
        mode,
        listenerExtension: listenerExt,
      });
      toast.success(tr("{{v0}} → {{v1}} (answer the ringing softphone)", { v0: mode, v1: listenerExt }));
      void qc.invalidateQueries({ queryKey: ["live"] });
    } catch (e) {
      toast.error((e as Error).message);
      void qc.invalidateQueries({ queryKey: ["live"] });
    }
  }

  async function cleanupSnoops() {
    try {
      const r = await api.post<{ hungupSnoops: number }>("/api/v1/admin/live/cleanup", {});
      toast.success(tr("Cleared {{v0}} stuck spy channel(s)", { v0: r.hungupSnoops }));
      void qc.invalidateQueries({ queryKey: ["live"] });
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  const trunks = live.data?.trunks ?? [];
  const presence = live.data?.extensions ?? [];
  const queues = live.data?.queues ?? [];
  const calls = live.data?.calls ?? [];
  const extList = extensions.data ?? [];
  // Calls, queues, trunks and presence all come from the one live request. Once it
  // fails, what is on screen is no longer live, so each card says so.
  const liveError = live.isError ? <LoadError onRetry={() => void live.refetch()} /> : null;
  const statValue = (v: number | string) => (summary.isError ? "—" : v);

  return (
    <div className={tv ? "fixed inset-0 z-50 overflow-auto bg-[var(--bg)] p-8" : ""}>
      <div className="dash space-y-6">
      <PageHeader
        icon={LayoutDashboard}
        title={t("dashboard.title")}
        tone="cyan"
        description={
          <>
            {tr("Asterisk:")}{" "}
            <span className={health.data?.asterisk ? "badge badge-ok" : "badge badge-err"}>
              {health.data?.asterisk ? t("dashboard.connected") : t("dashboard.disconnected")}
            </span>{" "}
            {tr("· WS:")} {wsNote}
          </>
        }
        actions={
          <>
            <label className="spy-listener">
              {tr("Spy listener")}
              <SelectInput
                aria-label={tr("Spy listener")}
                value={listenerExt}
                onValueChange={(next) => {
                  setListenerPicked(true);
                  setListenerExt(next);
                }}
                options={
                  extList.length > 0
                    ? extList.map((e) => ({
                        value: e.number,
                        label: `${e.number} — ${e.name}`,
                      }))
                    : [{ value: listenerExt || " ", label: listenerExt || "—" }]
                }
              />
            </label>
            <Button
              type="button"
              pending={actions.isPending("cleanup")}
              onClick={() => void actions.run("cleanup", () => cleanupSnoops())}
            >
              <Trash2 size={16} />
              {tr("Clear stuck spy")}
            </Button>
            <Button type="button" onClick={() => setTv((v) => !v)}>
              <Tv size={16} />
              {tv ? tr("Exit TV") : tr("TV mode")}
            </Button>
          </>
        }
      />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          icon={PhoneCall}
          label={t("dashboard.activeCalls")}
          value={calls.length}
          tone="cyan"
        />
        <StatTile
          icon={PhoneOutgoing}
          label={t("reports.answered")}
          value={statValue(summary.data?.answered ?? 0)}
          tone="success"
        />
        <StatTile
          icon={PhoneMissed}
          label={t("reports.missed")}
          value={statValue(summary.data?.missed ?? 0)}
          tone="danger"
        />
        <StatTile
          icon={Clock3}
          label={t("reports.avgTalk")}
          value={statValue(`${summary.data?.avgDuration ?? 0}s`)}
          tone="blue"
        />
      </div>
      <SectionCard
        title={t("dashboard.activeCalls")}
        icon={PhoneCall}
        tone="cyan"
        flush
        actions={<span className="badge tabular-nums">{calls.length}</span>}
      >
            {liveError ?? (
            <table className="table">
              <thead>
                <tr>
                  <th>{tr("ID")}</th>
                  <th>{t("cdr.caller")}</th>
                  <th>{t("cdr.callee")}</th>
                  <th>{t("common.status")}</th>
                  <th className="col-actions">{t("common.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {calls.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="text-[var(--text-muted)]">
                      —
                    </td>
                  </tr>
                ) : (
                  calls.map((c) => (
                    <tr key={c.id}>
                      <td className="font-mono text-sm" title={c.name ?? c.id}>
                        {(c.name ?? c.id).slice(0, 22)}
                      </td>
                      <td className="font-mono tabular-nums">{c.caller || "—"}</td>
                      <td className="font-mono tabular-nums">{c.callee || "—"}</td>
                      <td>
                        <span className="badge">{c.state}</span>
                      </td>
                      <td className="col-actions">
                        <div className="call-actions">
                          <Button
                            type="button"
                            pending={actions.isPending(`spy:${c.id}:listen`)}
                            onClick={() => void actions.run(`spy:${c.id}:listen`, () => spy(c.id, "listen"))}
                          >
                            {tr("Spy")}
                          </Button>
                          <Button
                            type="button"
                            pending={actions.isPending(`spy:${c.id}:whisper`)}
                            onClick={() => void actions.run(`spy:${c.id}:whisper`, () => spy(c.id, "whisper"))}
                          >
                            {tr("Whisper")}
                          </Button>
                          <Button
                            type="button"
                            pending={actions.isPending(`spy:${c.id}:barge`)}
                            onClick={() => void actions.run(`spy:${c.id}:barge`, () => spy(c.id, "barge"))}
                          >
                            {tr("Barge")}
                          </Button>
                          <Button
                            variant="solid"
                            color="red"
                            type="button"
                            pending={actions.isPending(`hangup:${c.id}`)}
                            onClick={() =>
                              void actions.run(`hangup:${c.id}`, async () => {
                                try {
                                  await api.post(`/api/v1/admin/live/calls/${c.id}/hangup`);
                                  void qc.invalidateQueries({ queryKey: ["live"] });
                                } catch (e) {
                                  toast.error((e as Error).message);
                                }
                              })
                            }
                          >
                            {tr("Hangup")}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            )}
      </SectionCard>
      <div className="settings-columns">
        <div className="settings-columns-side">
          <SectionCard
            title={tr("Queues")}
            icon={Headphones}
            tone="blue"
            flush
            actions={<span className="badge tabular-nums">{queues.length}</span>}
          >
            {liveError ?? (
            <table className="table">
              <thead>
                <tr>
                  <th>{tr("Queue")}</th>
                  <th className="col-num">{tr("Members")}</th>
                  <th className="col-num">{tr("Paused")}</th>
                  <th className="col-num">{tr("Waiting")}</th>
                </tr>
              </thead>
              <tbody>
                {queues.length === 0 ? (
                  <tr>
                    <td colSpan={4}>—</td>
                  </tr>
                ) : (
                  queues.map((q) => (
                    <tr key={q.number}>
                      <td className="font-mono">
                        {q.number} {q.name}
                      </td>
                      <td className="col-num tabular-nums">{q.members}</td>
                      <td className="col-num tabular-nums">{q.paused}</td>
                      <td className="col-num tabular-nums">{q.waiting}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
            )}
          </SectionCard>
        </div>
        <div className="settings-columns-side">
          <SectionCard
            title={tr("Trunks")}
            icon={Cable}
            tone="cyan"
            actions={<span className="badge tabular-nums">{trunks.length}</span>}
          >
            {liveError ?? (trunks.length === 0 ? (
              <span className="text-sm text-[var(--text-muted)]">{tr("No trunks")}</span>
            ) : (
              <div className="flex flex-wrap gap-2">
                {trunks.map((trunk) => {
                  const up = /regist|ok|avail/i.test(trunk.state);
                  return (
                    <span key={trunk.id} className={`badge gap-1.5 ${up ? "badge-ok" : "badge-err"}`} title={trunk.host}>
                      <LiveDot live={up} tone={up ? "ok" : "err"} />
                      {trunk.name}: {trunk.state}
                    </span>
                  );
                })}
              </div>
            ))}
          </SectionCard>
          <SectionCard
            title={tr("Extensions")}
            icon={Users}
            tone="blue"
            actions={<span className="badge tabular-nums">{presence.length}</span>}
          >
            {liveError ?? (presence.length === 0 ? (
              <span className="text-sm text-[var(--text-muted)]">{tr("No presence data yet")}</span>
            ) : (
              <div className="flex flex-wrap gap-2">
                {presence.map((e) => (
                  <span key={e.number} className="badge gap-1.5" title={e.name}>
                    <LiveDot
                      live={e.state === "busy"}
                      tone={e.state === "offline" ? "err" : e.state === "online" ? "ok" : "busy"}
                    />
                    {e.number} · {tr(PRESENCE_LABEL[e.state] ?? e.state)}
                  </span>
                ))}
              </div>
            ))}
          </SectionCard>
        </div>
      </div>
      </div>
    </div>
  );
}
