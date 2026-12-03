"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ChevronDown, Flame, Loader2, Scale, Sparkles, Undo2, UserCheck, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/app/UserAvatar";
import { api, describeError } from "@/lib/api";
import { useProjectWorkload, useWorkloadDetails } from "@/lib/hooks/analytics";
import type { TaskDetail } from "@/lib/types";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useHasBurnoutPrompt } from "./BurnoutAssignDialog";

export interface WorkloadAlertFloatingProps {
  projectId: string;
  canManage: boolean;
  currentUserId?: string;
}

const pct = (u: number) => `${Math.round(u * 100)}%`;
const hrs = (n: number) => `${Math.round(n * 10) / 10}h`;
const fmtWeek = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

/**
 * Thanh cảnh báo quá tải / Burnout cố định ở góc dưới phải (kiểu toast màu đỏ):
 * - PM/Admin (`canManage`): thấy cảnh báo toàn nhóm + đổi người nhanh / gỡ gán / Cân bằng tải AI.
 * - Member (`!canManage`): chỉ thấy khi CHÍNH MÌNH quá tải/đầy tải (không hiện tải & nút điều phối người khác).
 * - Viewer: không mount component này.
 */
export function WorkloadAlertFloating({ projectId, canManage, currentUserId }: WorkloadAlertFloatingProps) {
  const router = useRouter();
  const qc = useQueryClient();
  const wl = useProjectWorkload(projectId, 4);
  const [expanded, setExpanded] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [dismissedSig, setDismissedSig] = React.useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = React.useState<string | null>(null);
  const leaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    };
  }, []);

  const data = wl.data;
  const { overloaded, available, signature } = React.useMemo(() => {
    if (!data?.users?.length) return { overloaded: [], available: [], signature: "" };
    const overloadTh = data.thresholds?.overload ?? 1.1;
    const fullTh = data.thresholds?.full ?? 0.9;
    const highTh = data.thresholds?.high ?? 0.7;

    const over: Array<{
      userId: string;
      fullName: string;
      shortName: string | null;
      avatarUrl: string | null;
      weekStart: string;
      utilization: number;
      effLoadHours: number;
      effCapacityHours: number;
      riskScore: number;
      isOverload: boolean;
      isBurnout: boolean;
    }> = [];
    const free: Array<{
      userId: string;
      fullName: string;
      shortName: string | null;
      avatarUrl: string | null;
      utilization: number;
    }> = [];

    for (const u of data.users) {
      if (!u.weeks?.length) continue;
      let peak = u.weeks[0];
      for (const w of u.weeks) {
        if (w.utilization > peak.utilization || (w.utilization === peak.utilization && w.riskScore > peak.riskScore)) {
          peak = w;
        }
      }
      const isBurnout = peak.riskLabel === "BURNOUT_RISK" || peak.riskScore >= 70;
      const isOverload = peak.level === "OVERLOAD" || peak.utilization >= overloadTh;
      const isFull = peak.level === "FULL" || peak.utilization >= fullTh;
      if (isOverload || isFull || isBurnout) {
        if (canManage || u.userId === currentUserId) {
          over.push({
            userId: u.userId,
            fullName: u.fullName,
            shortName: u.shortName ?? null,
            avatarUrl: u.avatarUrl ?? null,
            weekStart: peak.weekStart,
            utilization: peak.utilization,
            effLoadHours: peak.effLoadHours,
            effCapacityHours: peak.effCapacityHours,
            riskScore: peak.riskScore,
            isOverload,
            isBurnout,
          });
        }
      } else if (canManage && (u.weeks[0]?.utilization ?? 0) < highTh) {
        free.push({
          userId: u.userId,
          fullName: u.fullName,
          shortName: u.shortName ?? null,
          avatarUrl: u.avatarUrl ?? null,
          utilization: u.weeks[0]?.utilization ?? 0,
        });
      }
    }

    over.sort((a, b) => b.utilization - a.utilization);
    free.sort((a, b) => a.utilization - b.utilization);
    const sig = `${projectId}:${over.map((o) => `${o.userId}-${Math.round(o.utilization * 100)}`).join(",")}`;
    return { overloaded: over, available: free.slice(0, 3), signature: sig };
  }, [data, projectId, canManage, currentUserId]);

  const top = overloaded[0] ?? null;
  // Chỉ gọi API lấy danh sách việc gây nặng tải khi người dùng hover/mở thẻ
  const topDetails = useWorkloadDetails(expanded && top ? top.userId : null, top?.weekStart);
  const heavyTasks = React.useMemo(() => {
    const list = topDetails.data?.tasks ?? [];
    return [...list].sort((a, b) => b.hoursEff - a.hoursEff).slice(0, 3);
  }, [topDetails.data]);

  const hasBurnoutPrompt = useHasBurnoutPrompt();
  if (hasBurnoutPrompt || !top || dismissedSig === signature) return null;

  const canQuickAct = canManage;
  const topShort = top.shortName?.replace(/\s*\(.*\)$/, "") ?? top.fullName;
  const hasSevere = overloaded.some((o) => o.isOverload || o.isBurnout);
  const bestCandidate = available[0] ?? null;

  const openPanel = () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setExpanded(true);
  };

  const scheduleClose = () => {
    if (menuOpen) return; // Đang mở dropdown chọn người thì giữ nguyên thẻ
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = setTimeout(() => {
      setExpanded(false);
      leaveTimerRef.current = null;
    }, 120);
  };

  const dismiss = (e: React.MouseEvent) => {
    e.stopPropagation();
    setExpanded(false);
    setDismissedSig(signature);
  };

  /** Đổi nhanh 1 việc từ người quá tải sang ứng viên trống tải, hoặc gỡ gán (rollback) về chưa giao. */
  const mutateTaskAssignee = async (
    taskId: string,
    taskKey: string,
    fromUserId: string,
    toUser?: { userId: string; name: string } | null,
  ) => {
    setBusyTaskId(taskId);
    try {
      const latest = await api.get<TaskDetail>(`/tasks/${taskId}`);
      const remaining = latest.assignees.map((a) => a.id).filter((id) => id !== fromUserId);
      const nextUserIds = toUser ? Array.from(new Set([...remaining, toUser.userId])) : remaining;
      await api.put(`/tasks/${taskId}/assignees`, {
        version: latest.version,
        userIds: nextUserIds,
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["projects", projectId] }),
        qc.invalidateQueries({ queryKey: ["tasks", taskId] }),
        qc.invalidateQueries({ queryKey: ["users", fromUserId, "workload"] }),
      ]);
      toast.success(
        toUser
          ? `Đã chuyển ${taskKey} từ ${topShort} sang ${toUser.name}`
          : `Đã gỡ phân công ${taskKey} khỏi ${topShort}`,
      );
    } catch (err) {
      toast.error(describeError(err).message);
    } finally {
      setBusyTaskId(null);
    }
  };

  return (
    <div
      data-workload-floating="true"
      className="fixed bottom-4 right-4 sm:bottom-5 sm:right-5 z-40 pointer-events-auto"
      onMouseEnter={openPanel}
      onMouseLeave={scheduleClose}
      onFocus={openPanel}
      onBlur={(e) => {
        if (!menuOpen && !e.currentTarget.contains(e.relatedTarget as Node)) {
          setExpanded(false);
        }
      }}
    >
      <div
        className={cn(
          "rounded-2xl overflow-hidden border transition-[width,background-color,border-color,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
          expanded
            ? "w-[min(430px,calc(100dvw-2rem))] bg-card border-destructive/30 shadow-2xl"
            : "w-[min(320px,calc(100dvw-2rem))] bg-destructive border-destructive/90 shadow-lg shadow-destructive/25 cursor-pointer",
        )}
      >
        {/* Header luôn giữ nguyên DOM — chỉ chuyển màu mượt khi mở rộng */}
        <div
          onClick={() => !expanded && setExpanded(true)}
          className={cn(
            "px-3.5 py-2.5 flex items-center justify-between gap-2.5 transition-colors duration-200",
            expanded
              ? "bg-destructive/10 border-b border-destructive/20 text-foreground"
              : "bg-transparent text-white",
          )}
        >
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <div
              className={cn(
                "relative flex h-7 w-7 items-center justify-center rounded-lg shrink-0 transition-colors duration-200",
                expanded
                  ? "bg-destructive/15 border border-destructive/25 text-destructive"
                  : "bg-white/15 text-white",
              )}
            >
              <Flame className="h-4 w-4" />
              {!expanded && (
                <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-white" />
                </span>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold leading-tight flex items-center gap-1.5 truncate">
                <span className="truncate">
                  {expanded
                    ? "Cảnh báo quá tải & Burnout"
                    : overloaded.length === 1
                    ? `${top.isOverload || top.isBurnout ? "Quá tải" : "Đầy tải"} · ${topShort} (${pct(top.utilization)})`
                    : `${hasSevere ? "Cảnh báo quá tải" : "Cảnh báo đầy tải"} · ${overloaded.length} nhân sự`}
                </span>
                {expanded && (
                  <Badge
                    variant="outline"
                    className="text-[10px] px-1.5 py-0 h-4 font-mono border-destructive/30 bg-destructive/10 text-destructive shrink-0"
                  >
                    {overloaded.length}
                  </Badge>
                )}
              </div>
              <p
                className={cn(
                  "text-[11px] leading-tight truncate mt-0.5 transition-colors duration-200",
                  expanded ? "text-muted-foreground" : "text-white/80",
                )}
              >
                {expanded
                  ? `Ngưỡng an toàn ${pct(data?.thresholds?.overload ?? 1.1)} · Tuần ${fmtWeek(top.weekStart)}`
                  : "Di chuột để đổi việc nhanh hoặc gỡ gán"}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={dismiss}
            className={cn(
              "h-6 w-6 rounded-md inline-flex items-center justify-center transition-colors shrink-0",
              expanded
                ? "text-muted-foreground hover:text-foreground hover:bg-muted"
                : "text-white/80 hover:text-white hover:bg-white/15",
            )}
            aria-label="Tắt cảnh báo"
            title="Tắt cảnh báo"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Nội dung bung ra mượt bằng CSS Grid 0fr → 1fr */}
        <div
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0 pointer-events-none",
          )}
        >
          <div className="min-h-0 overflow-hidden bg-card">
            <div className="p-3.5 space-y-3 max-h-[380px] overflow-y-auto overscroll-contain">
              {/* Tóm tắt nhân sự đang quá tải */}
              <div className="space-y-2">
                {overloaded.slice(0, 2).map((u) => {
                  const barW = Math.min(100, Math.round((u.utilization / 1.5) * 100));
                  return (
                    <div
                      key={u.userId}
                      className="rounded-lg border border-destructive/20 bg-destructive/[0.04] p-2.5 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <UserAvatar
                            name={u.shortName ?? u.fullName}
                            avatar={u.avatarUrl ?? undefined}
                            size="sm"
                            showTooltip={false}
                          />
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-foreground truncate">{u.fullName}</p>
                            <p className="text-[11px] text-muted-foreground tabular-nums">
                              {hrs(u.effLoadHours)} / {hrs(u.effCapacityHours)} hiệu dụng · Tuần {fmtWeek(u.weekStart)}
                            </p>
                          </div>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <div className="text-xs font-bold text-destructive">{pct(u.utilization)}</div>
                          {u.riskScore > 0 && (
                            <div className="text-[10px] text-muted-foreground">
                              Burnout <span className="font-medium text-foreground">{u.riskScore}/100</span>
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-destructive transition-all duration-200"
                          style={{ width: `${barW}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
                {overloaded.length > 2 && (
                  <p className="text-[11px] text-muted-foreground text-center">
                    +{overloaded.length - 2} nhân sự khác cũng đang vượt ngưỡng tải
                  </p>
                )}
              </div>

              {/* Danh sách việc nặng nhất của người quá tải + nút đổi người nhanh / gỡ gán (rollback) */}
              <div className="space-y-1.5 pt-2 border-t border-border/60">
                <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
                  <span>Việc đang dồn tải của {topShort}:</span>
                  {canQuickAct && <span className="text-[10px]">Đổi nhanh / Gỡ gán</span>}
                </div>

                {topDetails.isPending ? (
                  <div className="space-y-1.5">
                    <Skeleton className="h-10 w-full rounded-lg" />
                    <Skeleton className="h-10 w-full rounded-lg" />
                  </div>
                ) : heavyTasks.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground py-1">
                    Không có chi tiết công việc trong tuần này.
                  </p>
                ) : (
                  <div className="rounded-xl border border-border/70 divide-y divide-border/50 bg-muted/20 overflow-hidden">
                    {heavyTasks.map((t) => {
                      const isBusy = busyTaskId === t.taskId;
                      return (
                        <div key={t.taskId} className="px-2.5 py-2 space-y-1.5">
                          <div className="flex items-start justify-between gap-2 min-w-0">
                            <div className="min-w-0 flex-1 text-xs leading-snug">
                              <span className="font-mono text-[11px] font-semibold text-primary mr-1.5">
                                {t.key}
                              </span>
                              <span className="font-medium text-foreground line-clamp-1">{t.title}</span>
                            </div>
                            <span className="text-[11px] font-mono text-muted-foreground shrink-0 tabular-nums">
                              {hrs(t.hoursEff)}
                            </span>
                          </div>

                          {canQuickAct && (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {bestCandidate && (
                                <DropdownMenu onOpenChange={setMenuOpen}>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      disabled={isBusy}
                                      className="h-6 px-2 text-[11px] gap-1 bg-background hover:bg-muted font-medium"
                                    >
                                      {isBusy ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <UserCheck className="h-3 w-3 text-primary" />
                                      )}
                                      <span>Đổi người</span>
                                      <ChevronDown className="h-3 w-3 text-muted-foreground" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="start" className="w-52 p-1 text-xs z-50">
                                    {available.map((m) => {
                                      const shortName = m.shortName?.replace(/\s*\(.*\)$/, "") ?? m.fullName;
                                      return (
                                        <DropdownMenuItem
                                          key={m.userId}
                                          onSelect={() =>
                                            void mutateTaskAssignee(t.taskId, t.key, top.userId, {
                                              userId: m.userId,
                                              name: shortName,
                                            })
                                          }
                                          className="text-xs gap-2 cursor-pointer"
                                        >
                                          <UserAvatar
                                            name={m.shortName ?? m.fullName}
                                            avatar={m.avatarUrl ?? undefined}
                                            size="sm"
                                            showTooltip={false}
                                            className="!h-4 !w-4 text-[8px] shrink-0"
                                          />
                                          <span className="flex-1 truncate">{shortName}</span>
                                          <span className="font-mono text-[10px] font-semibold text-success tabular-nums">
                                            {pct(m.utilization)}
                                          </span>
                                        </DropdownMenuItem>
                                      );
                                    })}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              )}

                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => void mutateTaskAssignee(t.taskId, t.key, top.userId, null)}
                                className="h-6 px-2 text-[11px] gap-1 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                                title={`Gỡ phân công ${t.key} khỏi ${topShort} (đưa về chưa giao)`}
                              >
                                <Undo2 className="h-3 w-3" />
                                <span>Gỡ gán</span>
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Thành viên còn trống tải */}
              {available.length > 0 && (
                <div className="space-y-1.5 pt-2 border-t border-border/60">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <Sparkles className="h-3 w-3 text-primary shrink-0" />
                    <span>Nhân sự còn trống tải:</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {available.map((m) => (
                      <span
                        key={m.userId}
                        className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 pl-1 pr-2 py-0.5 text-[11px] leading-none"
                      >
                        <UserAvatar
                          name={m.shortName ?? m.fullName}
                          avatar={m.avatarUrl ?? undefined}
                          size="sm"
                          showTooltip={false}
                          className="!h-5 !w-5 text-[8px] shrink-0"
                        />
                        <span className="font-medium text-foreground truncate max-w-[100px]">
                          {m.shortName?.replace(/\s*\(.*\)$/, "") ?? m.fullName}
                        </span>
                        <span className="font-mono text-[10px] font-semibold text-success tabular-nums">
                          {pct(m.utilization)}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="px-3.5 py-2.5 border-t border-border/60 bg-muted/20 flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setExpanded(false);
                  router.push(`/projects/${projectId}/people?tab=load`);
                }}
              >
                Xem bảng tải
              </Button>
              {canManage && (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs gap-1.5 font-medium"
                  onClick={() => {
                    setExpanded(false);
                    router.push(`/projects/${projectId}/people?tab=load&rebalance=1`);
                  }}
                >
                  <Scale className="h-3.5 w-3.5" />
                  <span>Cân bằng tải AI</span>
                  <ArrowRight className="h-3 w-3" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
