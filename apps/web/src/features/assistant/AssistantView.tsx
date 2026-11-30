"use client";

import * as React from "react";
import { motion } from "framer-motion";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  Bot,
  Check,
  Code,
  Copy,
  Keyboard,
  Layers,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  PanelLeftClose,
  PanelRightClose,
  Pencil,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { UserAvatar } from "@/components/app/UserAvatar";
import type { DraftPatch, QueryResult, ValidationResult } from "@smarttask/shared";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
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
import { EmptyState } from "@/components/app/EmptyState";
import { ErrorState } from "@/components/app/ErrorState";
import { ShortcutsDialog } from "@/components/app/ShortcutsDialog";
import { describeError, isApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useSkills, useSprints } from "@/lib/hooks/queries";
import { useCurrentProject } from "@/lib/hooks/use-project";
import { useModKey } from "@/lib/hooks/use-mod-key";
import type { ChatMessageView, ChatSessionView, ProposalView } from "@/lib/types";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { ActionCard, parseAction } from "./ActionCard";
import { DraftRail } from "./DraftRail";
import { useTasks } from "@/features/board/hooks";
import { ACTION_LABEL, fmtDate, makeResolver } from "./codes";
import { ThinkingDots, TypewriterText } from "./Typing";
import { QueryResultCard } from "./QueryBlocks";
import {
  aiKeys,
  useApplyProposal,
  useAssistantRealtime,
  useChatTurn,
  usePatchItem,
  useChatModelLabel,
  useQuota,
  useRejectProposal,
  useSessionDetail,
  useSessionMutations,
  useSessions,
} from "./hooks";

const QUICK_PROMPTS = [
  "Phân rã yêu cầu: xây dựng chức năng quên mật khẩu qua email (gửi link 15 phút, đặt mật khẩu mới, khoá sau 5 lần sai)",
  "Ai đang quá tải tuần này? Gỡ bớt việc cho người đó",
  "Sprint này có kịp không? Vì sao?",
  "Tạo 3 task kiểm thử E2E cho màn đăng nhập, giao người còn trống giờ",
];

const SLASH_COMMANDS = [
  {
    cmd: "/decompose",
    label: "Phân rã yêu cầu",
    description: "Phân rã User Story thành danh sách công việc WBS",
    prompt: "Phân rã yêu cầu: ",
  },
  {
    cmd: "/assign",
    label: "Gợi ý phân công",
    description: "Đề xuất giao việc tối ưu theo kỹ năng và giờ trống",
    prompt: "Gợi ý phân công công việc theo ma trận kỹ năng",
  },
  {
    cmd: "/rebalance",
    label: "Cân bằng tải",
    description: "Đề xuất san sẻ công việc cho thành viên đang quá tải",
    prompt: "Ai đang quá tải? Gỡ bớt việc và san sẻ tải",
  },
  {
    cmd: "/explain",
    label: "Phân tích rủi ro",
    description: "Đánh giá tiến độ sprint và rủi ro trễ hạn",
    prompt: "Sprint này có kịp không? Vì sao?",
  },
];

