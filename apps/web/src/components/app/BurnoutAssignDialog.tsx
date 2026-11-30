"use client";

import * as React from "react";
import { AlertTriangle, ArrowRight, Flame, ShieldAlert, Sparkles, UserCheck } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/app/UserAvatar";
import { WorkloadBadge } from "@/components/app/WorkloadBadge";
import type { AssignmentImpactResult, ReallocationCandidate } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface BurnoutAssignDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  impact: AssignmentImpactResult | null;
  taskLabel?: string;
  busy?: boolean;
  /** Người dùng bấm "Chuyển sang [Ứng viên]" (1-click tái phân bổ) */
  onReallocate: (candidate: ReallocationCandidate) => void;
  /** Người dùng vẫn xác nhận giao bất chấp cảnh báo quá tải / Burnout */
  onProceedAnyway: () => void;
}

const pct = (u: number) => `${Math.round(u * 100)}%`;

/**
 * Hộp thoại cảnh báo Burnout & gợi ý tái phân bổ tức thì (Bước 3):
 * Kích hoạt khi PM/thành viên giao việc cho nhân sự đang đầy tải hoặc vượt ngưỡng quá tải.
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
  if (!impact) return null;
  const warnedTargets = impact.targets.filter((t) => t.isWarning || t.isBurnout);
  const targets = warnedTargets.length ? warnedTargets : impact.targets;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="max-w-lg">
        <AlertDialogHeader>
          <div className="flex items-center gap-2">
            <div
              className={cn(
                "h-9 w-9 rounded-full flex items-center justify-center shrink-0",
                impact.hasBurnoutRisk
                  ? "bg-destructive/15 text-destructive"
                  : "bg-warning/15 text-warning",
              )}
            >
              {impact.hasBurnoutRisk ? (
                <Flame className="h-5 w-5" />
              ) : (
                <AlertTriangle className="h-5 w-5" />
              )}
            </div>
            <div>
              <AlertDialogTitle className="text-base">
                {impact.hasBurnoutRisk
                  ? "Cảnh báo nguy cơ Burnout & Quá tải"
                  : "Cảnh báo nhân sự đang đầy / quá tải"}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs mt-0.5">
                {taskLabel ? `Khi giao "${taskLabel}": ` : ""}
                Tải sau khi nhận vượt ngưỡng an toàn ({pct(impact.thresholds.overload)}).
              </AlertDialogDescription>
            </div>
          </div>
        </AlertDialogHeader>

        <div className="space-y-4 my-1">
          {/* Danh sách nhân sự bị cảnh báo */}
          <div className="space-y-2">
            {targets.map((t) => (
              <div
                key={t.userId}
                className={cn(
                  "rounded-lg border p-3 text-xs space-y-2",
                  t.isBurnout
                    ? "border-destructive/40 bg-destructive/5"
                    : "border-warning/40 bg-warning/5",
                )}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <UserAvatar
                      name={t.shortName ?? t.fullName}
                      avatar={t.avatarUrl ?? undefined}
                      size="sm"
                      showTooltip={false}
                    />
                    <div className="min-w-0">
                      <p className="font-semibold text-foreground truncate">{t.fullName}</p>
                      <p className="text-[11px] text-muted-foreground tabular-nums">
                        {t.effLoadBefore}h → <span className="font-semibold text-foreground">{t.effLoadAfter}h</span> / {t.effCapacityHours}h hiệu dụng
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                    <WorkloadBadge level={t.levelAfter} className="text-[10px]" />
                    {t.isBurnout && (
                      <Badge variant="destructive" className="text-[10px] gap-1 px-1.5">
                        <ShieldAlert className="h-3 w-3" />
                        Burnout {t.burnoutScoreAfter}/100
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[11px] tabular-nums">
                  <span className="text-muted-foreground">Mức sử dụng tuần này:</span>
                  <span className="font-medium">{pct(t.utilizationBefore)}</span>
                  <ArrowRight className="h-3 w-3 text-muted-foreground" />
                  <span className="font-bold text-destructive">{pct(t.utilizationAfter)}</span>
                  <span className="text-muted-foreground sm:ml-auto">
                    Điểm Burnout: {t.burnoutScoreBefore} → <strong className="text-foreground">{t.burnoutScoreAfter}/100</strong>
                  </span>
                </div>
              </div>
            ))}
          </div>

          {/* Gợi ý tái phân bổ 1 chạm */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Sparkles className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>Gợi ý tái phân bổ sang nhân sự phù hợp hơn</span>
            </div>

            {impact.suggestions.length === 0 ? (
              <p className="text-xs text-muted-foreground rounded-md border border-dashed p-3">
                Hiện không có thành viên nào khác còn dưới ngưỡng quá tải trong tuần này. Bạn có thể dời hạn chót hoặc giảm khối lượng công việc.
              </p>
            ) : (
              <div className="space-y-2">
                {impact.suggestions.map((cand) => (
                  <div
                    key={cand.userId}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-lg border border-border/80 bg-card p-2.5 text-xs hover:border-primary/40 transition-colors"
                  >
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                      <UserAvatar
                        name={cand.shortName ?? cand.fullName}
                        avatar={cand.avatarUrl ?? undefined}
                        size="sm"
                        showTooltip={false}
                      />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-foreground truncate">
                            {cand.fullName}
                          </span>
                          <Badge variant="success" className="text-[10px] px-1.5 py-0 tabular-nums">
                            {pct(cand.utilizationBefore)} → {pct(cand.utilizationAfter)}
                          </Badge>
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 tabular-nums">
                            Kỹ năng {Math.round(cand.skillMatchPct)}%
                          </Badge>
                        </div>
                        <p className="text-[11px] text-muted-foreground leading-snug">
                          {cand.reason}
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => onReallocate(cand)}
                      className="h-8 sm:h-7 w-full sm:w-auto justify-center px-2.5 text-[11px] gap-1 shrink-0 bg-indigo-600 hover:bg-indigo-700 text-white"
                    >
                      <UserCheck className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">Chuyển sang {cand.shortName ?? cand.fullName.split(" ").pop()}</span>
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <AlertDialogFooter className="gap-2 sm:gap-2">
          <AlertDialogCancel disabled={busy}>Huỷ</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              onProceedAnyway();
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            Vẫn giao (Chấp nhận rủi ro)
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
