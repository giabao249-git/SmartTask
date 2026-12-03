"use client";

import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { accordionExpand } from "@/lib/motion";
import { useRouter, useSearchParams } from "next/navigation";
import {
  DndContext,
  DragOverlay,
  closestCorners,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragStartEvent,
  type DragEndEvent,
  type DragOverEvent,
} from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Plus, MoreHorizontal, AlertTriangle, Filter, Loader2, ChevronDown, Copy, Trash2, UserPlus, Flag, CalendarDays, Maximize2, Zap, Sparkles, RefreshCw, Clock, X, Check } from "lucide-react";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Progress } from "@/components/ui/progress";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SideDetailPanel } from "@/components/app/SideDetailPanel";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TaskCard, taskKeyOf } from "@/components/app/TaskCard";
import { openBurnoutPrompt } from "@/components/app/BurnoutAssignDialog";
import { AssigneePicker, LabelPicker, SkillPicker } from "@/components/app/TaskFieldPickers";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useWorkDetail } from "@/features/work/work-detail-context";
import { UserAvatar } from "@/components/app/UserAvatar";
import { EmptyState } from "@/components/app/EmptyState";
import { ErrorState } from "@/components/app/ErrorState";
import { api, describeError, isApiError } from "@/lib/api";

import { useAuth } from "@/lib/auth";
import { useCheckAssignment, useProjectWorkload } from "@/lib/hooks/analytics";
import { useCurrentProject } from "@/lib/hooks/use-project";
import { useWorkFilters } from "@/features/work/filters";
import { useWorkSelection } from "@/features/work/selection";
import { Checkbox } from "@/components/ui/checkbox";
import type { BoardColumn, ProjectDetail, ProposalView, TaskListItem } from "@/lib/types";
import { TASK_TYPES, typeToHint, typeToLabel } from "@/lib/status";
import { parseQuickTask, type QuickParseDicts, type QuickParseResult } from "@smarttask/shared";
import { useSkills } from "@/lib/hooks/queries";
import { PriorityBadge } from "@/components/app/PriorityBadge";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useBoardRealtime, useMoveTask, useTaskMutations, useTasks } from "./hooks";

function SortableTaskItem({
  task,
  projectKey,
  onClick,
  onClaim,
  currentUserId,
  isFocused,
  isSelected,
  disabled = false,
}: {
  task: TaskListItem;
  projectKey: string;
  onClick: (t: TaskListItem) => void;
  onClaim?: (t: TaskListItem) => void;
  currentUserId?: string;
  isFocused?: boolean;
  isSelected?: boolean;
  disabled?: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    data: { type: "Task", task },
    disabled,
  });
  return (
    <div
      ref={setNodeRef}
      data-task-id={task.id}
      data-focused={isFocused ? "true" : undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      {...attributes}
      {...(disabled ? {} : listeners)}
    >
      <TaskCard task={task} projectKey={projectKey} onClick={onClick} onClaim={onClaim} currentUserId={currentUserId} isDragging={isDragging} isFocused={isFocused} isSelected={isSelected} />
    </div>
  );
}

const POSITION_STEP = 1000;
/** Dán nhầm cả tệp thì không tạo hàng trăm việc — chặn cứng ở đây (docs 02/05 §A2). */
const MAX_PASTE_LINES = 50;

/** Mốc hạn hay dùng trong menu nhanh của thẻ; tính theo ngày địa phương, trả YYYY-MM-DD. */
const dayFromNow = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const DUE_PRESETS = [
  { label: "Hôm nay", value: () => dayFromNow(0) },
  { label: "Ngày mai", value: () => dayFromNow(1) },
  { label: "Cuối tuần này", value: () => dayFromNow((7 - new Date().getDay()) % 7 || 7) },
  { label: "Tuần sau", value: () => dayFromNow(7) },
];

/**
 * Tách nội dung dán thành danh sách tiêu đề: bỏ dòng trắng, bỏ tiền tố gạch đầu dòng và
 * số thứ tự, cắt 200 ký tự cho khớp MaxLength của CreateTaskDto. Thuần tất định, không AI.
 */
function splitTitles(raw: string, keepAll = false): string[] {
  const all = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "").trim())
    .filter(Boolean)
    .map((l) => l.slice(0, 200));
  return keepAll ? all : all.slice(0, MAX_PASTE_LINES);
}


