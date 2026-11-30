"use client";

import * as React from "react";
import { AlertTriangle, ArrowRight, Brain, HelpCircle, Info, Layers, User, XCircle } from "lucide-react";
import { structuredActionSchema, type StructuredAction } from "@smarttask/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { riskToVariant } from "@/lib/status";
import type { ValidationResult } from "@smarttask/shared";
import type { CodeResolver } from "./codes";
import { ACTION_LABEL } from "./codes";

/** Parse `structured_data` bằng zod của shared — sai schema thì không vẽ thẻ (chỉ hiện văn bản). */
export function parseAction(raw: unknown): StructuredAction | null {
  const r = structuredActionSchema.safeParse(raw);
  return r.success ? r.data : null;
}

export interface ActionBatchMeta {
  appliedKeys: string[];
  skipped: string[];
  summaries: string[];
}

interface ActionCardProps {
  action: StructuredAction;
  resolver: CodeResolver;
  validation?: ValidationResult | null;
  batchMeta?: ActionBatchMeta | null;
  onSelectOption?: (code: string, label: string) => void;
  /** Cuộn panel bản nháp tới các mục này và nháy sáng */
  onShowDrafts?: (keys: string[]) => void;
  disabled?: boolean;
}

/** Thẻ dữ liệu trong bong bóng chat theo `action.type` (docs 05 §5) — chỉ đọc; tạo thật luôn ở rail. */
export function ActionCard({ action, resolver, validation, batchMeta, onSelectOption, onShowDrafts, disabled }: ActionCardProps) {
  switch (action.type) {
    case "ASK_CLARIFICATION":
      return (
        <div className="mt-3 pt-2.5 border-t border-border/40 space-y-2">
          <p className="font-semibold text-[11px] text-foreground flex items-center gap-1.5">
            <HelpCircle className="h-3.5 w-3.5 text-info" /> {action.question}
          </p>
          {action.options.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              {action.options.map((opt) => (
                <Button
                  key={opt.code}
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onSelectOption?.(opt.code, opt.label)}
                  className="h-8 text-xs bg-background hover:bg-info/10 hover:border-info/50 border-border/80 gap-1.5"
                >
                  <User className="h-3.5 w-3.5 text-info" />
                  <span>{opt.label}</span>
                  <Badge variant="outline" className="font-mono text-[9px] px-1 py-0">
                    {opt.code}
                  </Badge>
                </Button>
              ))}
            </div>
          )}
        </div>
      );
    case "RISK_EXPLANATION":
      return (
        <Card className="mt-3 border-border/60 shadow-xs overflow-hidden">
          <CardHeader className="p-3 pb-2 bg-muted/30 border-b border-border/40">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-xs font-semibold flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 text-warning" /> Phân tích rủi ro tiến độ
              </CardTitle>
              {validation && !validation.ok ? (
                // Mức do AI tự nêu mà lệch số hệ thống thì KHÔNG in như sự thật (docs 05 §4)
                <Badge variant="outline" className="text-[10px]">
                  Mức rủi ro chưa khớp số hệ thống
                </Badge>
              ) : (
                <Badge variant={riskToVariant(action.riskLevel)} className="text-[10px]">
                  Rủi ro: {riskLabel(action.riskLevel)}
                </Badge>
              )}
            </div>
          </CardHeader>
          <CardContent className="p-3 text-xs space-y-2">
            {action.causes.length > 0 && (
              <div>
                <span className="text-[10px] font-semibold text-muted-foreground uppercase">Nguyên nhân đo được</span>
                <ul className="list-disc pl-4 space-y-0.5 text-muted-foreground">
                  {action.causes.map((c, i) => (
                    <li key={i} className="text-[11px]">
                      {c.code && <span className="font-mono mr-1">[{c.code}]</span>}
                      {c.text}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {action.recommendations.length > 0 && (
              <div>
                <span className="text-[10px] font-semibold text-muted-foreground uppercase">Khuyến nghị</span>
                <ul className="list-disc pl-4 space-y-0.5">
                  {action.recommendations.map((r, i) => (
                    <li key={i} className="text-[11px]">
                      {r}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {validation && !validation.ok && <ValidationNote validation={validation} />}
          </CardContent>
        </Card>
      );
    case "MEMORY_PROPOSAL":
      return (
        <div className="mt-2 p-2 rounded-md bg-info/10 border border-info/30 text-[11px] space-y-1">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <Brain className="h-3.5 w-3.5 text-info" /> AI đề xuất ghi nhớ
            <Badge variant="outline" className="text-[9px] px-1 py-0 font-mono">
              {action.memory.kind}
            </Badge>
          </div>
          <p>{action.memory.content}</p>
          <p className="text-muted-foreground">Chức năng ghi nhớ (docs 06) mở ở phase sau — hiện chỉ hiển thị.</p>
        </div>
      );
    case "CHAT_RESPONSE":
      return action.suggestApply ? (
        <div className="mt-2 p-2 rounded-md bg-info/10 border border-info/30 flex items-center gap-2 text-info">
          <Info className="h-4 w-4 shrink-0" />
          <span className="text-[11px]">Bấm nút Duyệt trên panel bản nháp để tạo công việc thật.</span>
        </div>
      ) : null;
    case "DECOMPOSE_PROPOSAL":
    case "CREATE_TASK_DRAFT": {
      // Trước đây chỉ là dãy mã "d1 d2 d3 (xem panel bản nháp)" + khối lỗi thô: người đọc không biết AI đề xuất gì
      const rows = action.type === "DECOMPOSE_PROPOSAL" ? action.tasks.map((t) => ({ ...t, who: t.suggestedAssignee })) : action.drafts.map((t) => ({ ...t, who: t.assignee ?? t.suggestedAssignee }));
      const total = rows.reduce((s, t) => s + (t.estimateHours ?? 0), 0);
      const sprint = resolver.sprint(action.sprint);
      return (
        <div className="mt-2 pt-2 border-t border-border/40 space-y-2">
          <div className="flex items-center gap-1.5 text-xs text-foreground flex-wrap">
            <Layers className="h-3.5 w-3.5 text-info" />
            <span className="font-medium">{ACTION_LABEL[action.type]}</span>
            <span className="tabular-nums">
              · {rows.length} việc · {hrs(total)}
            </span>
            {sprint && <span>· vào {sprint}</span>}
          </div>
          <ul className="space-y-1 text-xs">
            {rows.slice(0, 6).map((t) => (
              <li key={t.draftKey} className="flex items-baseline gap-2 min-w-0">
                <span className="font-mono text-[10px] text-muted-foreground shrink-0">{t.draftKey}</span>
                <span className="flex-1 min-w-0 truncate" title={t.title}>
                  {t.title}
                </span>
                <span className="shrink-0 tabular-nums">{t.estimateHours != null ? hrs(t.estimateHours) : "—"}</span>
                <span className="shrink-0 w-20 truncate text-right">{resolver.user(t.who)?.name ?? "chưa giao"}</span>
              </li>
            ))}
            {rows.length > 6 && <li className="text-muted-foreground">… và {rows.length - 6} việc nữa</li>}
          </ul>
          <ProposalFooter validation={validation} keys={rows.map((t) => t.draftKey)} onShowDrafts={onShowDrafts} />
        </div>
      );
    }
    case "UPDATE_TASK_DRAFT":
    case "DISCARD_DRAFT":
    case "BATCH_ACTIONS":
    case "ASSIGN_PROPOSAL":
    case "REBALANCE_PROPOSAL": {
      const items = summaryOf(action, resolver, batchMeta);
      const showKeys =
        batchMeta?.appliedKeys?.length
          ? batchMeta.appliedKeys
          : action.type === "UPDATE_TASK_DRAFT" && !action.targetTask
            ? [
                ...(action.targetDraftKey ? [action.targetDraftKey] : []),
                ...(action.targetDraftKeys ?? []),
                ...(action.updates?.flatMap((u) => u.targetDraftKeys ?? (u.draftKey ? [u.draftKey] : [])) ?? []),
              ]
            : [];
      return (
        <div className="mt-2 pt-2 border-t border-border/40 space-y-2">
          <div className="flex items-center gap-1.5 text-xs text-foreground flex-wrap">
            <Layers className="h-3.5 w-3.5 text-info" />
            <span className="font-medium">{ACTION_LABEL[action.type]}</span>
            {items.slice(0, 8).map((s, idx) => (
              <Badge key={`${s}-${idx}`} variant="secondary" className="text-[11px] font-normal px-1.5 py-0">
                {s}
              </Badge>
            ))}
            {items.length > 8 && (
              <span className="text-[11px] text-muted-foreground">+{items.length - 8} mục</span>
            )}
          </div>
          {batchMeta?.skipped && batchMeta.skipped.length > 0 && (
            <div className="rounded-md bg-warning/10 border border-warning/30 px-2 py-1.5 text-[11px] text-foreground space-y-0.5">
              {batchMeta.skipped.map((s, i) => (
                <p key={i} className="flex items-start gap-1">
                  <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0 text-warning" />
                  <span>{s}</span>
                </p>
              ))}
            </div>
          )}
          <ProposalFooter
            validation={validation}
            keys={[...new Set(showKeys)]}
            onShowDrafts={onShowDrafts}
          />
        </div>
      );
    }
    default:
      return null;
  }
}

function formatShortPatch(patch: Record<string, unknown> | undefined, r: CodeResolver): string {
  if (!patch) return "";
  const parts: string[] = [];
  if (patch.suggestedAssignee !== undefined) {
    parts.push(
      patch.suggestedAssignee === null
        ? "bỏ giao"
        : `→ ${r.user(String(patch.suggestedAssignee))?.name ?? String(patch.suggestedAssignee)}`,
    );
  }
  if (patch.estimateHours !== undefined) parts.push(`${String(patch.estimateHours)}h`);
  if (patch.priority !== undefined) parts.push(String(patch.priority));
  if (patch.status !== undefined) parts.push(`cột ${String(patch.status)}`);
  if (patch.due !== undefined) parts.push(patch.due ? `hạn ${String(patch.due)}` : "bỏ hạn");
  if (patch.sprint !== undefined) parts.push(patch.sprint ? (r.sprint(String(patch.sprint)) ?? String(patch.sprint)) : "Backlog");
  return parts.join(", ");
}

function summaryOf(a: StructuredAction, r: CodeResolver, batchMeta?: ActionBatchMeta | null): string[] {
  switch (a.type) {
    case "DECOMPOSE_PROPOSAL":
      return a.tasks.map((t) => t.draftKey);
    case "CREATE_TASK_DRAFT":
      return a.drafts.map((t) => t.draftKey);
    case "UPDATE_TASK_DRAFT": {
      if (a.swapAssignees) {
        const nameA = r.user(a.swapAssignees.userA)?.name ?? a.swapAssignees.userA;
        const nameB = r.user(a.swapAssignees.userB)?.name ?? a.swapAssignees.userB;
        return [`Hoán đổi ${nameA} ⇄ ${nameB}`];
      }
      if (a.updates?.length) {
        return a.updates.map((u) => {
          const targets = [
            ...(u.targetDraftKey ? [u.targetDraftKey] : []),
            ...(u.targetDraftKeys ?? []),
            ...(u.targetTask ? [r.task(u.targetTask)?.key ?? u.targetTask] : []),
            ...(u.targetTasks?.map((t) => r.task(t)?.key ?? t) ?? []),
          ];
          const pText = formatShortPatch(u.patch as Record<string, unknown>, r);
          const label = targets.length ? targets.join(", ") : "lọc điều kiện";
          return pText ? `${label}: ${pText}` : label;
        });
      }
      const targets = [
        ...(a.targetTask ? [r.task(a.targetTask)?.key ?? "việc thật"] : []),
        ...(a.targetTasks?.map((t) => r.task(t)?.key ?? t) ?? []),
        ...(a.targetDraftKey ? [a.targetDraftKey] : []),
        ...(a.targetDraftKeys ?? []),
      ];
      const pText = formatShortPatch(a.patch as Record<string, unknown>, r);
      if (!targets.length && batchMeta?.appliedKeys?.length) {
        return pText
          ? [`${batchMeta.appliedKeys.join(", ")}: ${pText}`]
          : batchMeta.appliedKeys;
      }
      return targets.map((t) => (pText ? `${t}: ${pText}` : t));
    }
    case "DISCARD_DRAFT":
      return a.all ? ["tất cả"] : a.targetDraftKeys;
    case "BATCH_ACTIONS":
      return batchMeta?.summaries?.length
        ? batchMeta.summaries
        : a.operations.map((o) => o.op);
    case "ASSIGN_PROPOSAL":
      return a.assignments.map((x) => `${r.task(x.task)?.key ?? x.task} → ${r.user(x.assignee)?.name ?? x.assignee}`);
    case "REBALANCE_PROPOSAL":
      return a.moves.map((x) => `${r.task(x.task)?.key ?? x.task}: ${r.user(x.from)?.name ?? x.from} → ${r.user(x.to)?.name ?? x.to}`);
    default:
      return [];
  }
}

export function ValidationNote({ validation }: { validation: ValidationResult }) {
  if (validation.ok && validation.warnings.length === 0) return null;
  return (
    <div className="text-[10px] space-y-0.5">
      {validation.errors.map((e, i) => (
        <p key={`e${i}`} className="text-destructive">
          ✖ <span className="font-mono">{e.code}</span> {e.path}: {e.message}
        </p>
      ))}
      {validation.warnings.map((w, i) => (
        <p key={`w${i}`} className="text-warning">
          ⚠ <span className="font-mono">{w.code}</span> {w.message}
        </p>
      ))}
    </div>
  );
}

const hrs = (n: number) => `${(Math.round(n * 10) / 10).toLocaleString("vi-VN")} h`;

/** Đếm lỗi/cảnh báo (chi tiết từng việc nằm trên thẻ bản nháp, bằng lời — không in mã/đường dẫn máy ở đây). */
function ProposalFooter({ validation, keys, onShowDrafts }: { validation?: ValidationResult | null; keys: string[]; onShowDrafts?: (keys: string[]) => void }) {
  const errors = validation?.errors.length ?? 0;
  const warnings = validation?.warnings.length ?? 0;
  return (
    <div className="flex items-center justify-between gap-2 flex-wrap">
      <span className="flex items-center gap-1.5 text-xs text-foreground">
        {errors > 0 ? (
          <>
            <XCircle className="h-3.5 w-3.5 text-destructive" /> {errors} lỗi{warnings ? ` · ${warnings} cảnh báo` : ""} cần xử lý trước khi duyệt
          </>
        ) : warnings > 0 ? (
          <>
            <AlertTriangle className="h-3.5 w-3.5 text-warning" /> {warnings} cảnh báo
          </>
        ) : (
          <span className="text-muted-foreground">Chưa tạo gì — chờ bạn duyệt</span>
        )}
      </span>
      {onShowDrafts && (
        <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={() => onShowDrafts(keys)}>
          Xem và duyệt <ArrowRight className="h-3 w-3" />
        </Button>
      )}
    </div>
  );
}

function riskLabel(level: string): string {
  return { LOW: "Thấp", MEDIUM: "Trung bình", HIGH: "Cao", UNKNOWN: "Chưa xác định" }[level] ?? level;
}
