"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowRight, Flame, Sparkles, UserCheck, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/app/UserAvatar";
import type { AssignmentImpactResult, ReallocationCandidate } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface BurnoutAssignDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  impact: AssignmentImpactResult | null;
  taskLabel?: string;
  busy?: boolean;
  /** Người dùng bấm "Chuyển giao" sang ứng viên phù hợp hơn (1-click tái phân bổ) */
  onReallocate: (candidate: ReallocationCandidate) => void;
  /** Người dùng vẫn xác nhận giao bất chấp cảnh báo quá tải / Burnout */
  onProceedAnyway: () => void;
}

const pct = (u: number) => `${Math.round(u * 100)}%`;
const hrs = (n: number) => `${Math.round(n * 10) / 10}h`;

/**
 * Thanh cảnh báo Burnout & gợi ý tái phân bổ tức thì (neo góc dưới phải, không che mờ cả trang):
 * - Mặc định hiện dạng thanh cảnh báo màu đỏ bền bỉ (chỉ tắt khi bấm X / Huỷ / Chuyển giao / Vẫn giao).
 * - Khi di chuột vào (hoặc chạm/focus) sẽ mở rộng mượt bằng CSS Grid 0fr → 1fr (200ms),
 *   không méo bo góc và không nháy khung đỏ rỗng.
 */