/** Bảng Kanban (UC-12): cột từ project.columns, task từ GET /projects/:id/tasks; kéo thả → PATCH move có version. */
export function KanbanBoard() {
  const project = useCurrentProject();
  const auth = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const f = useWorkFilters();
  const sel = useWorkSelection();
  const sprintFilter = f.sprint;
  /**
   * Sprint của công việc sắp tạo — phải đọc đúng bộ lọc đang đứng.
   * Trước đây lọc "Backlog" vẫn rơi vào sprint đang chạy: thẻ hiện nhờ cache rồi F5 là mất.
   */
  const createSprintId =
    sprintFilter === "__backlog" ? undefined : sprintFilter !== "__all" ? sprintFilter : project.activeSprint?.id;
  const createSprintLabel =
    createSprintId === undefined
      ? "backlog"
      : createSprintId === project.activeSprint?.id
        ? `sprint đang chạy (${project.activeSprint.name})`
        : "sprint đang lọc";
  const tasksQuery = useTasks(project.id, f.query);
  const move = useMoveTask(project.id);
  const mut = useTaskMutations(project.id);
  const workload = useProjectWorkload(project.id, 1);
  const checkAssignment = useCheckAssignment(project.id);
  const workloadByUser = React.useMemo(() => {
    const map: Record<string, { utilization: number; level: string; riskLabel?: string }> = {};
    for (const u of workload.data?.users ?? []) {
      const w0 = u.weeks[0];
      if (w0) {
        map[u.userId] = {
          utilization: w0.utilization,
          level: w0.level,
          riskLabel: w0.riskLabel,
        };
      }
    }
    return map;
  }, [workload.data]);
  useBoardRealtime(project.id, {
    selfId: auth.user?.id,
    onTaskEvent: (ev, p) => {
      if (ev === "task:created" || ev === "task:moved") toast.info(ev === "task:created" ? "Có công việc mới từ người khác" : "Một thẻ vừa được người khác kéo", { description: p.task?.id ? `#${p.task.id.slice(0, 8)}` : undefined });
    },
  });

  // Bản sao cục bộ để kéo thả mượt; nguồn sự thật là query
  const [local, setLocal] = React.useState<TaskListItem[]>([]);
  React.useEffect(() => {
    if (tasksQuery.data) setLocal(tasksQuery.data);
  }, [tasksQuery.data]);
  const [activeTask, setActiveTask] = React.useState<TaskListItem | null>(null);
  const { selectedTaskId, openTask, closeTask } = useWorkDetail();
  const [createOpen, setCreateOpen] = React.useState(false);
  React.useEffect(() => {
    if (selectedTaskId) setCreateOpen(false);
  }, [selectedTaskId]);
  const [selectedColumnId, setSelectedColumnId] = React.useState<string>("");
  /** Cột nào đang mở ô tạo nhanh (mỗi lúc chỉ một). */
  const [composerColId, setComposerColId] = React.useState<string | null>(null);
  /** Thẻ đang được bàn phím trỏ tới, và thẻ đang mở menu bằng phím A. */
  const [focusedId, setFocusedId] = React.useState<string | null>(null);
  const [menuTaskId, setMenuTaskId] = React.useState<string | null>(null);
  const [draftTitle, setDraftTitle] = React.useState("");
  const [draftDesc, setDraftDesc] = React.useState("");
  const [wbsTasks, setWbsTasks] = React.useState<
    Array<{
      draftKey: string;
      title: string;
      estimateHours?: number;
      priority?: string;
      assigneeId?: string;
      assigneeName?: string;
      assigneeAvatar?: string | null;
      selected: boolean;
    }>
  >([]);
  const [decomposeLoading, setDecomposeLoading] = React.useState(false);
  const [isBatchCreating, setIsBatchCreating] = React.useState(false);

  /** Các ô chọn nâng cao trong hộp thoại tạo — Popover nên FormData không đọc được, phải giữ state. */
  const [newAssignees, setNewAssignees] = React.useState<string[]>([]);
  const [newLabels, setNewLabels] = React.useState<string[]>([]);
  const [newSkills, setNewSkills] = React.useState<{ skillId: string; minLevel: number }[]>([]);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const resetCreateForm = React.useCallback(() => {
    setNewAssignees([]);
    setNewLabels([]);
    setNewSkills([]);
    setMoreOpen(false);
    setDraftTitle("");
    setDraftDesc("");
    setWbsTasks([]);
    setDecomposeLoading(false);
    setIsBatchCreating(false);
  }, []);

  const handleDecompose = async () => {
    const text = `${draftTitle}\n${draftDesc}`.trim();
    if (!text) {
      toast.error("Vui lòng nhập tiêu đề hoặc mô tả công việc cần phân rã");
      return;
    }
    setDecomposeLoading(true);
    try {
      const res = await api.post<{
        proposalId: string | null;
        action: {
          type: string;
          tasks?: Array<{
            draftKey: string;
            title: string;
            estimateHours?: number;
            priority?: string;
            suggestedAssignee?: string;
          }>;
        };
      }>(`/projects/${project.id}/ai/decompose`, {
        requirement: text,
        sprintId: createSprintId || undefined,
      });

      // Lấy codeMap từ proposal vừa tạo để giải mã uN → userId & tên hiển thị
      let userMap: Record<string, string> = {};
      if (res.proposalId) {
        try {
          const prop = await api.get<ProposalView>(`/ai/proposals/${res.proposalId}`);
          userMap = prop.codeMap?.users ?? {};
        } catch {
          userMap = {};
        }
      }
      const memberById = new Map(project.members.map((m) => [m.id, m]));

      if (res.action?.tasks && res.action.tasks.length > 0) {
        setWbsTasks(
          res.action.tasks.map((t) => {
            const uid = t.suggestedAssignee ? userMap[t.suggestedAssignee] : undefined;
            const mem = uid ? memberById.get(uid) : undefined;
            return {
              draftKey: t.draftKey,
              title: t.title,
              estimateHours: t.estimateHours,
              priority: t.priority,
              assigneeId: uid,
              assigneeName: mem ? (mem.shortName ?? mem.fullName) : undefined,
              assigneeAvatar: mem?.avatarUrl ?? null,
              selected: true,
            };
          })
        );
        toast.success(`AI đã phân rã thành ${res.action.tasks.length} công việc kỹ thuật!`);
      } else {
        const msg = (res.action as { reply?: string; question?: string } | undefined)?.reply
          || (res.action as { question?: string } | undefined)?.question
          || "AI chưa tìm thấy phương án phân rã phù hợp cho yêu cầu này.";
        toast.info(msg);
      }
    } catch (err) {
      toast.error(describeError(err).message);
    } finally {
      setDecomposeLoading(false);
    }
  };

  const createWbsBatch = async () => {
    const selected = wbsTasks.filter((t) => t.selected);
    if (selected.length === 0) return;
    setIsBatchCreating(true);
    try {
      const col = selectedColumnId && selectedColumnId !== "__first" ? selectedColumnId : undefined;
      for (const item of selected) {
        await mut.create.mutateAsync({
          title: item.title,
          columnId: col,
          sprintId: createSprintId,
          estimateHours: item.estimateHours,
          priority: item.priority || "MEDIUM",
          ...(item.assigneeId ? { assigneeIds: [item.assigneeId] } : {}),
        });
      }
      toast.success(`Đã tạo thành công ${selected.length} công việc WBS!`);
      setCreateOpen(false);
      resetCreateForm();
    } catch {
      toast.error("Có lỗi khi tạo một số công việc WBS");
    } finally {
      setIsBatchCreating(false);
    }
  };


  const columns = React.useMemo(
    () => project.columns.slice().sort((a, b) => a.position - b.position),
    [project.columns],
  );

  /** Danh mục để cú pháp nhanh so khớp @người #nhãn ~kỹ-năng — chỉ khớp thứ có thật, không bịa. */
  const skills = useSkills(project.workspaceId);
  const dicts = React.useMemo<QuickParseDicts>(
    () => ({
      members: project.members.map((m) => ({ id: m.id, fullName: m.fullName, shortName: m.shortName })),
      labels: project.labels.map((l) => ({ id: l.id, name: l.name })),
      skills: (skills.data ?? []).map((s) => ({ id: s.id, name: s.name })),
    }),
    [project.members, project.labels, skills.data],
  );

  const openCreateDialog = React.useCallback(
    (colId?: string) => {
      closeTask();
      setSelectedColumnId(colId || columns[0]?.id || "");
      setCreateOpen(true);
    },
    [closeTask, columns],
  );

  /**
   * Tạo nhanh từ ô trong cột — tuần tự từng việc để không hai POST cùng lúc tranh `task_counter`
   * và không đụng giới hạn 100 req/phút. Lỗi thì dừng, giữ nguyên phần chưa tạo cho người dùng.
   */
  const quickCreate = React.useCallback(
    async (columnId: string, items: QuickParseResult[]) => {
      for (const it of items) {
        try {
          await mut.create.mutateAsync({
            title: it.title,
            columnId,
            sprintId: createSprintId,
            // Trường nào cú pháp nhanh nhận ra thì gửi luôn trong POST, khỏi phải sửa thêm
            ...(it.priority ? { priority: it.priority } : {}),
            ...(it.estimateHours ? { estimateHours: it.estimateHours } : {}),
            ...(it.dueDate ? { dueDate: it.dueDate } : {}),
            ...(it.assigneeIds.length ? { assigneeIds: it.assigneeIds } : {}),
            ...(it.labelIds.length ? { labelIds: it.labelIds } : {}),
            ...(it.requiredSkills.length ? { requiredSkills: it.requiredSkills } : {}),
          });
        } catch (err) {
          const { code, message } = describeError(err);
          toast.error(`Không tạo được "${it.title.slice(0, 40)}"`, { description: `${code}: ${message}` });
          throw err;
        }
      }
      if (items.length > 1) toast.success(`Đã tạo ${items.length} công việc`);
    },
    [mut.create, createSprintId],
  );

  const openComposer = React.useCallback(
    (colId?: string) => {
      setComposerColId(colId || columns[0]?.id || null);
    },
    [columns],
  );

  /**
   * Bảng lệnh (Ctrl/Super + K) mở màn này kèm `?compose=1` (ô tạo nhanh) hoặc `?compose=full`
   * (hộp thoại đầy đủ). Dọn tham số ngay sau khi mở để F5 không bật lại.
   */
  const compose = params.get("compose");
  React.useEffect(() => {
    if (!compose || !project.canEdit) return;
    if (compose === "full") openCreateDialog();
    else openComposer();
    const next = new URLSearchParams(params.toString());
    next.delete("compose");
    router.replace(`?${next.toString()}`, { scroll: false });
  }, [compose, project.canEdit, openCreateDialog, openComposer, params, router]);



  /**
   * Thao tác nhanh trên thẻ (docs 02/05 §B3) — dùng lại đúng các mutation đã có, mang `version`
   * và phát task:* như thường; không mở đường ghi mới. Giao việc từ bảng còn 2 thao tác thay vì 4.
   */
  const quickPatch = React.useCallback(
    (task: TaskListItem, patch: Record<string, unknown>, what: string) => {
      // Giá trị trước khi đổi, để dựng lời gọi hoàn tác
      const before = Object.fromEntries(
        Object.keys(patch).map((k) => [k, (task as unknown as Record<string, unknown>)[k] ?? null]),
      );
      mut.update.mutate(
        { id: task.id, version: task.version, patch },
        {
          onSuccess: (updated) =>
            toast.success(`${what} — ${taskKeyOf(project.key, task)}`, {
              action: {
                label: "Hoàn tác",
                onClick: () =>
                  mut.update.mutate(
                    { id: task.id, version: updated.version, patch: before },
                    {
                      onSuccess: () => toast.success("Đã hoàn tác"),
                      onError: (e) => toast.error("Hoàn tác không được", { description: describeError(e).code }),
                    },
                  ),
              },
            }),
          onError: (e) => {
            const { code, message } = describeError(e);
            if (code === "TASK_VERSION_CONFLICT") toast.error(`${taskKeyOf(project.key, task)} vừa được người khác sửa — đã tải lại`, { description: code });
            else toast.error(`${what} thất bại`, { description: `${code}: ${message}` });
            void tasksQuery.refetch();
          },
        },
      );
    },
    [mut.update, project.key, tasksQuery],
  );

  const commitQuickAssign = React.useCallback(
    (task: TaskListItem, userIds: string[], what: string) => {
      const before = task.assignees.map((a) => a.id);
      mut.assignees.mutate(
        { id: task.id, version: task.version, userIds },
        {
          onSuccess: (updated) => {
            void workload.refetch();
            toast.success(`${what} — ${taskKeyOf(project.key, task)}`, {
              action: {
                label: "Hoàn tác",
                onClick: () =>
                  mut.assignees.mutate(
                    { id: task.id, version: updated.version, userIds: before },
                    {
                      onSuccess: () => {
                        void workload.refetch();
                        toast.success("Đã hoàn tác");
                      },
                      onError: (e) => toast.error("Hoàn tác không được", { description: describeError(e).code }),
                    },
                  ),
              },
            });
          },
          onError: (e) => {
            toast.error("Giao việc thất bại", { description: describeError(e).code });
            void tasksQuery.refetch();
          },
        },
      );
    },
    [mut.assignees, project.key, tasksQuery, workload],
  );

  const quickAssign = React.useCallback(
    (task: TaskListItem, userIds: string[], what: string) => {
      const prevIds = new Set(task.assignees.map((a) => a.id));
      const addedIds = userIds.filter((id) => !prevIds.has(id));
      if (!addedIds.length) {
        commitQuickAssign(task, userIds, what);
        return;
      }
      void checkAssignment
        .mutateAsync({
          assigneeIds: addedIds,
          taskId: task.id,
          estimateHours: task.estimateHours ?? undefined,
          difficulty: task.difficulty,
          requiredSkills: task.requiredSkills.map((s) => ({
            skillId: s.id,
            minLevel: s.minLevel,
          })),
        })
        .then((impact) => {
          if (impact.hasWarning) {
            if (!project.canManage) {
              const warned = impact.targets.filter((t) => t.isWarning || t.isBurnout);
              const names = (warned.length ? warned : impact.targets)
                .map((t) => `${t.shortName ?? t.fullName} (${Math.round(t.utilizationAfter * 100)}%)`)
                .join(", ");
              toast.error(`Không thể gán cho ${names}`, {
                description: "Nhận việc này sẽ vượt ngưỡng tải / nguy cơ Burnout. Chỉ PM mới có quyền giao vượt tải.",
              });
              return;
            }
            openBurnoutPrompt({
              impact,
              taskLabel: `${taskKeyOf(project.key, task)} · ${task.title}`,
              onProceedAnyway: () => {
                commitQuickAssign(task, userIds, what);
              },
              onReallocate: (cand) => {
                commitQuickAssign(task, [cand.userId], `Đã tái phân bổ sang ${cand.shortName ?? cand.fullName}`);
              },
            });
          } else {
            commitQuickAssign(task, userIds, what);
          }
        })
        .catch(() => commitQuickAssign(task, userIds, what));
    },
    [checkAssignment, commitQuickAssign, project.canManage, project.key],
  );

  const handleClaimTask = React.useCallback(
    (task: TaskListItem) => {
      const currentUserId = auth.user?.id;
      if (!currentUserId) {
        toast.error("Vui lòng đăng nhập để nhận việc");
        return;
      }
      quickAssign(task, [currentUserId], `Bạn đã nhận task ${taskKeyOf(project.key, task)}`);
    },
    [auth.user?.id, project.key, quickAssign],
  );

  const [confirmDelete, setConfirmDelete] = React.useState<TaskListItem | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(KeyboardSensor));
  const colTasks = (colId: string) =>
    local
      .filter((t) => t.columnId === colId)
      .filter((t) => f.applyQuick([t], auth.user?.id).length > 0)
      .sort((a, b) => a.position - b.position);

  /**
   * Nhóm thẻ thành hàng (swimlane) theo người thực hiện hoặc ưu tiên (docs 02/05 §B6).
   * Tính hoàn toàn trên client từ danh sách đã tải — không thêm request nào.
   */
  const laneOf = React.useCallback(
    (t: TaskListItem): string => {
      if (f.group === "assignee") return t.assignees[0]?.id ?? "__none";
      if (f.group === "priority") return t.priority;
      return "__all";
    },
    [f.group],
  );

  const lanes = React.useMemo(() => {
    const visible = f.applyQuick(local, auth.user?.id);
    if (f.group === "none") return [{ key: "__all", title: "", tasks: visible }];
    if (f.group === "priority") {
      const order = ["URGENT", "HIGH", "MEDIUM", "LOW"] as const;
      return order
        .map((p) => ({ key: p as string, title: "", tasks: visible.filter((t) => t.priority === p) }))
        .filter((l) => l.tasks.length > 0);
    }
    const byUser = project.members
      .map((m) => ({ key: m.id, title: m.shortName ?? m.fullName, tasks: visible.filter((t) => t.assignees[0]?.id === m.id) }))
      .filter((l) => l.tasks.length > 0);
    const none = visible.filter((t) => t.assignees.length === 0);
    return none.length ? [...byUser, { key: "__none", title: "Chưa giao", tasks: none }] : byUser;
  }, [local, f, auth.user?.id, project.members]);

  /** Lưới thẻ đang hiện, theo đúng thứ tự mắt thấy — dùng cho điều hướng bàn phím. */
  const grid = React.useMemo(
    () =>
      columns.map((c) => ({
        colId: c.id,
        ids: lanes.flatMap((ln) => ln.tasks.filter((t) => t.columnId === c.id).sort((a, b) => a.position - b.position).map((t) => t.id)),
      })),
    [columns, lanes],
  );

  /**
   * Di chuyển ô trỏ giữa các thẻ. `dy` đi trong cột (J/K hoặc ↑↓), `dx` sang cột khác
   * (N/P hoặc ←→) và giữ nguyên vị trí hàng nếu cột đó đủ dài.
   */
  const moveFocus = React.useCallback(
    (dx: number, dy: number) => {
      const flat = grid.filter((g) => g.ids.length > 0);
      if (flat.length === 0) return;
      let ci = grid.findIndex((g) => g.ids.includes(focusedId ?? ""));
      let ri = ci >= 0 ? grid[ci].ids.indexOf(focusedId!) : -1;
      if (ci < 0) {
        const first = grid.findIndex((g) => g.ids.length > 0);
        setFocusedId(grid[first].ids[0]);
        return;
      }
      if (dy !== 0) ri = Math.max(0, Math.min(grid[ci].ids.length - 1, ri + dy));
      if (dx !== 0) {
        for (let step = 0; step < grid.length; step += 1) {
          ci = (ci + dx + grid.length) % grid.length;
          if (grid[ci].ids.length > 0) break;
        }
        ri = Math.max(0, Math.min(grid[ci].ids.length - 1, ri));
      }
      setFocusedId(grid[ci].ids[ri] ?? null);
    },
    [grid, focusedId],
  );

  // Cuộn thẻ đang trỏ vào tầm nhìn
  React.useEffect(() => {
    if (!focusedId) return;
    document.querySelector(`[data-task-id="${focusedId}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [focusedId]);

  /**
   * Hai trạng thái rỗng khác nhau (docs 10 §2): dự án chưa có việc nào thì mời tạo;
   * còn lọc ra 0 kết quả thì VẪN giữ bảng để tạo nhanh được, chỉ báo là bộ lọc đang ẩn hết.
   */
  const visibleCount = f.applyQuick(local, auth.user?.id).length;
  const emptyByFilter = visibleCount === 0 && f.isFiltered;
  const emptyProject = visibleCount === 0 && !f.isFiltered;

  const handleOpenTask = React.useCallback(
    (t: TaskListItem) => {
      openTask(t.id);
    },
    [openTask],
  );

  /**
   * Phím tắt trên bảng, kiểu Jira/Linear (docs 02/05 §C1). Bỏ qua khi con trỏ đang ở ô nhập,
   * khi có phím bổ trợ, hoặc khi đang mở modal chi tiết/hộp thoại/menu — để không giành phím của Radix.
   */
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Radix giữ node lại lúc chạy hiệu ứng đóng (data-state="closed"), nên phải loại trừ,
      // không thì đóng modal xong là mọi phím tắt chết cho tới khi render lại.
      if (document.querySelector('[role="dialog"]:not([data-state="closed"]),[role="alertdialog"]:not([data-state="closed"]),[role="menu"],[cmdk-root]')) return;

      const focused = focusedId ? local.find((t) => t.id === focusedId) ?? null : null;
      const take = () => e.preventDefault();

      switch (e.key) {
        case "q":
        case "Q":
          take();
          f.set({ quick: f.quick === "my" ? "all" : "my" });
          return;
        case "c":
        case "C":
          if (!project.canEdit) return;
          take();
          openComposer();
          return;
        case "j":
        case "J":
        case "ArrowDown":
          take();
          moveFocus(0, 1);
          return;
        case "k":
        case "K":
        case "ArrowUp":
          take();
          moveFocus(0, -1);
          return;
        case "n":
        case "N":
        case "ArrowRight":
          take();
          moveFocus(1, 0);
          return;
        case "p":
        case "P":
        case "ArrowLeft":
          take();
          moveFocus(-1, 0);
          return;
        case "Enter":
        case "o":
        case "O":
          if (!focused) return;
          take();
          handleOpenTask(focused);
          return;
        case "i":
        case "I": {
          const me = auth.user?.id;
          if (!focused || !me || !project.canEdit) return;
          take();
          quickAssign(focused, [me], "Đã giao cho tôi");
          return;
        }
        case "a":
        case "A":
          if (!focused || !project.canEdit) return;
          take();
          setMenuTaskId(focused.id);
          return;
        case "x":
        case "X":
          if (!focused || !project.canEdit) return;
          take();
          sel.toggle(focused.id, grid.flatMap((g) => g.ids));
          return;
        case "Escape":
          take();
          if (sel.active) sel.clear();
          else setFocusedId(null);
          return;
        default:
          return;
      }
    };
    // Bắt ở pha capture: Radix xử lý Escape trước rồi đặt data-state="closed", nên nếu nghe ở
    // pha bubble thì đúng phím Escape đóng modal sẽ lọt qua guard và xoá luôn ô trỏ thẻ.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [focusedId, local, f, project.canEdit, openComposer, moveFocus, auth.user?.id, quickAssign, handleOpenTask, sel, grid]);

  const failMove = (e: unknown, task: TaskListItem) => {
    const { code, message } = describeError(e);
    if (code === "TASK_VERSION_CONFLICT") toast.error(`${taskKeyOf(project.key, task)} vừa được người khác cập nhật — đã hoàn tác`, { description: "409 TASK_VERSION_CONFLICT" });
    else if (code === "WIP_LIMIT_EXCEEDED") {
      const d = isApiError(e) ? e.detail<{ limit?: number; count?: number }>() : undefined;
      toast.warning("Cột đã đạt giới hạn WIP — đã hoàn tác", { description: d?.limit ? `Giới hạn ${d.limit}` : message });
    } else if (code === "UNCOMPLETED_SUBTASKS") {
      const d = isApiError(e) ? e.detail<{ uncompletedCount?: number }>() : undefined;
      toast.error(`Không thể hoàn thành ${taskKeyOf(project.key, task)}: còn ${d?.uncompletedCount ? `${d.uncompletedCount} ` : ""}việc con chưa xong! — đã hoàn tác`, {
        description: "Hãy đánh dấu hoàn thành tất cả việc con trước khi chuyển việc chính sang cột Hoàn thành.",
      });
    } else toast.error("Không kéo được thẻ", { description: `${code}: ${message}` });
    void tasksQuery.refetch();
  };

  /**
   * Chuyển cột có hoàn tác (docs 02/05 §B4). Hoàn tác gọi lại chính endpoint cũ với cột và vị trí
   * TRƯỚC đó, nhưng mang `version` MỚI NHẤT do lần ghi vừa rồi trả về — dùng version cũ là 409 ngay.
   */
  const doMove = (task: TaskListItem, columnId: string, position?: number) =>
    move.mutate(
      { task, columnId, position },
      {
        onSuccess: (t) => {
          const fromName = columns.find((c) => c.id === task.columnId)?.name ?? "cột cũ";
          toast.success(`Đã chuyển ${taskKeyOf(project.key, t)} sang ${columns.find((c) => c.id === columnId)?.name ?? "cột"}`, {
            action: {
              label: "Hoàn tác",
              onClick: () =>
                move.mutate(
                  { task: { ...task, version: t.version }, columnId: task.columnId, position: task.position },
                  {
                    onSuccess: () => toast.success(`Đã trả ${taskKeyOf(project.key, t)} về ${fromName}`),
                    onError: (e) => failMove(e, task),
                  },
                ),
            },
          });
        },
        onError: (e) => failMove(e, task),
      },
    );

  const handleDragStart = (e: DragStartEvent) => {
    if (!project.canEdit) return;
    setActiveTask(local.find((t) => t.id === e.active.id) ?? null);
  };
  const handleDragOver = (e: DragOverEvent) => {
    if (!project.canEdit) return;
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const overTask = local.find((t) => t.id === over.id);
    const dragged = local.find((t) => t.id === active.id);
    // Kéo sang hàng khác KHÔNG tự đổi người/ưu tiên — không ghi ngầm (docs 02/05 §B6)
    if (f.group !== "none" && dragged && overTask && laneOf(dragged) !== laneOf(overTask)) return;
    const targetCol = columns.find((c) => c.id === over.id)?.id ?? overTask?.columnId;
    if (!targetCol) return;
    setLocal((prev) => prev.map((t) => (t.id === active.id && t.columnId !== targetCol ? { ...t, columnId: targetCol } : t)));
  };
  const handleDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    setActiveTask(null);
    if (!project.canEdit || !over) return;
    const original = tasksQuery.data?.find((t) => t.id === active.id);
    const moved = local.find((t) => t.id === active.id);
    if (!original || !moved) return;
    const overTask = local.find((t) => t.id === over.id);
    if (f.group !== "none" && overTask && laneOf(original) !== laneOf(overTask)) {
      setLocal(tasksQuery.data ?? []);
      toast.info(
        f.group === "assignee"
          ? "Kéo sang hàng khác không tự đổi người thực hiện — dùng menu “Giao cho” trên thẻ"
          : "Kéo sang hàng khác không tự đổi ưu tiên — dùng menu “Đặt ưu tiên” trên thẻ",
      );
      return;
    }
    const others = colTasks(moved.columnId).filter((t) => t.id !== moved.id);
    const overIdx = others.findIndex((t) => t.id === over.id);
    let position: number;
    if (overIdx < 0) position = (others[others.length - 1]?.position ?? 0) + POSITION_STEP;
    else {
      const prev = others[overIdx - 1]?.position ?? 0;
      position = (prev + others[overIdx].position) / 2;
    }
    if (original.columnId === moved.columnId && Math.abs(position - original.position) < 1e-6) return;
    doMove(original, moved.columnId, position);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="text-xs text-muted-foreground">
          {project.activeSprint ? `${project.activeSprint.name} · ${project.activeSprint.startDate.slice(0, 10)} → ${project.activeSprint.endDate.slice(0, 10)}` : "Chưa có sprint đang chạy"}
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <div className="hidden md:flex items-center -space-x-2 border-r border-border/60 pr-3 shrink-0">
            {project.members.map((m) => (
              <UserAvatar key={m.id} name={m.fullName} avatar={m.avatarUrl ?? undefined} role={m.role} size="sm" className="ring-2 ring-background" />
            ))}
          </div>
          {project.canEdit && (
            <div className="inline-flex rounded-md shadow-xs">
              <Button
                size="sm"
                onClick={() => openCreateDialog()}
                className="gap-1.5 rounded-r-none font-medium h-8 text-xs"
              >
                <Plus className="h-3.5 w-3.5" /> Tạo việc
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    className="px-2 rounded-l-none border-l border-primary-foreground/20 h-8"
                    aria-label="Tùy chọn tạo việc"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52 text-xs p-1">
                  <DropdownMenuItem onClick={() => openCreateDialog()} className="gap-2 cursor-pointer text-xs py-1.5">
                    <Plus className="h-3.5 w-3.5" />
                    <span className="flex-1 font-medium">Tạo việc đầy đủ</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => openComposer()} className="gap-2 cursor-pointer text-xs py-1.5">
                    <Zap className="h-3.5 w-3.5 text-amber-500" />
                    <span className="flex-1 font-medium">Tạo nhanh trong cột</span>
                    <kbd className="text-[11px] font-mono bg-muted border px-1.5 py-0.5 rounded">C</kbd>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
      </div>



      {tasksQuery.isPending ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          {columns.map((c) => (
            <div key={c.id} className="rounded-xl border border-border/60 p-4 space-y-3 bg-card/40">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-28 w-full rounded-lg" />
              <Skeleton className="h-28 w-full rounded-lg" />
            </div>
          ))}
        </div>
      ) : tasksQuery.isError ? (
        <ErrorState code={describeError(tasksQuery.error).code} message={describeError(tasksQuery.error).message} onRetry={() => tasksQuery.refetch()} />
      ) : emptyProject ? (
        <EmptyState
          title="Chưa có công việc nào"
          description="Dự án chưa có công việc. Bấm tạo việc mới hoặc dùng nút Phân rã AI ngay trong hộp thoại tạo việc."
          actionLabel="Tạo việc / Phân rã bằng AI"
          onAction={() => openCreateDialog()}
        />
      ) : (
        <DndContext id="kanban-board" sensors={sensors} collisionDetection={closestCorners} onDragStart={handleDragStart} onDragOver={handleDragOver} onDragEnd={handleDragEnd}>
          {emptyByFilter && (
            <Alert className="mb-4">
              <Filter className="h-4 w-4" />
              <AlertTitle className="text-sm">Bộ lọc đang ẩn hết công việc</AlertTitle>
              <AlertDescription className="text-xs flex items-center justify-between gap-3 flex-wrap">
                <span>Không có công việc nào khớp bộ lọc hiện tại. Các cột vẫn mở để bạn tạo việc mới.</span>
                <Button variant="outline" size="sm" className="h-7 text-xs shrink-0" onClick={() => f.clear()}>
                  Xoá bộ lọc
                </Button>
              </AlertDescription>
            </Alert>
          )}
          <ScrollArea className="w-full pb-4">
            <div className="space-y-3" style={{ minWidth: columns.length * 270 }}>
              {lanes.map((lane) => (
                <div key={lane.key} className="space-y-2">
                  {f.group !== "none" && (
                    <div className="flex items-center gap-2 text-xs">
                      {f.group === "assignee" ? (
                        lane.key === "__none" ? (
                          <span className="font-medium text-muted-foreground">Chưa giao</span>
                        ) : (
                          <>
                            <UserAvatar
                              name={lane.title}
                              avatar={project.members.find((m) => m.id === lane.key)?.avatarUrl ?? undefined}
                              size="sm"
                            />
                            <span className="font-medium text-foreground">{lane.title}</span>
                          </>
                        )
                      ) : (
                        <PriorityBadge priority={lane.key} />
                      )}
                      <Badge variant="secondary" className="font-mono text-[11px] px-1.5 py-0">
                        {lane.tasks.length} việc
                      </Badge>
                      {/* Giờ còn lại của hàng — tính trên client, đủ để thấy ai đang ôm nhiều */}
                      <span className="text-[11px] text-muted-foreground tabular-nums">
                        {lane.tasks.reduce((sum, t) => sum + (t.remainingHours ?? t.estimateHours ?? 0), 0)}h còn lại
                      </span>
                    </div>
                  )}
                  <div
                    className="grid gap-4 items-start"
                    style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(260px, 1fr))` }}
                  >
                    {columns.map((col) => (
                      <Column
                        key={`${lane.key}:${col.id}`}
                        sortableId={`${lane.key}:${col.id}`}
                        dense={f.group !== "none"}
                        showWip={f.group === "none"}
                        canAdd={f.group === "none"}
                        col={col}
                        tasks={lane.tasks.filter((t) => t.columnId === col.id).sort((a, b) => a.position - b.position)}
                        projectId={project.id}
                        projectKey={project.key}
                        columns={columns}
                        onOpen={handleOpenTask}
                        onMove={(t, colId) => doMove(t, colId)}
                        onClaim={handleClaimTask}
                        members={project.members}
                        selfId={auth.user?.id}
                        onPatch={quickPatch}
                        onAssign={quickAssign}
                        onDuplicate={(t) =>
                          mut.duplicate.mutate(
                            { id: t.id },
                            {
                              onSuccess: (copy) => toast.success(`Đã nhân bản thành ${taskKeyOf(project.key, copy)} (ở cột đầu)`),
                              onError: (e) => toast.error("Nhân bản thất bại", { description: describeError(e).code }),
                            },
                          )
                        }
                        onAskDelete={setConfirmDelete}
                        onAddTask={openComposer}
                        focusedId={focusedId}
                        orderedIds={grid.flatMap((g) => g.ids)}
                        menuTaskId={menuTaskId}
                        onMenuOpenChange={setMenuTaskId}
                        composerOpen={composerColId === col.id && lane.key === lanes[0].key}
                        onCloseComposer={() => setComposerColId(null)}
                        onQuickCreate={(items) => quickCreate(col.id, items)}
                        dicts={dicts}
                        onOpenFull={(title) => {
                          setComposerColId(null);
                          setDraftTitle(title);
                          openCreateDialog(col.id);
                        }}
                        currentUserId={auth.user?.id}
                        canEdit={project.canEdit}
                />
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <ScrollBar orientation="horizontal" />
          </ScrollArea>
          <DragOverlay>{activeTask ? <TaskCard task={activeTask} projectKey={project.key} currentUserId={auth.user?.id} isGhost /> : null}</DragOverlay>
        </DndContext>
      )}

      {/* Xoá là hành động không hoàn tác được (chưa có endpoint khôi phục) → AlertDialog theo docs 10 §4. */}
      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-base">
              Xoá {confirmDelete ? taskKeyOf(project.key, confirmDelete) : ""}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs">
              &quot;{confirmDelete?.title}&quot; sẽ bị xoá cùng mọi việc con. Hiện chưa có chức năng khôi phục.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="text-xs">Huỷ</AlertDialogCancel>
            <AlertDialogAction
              className="text-xs bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                const t = confirmDelete;
                setConfirmDelete(null);
                if (!t) return;
                mut.remove.mutate(t.id, {
                  onSuccess: () => toast.success(`Đã xoá ${taskKeyOf(project.key, t)}`),
                  onError: (e) => toast.error("Xoá thất bại", { description: describeError(e).code }),
                });
              }}
            >
              Xoá
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <SideDetailPanel
        open={createOpen}
        onClose={() => {
          setCreateOpen(false);
          resetCreateForm();
        }}
        ariaLabel="Tạo việc"
        showCloseButton={false}
        contentClassName="p-0 flex flex-col overflow-hidden"
      >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const col = String(f.get("columnId") ?? "") || selectedColumnId;
              const desc = String(f.get("description") ?? "").trim();
              const title = String(f.get("title") ?? "").trim();
              const estimateHours = Number(f.get("estimateHours")) || undefined;
              const difficulty = Number(f.get("difficulty")) || undefined;
              const baseBody = {
                title,
                description: desc || undefined,
                type: String(f.get("type") ?? "TASK"),
                priority: String(f.get("priority") ?? "MEDIUM"),
                difficulty,
                estimateHours,
                startDate: String(f.get("startDate") ?? "") || undefined,
                dueDate: String(f.get("dueDate") ?? "") || undefined,
                columnId: col && col !== "__first" ? col : undefined,
                sprintId: createSprintId,
                labelIds: newLabels,
                requiredSkills: newSkills,
              };
              const submitCreate = (assigneeIds: string[]) =>
                mut.create.mutate(
                  { ...baseBody, assigneeIds },
                  {
                    onSuccess: (t) => {
                      setCreateOpen(false);
                      resetCreateForm();
                      void workload.refetch();
                      toast.success(`Đã tạo ${taskKeyOf(project.key, t)}`);
                    },
                    onError: (err) => toast.error(describeError(err).message, { description: describeError(err).code }),
                  },
                );

              if (newAssignees.length === 0) {
                submitCreate([]);
                return;
              }
              void checkAssignment
                .mutateAsync({
                  assigneeIds: newAssignees,
                  estimateHours,
                  difficulty,
                  requiredSkills: newSkills,
                })
                .then((impact) => {
                  if (impact.hasWarning) {
                    if (!project.canManage) {
                      const warned = impact.targets.filter((t) => t.isWarning || t.isBurnout);
                      const names = (warned.length ? warned : impact.targets)
                        .map((t) => `${t.shortName ?? t.fullName} (${Math.round(t.utilizationAfter * 100)}%)`)
                        .join(", ");
                      toast.error(`Không thể gán cho ${names}`, {
                        description: "Nhận việc này sẽ vượt ngưỡng tải / nguy cơ Burnout. Vui lòng chọn người khác hoặc bỏ trống người làm.",
                      });
                      return;
                    }
                    openBurnoutPrompt({
                      impact,
                      taskLabel: title,
                      onProceedAnyway: () => {
                        submitCreate(newAssignees);
                      },
                      onReallocate: (cand) => {
                        setNewAssignees([cand.userId]);
                        submitCreate([cand.userId]);
                      },
                    });
                  } else {
                    submitCreate(newAssignees);
                  }
                })
                .catch(() => submitCreate(newAssignees));
            }}
            className="flex flex-col h-full min-h-0"
          >
            {/* Sticky Header đồng bộ với TaskDetailBody */}
            <div className="px-4 sm:px-5 pt-3.5 pb-3 border-b border-border/60 bg-muted/15 space-y-2 shrink-0">
              <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                <Badge variant="outline" className="font-mono text-xs font-semibold bg-primary/10 text-primary border-primary/25 px-2 py-0.5">
                  Tạo việc mới
                </Badge>
                <Badge variant="outline" className="text-[10px]">
                  {createSprintLabel}
                </Badge>
                <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted text-muted-foreground border">
                  Phím C
                </kbd>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="ml-auto h-7 w-7 text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
                  aria-label="Đóng panel (Esc)"
                  title="Đóng panel (Esc)"
                  onClick={() => {
                    setCreateOpen(false);
                    resetCreateForm();
                  }}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <Input
                name="title"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                placeholder="Nhập tiêu đề công việc (VD: Xây dựng cổng thanh toán VNPay)..."
                className="text-base sm:text-lg font-semibold tracking-tight h-10 border-transparent bg-transparent hover:bg-muted/60 focus-visible:bg-background focus-visible:border-border px-2 -mx-2 rounded-lg transition-colors"
                required={wbsTasks.length === 0}
                minLength={1}
                maxLength={200}
                autoFocus
              />
            </div>

            {/* Thân cuộn dọc @container đồng bộ với TaskDetailBody */}
            <div className="@container flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5 space-y-4 text-xs">
              {/* KHỐI 1: Thuộc tính công việc (Quick Properties) — dùng @container giống màn Chi tiết */}
              <div className="rounded-xl border border-border/70 bg-card/70 p-3 sm:p-4 shadow-2xs space-y-3 overflow-hidden">
                <div className="grid grid-cols-1 @[540px]:grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
                  <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                    <label className="text-[11px] font-medium text-muted-foreground truncate">Trạng thái</label>
                    <div className="min-w-0 w-full">
                      <Select name="columnId" value={selectedColumnId} onValueChange={setSelectedColumnId}>
                        <SelectTrigger className="h-8 text-xs bg-background/80">
                          <SelectValue placeholder="Chọn cột" />
                        </SelectTrigger>
                        <SelectContent>
                          {columns.map((c) => (
                            <SelectItem key={c.id} value={c.id} className="text-xs">
                              {c.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                    <label className="text-[11px] font-medium text-muted-foreground truncate">Người làm</label>
                    <div className="min-w-0 w-full">
                      <AssigneePicker value={newAssignees} members={project.members} workloadByUser={workloadByUser} disabled={mut.create.isPending} blockOverloaded={!project.canManage} onChange={setNewAssignees} />
                    </div>
                  </div>

                  <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                    <label className="text-[11px] font-medium text-muted-foreground truncate">Loại việc</label>
                    <div className="min-w-0 w-full">
                      <Select name="type" defaultValue="TASK">
                        <SelectTrigger className="h-8 text-xs bg-background/80">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {TASK_TYPES.map((t) => (
                            <SelectItem key={t} value={t} className="text-xs" title={typeToHint(t)}>
                              {typeToLabel(t)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                    <label className="text-[11px] font-medium text-muted-foreground truncate">Ưu tiên</label>
                    <div className="min-w-0 w-full">
                      <Select name="priority" defaultValue="MEDIUM">
                        <SelectTrigger className="h-8 text-xs bg-background/80">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="LOW" className="text-xs">Thấp</SelectItem>
                          <SelectItem value="MEDIUM" className="text-xs">Trung bình</SelectItem>
                          <SelectItem value="HIGH" className="text-xs">Cao</SelectItem>
                          <SelectItem value="URGENT" className="text-xs" title="Mức quan trọng cao nhất — gấp về thời gian thì dùng cờ Khẩn trong chi tiết công việc">
                            Rất cao
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                    <label className="text-[11px] font-medium text-muted-foreground truncate">Hạn chót</label>
                    <div className="min-w-0 w-full">
                      <Input name="dueDate" type="date" className="h-8 text-xs bg-background/80 px-2 min-w-0" />
                    </div>
                  </div>

                  <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                    <label className="text-[11px] font-medium text-muted-foreground truncate">Ước lượng</label>
                    <div className="relative min-w-0 w-full">
                      <Input name="estimateHours" type="number" step="0.5" min={0} placeholder="—" className="h-8 text-xs font-mono pr-6 bg-background/80" />
                      <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-muted-foreground font-mono">
                        h
                      </span>
                    </div>
                  </div>
                </div>

                {/* Thuộc tính mở rộng (Nhãn, Kỹ năng, Độ khó, Ngày bắt đầu) */}
                <Collapsible open={moreOpen} onOpenChange={setMoreOpen}>
                  <div className="flex items-center justify-between pt-2 border-t border-border/40">
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground gap-1 -ml-1"
                      >
                        <span>Kỹ năng, Nhãn &amp; Lịch</span>
                        {newLabels.length + newSkills.length > 0 && (
                          <Badge variant="secondary" className="text-[10px] px-1 py-0 font-mono h-4 ml-1">
                            {newLabels.length + newSkills.length}
                          </Badge>
                        )}
                        <ChevronDown className={cn("h-3 w-3 ml-0.5 transition-transform", moreOpen && "rotate-180")} />
                      </Button>
                    </CollapsibleTrigger>
                  </div>
                  <CollapsibleContent className="pt-2.5">
                    <div className="grid grid-cols-1 @[540px]:grid-cols-2 gap-x-4 gap-y-2.5">
                      <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                        <label className="text-[11px] font-medium text-muted-foreground truncate">Nhãn</label>
                        <div className="min-w-0 w-full">
                          <LabelPicker value={newLabels} labels={project.labels} disabled={mut.create.isPending} onChange={setNewLabels} />
                        </div>
                      </div>
                      <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                        <label className="text-[11px] font-medium text-muted-foreground truncate">Kỹ năng</label>
                        <div className="min-w-0 w-full">
                          <SkillPicker value={newSkills} workspaceId={project.workspaceId} disabled={mut.create.isPending} onChange={setNewSkills} />
                        </div>
                      </div>
                      <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                        <label className="text-[11px] font-medium text-muted-foreground truncate">Độ khó</label>
                        <div className="min-w-0 w-full">
                          <Select name="difficulty" defaultValue="3">
                            <SelectTrigger className="h-8 text-xs bg-background/80">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {[1, 2, 3, 4, 5].map((d) => (
                                <SelectItem key={d} value={String(d)} className="text-xs">
                                  Mức {d}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      <div className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-center gap-2 min-w-0">
                        <label className="text-[11px] font-medium text-muted-foreground truncate">Bắt đầu</label>
                        <div className="min-w-0 w-full">
                          <Input name="startDate" type="date" className="h-8 text-xs bg-background/80 px-2 min-w-0" />
                        </div>
                      </div>
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </div>

              {/* KHỐI 2: Mô tả công việc */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-foreground block">
                  Mô tả công việc
                </label>
                <Textarea
                  name="description"
                  value={draftDesc}
                  onChange={(e) => setDraftDesc(e.target.value)}
                  placeholder="Ghi chú thêm yêu cầu, checklist hoặc tiêu chí nghiệm thu..."
                  className="text-xs min-h-[76px] rounded-xl bg-background/80 resize-y"
                  maxLength={2000}
                />
              </div>

              {/* KHỐI 3: AI Phân rã WBS */}
              <div className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl bg-muted/40 border border-border/80">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-7 w-7 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                    <Sparkles className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-foreground leading-tight">Phân rã bằng AI</div>
                    <p className="text-[11px] text-muted-foreground leading-snug truncate">
                      Tách việc lớn thành các việc kỹ thuật kèm ước lượng &amp; gợi ý người làm
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant={wbsTasks.length > 0 ? "outline" : "secondary"}
                  size="sm"
                  disabled={decomposeLoading || !draftTitle.trim()}
                  onClick={handleDecompose}
                  className="h-7 px-2.5 text-xs gap-1.5 shrink-0 font-medium"
                >
                  {decomposeLoading ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>{wbsTasks.length > 0 ? "Phân rã lại" : "Phân rã"}</span>
                </Button>
              </div>

              {/* Danh sách công việc phân rã được xem trước (WBS Preview) */}
              {wbsTasks.length > 0 && (() => {
                const selectedCount = wbsTasks.filter((t) => t.selected).length;
                const totalHours = wbsTasks
                  .filter((t) => t.selected)
                  .reduce((sum, t) => sum + (Number(t.estimateHours) || 0), 0);
                const allSelected = selectedCount === wbsTasks.length;

                return (
                  <div className="rounded-xl border border-border/80 bg-muted/20 overflow-hidden">
                    <div className="px-3 py-2 bg-muted/45 border-b border-border/60 flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-foreground">Đề xuất phân rã</span>
                        <Badge variant="secondary" className="text-[10px] font-mono px-1.5 py-0 h-4.5">
                          {selectedCount}/{wbsTasks.length} việc
                        </Badge>
                        {totalHours > 0 && (
                          <Badge variant="outline" className="text-[10px] font-mono px-1.5 py-0 h-4.5 bg-background">
                            {Math.round(totalHours * 10) / 10}h
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                          onClick={() =>
                            setWbsTasks((prev) => prev.map((t) => ({ ...t, selected: !allSelected })))
                          }
                        >
                          {allSelected ? "Bỏ chọn hết" : "Chọn hết"}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                          onClick={() => setWbsTasks([])}
                        >
                          Bỏ phân rã
                        </Button>
                      </div>
                    </div>

                    <div className="p-2 space-y-2 max-h-[320px] overflow-y-auto overflow-x-hidden overscroll-contain">
                      {wbsTasks.map((item, idx) => (
                        <div
                          key={item.draftKey || idx}
                          className={cn(
                            "rounded-lg border p-2.5 space-y-2 transition-colors min-w-0",
                            item.selected
                              ? "bg-card border-border/80 shadow-2xs"
                              : "bg-muted/30 border-border/40 opacity-55"
                          )}
                        >
                          {/* Dòng 1: Checkbox + STT + Tiêu đề đầy đủ */}
                          <div className="flex items-start gap-2 min-w-0">
                            <Checkbox
                              checked={item.selected}
                              onCheckedChange={(checked) => {
                                const next = checked === true;
                                setWbsTasks((prev) =>
                                  prev.map((t, i) => (i === idx ? { ...t, selected: next } : t))
                                );
                              }}
                              className="mt-0.5 shrink-0"
                              aria-label={`Chọn việc ${idx + 1}`}
                            />
                            <span className="text-[11px] font-mono text-muted-foreground shrink-0 pt-0.5 select-none">
                              #{idx + 1}
                            </span>
                            <input
                              type="text"
                              value={item.title}
                              title={item.title}
                              onChange={(e) => {
                                const val = e.target.value;
                                setWbsTasks((prev) =>
                                  prev.map((t, i) => (i === idx ? { ...t, title: val } : t))
                                );
                              }}
                              className="flex-1 min-w-0 w-full bg-transparent border-0 px-1.5 py-0.5 -mx-1.5 -my-0.5 rounded text-xs font-medium text-foreground hover:bg-muted/50 focus:bg-muted/70 focus:outline-none transition-colors"
                            />
                          </div>

                          {/* Dòng 2: Người phụ trách (DropdownMenu non-modal: hết giựt khung & thẳng hàng avatar) · Ưu tiên · Giờ */}
                          <div className="pl-6 flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    className="inline-flex items-center gap-1.5 h-6 max-w-[210px] px-2 rounded-full border border-border/70 bg-muted/50 hover:bg-muted text-[11px] text-foreground transition-colors cursor-pointer"
                                  >
                                    {item.assigneeName ? (
                                      <>
                                        <UserAvatar
                                          name={item.assigneeName}
                                          avatar={item.assigneeAvatar ?? undefined}
                                          size="sm"
                                          showTooltip={false}
                                          className="h-4 w-4 text-[8px] shrink-0"
                                        />
                                        <span className="truncate">{item.assigneeName}</span>
                                      </>
                                    ) : (
                                      <span className="text-muted-foreground truncate">Chưa giao</span>
                                    )}
                                    <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="start" className="w-52 p-1 text-xs">
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      setWbsTasks((prev) =>
                                        prev.map((t, i) =>
                                          i === idx
                                            ? { ...t, assigneeId: undefined, assigneeName: undefined, assigneeAvatar: null }
                                            : t
                                        )
                                      );
                                    }}
                                    className="text-xs gap-2 cursor-pointer"
                                  >
                                    <span className="flex-1 text-muted-foreground">Chưa giao</span>
                                    {!item.assigneeId && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                                  </DropdownMenuItem>
                                  {project.members.map((m) => {
                                    const w = workloadByUser?.[m.id];
                                    const pct = w ? Math.round(w.utilization * 100) : null;
                                    const isOver = w ? w.level === "OVERLOAD" || w.level === "BURNOUT_RISK" : false;
                                    const isFull = w ? w.level === "FULL" : false;
                                    const blocked = !project.canManage && item.assigneeId !== m.id && (isOver || isFull);
                                    return (
                                      <DropdownMenuItem
                                        key={m.id}
                                        disabled={blocked}
                                        onSelect={() => {
                                          if (blocked) return;
                                          setWbsTasks((prev) =>
                                            prev.map((t, i) =>
                                              i === idx
                                                ? {
                                                    ...t,
                                                    assigneeId: m.id,
                                                    assigneeName: m.shortName ?? m.fullName,
                                                    assigneeAvatar: m.avatarUrl ?? null,
                                                  }
                                                : t
                                            )
                                          );
                                        }}
                                        className="text-xs gap-2 cursor-pointer"
                                      >
                                        <UserAvatar
                                          name={m.shortName ?? m.fullName}
                                          avatar={m.avatarUrl ?? undefined}
                                          size="sm"
                                          showTooltip={false}
                                          className="h-4 w-4 text-[8px] shrink-0"
                                        />
                                        <span className="flex-1 truncate">{m.shortName ?? m.fullName}</span>
                                        {pct !== null && (isOver || isFull) && (
                                          <span
                                            className={cn(
                                              "text-[10px] font-mono tabular-nums px-1 py-0.5 rounded shrink-0",
                                              isOver ? "bg-rose-500/15 text-rose-600 dark:text-rose-400" : "bg-amber-500/15 text-amber-700 dark:text-amber-400",
                                            )}
                                          >
                                            {pct}%{blocked ? " · Đầy" : ""}
                                          </span>
                                        )}
                                        {item.assigneeId === m.id && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                                      </DropdownMenuItem>
                                    );
                                  })}
                                </DropdownMenuContent>
                              </DropdownMenu>

                              {item.priority && (
                                <PriorityBadge priority={item.priority as "LOW" | "MEDIUM" | "HIGH" | "URGENT"} />
                              )}
                            </div>

                            <label className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background px-1.5 py-0.5 shrink-0">
                              <Clock className="h-3 w-3 text-muted-foreground shrink-0" />
                              <input
                                type="number"
                                step="0.5"
                                min="0"
                                value={item.estimateHours ?? ""}
                                placeholder="0"
                                aria-label={`Giờ ước lượng việc ${idx + 1}`}
                                onChange={(e) => {
                                  const val = parseFloat(e.target.value);
                                  setWbsTasks((prev) =>
                                    prev.map((t, i) =>
                                      i === idx ? { ...t, estimateHours: isNaN(val) ? undefined : val } : t
                                    )
                                  );
                                }}
                                className="w-10 text-right bg-transparent text-xs font-mono font-medium text-foreground focus:outline-none"
                              />
                              <span className="text-[11px] text-muted-foreground">h</span>
                            </label>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* Sticky Footer luôn neo ở đáy panel */}
            <div className="px-4 sm:px-5 py-3 border-t border-border/60 bg-muted/15 shrink-0 flex items-center justify-between gap-2 flex-wrap">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => {
                  setCreateOpen(false);
                  resetCreateForm();
                }}
              >
                Hủy
              </Button>
              <div className="flex items-center gap-2">
                {wbsTasks.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={isBatchCreating || wbsTasks.filter((t) => t.selected).length === 0}
                    onClick={createWbsBatch}
                    className="h-8 text-xs gap-1.5 font-medium shadow-xs"
                  >
                    {isBatchCreating ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Zap className="h-3.5 w-3.5" />
                    )}
                    Tạo {wbsTasks.filter((t) => t.selected).length} việc
                  </Button>
                )}
                <Button
                  type="submit"
                  variant={wbsTasks.length > 0 ? "outline" : "default"}
                  size="sm"
                  disabled={mut.create.isPending || (!draftTitle.trim() && wbsTasks.length === 0)}
                  className="h-8 text-xs gap-1.5"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{wbsTasks.length > 0 ? "Chỉ tạo 1 việc" : "Tạo việc"}</span>
                </Button>
              </div>
            </div>
          </form>
      </SideDetailPanel>
    </div>
  );
}

/**
 * Ô tạo nhanh trong cột (docs 02/05 §A1, §A2) — Enter tạo xong ô vẫn mở cho việc kế tiếp,
 * dán nhiều dòng thì hỏi tách thành nhiều công việc. Không có endpoint mới: vẫn là
 * POST /projects/:id/tasks, chỉ khác là không phải mở hộp thoại cho từng việc.
 */
function ColumnComposer({
  columnName,
  dicts,
  onCreate,
  onOpenFull,
  onClose,
}: {
  columnName: string;
  dicts: QuickParseDicts;
  onCreate: (items: QuickParseResult[]) => Promise<void>;
  onOpenFull: (title: string) => void;
  onClose: () => void;
}) {
  const ref = React.useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);

  // Ô bị `disabled` trong lúc lưu nên mất focus; lấy lại ngay khi lưu xong để gõ tiếp việc kế.
  React.useEffect(() => {
    if (!busy) ref.current?.focus();
  }, [busy]);
  // Ô cao dần theo nội dung, không cần thư viện autosize
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);

  const lines = React.useMemo(() => splitTitles(value), [value]);
  const many = lines.length > 1;
  /** Mỗi dòng parse riêng — dán nhiều dòng thì từng dòng vẫn có @người #nhãn của nó. */
  const parsed = React.useMemo(() => lines.map((l) => parseQuickTask(l, dicts)), [lines, dicts]);
  const one = parsed[0];

  /** Gợi ý khi đang gõ dở `@…` hoặc `#…` ở cuối câu. */
  const suggest = React.useMemo(() => {
    const last = value.split(/\s+/).pop() ?? "";
    if (!/^[@#].*/.test(last) || many) return null;
    const needle = last.slice(1).toLowerCase();
    if (last.startsWith("@"))
      return {
        prefix: "@",
        items: dicts.members
          .filter((m) => !needle || `${m.fullName} ${m.shortName ?? ""}`.toLowerCase().includes(needle))
          .slice(0, 5)
          .map((m) => ({ key: m.id, label: m.shortName ?? m.fullName, insert: (m.shortName ?? m.fullName).replace(/\s+/g, "") })),
      };
    return {
      prefix: "#",
      items: dicts.labels
        .filter((l) => !needle || l.name.toLowerCase().includes(needle))
        .slice(0, 5)
        .map((l) => ({ key: l.id, label: `#${l.name}`, insert: l.name.replace(/\s+/g, "") })),
    };
  }, [value, many, dicts]);

  const applySuggest = (insert: string) => {
    const parts = value.split(/(\s+)/);
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i].trim()) {
        parts[i] = `${parts[i][0]}${insert} `;
        break;
      }
    }
    setValue(parts.join(""));
    ref.current?.focus();
  };

  const submit = async (items: QuickParseResult[]) => {
    if (!items.length || busy || items.some((i) => !i.title)) return;
    setBusy(true);
    setProgress(items.length > 1 ? { done: 0, total: items.length } : null);
    try {
      for (let i = 0; i < items.length; i += 1) {
        await onCreate([items[i]]);
        setProgress((p) => (p ? { ...p, done: i + 1 } : null));
      }
      setValue("");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <div className="rounded-lg border border-border bg-card p-2 space-y-2">
      <Textarea
        ref={ref}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (!many) void submit(parsed);
          }
        }}
        placeholder={`Tiêu đề công việc trong "${columnName}"…`}
        disabled={busy}
        rows={1}
        maxLength={MAX_PASTE_LINES * 210}
        className="text-xs min-h-9 resize-none py-2"
      />

      {many && (
        <Alert className="p-2">
          <AlertDescription className="text-[11px] flex items-center justify-between gap-2 flex-wrap">
            <span>
              Phát hiện <strong>{lines.length}</strong> dòng
              {splitTitles(value, true).length > MAX_PASTE_LINES && ` (đã cắt còn ${MAX_PASTE_LINES})`}
            </span>
            <span className="flex items-center gap-1.5 shrink-0">
              <Button size="sm" className="h-6 text-[11px]" disabled={busy} onClick={() => void submit(parsed)}>
                Tạo {lines.length} công việc
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-6 text-[11px]"
                disabled={busy}
                onClick={() => void submit([parseQuickTask(lines.join(" ").slice(0, 200), dicts)])}
              >
                Giữ một công việc
              </Button>
            </span>
          </AlertDescription>
        </Alert>
      )}

      {/* Cho người dùng THẤY hệ thống hiểu gì trước khi Enter — không bao giờ ghi ngầm */}
      {!many && one && (one.chips.length > 0 || one.unknown.length > 0) && (
        <div className="flex flex-wrap items-center gap-1">
          {one.chips.map((c) => (
            <Badge key={c.token + c.kind} variant={c.kind === "priority" ? "warning" : c.kind === "due" ? "outline" : "secondary"} className="text-[11px] px-1.5 py-0.5 h-4.5 font-medium">
              {c.text}
            </Badge>
          ))}
          {one.unknown.map((u) => (
            <Badge key={u.token} variant="outline" className="text-[11px] px-1.5 py-0.5 h-4.5 font-medium text-muted-foreground" title={`${u.token}: ${u.reason} — giữ nguyên trong tiêu đề`}>
              {u.token} · {u.reason}
            </Badge>
          ))}
        </div>
      )}

      {suggest && suggest.items.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-xs text-muted-foreground">Gợi ý:</span>
          {suggest.items.map((it) => (
            <Button key={it.key} type="button" variant="outline" size="sm" className="h-5 px-2 text-[11px] font-medium" onClick={() => applySuggest(it.insert)}>
              {it.label}
            </Button>
          ))}
        </div>
      )}

      {progress && <Progress value={(progress.done / progress.total) * 100} className="h-1" />}

      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {busy ? (
            <span className="inline-flex items-center gap-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              {progress ? `Đang tạo ${progress.done}/${progress.total}…` : "Đang tạo…"}
            </span>
          ) : (
            <>
              <kbd className="px-1 rounded border bg-background font-mono text-[11px]">Enter</kbd> tạo ·{" "}
              <kbd className="px-1 rounded border bg-background font-mono text-[11px]">Esc</kbd> đóng · gõ{" "}
              <span className="font-mono text-foreground">@người #nhãn !cao 4h t6 ~react&gt;=3</span>
            </>
          )}
        </span>
        <Button
          variant="link"
          size="sm"
          className="h-5 px-0 text-xs font-medium"
          disabled={busy}
          onClick={() => onOpenFull(one?.title || lines[0] || "")}
        >
          Mở đầy đủ…
        </Button>
      </div>
    </div>
  );
}

function Column({
  col,
  tasks,
  sortableId,
  dense,
  showWip,
  canAdd,
  projectId,
  projectKey,
  columns,
  onOpen,
  onMove,
  onClaim,
  members,
  selfId,
  onPatch,
  onAssign,
  onDuplicate,
  onAskDelete,
  onAddTask,
  focusedId,
  orderedIds,
  menuTaskId,
  onMenuOpenChange,
  composerOpen,
  onCloseComposer,
  onQuickCreate,
  onOpenFull,
  dicts,
  currentUserId,
  canEdit,
}: {
  col: BoardColumn;
  tasks: TaskListItem[];
  /** Duy nhất theo hàng + cột — mỗi swimlane là một vùng sắp xếp riêng. */
  sortableId: string;
  /** Khi nhóm thành nhiều hàng, cột thấp lại cho trang khỏi dài lê thê. */
  dense: boolean;
  /** Khi đang nhóm, WIP là của CẢ cột chứ không của từng hàng → chỉ hiện ở chế độ không nhóm. */
  showWip: boolean;
  canAdd: boolean;
  projectId: string;
  projectKey: string;
  columns: BoardColumn[];
  onOpen: (t: TaskListItem) => void;
  onMove: (t: TaskListItem, colId: string) => void;
  onClaim?: (t: TaskListItem) => void;
  members: ProjectDetail["members"];
  selfId?: string;
  onPatch: (t: TaskListItem, patch: Record<string, unknown>, what: string) => void;
  onAssign: (t: TaskListItem, userIds: string[], what: string) => void;
  onDuplicate: (t: TaskListItem) => void;
  onAskDelete: (t: TaskListItem) => void;
  onAddTask?: (colId: string) => void;
  focusedId: string | null;
  orderedIds: string[];
  menuTaskId: string | null;
  onMenuOpenChange: (taskId: string | null) => void;
  composerOpen: boolean;
  onCloseComposer: () => void;
  onQuickCreate: (items: QuickParseResult[]) => Promise<void>;
  onOpenFull: (title: string) => void;
  dicts: QuickParseDicts;
  currentUserId?: string;
  canEdit: boolean;
}) {
  const sel = useWorkSelection();
  const { selectedTaskId } = useWorkDetail();
  const isOverWip = showWip && col.wipLimit != null && tasks.length > col.wipLimit;
  const isAtLimit = showWip && col.wipLimit != null && tasks.length === col.wipLimit;
  return (
    <div
      className={cn(
        "flex flex-col rounded-xl border bg-muted/25 transition-all p-3",
        dense ? "min-h-[120px]" : "min-h-[520px]",
        isOverWip
          ? "border-destructive ring-1 ring-destructive/40 bg-destructive/5"
          : isAtLimit
            ? "border-warning/70 bg-warning/5"
            : "border-border/70",
      )}
    >
      <div className="flex items-center justify-between pb-3 mb-3 border-b border-border/50">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">{col.name}</h3>
          <Badge
            variant={isOverWip ? "destructive" : isAtLimit ? "warning" : "secondary"}
            className="font-mono text-xs tabular-nums px-1.5 py-0"
            title={col.wipLimit ? `Giới hạn WIP: ${col.wipLimit}` : undefined}
          >
            {tasks.length}
            {showWip && col.wipLimit != null ? `/${col.wipLimit}` : ""}
          </Badge>
        </div>
        {isOverWip && (
          <div className="flex items-center gap-1 text-[11px] font-medium text-destructive" title="Vượt giới hạn WIP">
            <AlertTriangle className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">Vượt WIP</span>
          </div>
        )}
        {!isOverWip && isAtLimit && (
          <div className="flex items-center gap-1 text-[11px] font-medium text-warning" title="Đã đạt giới hạn WIP">
            <AlertTriangle className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">Đầy WIP</span>
          </div>
        )}
      </div>
      <SortableContext id={sortableId} items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
        <div className={cn("flex flex-col gap-2.5 flex-1", dense ? "min-h-[60px]" : "min-h-[100px]")}>
          {tasks.map((task) => (
            <div key={task.id} className="group relative">
              <SortableTaskItem
                task={task}
                projectKey={projectKey}
                onClick={onOpen}
                onClaim={onClaim}
                currentUserId={currentUserId}
                isFocused={focusedId === task.id}
                isSelected={sel.isSelected(task.id) || selectedTaskId === task.id}
                disabled={!canEdit}
              />
              {canEdit && (
                <div
                  className={cn(
                    "absolute top-2 left-2 z-10 transition-opacity",
                    sel.active || focusedId === task.id ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                  )}
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <Checkbox
                    aria-label={`Chọn ${taskKeyOf(projectKey, task)}`}
                    className="bg-background"
                    checked={sel.isSelected(task.id)}
                    onClick={(e) => sel.toggle(task.id, orderedIds, (e as React.MouseEvent).shiftKey)}
                  />
                </div>
              )}
              {canEdit && (
                <div
                  className={cn(
                    "absolute top-2 right-2 flex items-center gap-1 transition-opacity",
                    focusedId === task.id ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                  )}
                >
                  {/* Mở thẳng trang chi tiết, không phải qua modal rồi bấm thêm lần nữa */}
                  <Button
                    asChild
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 rounded bg-background/90 shadow-xs hover:bg-muted"
                    aria-label={`Mở trang chi tiết ${taskKeyOf(projectKey, task)}`}
                    title="Mở trang chi tiết (Ctrl+click để mở tab mới)"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Link href={`/projects/${projectId}/tasks/${taskKeyOf(projectKey, task)}`}>
                      <Maximize2 className="h-3.5 w-3.5" />
                    </Link>
                  </Button>
                  <DropdownMenu open={menuTaskId === task.id ? true : undefined} onOpenChange={(o) => !o && menuTaskId === task.id && onMenuOpenChange(null)}>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" className="h-6 w-6 rounded bg-background/90 shadow-xs hover:bg-muted" onClick={(e) => e.stopPropagation()} aria-label="Tuỳ chọn thẻ">
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-56 text-xs" onClick={(e) => e.stopPropagation()}>
                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger className="text-xs gap-2">
                          <UserPlus className="h-3.5 w-3.5" /> Giao cho
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="text-xs">
                          {selfId && (
                            <DropdownMenuItem onClick={() => onAssign(task, [selfId], "Đã giao cho tôi")}>Giao cho tôi</DropdownMenuItem>
                          )}
                          {members.map((m) => (
                            <DropdownMenuItem key={m.id} onClick={() => onAssign(task, [m.id], `Đã giao cho ${m.shortName ?? m.fullName}`)}>
                              {m.fullName}
                            </DropdownMenuItem>
                          ))}
                          {task.assignees.length > 0 && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => onAssign(task, [], "Đã bỏ giao")}>Bỏ giao</DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>

                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger className="text-xs gap-2">
                          <Flag className="h-3.5 w-3.5" /> Đặt ưu tiên
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="text-xs">
                          {(["LOW", "MEDIUM", "HIGH", "URGENT"] as const).map((p) => (
                            <DropdownMenuItem key={p} disabled={task.priority === p} onClick={() => onPatch(task, { priority: p }, "Đã đổi ưu tiên")}>
                              <PriorityBadge priority={p} />
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>

                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger className="text-xs gap-2">
                          <CalendarDays className="h-3.5 w-3.5" /> Đặt hạn
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="text-xs">
                          {DUE_PRESETS.map((d) => (
                            <DropdownMenuItem key={d.label} onClick={() => onPatch(task, { dueDate: d.value() }, `Đã đặt hạn ${d.label.toLowerCase()}`)}>
                              {d.label}
                            </DropdownMenuItem>
                          ))}
                          {task.dueDate && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => onPatch(task, { dueDate: null }, "Đã bỏ hạn")}>Bỏ hạn</DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>

                      <DropdownMenuSeparator />
                      <DropdownMenuLabel className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Chuyển sang cột</DropdownMenuLabel>
                      {columns
                        .filter((c) => c.id !== task.columnId)
                        .map((c) => (
                          <DropdownMenuItem key={c.id} onClick={() => onMove(task, c.id)}>
                            {c.name}
                          </DropdownMenuItem>
                        ))}

                      <DropdownMenuSeparator />
                      <DropdownMenuItem onClick={() => onOpen(task)}>Xem chi tiết</DropdownMenuItem>
                      <DropdownMenuItem className="gap-2" onClick={() => onDuplicate(task)}>
                        <Copy className="h-3.5 w-3.5" /> Nhân bản
                      </DropdownMenuItem>
                      <DropdownMenuItem className="gap-2 text-destructive focus:text-destructive" onClick={() => onAskDelete(task)}>
                        <Trash2 className="h-3.5 w-3.5" /> Xoá công việc
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
            </div>
          ))}
          {tasks.length === 0 && (
            <div className={cn("flex flex-1 items-center justify-center border border-dashed border-border/60 rounded-lg text-xs text-muted-foreground", dense ? "p-2 text-[11px]" : "p-6")}>
              Kéo thẻ vào đây
            </div>
          )}
          {canEdit && canAdd && (
            <div className="mt-auto pt-2">
              <AnimatePresence mode="wait">
                {composerOpen ? (
                  <motion.div
                    key="composer"
                    variants={accordionExpand}
                    initial="collapsed"
                    animate="expanded"
                    exit="collapsed"
                  >
                    <ColumnComposer
                      columnName={col.name}
                      dicts={dicts}
                      onCreate={onQuickCreate}
                      onOpenFull={onOpenFull}
                      onClose={onCloseComposer}
                    />
                  </motion.div>
                ) : (
                  <motion.div
                    key="btn"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.1 }}
                  >
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onAddTask?.(col.id)}
                      className="w-full justify-start text-xs text-muted-foreground hover:text-foreground hover:bg-background/80 border border-dashed border-border/50 hover:border-border h-8 gap-1.5 rounded-lg transition-colors"
                    >
                      <Plus className="h-3.5 w-3.5" /> Thêm việc
                    </Button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </div>
      </SortableContext>
    </div>
  );
}