/** Trang Trợ lý AI (docs 12 §6): thanh lịch sử bung trực tiếp bên trái (kiểu ChatGPT/Gemini) · giữa khung chat · phải rail bản nháp */
export function AssistantView() {
  const project = useCurrentProject();
  const mod = useModKey();
  const auth = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const qc = useQueryClient();
  const initialPrompt = searchParams.get("prompt") ?? searchParams.get("initialPrompt");
  const initialSession = searchParams.get("session");

  const [showArchived, setShowArchived] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const [activeSessionId, setActiveSessionId] = React.useState<string | null>(initialSession);
  const [input, setInput] = React.useState(initialPrompt ?? "");
  // Desktop: thanh lịch sử bung trực tiếp bên trái như ChatGPT/Gemini; Mobile: mở Sheet
  const [historyOpen, setHistoryOpen] = React.useState(true);
  const [historySheet, setHistorySheet] = React.useState(false);
  const [railOpen, setRailOpen] = React.useState(true);
  const [railSheet, setRailSheet] = React.useState(false);
  const [versionConflict, setVersionConflict] = React.useState(false);
  const [highlightApply, setHighlightApply] = React.useState(false);
  const [highlightedKeys, setHighlightedKeys] = React.useState<Set<string>>(new Set());
  const [deleteId, setDeleteId] = React.useState<string | null>(null);
  const [rename, setRename] = React.useState<{ id: string; title: string } | null>(null);
  const [isEditingTitle, setIsEditingTitle] = React.useState(false);
  const [editTitleText, setEditTitleText] = React.useState("");
  const [turnError, setTurnError] = React.useState<{ code: string; message: string } | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);
  const [selectedSlashIndex, setSelectedSlashIndex] = React.useState(0);
  const [slashDismissed, setSlashDismissed] = React.useState(false);

  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const itemRefs = React.useRef<Record<string, HTMLDivElement | null>>({});
  const toggleHistory = React.useCallback(() => {
    if (window.matchMedia("(min-width: 1280px)").matches) {
      setHistoryOpen((v) => !v);
    } else {
      setHistorySheet((v) => !v);
    }
  }, []);
  /** Nút "Xem và duyệt" trong bong bóng chat: màn hẹp mở Sheet bản nháp, màn rộng bung rail bên phải rồi cuộn tới mục và nháy sáng */
  const showDrafts = React.useCallback((keys: string[]) => {
    if (!window.matchMedia("(min-width: 1024px)").matches) setRailSheet(true);
    else setRailOpen(true);
    setHighlightedKeys(new Set(keys));
    setTimeout(() => keys[0] && itemRefs.current[keys[0]]?.scrollIntoView({ behavior: "smooth", block: "center" }), 250);
    setTimeout(() => setHighlightedKeys(new Set()), 1500);
  }, []);
  const endRef = React.useRef<HTMLDivElement>(null);

  const sessionsQuery = useSessions(project.id, showArchived);
  // Lượt đang chạy trên server: tin cuối của phiên là của người dùng và mới gửi trong 5 phút
  const [awaitingReply, setAwaitingReply] = React.useState(false);
  const detail = useSessionDetail(activeSessionId, awaitingReply);
  const sprintsQuery = useSprints(project.id);
  const skillsQuery = useSkills(project.workspaceId);
  const quota = useQuota(project.workspaceId);
  // Nhãn model hiển thị = model của lượt gần nhất (server quyết định theo cấu hình AI của workspace/.env)
  const [lastModel, setLastModel] = React.useState<string | null>(null);
  const configuredModel = useChatModelLabel(project.workspaceId);
  const tasksQuery = useTasks(project.id, {});
  // Chỉ tin trợ lý vừa trả về mới chạy hiệu ứng gõ; mở lại phiên cũ thì hiện ngay
  const [typingMessageId, setTypingMessageId] = React.useState<string | null>(null);
  /**
   * Hàng đợi tin nhắn lạc quan (Optimistic UI): hiển thị ngay 0ms khi người dùng bấm gửi
   * (kể cả phiên mới chưa có tin nào). Nếu rớt mạng / lỗi server → làm mờ + hiện nút Thử lại,
   * giữ nguyên clientId (clientMessageId) để tránh double-book khi retry.
   */
  const [optimisticMsgs, setOptimisticMsgs] = React.useState<
    Array<{
      clientId: string;
      sessionId: string | null;
      text: string;
      selectedCode?: string;
      status: "sending" | "failed";
      errorCode?: string;
      errorMessage?: string;
      createdAt: string;
    }>
  >([]);
  /** Khoá đồng bộ chống nhấn Enter/click đúp trong cùng 1 tick (anti double-book) */
  const sendingClientIdRef = React.useRef<string | null>(null);
  // Lượt đang chạy trên server: tin cuối của phiên là của người dùng và mới gửi trong 5 phút
  const sessionMut = useSessionMutations(project.id);
  const turn = useChatTurn(project.id, project.workspaceId);
  const apply = useApplyProposal(activeSessionId);
  const reject = useRejectProposal(activeSessionId);
  const patchItem = usePatchItem(activeSessionId);
  useAssistantRealtime(project.id, activeSessionId);

  const sessions = React.useMemo(
    () => (sessionsQuery.data ?? []).filter((s) => !search || (s.title ?? "").toLowerCase().includes(search.toLowerCase())),
    [sessionsQuery.data, search]
  );
  const messages = React.useMemo(() => detail.data?.messages ?? [], [detail.data]);
  const proposals = React.useMemo(() => detail.data?.proposals ?? [], [detail.data]);
  const visibleOptimistic = React.useMemo(
    () => optimisticMsgs.filter((m) => m.sessionId === activeSessionId),
    [optimisticMsgs, activeSessionId],
  );
  const hasSendingOptimistic = visibleOptimistic.some((m) => m.status === "sending");
  const sprints = React.useMemo(() => (sprintsQuery.data ?? []).map((s) => ({ id: s.id, name: s.name })), [sprintsQuery.data]);
  const activeSprintId = project.activeSprint?.id;
  const busy = turn.isPending || hasSendingOptimistic || apply.isPending || reject.isPending || patchItem.isPending;
  // Sau khi F5 / quay lại màn: server vẫn đang chạy lượt nếu tin cuối là của người dùng
  React.useEffect(() => {
    const last = messages[messages.length - 1];
    const waiting =
      !!last && last.role === "USER" && Date.now() - new Date(last.createdAt).getTime() < 5 * 60_000;
    setAwaitingReply(waiting);
  }, [messages]);
  const openDrafts = proposals.reduce((n, p) => n + p.items.filter((i) => i.status === "DRAFT").length, 0);

  // Tự mở rail bản nháp khi phiên có bản nháp chờ duyệt
  React.useEffect(() => {
    if (openDrafts > 0) setRailOpen(true);
  }, [openDrafts]);

  // Ctrl/Super + H đóng/mở thanh Lịch sử bên trái, ? mở bảng phím tắt.
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "h" || e.key === "H")) {
        e.preventDefault();
        toggleHistory();
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isInput = tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement | null)?.isContentEditable;
      if (!isInput && e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleHistory]);

  // Chưa chọn phiên → chọn phiên gần nhất khi danh sách về
  React.useEffect(() => {
    if (!activeSessionId && sessionsQuery.data?.length) setActiveSessionId(sessionsQuery.data[0].id);
  }, [activeSessionId, sessionsQuery.data]);

  // "Bám đáy": chữ AI gõ dần ra, thẻ/bảng hiện dần sau đó làm nội dung CAO DẦN — trước đây chỉ cuộn một lần khi có tin
  // mới nên người dùng phải tự kéo xuống. Đang ở cuối thì tự cuộn theo; đã cuộn lên đọc tin cũ thì không giật xuống.
  const scrollRootRef = React.useRef<HTMLDivElement>(null);
  const pinnedRef = React.useRef(true);
  const [showJump, setShowJump] = React.useState(false);
  const viewportOf = () => scrollRootRef.current?.querySelector<HTMLDivElement>("[data-radix-scroll-area-viewport]") ?? null;
  const toBottom = React.useCallback((smooth = false) => {
    const v = viewportOf();
    if (!v) return;
    pinnedRef.current = true;
    setShowJump(false);
    v.scrollTo({ top: v.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);
  React.useEffect(() => {
    const v = viewportOf();
    const content = v?.firstElementChild;
    if (!v || !content) return;
    const onScroll = () => {
      const near = v.scrollHeight - v.scrollTop - v.clientHeight < 80;
      pinnedRef.current = near;
      if (near) setShowJump(false);
    };
    const ro = new ResizeObserver(() => {
      if (pinnedRef.current) v.scrollTop = v.scrollHeight;
      else setShowJump(true);
    });
    v.addEventListener("scroll", onScroll, { passive: true });
    ro.observe(content);
    return () => {
      v.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [activeSessionId, detail.isPending]);
  // Mở phiên khác → xuống cuối; gửi tin → luôn xuống cuối (người vừa gõ muốn thấy câu trả lời)
  React.useEffect(() => toBottom(), [activeSessionId, detail.isPending, toBottom]);
  React.useEffect(() => {
    if (turn.isPending) toBottom(true);
  }, [turn.isPending, toBottom]);

  const reloadProposals = React.useCallback(async () => {
    setVersionConflict(false);
    if (activeSessionId) await qc.invalidateQueries({ queryKey: aiKeys.session(activeSessionId) });
  }, [activeSessionId, qc]);

  const onServerError = (e: unknown, fallback = "Thao tác thất bại") => {
    const { code, message } = describeError(e);
    if (code === "PROPOSAL_VERSION_CONFLICT") {
      setVersionConflict(true);
      return;
    }
    if (code === "AI_TURN_IN_PROGRESS") {
      toast.warning("Phiên này đang có một lượt chưa xong — đợi vài giây rồi gửi lại", { description: "409 AI_TURN_IN_PROGRESS" });
      return;
    }
    if (code === "AI_QUOTA_EXCEEDED") {
      const d = isApiError(e) ? e.detail<{ used: number; limit: number; resetsAt: string }>() : undefined;
      toast.error(`Hết hạn mức AI hôm nay${d ? ` (${d.used}/${d.limit})` : ""}`, { description: d?.resetsAt ? `Mở lại lúc ${fmtDate(d.resetsAt)}` : "429 AI_QUOTA_EXCEEDED" });
      return;
    }
    if (code === "PROPOSAL_VALIDATION_FAILED") {
      toast.error("Bản nháp chưa qua kiểm tra — xem lỗi trên thẻ rồi sửa lại", { description: message });
      void reloadProposals();
      return;
    }
    toast.error(fallback, { description: `${code}: ${message}` });
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setInput(val);
    if (!val.startsWith("/")) {
      setSlashDismissed(false);
    }
    setSelectedSlashIndex(0);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      const nextH = Math.min(Math.max(textareaRef.current.scrollHeight, 40), 144);
      textareaRef.current.style.height = `${nextH}px`;
    }
  };

  const dispatchTurn = (entry: {
    clientId: string;
    sessionId: string | null;
    text: string;
    selectedCode?: string;
  }) => {
    if (sendingClientIdRef.current) return;
    sendingClientIdRef.current = entry.clientId;
    setTurnError(null);
    toBottom(true);

    turn.mutate(
      {
        sessionId: entry.sessionId ?? undefined,
        text: entry.text,
        selectedCode: entry.selectedCode,
        sprintId: activeSprintId,
        clientMessageId: entry.clientId,
      },
      {
        onSuccess: (res) => {
          sendingClientIdRef.current = null;
          setOptimisticMsgs((prev) => prev.filter((m) => m.clientId !== entry.clientId));
          setTypingMessageId(res.message.id);
          if (res.usage?.model) setLastModel(`${res.usage.provider} · ${res.usage.model}`);
          if (!activeSessionId) setActiveSessionId(res.sessionId);
          // Phiên tạo bằng nút "Phiên mới" chưa có tên → đặt theo tin đầu
          if (!res.session.title) sessionMut.patch.mutate({ id: res.sessionId, title: entry.text.slice(0, 80) });
          const a = res.action;
          if (a.type === "CHAT_RESPONSE" && a.suggestApply) {
            setHighlightApply(true);
            setTimeout(() => setHighlightApply(false), 4000);
          }
          const appliedHighlightKeys = [
            ...(res.batchMeta?.appliedKeys ?? []),
            ...(a.type === "UPDATE_TASK_DRAFT" && !a.targetTask
              ? [
                  ...(a.targetDraftKey ? [a.targetDraftKey] : []),
                  ...(a.targetDraftKeys ?? []),
                  ...(a.updates?.flatMap((u) => u.targetDraftKeys ?? (u.draftKey ? [u.draftKey] : [])) ?? []),
                ]
              : []),
          ];
          const uniqueKeys = [...new Set(appliedHighlightKeys)];
          if (uniqueKeys.length > 0) {
            setHighlightedKeys(new Set(uniqueKeys));
            setTimeout(() => itemRefs.current[uniqueKeys[0]]?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
            setTimeout(() => setHighlightedKeys(new Set()), 1500);
          }
          if (res.validation && !res.validation.ok) {
            toast.warning(`Đề xuất có ${res.validation.errors.length} lỗi kiểm tra — xem trên thẻ`, { description: res.validation.errors[0]?.message });
          }
        },
        onError: (e) => {
          sendingClientIdRef.current = null;
          const { code, message } = describeError(e);
          const friendly =
            code === "NETWORK_ERROR" || !code
              ? "Sự cố kết nối mạng — kiểm tra mạng rồi bấm Thử lại"
              : message || "Không thể kết nối tới máy chủ AI";
          // Giữ tin nhắn người dùng ở trạng thái mờ + nút Thử lại thay vì xoá mất (tránh double-book khi retry)
          setOptimisticMsgs((prev) =>
            prev.map((m) =>
              m.clientId === entry.clientId
                ? { ...m, status: "failed", errorCode: code, errorMessage: friendly }
                : m,
            ),
          );
          if (code === "AI_PROVIDER_UNAVAILABLE" || code === "AI_RESPONSE_INVALID" || code === "AI_PURPOSE_DISABLED") {
            setTurnError({ code, message });
            return;
          }
          onServerError(e, "Có sự cố khi gửi tin nhắn");
        },
      },
    );
  };

  const send = (text: string, selectedCode?: string) => {
    const t = text.trim();
    if (!t || busy || sendingClientIdRef.current) return;
    const clientId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const entry = {
      clientId,
      sessionId: activeSessionId,
      text: t,
      selectedCode,
      status: "sending" as const,
      createdAt: new Date().toISOString(),
    };
    setInput("");
    setSlashDismissed(false);
    setSelectedSlashIndex(0);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
    setOptimisticMsgs((prev) => [...prev, entry]);
    dispatchTurn(entry);
  };

  const retryOptimistic = (clientId: string) => {
    if (busy || sendingClientIdRef.current) return;
    const target = optimisticMsgs.find((m) => m.clientId === clientId && m.status === "failed");
    if (!target) return;
    // Giữ nguyên clientId cũ khi retry để server trả idempotent nếu lượt trước thực chất đã ghi DB
    setOptimisticMsgs((prev) =>
      prev.map((m) =>
        m.clientId === clientId
          ? { ...m, status: "sending", errorCode: undefined, errorMessage: undefined }
          : m,
      ),
    );
    dispatchTurn({
      clientId: target.clientId,
      sessionId: target.sessionId,
      text: target.text,
      selectedCode: target.selectedCode,
    });
  };

  const dismissOptimistic = (clientId: string) => {
    setOptimisticMsgs((prev) => prev.filter((m) => m.clientId !== clientId));
  };

  const onApply = (proposal: ProposalView, draftKeys?: string[]) =>
    apply.mutate(
      { proposalId: proposal.id, draftKeys, version: proposal.version },
      {
        onSuccess: (res) => {
          setVersionConflict(false);
          const keys = res.createdTasks.map((t) => t.key).join(", ");
          toast.success(res.createdTasks.length ? `Đã tạo/cập nhật ${res.createdTasks.length} công việc: ${keys}` : "Đã duyệt", { description: "Nguồn: AI · thẻ chuyển xanh lá" });
        },
        onError: (e) => onServerError(e, "Không duyệt được"),
      },
    );

  const onReject = (proposal: ProposalView, draftKeys?: string[]) =>
    reject.mutate({ proposalId: proposal.id, draftKeys }, { onSuccess: () => toast.success(draftKeys ? `Đã bỏ ${draftKeys.join(", ")}` : "Đã huỷ đề xuất"), onError: (e) => onServerError(e, "Không huỷ được") });

  const onPatch = (proposal: ProposalView, draftKey: string, patch: DraftPatch) =>
    patchItem.mutate(
      { proposalId: proposal.id, draftKey, patch, version: proposal.version },
      {
        onSuccess: (res) => {
          setVersionConflict(false);
          const v = res.validation;
          if (v && !v.ok) toast.warning(`Đã lưu nhưng còn ${v.errors.length} lỗi kiểm tra`, { description: v.errors[0]?.message });
          else toast.success(`Đã sửa ${draftKey}`);
        },
        onError: (e) => onServerError(e, "Không sửa được"),
      },
    );

  const activeSession = detail.data?.session ?? sessions.find((s) => s.id === activeSessionId) ?? null;
  const skills = React.useMemo(() => (skillsQuery.data ?? []).map((s) => ({ id: s.id, name: s.name })), [skillsQuery.data]);
  // Danh sách việc để đổi mã nội bộ (t4) sang "ST-4 · tiêu đề"; dùng chung cache với màn Công việc
  const taskRefs = React.useMemo(
    () => (tasksQuery.data ?? []).map((t) => ({ id: t.id, number: t.number, title: t.title })),
    [tasksQuery.data],
  );
  const resolver = React.useMemo(
    () => makeResolver(proposals[proposals.length - 1]?.codeMap, project.members, sprints, skills, taskRefs, project.key),
    [proposals, project.members, sprints, skills, taskRefs, project.key],
  );
  const resolverByMessageId = React.useMemo(() => {
    const map = new Map<string, ReturnType<typeof makeResolver>>();
    for (const pr of proposals) {
      if (pr.messageId && pr.codeMap) {
        map.set(
          pr.messageId,
          makeResolver(pr.codeMap, project.members, sprints, skills, taskRefs, project.key),
        );
      }
    }
    return map;
  }, [proposals, project.members, sprints, skills, taskRefs, project.key]);

  const handleStartRename = () => {
    if (activeSession) {
      setEditTitleText(activeSession.title ?? "");
      setIsEditingTitle(true);
    }
  };

  const handleSaveRename = () => {
    if (editTitleText.trim() && activeSession && editTitleText.trim() !== activeSession.title) {
      sessionMut.patch.mutate({ id: activeSession.id, title: editTitleText.trim() });
    }
    setIsEditingTitle(false);
  };

  const createNewSession = () =>
    sessionMut.create.mutate(undefined, {
      onSuccess: (s) => {
        setActiveSessionId(s.id);
        setHistorySheet(false);
      },
      onError: (e) => onServerError(e),
    });

  const sidebar = (
    <SessionSidebar
      sessions={sessions}
      loading={sessionsQuery.isPending}
      error={sessionsQuery.isError ? describeError(sessionsQuery.error) : null}
      onRetry={() => sessionsQuery.refetch()}
      activeId={activeSessionId}
      onSelect={(id) => {
        setActiveSessionId(id);
        setVersionConflict(false);
        setHistorySheet(false);
      }}
      onCreate={createNewSession}
      onCollapse={() => setHistoryOpen(false)}
      onToggleArchive={(s) => sessionMut.patch.mutate({ id: s.id, archived: !s.archivedAt }, { onError: (e) => onServerError(e) })}
      onRename={(s) => setRename({ id: s.id, title: s.title ?? "" })}
      onDelete={(s) => setDeleteId(s.id)}
      search={search}
      onSearch={setSearch}
      showArchived={showArchived}
      onToggleArchived={() => setShowArchived((v) => !v)}
      mod={mod}
    />
  );

  const renderRail = (hideHeader = false) => (
    <DraftRail
      projectId={project.id}
      proposals={proposals}
      members={project.members}
      sprints={sprints}
      skills={skills}
      tasks={taskRefs}
      projectKey={project.key}
      busy={busy}
      versionConflict={versionConflict}
      onReload={() => void reloadProposals()}
      onApply={onApply}
      onReject={onReject}
      onPatch={onPatch}
      highlightApply={highlightApply}
      highlightedKeys={highlightedKeys}
      itemRefs={itemRefs}
      hideHeader={hideHeader}
    />
  );

  const showSlashSuggestions = input.startsWith("/") && !slashDismissed && !input.includes("\n");
  const filteredCommands = SLASH_COMMANDS.filter((c) =>
    c.cmd.toLowerCase().startsWith(input.toLowerCase().split(" ")[0])
  );

  return (
    <div className="flex flex-col h-[calc(100dvh-5.5rem)] min-h-[480px] gap-3 w-full max-w-full overflow-x-hidden">
      {/* Top action/info bar */}
      <div className="flex items-start sm:items-center justify-between gap-2 sm:gap-4 flex-wrap shrink-0">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Bot className="h-5 w-5 text-info shrink-0" />
            <h1 className="text-base sm:text-lg font-semibold tracking-tight">Trợ lý AI · {project.key}</h1>
            <Badge variant="outline" className="text-[11px] px-1.5 py-0.5 font-mono gap-1 text-muted-foreground border-border/70 max-w-full">
              <Sparkles className="h-2.5 w-2.5 text-info shrink-0" />
              <span className="truncate max-w-[180px] sm:max-w-none">{lastModel ?? configuredModel ?? "model theo cấu hình"}</span>
            </Badge>
            <Badge variant={quota.data && quota.data.remaining <= 3 ? "warning" : "secondary"} className="text-[11px] px-1.5 py-0.5 font-mono">
              {quota.data ? `${quota.data.used}/${quota.data.limit}` : "7/20"} lượt hôm nay
            </Badge>
          </div>
          <p className="text-xs sm:text-[13px] text-foreground/80 font-normal hidden sm:block">
            Hội thoại đa lượt · hệ thống tự giải tham chiếu và đồng bộ bản nháp bên phải · duyệt để tạo công việc thật.
          </p>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2 shrink-0">
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs gap-1.5 border-info/30 text-info hover:bg-info/10"
            onClick={() => router.push(`/settings?tab=ai&ws=${project.workspaceId}`)}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Cấu hình AI</span>
          </Button>

          {/* Nút nổi mở bản nháp trên màn hình < 1024px */}
          <Button variant="outline" size="sm" className="lg:hidden h-8 text-xs gap-1.5 border-info/40 text-info" onClick={() => setRailSheet(true)}>
            <Layers className="h-3.5 w-3.5" /> Bản nháp ({openDrafts})
          </Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 flex gap-3 overflow-hidden w-full max-w-full">
        {/* Thanh Lịch sử chat bung trực tiếp bên trái trên Desktop rộng (>= 1280px); dưới 1280px mở bằng Sheet để không ép khung chat */}
        <aside
          aria-label="Lịch sử phiên chat"
          className={cn(
            "hidden xl:flex shrink-0 flex-col rounded-xl bg-card/85 overflow-hidden transition-all duration-200 ease-in-out",
            historyOpen
              ? "w-[248px] 2xl:w-[276px] border border-border/80 shadow-xs opacity-100"
              : "w-0 border-0 opacity-0 pointer-events-none -mr-3",
          )}
        >
          <div className="w-[248px] 2xl:w-[276px] h-full flex flex-col">{sidebar}</div>
        </aside>

        {/* Sheet Lịch sử phiên chat dùng trên màn hình < 1280px */}
        <Sheet open={historySheet} onOpenChange={setHistorySheet}>
          <SheetContent side="left" className="w-[min(300px,88dvw)] p-0 flex flex-col xl:hidden">
            <SheetHeader className="sr-only">
              <SheetTitle>Lịch sử phiên chat</SheetTitle>
              <SheetDescription>Danh sách các phiên chat trong dự án này</SheetDescription>
            </SheetHeader>
            <div className="flex-1 overflow-hidden pt-2">{sidebar}</div>
          </SheetContent>
        </Sheet>

        {/* Khung chat: Chiếm toàn bộ bề rộng còn lại */}
        <main className="flex-1 min-w-0 flex flex-col rounded-xl border border-border/80 bg-card/80 overflow-hidden shadow-xs">
          {/* Header khung chat */}
          <div className="p-2 px-2.5 sm:p-2.5 sm:px-3 border-b border-border/60 bg-muted/20 flex items-center justify-between gap-2 sm:gap-3 shrink-0">
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              {/* Nút bung/đóng thanh Lịch sử kiểu ChatGPT / Gemini */}
              <Button
                variant="ghost"
                size="sm"
                onClick={toggleHistory}
                className={cn(
                  "h-8 px-2 text-xs gap-1.5 shrink-0",
                  historyOpen ? "xl:hidden text-muted-foreground hover:text-foreground" : "text-foreground hover:bg-muted/80",
                )}
                title={`${historyOpen ? "Ẩn" : "Mở"} thanh lịch sử chat (${mod}+H)`}
              >
                <PanelLeft className="h-4 w-4 text-info" />
                <span className="text-xs font-medium hidden xs:inline sm:inline">Lịch sử</span>
                <Badge variant="secondary" className="text-[11px] px-1.5 py-0.5 h-4.5 font-mono">
                  {sessions.length}
                </Badge>
              </Button>

              {!historyOpen && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={createNewSession}
                  className="hidden xl:inline-flex h-8 w-8 text-muted-foreground hover:text-foreground shrink-0"
                  title="Tạo cuộc trò chuyện mới"
                >
                  <SquarePen className="h-4 w-4" />
                </Button>
              )}

              {/* Tiêu đề phiên có thể đổi tên inline */}
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                {isEditingTitle ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleSaveRename();
                    }}
                    className="flex items-center gap-1 min-w-0 flex-1"
                  >
                    <Input
                      value={editTitleText}
                      onChange={(e) => setEditTitleText(e.target.value)}
                      onBlur={handleSaveRename}
                      className="h-7 text-xs w-full max-w-[240px] sm:max-w-[320px] bg-background"
                      autoFocus
                    />
                  </form>
                ) : (
                  <button
                    type="button"
                    onClick={handleStartRename}
                    className="group flex items-center gap-1.5 hover:bg-muted/60 px-2 py-1 rounded-md cursor-pointer text-left min-w-0 max-w-full sm:max-w-[420px]"
                    title="Bấm để đổi tên cuộc trò chuyện"
                  >
                    <h3 className="text-xs font-semibold truncate text-foreground">
                      {activeSession?.title ?? (activeSessionId ? "Cuộc trò chuyện chưa đặt tên" : "Cuộc trò chuyện mới")}
                    </h3>
                    <Pencil className="h-3 w-3 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
                  </button>
                )}
              </div>
            </div>

            {/* Thông tin sprint & nút đóng/mở Bản nháp + Phím tắt */}
            <div className="flex items-center gap-1.5 shrink-0">
              <div className="text-xs text-muted-foreground hidden 2xl:block mr-1">
                {messages.length} tin · {project.activeSprint ? `sprint ${project.activeSprint.name}` : "chưa có sprint"}
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShortcutsOpen(true)}
                className="hidden sm:inline-flex h-7 px-2 text-xs gap-1.5 text-muted-foreground hover:text-foreground border-border/80 bg-background/50 shrink-0"
                title="Bảng tra cứu phím tắt (?)"
              >
                <Keyboard className="h-3.5 w-3.5 text-info" />
                <span className="hidden md:inline">Phím tắt</span>
                <kbd className="text-[11px] bg-muted border px-1.5 py-0.5 rounded font-mono">?</kbd>
              </Button>
              <Button
                variant={railOpen ? "secondary" : "outline"}
                size="sm"
                onClick={() => setRailOpen((v) => !v)}
                className="hidden lg:inline-flex h-7 px-2.5 text-xs gap-1.5 shrink-0"
                title={railOpen ? "Thu gọn cột Bản nháp" : "Mở cột Bản nháp"}
              >
                {railOpen ? <PanelRightClose className="h-3.5 w-3.5 text-info" /> : <Layers className="h-3.5 w-3.5 text-info" />}
                <span>Bản nháp</span>
                {openDrafts > 0 && (
                  <Badge variant="info" className="text-[11px] px-1.5 py-0.5 h-4.5 font-mono">
                    {openDrafts}
                  </Badge>
                )}
              </Button>
            </div>
          </div>

          {/* Vùng tin nhắn chat cuộn */}
          {/* Radix bọc nội dung trong display:table → bong bóng nở theo phần tử rộng nhất, tràn ngang ở 375px; ép về block */}
          <div className="relative flex-1 min-h-0 flex flex-col">
          <ScrollArea ref={scrollRootRef} className="flex-1 p-4 [&>[data-radix-scroll-area-viewport]>div]:!block">
            {detail.isPending && activeSessionId && visibleOptimistic.length === 0 ? (
              <div className="space-y-4 w-full px-1 sm:px-2 py-2">
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className={cn(
                      "flex gap-3 max-w-[85%] text-xs",
                      i % 2 === 1 ? "ml-auto items-end flex-row-reverse" : "mr-auto items-start flex-row"
                    )}
                  >
                    <Skeleton className="h-8 w-8 rounded-full shrink-0" />
                    <Skeleton className={cn("h-16 w-64 rounded-2xl", i % 2 === 1 ? "rounded-tr-xs" : "rounded-tl-xs")} />
                  </div>
                ))}
              </div>
            ) : detail.isError && visibleOptimistic.length === 0 ? (
              <ErrorState code={describeError(detail.error).code} message={describeError(detail.error).message} onRetry={() => detail.refetch()} />
            ) : messages.length === 0 && visibleOptimistic.length === 0 ? (
              <div className="py-8 space-y-6 max-w-lg mx-auto text-center">
                <EmptyState icon={Sparkles} title="Bắt đầu phiên làm việc với AI" description="Nhập yêu cầu phân rã, giao việc, cân bằng tải hoặc chọn câu mẫu:" />

                {/* Banner mẹo phím tắt trực quan */}
                <div className="p-2.5 rounded-lg border border-border/70 bg-muted/40 text-[11px] text-muted-foreground flex items-center justify-center gap-2 text-left">
                  <span className="text-primary font-medium flex items-center gap-1 shrink-0">
                    <Keyboard className="h-3.5 w-3.5" /> Mẹo phím:
                  </span>
                  <span>
                    Gõ <kbd className="font-mono bg-background border px-1.5 py-0.5 rounded text-[11px] text-foreground font-semibold">/</kbd> để chọn lệnh AI, dùng <kbd className="font-mono bg-background border px-1.5 py-0.5 rounded text-[11px] text-foreground font-semibold">↑↓</kbd> để duyệt, hoặc nhấn <kbd className="font-mono bg-background border px-1.5 py-0.5 rounded text-[11px] text-foreground font-semibold">?</kbd> xem danh sách phím tắt.
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-left">
                  {QUICK_PROMPTS.map((q) => (
                    <Button
                      key={q}
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => send(q)}
                      className="h-auto py-2.5 px-3 text-xs justify-start text-left whitespace-normal leading-relaxed text-muted-foreground hover:text-foreground"
                    >
                      <Sparkles className="h-3.5 w-3.5 text-info shrink-0 mr-2 mt-0.5" />
                      <span>{q}</span>
                    </Button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-4 w-full px-1 sm:px-2 py-2">
                {messages.map((m) => (
                  <MessageBubble
                    key={m.id}
                    m={m}
                    me={auth.user?.shortName ?? auth.user?.fullName ?? "Bạn"}
                    myAvatar={auth.user?.avatarUrl ?? undefined}
                    resolver={resolverByMessageId.get(m.id) ?? resolver}
                    busy={busy}
                    typing={m.id === typingMessageId}
                    projectId={project.id}
                    sessionId={activeSessionId}
                    onTypingDone={() => setTypingMessageId(null)}
                    onSelectOption={(code, label) => send(label, code)}
                    onShowDrafts={showDrafts}
                  />
                ))}
                {visibleOptimistic.map((om) => {
                  const isFailed = om.status === "failed";
                  return (
                    <div key={om.clientId} className="flex gap-3 max-w-[85%] ml-auto items-end flex-row-reverse text-xs">
                      <UserAvatar
                        name={auth.user?.shortName ?? auth.user?.fullName ?? "Bạn"}
                        avatar={auth.user?.avatarUrl ?? undefined}
                        size="default"
                        className={cn("shrink-0 mb-1 ring-1 ring-border/50 shadow-xs", isFailed && "opacity-60")}
                        showTooltip={false}
                      />
                      <div className="flex flex-col gap-1 items-end min-w-0">
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-1 flex-row-reverse">
                          <span className="font-semibold text-foreground">{auth.user?.shortName ?? auth.user?.fullName ?? "Bạn"}</span>
                          <span>·</span>
                          <span className={cn(isFailed && "text-destructive font-medium")}>
                            {isFailed ? "chưa gửi được" : "đang gửi…"}
                          </span>
                        </div>
                        <div
                          className={cn(
                            "rounded-2xl rounded-tr-xs px-4 py-3 shadow-xs text-xs leading-relaxed break-words max-w-full transition-opacity",
                            isFailed
                              ? "bg-primary/50 text-primary-foreground/85 opacity-65 border border-destructive/50"
                              : "bg-primary/90 text-primary-foreground",
                          )}
                        >
                          <p className="whitespace-pre-wrap">{om.text}</p>
                        </div>
                        {isFailed && (
                          <div className="flex items-center gap-2 flex-wrap justify-end px-1 text-[11px] text-destructive">
                            <span className="flex items-center gap-1">
                              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                              <span>{om.errorMessage ?? "Có sự cố kết nối — vui lòng thử lại"}</span>
                            </span>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() => retryOptimistic(om.clientId)}
                              className="h-6 px-2 text-[11px] gap-1 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                            >
                              <RotateCcw className="h-3 w-3" /> Thử lại
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              disabled={busy}
                              onClick={() => dismissOptimistic(om.clientId)}
                              className="h-6 w-6 text-muted-foreground hover:text-foreground"
                              title="Bỏ tin nhắn lỗi này"
                              aria-label="Bỏ tin nhắn lỗi"
                            >
                              <X className="h-3 w-3" />
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
                {(turn.isPending || hasSendingOptimistic || awaitingReply) && (
                  <div className="flex gap-3 max-w-[85%] mr-auto items-start flex-row text-xs">
                    <div className="h-8 w-8 rounded-full bg-info/10 text-info border border-info/25 flex items-center justify-center shrink-0 mt-0.5 shadow-xs">
                      <Bot className="h-4 w-4 text-info" />
                    </div>
                    <div className="flex flex-col gap-1 items-start min-w-0">
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground px-1">
                        <span>{fmtDate(new Date().toISOString())}</span>
                      </div>
                      <div className="rounded-2xl rounded-tl-xs px-4 py-3 bg-muted/60 text-foreground border border-border/60 shadow-xs">
                        <ThinkingDots className="text-xs" />
                      </div>
                    </div>
                  </div>
                )}
                <div ref={endRef} />
              </div>
            )}
          </ScrollArea>
          {showJump && (
            <Button variant="outline" size="sm" className="absolute bottom-3 left-1/2 -translate-x-1/2 h-8 gap-1.5 rounded-full text-xs shadow-sm bg-background" onClick={() => toBottom(true)}>
              <ArrowDown className="h-3.5 w-3.5" /> Xuống tin mới nhất
            </Button>
          )}
          </div>

          {turnError && (
            <div className="px-3 pt-2">
              <Alert variant="destructive" className="py-2">
                <AlertTitle className="text-xs flex items-center gap-2">
                  AI không trả lời được{" "}
                  <Badge variant="destructive" className="font-mono text-[11px] px-1.5 py-0.5">
                    {turnError.code}
                  </Badge>
                </AlertTitle>
                <AlertDescription className="text-xs">{turnError.message}</AlertDescription>
              </Alert>
            </div>
          )}

          {/* Ô nhập chat: Textarea tự co giãn + nút gửi trong ô + gợi ý lệnh / */}
          <div className="p-3 border-t border-border/60 bg-background flex flex-col gap-1.5 shrink-0">
            {/* Gợi ý lệnh khi gõ / */}
            {showSlashSuggestions && filteredCommands.length > 0 && (
              <div className="p-1 mb-1 rounded-lg border border-border/70 bg-popover shadow-md space-y-0.5 animate-in fade-in-50 slide-in-from-bottom-1 text-xs max-h-56 overflow-y-auto overscroll-contain">
                <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground border-b border-border/40 mb-1">
                  <span className="font-semibold uppercase tracking-wider text-xs text-foreground/80 truncate">
                    Gợi ý lệnh AI (chọn để điền)
                  </span>
                  <div className="hidden sm:flex items-center gap-1 font-mono text-[11px] shrink-0">
                    <kbd className="px-1.5 py-0.5 bg-background rounded border border-border/80 font-semibold text-foreground">↑↓</kbd>
                    <span>chuyển</span>
                    <span className="opacity-40">·</span>
                    <kbd className="px-1.5 py-0.5 bg-background rounded border border-border/80 font-semibold text-foreground">Tab</kbd>
                    <span>hoặc</span>
                    <kbd className="px-1.5 py-0.5 bg-background rounded border border-border/80 font-semibold text-foreground">↵</kbd>
                    <span>chọn</span>
                    <span className="opacity-40">·</span>
                    <kbd className="px-1.5 py-0.5 bg-background rounded border border-border/80 font-semibold text-foreground">Esc</kbd>
                    <span>đóng</span>
                  </div>
                </div>
                {filteredCommands.map((c, idx) => {
                  const isSelected = idx === selectedSlashIndex;
                  return (
                    <button
                      key={c.cmd}
                      type="button"
                      onMouseEnter={() => setSelectedSlashIndex(idx)}
                      onClick={() => {
                        setInput(c.prompt);
                        setSlashDismissed(true);
                        if (textareaRef.current) {
                          textareaRef.current.focus();
                        }
                      }}
                      className={cn(
                        "w-full flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2 px-2.5 py-1.5 rounded-md text-left text-xs cursor-pointer transition-colors group",
                        isSelected
                          ? "bg-accent text-accent-foreground font-medium"
                          : "hover:bg-muted text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Badge
                          variant={isSelected ? "default" : "outline"}
                          className="font-mono text-[11px] px-1.5 py-0.5 shrink-0"
                        >
                          {c.cmd}
                        </Badge>
                        <span className={cn("font-medium truncate", isSelected ? "text-foreground" : "")}>{c.label}</span>
                      </div>
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[11px] sm:text-xs text-muted-foreground truncate max-w-full sm:max-w-[260px]">
                          {c.description}
                        </span>
                        {isSelected && (
                          <kbd className="hidden sm:inline text-[11px] px-1.5 py-0.5 bg-background/80 rounded border border-border/80 font-mono text-foreground font-semibold shrink-0">
                            ↵ Chọn
                          </kbd>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="relative flex items-center">
              <Textarea
                ref={textareaRef}
                value={input}
                onChange={handleInputChange}
                placeholder="Ví dụ: 'cái thứ hai đổi 6 giờ, giao Lan', 'bỏ cái cuối', 'sprint này có kịp không?' hoặc gõ / để xem lệnh..."
                className="text-xs min-h-[42px] max-h-[144px] pr-12 pb-2 resize-none rounded-xl"
                disabled={busy}
                onKeyDown={(e) => {
                  if (showSlashSuggestions && filteredCommands.length > 0) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setSelectedSlashIndex((prev) => (prev + 1) % filteredCommands.length);
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setSelectedSlashIndex((prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length);
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      const chosen = filteredCommands[selectedSlashIndex] ?? filteredCommands[0];
                      if (chosen) {
                        setInput(chosen.prompt);
                        setSlashDismissed(true);
                        if (textareaRef.current) {
                          textareaRef.current.focus();
                        }
                      }
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setSlashDismissed(true);
                      return;
                    }
                  }

                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    send(input);
                  } else if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send(input);
                  }
                }}
              />
              <Button
                size="icon"
                onClick={() => send(input)}
                disabled={busy || !input.trim()}
                className="absolute right-2 bottom-2 h-7 w-7 rounded-lg shrink-0"
                title={`Gửi (Enter hoặc ${mod}+Enter)`}
              >
                <Send className="h-3.5 w-3.5" />
              </Button>
            </div>

            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground px-1 pt-1">
              <div className="flex items-center gap-2 shrink-0">
                <span className="flex items-center gap-1.5 whitespace-nowrap">
                  <kbd className="px-1.5 py-0.5 text-[11px] font-mono bg-muted/80 rounded border border-border/80 text-foreground font-semibold">↵</kbd>
                  <span className="text-xs">gửi</span>
                </span>
                <span className="opacity-40 hidden md:inline">·</span>
                <span className="text-xs text-muted-foreground hidden md:inline whitespace-nowrap">
                  gõ <span className="font-mono text-foreground font-semibold">/</span> lệnh AI
                </span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShortcutsOpen(true)}
                  className="h-6 px-2 text-xs gap-1.5 text-muted-foreground hover:text-foreground font-medium whitespace-nowrap"
                  title="Xem toàn bộ phím tắt (hoặc bấm ?)"
                >
                  <Keyboard className="h-3.5 w-3.5 text-info" />
                  <span>Phím tắt</span>
                  <kbd className="text-[11px] bg-background border px-1 rounded font-mono">?</kbd>
                </Button>
                <span className="font-mono hidden xl:inline text-xs text-muted-foreground/80 whitespace-nowrap">
                  {project.members.length} thành viên · {sprints.length} sprint
                </span>
              </div>
            </div>
          </div>
        </main>

        {/* Rail "Bản nháp trong phiên": Bung/thu mượt bên phải ở ≥1024px, ẩn dưới 1024px */}
        <aside
          aria-label="Bản nháp trong phiên"
          className={cn(
            "hidden lg:flex shrink-0 flex-col rounded-xl bg-card/70 overflow-hidden transition-all duration-200 ease-in-out",
            railOpen
              ? "w-[320px] xl:w-[348px] 2xl:w-[372px] border border-border/80 shadow-xs opacity-100"
              : "w-0 border-0 opacity-0 pointer-events-none -ml-3",
          )}
        >
          <div className="w-[320px] xl:w-[348px] 2xl:w-[372px] h-full flex flex-col">{renderRail(false)}</div>
        </aside>

        {/* Sheet Bản nháp trên màn hình < 1024px */}
        <Sheet open={railSheet} onOpenChange={setRailSheet}>
          <SheetContent side="right" className="w-[min(28rem,95dvw)] p-0 flex flex-col">
            <SheetHeader className="p-4 pr-10 border-b border-border/60 text-left">
              <SheetTitle className="text-sm">Bản nháp trong phiên ({openDrafts})</SheetTitle>
              <SheetDescription className="text-xs">Duyệt tại đây để tạo công việc thật.</SheetDescription>
            </SheetHeader>
            <div className="flex-1 min-h-0 overflow-hidden">{renderRail(true)}</div>
          </SheetContent>
        </Sheet>
      </div>

      {/* Dialog đổi tên từ menu */}
      <Dialog open={!!rename} onOpenChange={(o) => !o && setRename(null)}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!rename?.title.trim()) return;
              sessionMut.patch.mutate({ id: rename.id, title: rename.title.trim() }, { onError: (err) => onServerError(err) });
              setRename(null);
            }}
            className="space-y-4"
          >
            <DialogHeader>
              <DialogTitle className="text-base">Đổi tên phiên</DialogTitle>
              <DialogDescription className="text-xs">Tên ngắn gọn giúp tìm lại phiên trong danh sách.</DialogDescription>
            </DialogHeader>
            <Input value={rename?.title ?? ""} onChange={(e) => setRename((r) => (r ? { ...r, title: e.target.value } : r))} className="text-xs h-9" maxLength={120} autoFocus />
            <DialogFooter>
              <Button type="submit" size="sm">
                Lưu
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Alert dialog xoá phiên */}
      <AlertDialog open={!!deleteId} onOpenChange={(o) => !o && setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Xoá phiên chat?</AlertDialogTitle>
            <AlertDialogDescription>Bản nháp chưa duyệt trong phiên sẽ bị huỷ; công việc đã tạo vẫn giữ nguyên.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Giữ lại</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!deleteId) return;
                sessionMut.remove.mutate(deleteId, {
                  onSuccess: () => {
                    if (activeSessionId === deleteId) setActiveSessionId(null);
                    toast.success("Đã xoá phiên");
                    router.replace(`/projects/${project.id}/assistant`);
                  },
                  onError: (e) => onServerError(e),
                });
                setDeleteId(null);
              }}
            >
              Xoá
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bảng tra cứu phím tắt toàn năng */}
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </div>
  );
}

// ── Bong bóng tin nhắn ─────────────────────────────────────────
function MessageBubble({
  m,
  me,
  myAvatar,
  resolver,
  busy,
  typing = false,
  projectId,
  sessionId,
  onTypingDone,
  onSelectOption,
  onShowDrafts,
}: {
  m: ChatMessageView;
  me: string;
  myAvatar?: string;
  resolver: ReturnType<typeof makeResolver>;
  busy: boolean;
  typing?: boolean;
  projectId: string;
  sessionId?: string | null;
  onTypingDone?: () => void;
  onSelectOption: (code: string, label: string) => void;
  onShowDrafts?: (keys: string[]) => void;
}) {
  const isUser = m.role === "USER";
  const action = !isUser ? parseAction(m.structuredData) : null;
  // Kết quả tra cứu do backend đính kèm cùng action (docs 14)
  const queryResult = !isUser
    ? ((m.structuredData as { queryResult?: QueryResult } | null)?.queryResult ?? null)
    : null;
  // Thẻ hành động/đề xuất chỉ hiện sau khi gõ xong để không nhảy giật
  const [revealed, setRevealed] = React.useState(!typing);
  // Bong bóng sinh ra khi đang gõ = tin vừa đến → thẻ/bảng hiện dần; tin cũ mở lại thì hiện ngay
  const [fresh] = React.useState(typing);
  React.useEffect(() => {
    if (!typing) setRevealed(true);
  }, [typing]);
  const [copied, setCopied] = React.useState(false);

  const handleCopy = () => {
    const textToCopy = m.text || (action ? JSON.stringify(action, null, 2) : "");
    if (textToCopy) {
      void navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      toast.success("Đã sao chép nội dung");
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      className={cn(
        "flex gap-3 max-w-[85%] text-xs",
        isUser
          ? "ml-auto items-end flex-row-reverse"
          : "mr-auto items-start flex-row"
      )}
    >
      {/* Avatar rõ ràng 2 bên */}
      {isUser ? (
        <UserAvatar
          name={me}
          avatar={myAvatar}
          size="default"
          className="shrink-0 mb-1 ring-1 ring-border/50 shadow-xs"
          showTooltip={false}
        />
      ) : (
        <div className="h-8 w-8 rounded-full bg-info/10 text-info border border-info/25 flex items-center justify-center shrink-0 mt-0.5 shadow-xs">
          <Bot className="h-4 w-4" />
        </div>
      )}

      {/* Khung nội dung */}
      <div className={cn("flex flex-col gap-1 min-w-0 flex-1", isUser ? "items-end" : "items-start")}>
        <div
          className={cn(
            "flex items-center gap-1.5 text-xs text-muted-foreground px-1 flex-wrap",
            isUser ? "flex-row-reverse" : ""
          )}
        >
          <span className="font-semibold text-foreground">{isUser ? me : "Trợ lý AI"}</span>
          <span>·</span>
          <span>{fmtDate(m.createdAt)}</span>
          {action && (
            <Badge variant="outline" className="text-[11px] px-1.5 py-0.5 font-mono" title={action.type}>
              {ACTION_LABEL[action.type] ?? action.type}
            </Badge>
          )}
          {m.parseFailed && (
            <Badge variant="warning" className="text-[11px] px-1.5 py-0.5">
              JSON lỗi
            </Badge>
          )}
        </div>

        <div
          className={cn(
            "rounded-2xl px-4 py-3 shadow-xs text-xs leading-relaxed space-y-2 break-words max-w-full",
            isUser
              ? "rounded-tr-xs bg-primary text-primary-foreground text-left"
              : "rounded-tl-xs bg-muted/60 text-foreground border border-border/60"
          )}
        >
          <TypewriterText
            text={m.text || (action ? "(không có văn bản)" : "")}
            enabled={typing}
            onDone={() => {
              setRevealed(true);
              onTypingDone?.();
            }}
          />
          {action && revealed && (
            <div className={cn(fresh && "st-reveal")}>
            <ActionCard
              action={action}
              resolver={resolver}
              validation={(m.structuredData as { validation?: ValidationResult | null } | null)?.validation ?? undefined}
              batchMeta={(m.structuredData as { batchMeta?: { appliedKeys: string[]; skipped: string[]; summaries: string[] } | null } | null)?.batchMeta ?? undefined}
              onSelectOption={onSelectOption}
              onShowDrafts={onShowDrafts}
              disabled={busy}
            />
            </div>
          )}
          {revealed && queryResult && (
            <QueryResultCard
              result={queryResult}
              query={action?.type === "DATA_QUERY" ? action.query : undefined}
              projectId={projectId}
              sessionId={sessionId}
              messageId={m.id}
              animate={fresh}
            />
          )}

          {!isUser && revealed && (
            <div className="flex items-center gap-2 pt-1 border-t border-border/40 text-xs">
              <Button
                variant="ghost"
                size="sm"
                onClick={handleCopy}
                className="h-6 px-2 text-xs gap-1.5 text-muted-foreground hover:text-foreground"
              >
                {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
                <span>{copied ? "Đã chép" : "Sao chép"}</span>
              </Button>

              {Boolean(m.structuredData) && (
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs gap-1.5 text-muted-foreground hover:text-foreground"
                    >
                      <Code className="h-3 w-3" />
                      <span>Xem JSON</span>
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pt-2">
                    <pre className="text-xs font-mono bg-background/90 text-foreground p-2 rounded border border-border/60 max-h-48 overflow-auto select-all leading-normal whitespace-pre-wrap">
                      {JSON.stringify(m.structuredData, null, 2)}
                    </pre>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </div>
          )}
        </div>
      </div>
    </motion.div>
  );
}

// ── Cột danh sách phiên (Kiểu thanh bên ChatGPT / Gemini) ─────
interface SessionSidebarProps {
  sessions: ChatSessionView[];
  loading: boolean;
  error: { code: string; message: string } | null;
  onRetry: () => void;
  activeId: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onCollapse?: () => void;
  onToggleArchive: (s: ChatSessionView) => void;
  onRename: (s: ChatSessionView) => void;
  onDelete: (s: ChatSessionView) => void;
  search: string;
  onSearch: (q: string) => void;
  showArchived: boolean;
  onToggleArchived: () => void;
  mod: string;
}

function groupSessionsByDate(sessions: ChatSessionView[]): { label: string; items: ChatSessionView[] }[] {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86_400_000;
  const weekStart = todayStart - 7 * 86_400_000;

  const groups: Record<"today" | "yesterday" | "week" | "older", ChatSessionView[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  };

  for (const s of sessions) {
    const t = new Date(s.lastTurnAt ?? s.createdAt).getTime();
    if (t >= todayStart) groups.today.push(s);
    else if (t >= yesterdayStart) groups.yesterday.push(s);
    else if (t >= weekStart) groups.week.push(s);
    else groups.older.push(s);
  }

  return [
    { label: "Hôm nay", items: groups.today },
    { label: "Hôm qua", items: groups.yesterday },
    { label: "7 ngày qua", items: groups.week },
    { label: "Cũ hơn", items: groups.older },
  ].filter((g) => g.items.length > 0);
}

function SessionSidebar(p: SessionSidebarProps) {
  const groups = React.useMemo(() => groupSessionsByDate(p.sessions), [p.sessions]);

  return (
    <div className="flex flex-col h-full bg-muted/15">
      {/* Header thanh bên kiểu ChatGPT / Gemini */}
      <div className="p-2.5 pr-10 xl:pr-2.5 border-b border-border/60 space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-1.5">
          {p.onCollapse && (
            <Button
              variant="ghost"
              size="icon"
              onClick={p.onCollapse}
              className="hidden xl:inline-flex h-8 w-8 text-muted-foreground hover:text-foreground shrink-0"
              title={`Đóng thanh lịch sử (${p.mod}+H)`}
              aria-label="Đóng thanh lịch sử"
            >
              <PanelLeftClose className="h-4 w-4" />
            </Button>
          )}
          <Button
            onClick={p.onCreate}
            variant="outline"
            size="sm"
            className="flex-1 justify-start gap-2 text-xs h-8 font-medium bg-background/80 hover:bg-background border-border/80 shadow-2xs"
          >
            <SquarePen className="h-3.5 w-3.5 text-info shrink-0" />
            <span className="truncate">Đoạn chat mới</span>
          </Button>
          <Button
            variant={p.showArchived ? "secondary" : "outline"}
            size="icon"
            onClick={p.onToggleArchived}
            className={cn(
              "h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground border-border/80",
              p.showArchived && "bg-muted text-primary border-primary/40 shadow-xs"
            )}
            title={p.showArchived ? "Ẩn đoạn chat đã lưu trữ" : "Xem đoạn chat đã lưu trữ"}
            aria-label="Xem đoạn chat đã lưu trữ"
          >
            <Archive className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="relative">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-2 text-muted-foreground pointer-events-none" />
          <Input
            value={p.search}
            onChange={(e) => p.onSearch(e.target.value)}
            placeholder="Tìm đoạn chat..."
            className="text-xs h-7 pl-8 bg-background/70 border-border/60"
          />
        </div>
      </div>

      {/* Danh sách đoạn chat chia theo nhóm thời gian */}
      <ScrollArea className="flex-1 px-2 py-2 [&>[data-radix-scroll-area-viewport]>div]:!block">
        {p.loading ? (
          <div className="space-y-1.5 px-1">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-9 rounded-lg" />
            ))}
          </div>
        ) : p.error ? (
          <ErrorState code={p.error.code} message={p.error.message} onRetry={p.onRetry} />
        ) : p.sessions.length === 0 ? (
          <div className="py-10 px-3 text-center text-xs text-muted-foreground space-y-1.5">
            <MessageSquare className="h-6 w-6 mx-auto text-muted-foreground/40" />
            <p>{p.search ? "Không tìm thấy đoạn chat phù hợp." : "Chưa có lịch sử trò chuyện."}</p>
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={g.label} className="space-y-0.5">
                <div className="px-2.5 py-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {g.label}
                </div>
                {g.items.map((s) => {
                  const active = s.id === p.activeId;
                  return (
                    <div
                      key={s.id}
                      onClick={() => p.onSelect(s.id)}
                      className={cn(
                        "group relative flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs transition-colors cursor-pointer select-none",
                        active
                          ? "bg-primary/10 text-foreground font-medium"
                          : "text-foreground/85 hover:bg-muted/70 hover:text-foreground",
                      )}
                    >
                      <MessageSquare
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          active ? "text-primary" : "text-muted-foreground/70 group-hover:text-foreground/80",
                        )}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="truncate text-xs leading-snug">
                          {s.title ?? "Cuộc trò chuyện mới"}
                        </div>
                        {((s.openDrafts ?? 0) > 0 || s.archivedAt) && (
                          <div className="flex items-center gap-1 mt-0.5">
                            {(s.openDrafts ?? 0) > 0 && (
                              <span className="inline-flex items-center text-xs text-info font-medium">
                                {s.openDrafts} bản nháp chờ duyệt
                              </span>
                            )}
                            {s.archivedAt && (
                              <Badge variant="secondary" className="text-[11px] px-1.5 py-0 h-4 font-mono">
                                đã lưu trữ
                              </Badge>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className={cn(
                                "h-6 w-6 text-muted-foreground hover:text-foreground transition-opacity",
                                active ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100",
                              )}
                              aria-label="Tùy chọn phiên chat"
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-40 text-xs">
                            <DropdownMenuItem onClick={() => p.onRename(s)}>
                              <Pencil className="mr-2 h-3.5 w-3.5" /> Đổi tên
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => p.onToggleArchive(s)}>
                              {s.archivedAt ? <ArchiveRestore className="mr-2 h-3.5 w-3.5" /> : <Archive className="mr-2 h-3.5 w-3.5" />}
                              {s.archivedAt ? "Bỏ lưu trữ" : "Lưu trữ"}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem onClick={() => p.onDelete(s)} className="text-destructive focus:text-destructive">
                              <Trash2 className="mr-2 h-3.5 w-3.5" /> Xoá đoạn chat
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