export function BurnoutAssignDialog({
  open,
  onOpenChange,
  impact,
  taskLabel,
  busy,
  onReallocate,
  onProceedAnyway,
}: BurnoutAssignDialogProps) {
  const [mounted, setMounted] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  const leaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    setMounted(true);
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    };
  }, []);

  React.useEffect(() => {
    if (!open) setExpanded(false);
  }, [open]);

  if (!mounted || !open || !impact) return null;

  const warnedTargets = impact.targets.filter((t) => t.isWarning || t.isBurnout);
  const targets = warnedTargets.length ? warnedTargets : impact.targets;
  const primaryTarget = targets[0];
  const primaryShort = primaryTarget
    ? primaryTarget.shortName?.replace(/\s*\(.*\)$/, "") ?? primaryTarget.fullName
    : "";

  const openCard = () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setExpanded(true);
  };

  const scheduleCollapse = () => {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = setTimeout(() => {
      setExpanded(false);
      leaveTimerRef.current = null;
    }, 100);
  };

  const closeBar = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (busy) return;
    onOpenChange(false);
  };

  return createPortal(
    <div
      data-burnout-floating="true"
      className="fixed bottom-4 right-4 sm:bottom-5 sm:right-5 z-[70] pointer-events-auto animate-in fade-in slide-in-from-bottom-3 duration-200"
      onMouseEnter={openCard}
      onMouseLeave={scheduleCollapse}
      onFocus={openCard}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setExpanded(false);
        }
      }}
    >
      <div
        className={cn(
          "rounded-2xl overflow-hidden border transition-[width,background-color,border-color,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
          expanded
            ? "w-[min(450px,calc(100dvw-2rem))] bg-card border-destructive/35 shadow-2xl"
            : "w-[min(350px,calc(100dvw-2rem))] bg-destructive border-destructive/90 shadow-xl shadow-destructive/30 cursor-pointer",
        )}
      >
        {/* Header luôn giữ nguyên DOM — chuyển màu mượt, không bao giờ nháy khung rỗng */}
        <div
          onClick={() => !expanded && openCard()}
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
                  ? impact.hasBurnoutRisk
                    ? "bg-destructive/15 border border-destructive/25 text-destructive"
                    : "bg-warning/15 border border-warning/30 text-warning"
                  : "bg-white/15 text-white",
              )}
            >
              {impact.hasBurnoutRisk ? (
                <Flame className="h-4 w-4" />
              ) : (
                <AlertTriangle className="h-4 w-4" />
              )}
              {!expanded && (
                <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-white" />
                </span>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold leading-tight truncate">
                {expanded
                  ? impact.hasBurnoutRisk
                    ? "Cảnh báo quá tải & nguy cơ Burnout"
                    : "Cảnh báo nhân sự đang đầy tải"
                  : primaryTarget
                  ? `${impact.hasBurnoutRisk ? "Quá tải" : "Đầy tải"} · ${primaryShort} (${pct(primaryTarget.utilizationBefore)} → ${pct(primaryTarget.utilizationAfter)})`
                  : "Cảnh báo quá tải khi giao việc"}
              </div>
              <p
                className={cn(
                  "text-[11px] leading-tight truncate mt-0.5 transition-colors duration-200",
                  expanded ? "text-muted-foreground" : "text-white/85",
                )}
              >
                {expanded
                  ? taskLabel
                    ? `Giao "${taskLabel}" vượt ngưỡng an toàn (${pct(impact.thresholds.overload)})`
                    : `Tải sau khi nhận vượt ngưỡng an toàn (${pct(impact.thresholds.overload)})`
                  : "Di chuột vào để chuyển giao hoặc xác nhận"}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={closeBar}
            disabled={busy}
            className={cn(
              "h-6 w-6 rounded-md inline-flex items-center justify-center transition-colors shrink-0",
              expanded
                ? "text-muted-foreground hover:text-foreground hover:bg-muted"
                : "text-white/80 hover:text-white hover:bg-white/15",
            )}
            aria-label="Đóng cảnh báo"
            title="Huỷ thao tác giao việc"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Nội dung mở rộng mượt bằng CSS Grid 0fr → 1fr */}
        <div
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0 pointer-events-none",
          )}
        >
          <div className="min-h-0 overflow-hidden bg-card">
            <div className="p-4 space-y-3.5 max-h-[55dvh] overflow-y-auto overscroll-contain">
              {/* Nhân sự bị cảnh báo */}
              <div className="space-y-2">
                {targets.map((t) => {
                  const afterPct = Math.round(t.utilizationAfter * 100);
                  const loadBarPct = Math.min(100, Math.round((t.utilizationAfter / 1.5) * 100));
                  const burnoutBarPct = Math.min(100, Math.max(0, t.burnoutScoreAfter));
                  return (
                    <div
                      key={t.userId}
                      className={cn(
                        "rounded-xl border p-3 space-y-2.5",
                        t.isBurnout
                          ? "border-destructive/25 bg-destructive/[0.04]"
                          : "border-warning/35 bg-warning/[0.05]",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <UserAvatar
                            name={t.shortName ?? t.fullName}
                            avatar={t.avatarUrl ?? undefined}
                            size="sm"
                            showTooltip={false}
                          />
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-foreground truncate">{t.fullName}</p>
                            <p className="text-[11px] text-muted-foreground tabular-nums">
                              {hrs(t.effLoadBefore)} → <span className="font-medium text-foreground">{hrs(t.effLoadAfter)}</span> / {hrs(t.effCapacityHours)}
                            </p>
                          </div>
                        </div>
                        <Badge
                          variant="outline"
                          className={cn(
                            "text-[10px] font-medium px-2 py-0.5 shrink-0",
                            t.isBurnout
                              ? "border-destructive/30 bg-destructive/10 text-destructive"
                              : "border-warning/40 bg-warning/15 text-warning-foreground",
                          )}
                        >
                          {t.isBurnout ? "Nguy cơ Burnout" : "Vượt ngưỡng"}
                        </Badge>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div className="rounded-lg border border-border/60 bg-background/85 px-2.5 py-1.5 space-y-1">
                          <div className="flex items-center justify-between gap-1 text-[11px]">
                            <span className="text-muted-foreground">Tải tuần</span>
                            <span className="inline-flex items-center gap-0.5 tabular-nums">
                              <span className="text-muted-foreground">{pct(t.utilizationBefore)}</span>
                              <ArrowRight className="h-2.5 w-2.5 text-muted-foreground" />
                              <span className={cn("font-semibold", t.isBurnout ? "text-destructive" : "text-warning-foreground")}>
                                {afterPct}%
                              </span>
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                            <div
                              className={cn("h-full rounded-full", t.isBurnout ? "bg-destructive" : "bg-warning")}
                              style={{ width: `${loadBarPct}%` }}
                            />
                          </div>
                        </div>

                        <div className="rounded-lg border border-border/60 bg-background/85 px-2.5 py-1.5 space-y-1">
                          <div className="flex items-center justify-between gap-1 text-[11px]">
                            <span className="text-muted-foreground">Burnout</span>
                            <span className="inline-flex items-center gap-0.5 tabular-nums">
                              <span className="text-muted-foreground">{t.burnoutScoreBefore}</span>
                              <ArrowRight className="h-2.5 w-2.5 text-muted-foreground" />
                              <span className={cn("font-semibold", t.burnoutScoreAfter >= 70 ? "text-destructive" : "text-foreground")}>
                                {t.burnoutScoreAfter}/100
                              </span>
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                            <div
                              className={cn(
                                "h-full rounded-full",
                                t.burnoutScoreAfter >= 70 ? "bg-destructive" : t.burnoutScoreAfter >= 45 ? "bg-warning" : "bg-success",
                              )}
                              style={{ width: `${burnoutBarPct}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Gợi ý chuyển giao 1 chạm */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
                  <span>Gợi ý chuyển sang người phù hợp hơn</span>
                </div>

                {impact.suggestions.length === 0 ? (
                  <p className="text-xs text-muted-foreground rounded-xl border border-dashed border-border/80 bg-muted/20 p-3 leading-relaxed">
                    Hiện không có thành viên nào khác còn dưới ngưỡng quá tải trong tuần này.
                  </p>
                ) : (
                  <div className="rounded-xl border border-border/80 bg-card divide-y divide-border/60 overflow-hidden">
                    {impact.suggestions.map((cand, idx) => (
                      <div
                        key={cand.userId}
                        className="flex items-center justify-between gap-2.5 px-3 py-2 hover:bg-muted/35 transition-colors"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <UserAvatar
                            name={cand.shortName ?? cand.fullName}
                            avatar={cand.avatarUrl ?? undefined}
                            size="sm"
                            showTooltip={false}
                          />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-semibold text-foreground truncate">
                                {cand.fullName}
                              </span>
                              {idx === 0 && (
                                <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-4 font-medium">
                                  Tốt nhất
                                </Badge>
                              )}
                            </div>
                            <div className="flex items-center gap-x-1.5 flex-wrap text-[11px] text-muted-foreground tabular-nums">
                              <span>
                                Tải{" "}
                                <span className="font-medium text-success">
                                  {pct(cand.utilizationBefore)} → {pct(cand.utilizationAfter)}
                                </span>
                              </span>
                              <span aria-hidden>·</span>
                              <span>KN {Math.round(cand.skillMatchPct)}%</span>
                              <span aria-hidden>·</span>
                              <span>Burnout {cand.burnoutScoreAfter}</span>
                            </div>
                          </div>
                        </div>

                        <Button
                          type="button"
                          variant={idx === 0 ? "default" : "outline"}
                          size="sm"
                          disabled={busy}
                          onClick={() => onReallocate(cand)}
                          className="h-7 px-2.5 text-[11px] gap-1 shrink-0 font-medium"
                        >
                          <UserCheck className="h-3 w-3 shrink-0" />
                          <span>Chuyển giao</span>
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Footer */}
            <div className="px-4 py-2.5 border-t border-border/60 bg-muted/20 flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={closeBar}
                className="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Huỷ
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={onProceedAnyway}
                className="h-7 px-2.5 text-xs border-destructive/40 bg-background text-destructive hover:bg-destructive/10 hover:text-destructive shadow-none"
              >
                Vẫn giao (Chấp nhận rủi ro)
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export interface BurnoutPromptRequest {
  impact: AssignmentImpactResult;
  taskLabel?: string;
  onReallocate: (candidate: ReallocationCandidate) => void | Promise<void>;
  onProceedAnyway: () => void | Promise<void>;
}

let activeBurnoutPrompt: BurnoutPromptRequest | null = null;
const burnoutListeners = new Set<() => void>();

function emitBurnoutPrompt() {
  for (const l of burnoutListeners) l();
}

/** Mở thanh cảnh báo Burnout ở tầng AppShell (không bị mất khi đóng TaskDetailPanel / SideDetailPanel). */
export function openBurnoutPrompt(req: BurnoutPromptRequest) {
  activeBurnoutPrompt = req;
  emitBurnoutPrompt();
}

export function closeBurnoutPrompt() {
  if (!activeBurnoutPrompt) return;
  activeBurnoutPrompt = null;
  emitBurnoutPrompt();
}

export function useHasBurnoutPrompt(): boolean {
  const [has, setHas] = React.useState<boolean>(() => activeBurnoutPrompt !== null);
  React.useEffect(() => {
    const sync = () => setHas(activeBurnoutPrompt !== null);
    burnoutListeners.add(sync);
    sync();
    return () => {
      burnoutListeners.delete(sync);
    };
  }, []);
  return has;
}

/** Host gắn cố định trong AppShell để hiển thị thanh cảnh báo Burnout xuyên suốt dù side panel đã đóng. */
export function BurnoutPromptHost() {
  const [prompt, setPrompt] = React.useState<BurnoutPromptRequest | null>(activeBurnoutPrompt);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    const sync = () => setPrompt(activeBurnoutPrompt);
    burnoutListeners.add(sync);
    sync();
    return () => {
      burnoutListeners.delete(sync);
    };
  }, []);

  const runAction = async (fn: () => void | Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      closeBurnoutPrompt();
    } catch {
      // Giữ thanh cảnh báo mở nếu API lưu thất bại để PM thử lại hoặc huỷ
    } finally {
      setBusy(false);
    }
  };

  return (
    <BurnoutAssignDialog
      open={!!prompt}
      onOpenChange={(o) => {
        if (!o) closeBurnoutPrompt();
      }}
      impact={prompt?.impact ?? null}
      taskLabel={prompt?.taskLabel}
      busy={busy}
      onReallocate={(cand) => {
        if (!prompt) return;
        void runAction(() => prompt.onReallocate(cand));
      }}
      onProceedAnyway={() => {
        if (!prompt) return;
        void runAction(() => prompt.onProceedAnyway());
      }}
    />
  );
}

