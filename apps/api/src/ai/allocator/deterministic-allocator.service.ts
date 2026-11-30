import { Injectable, Logger } from '@nestjs/common';
import type {
  CreateTaskDraft,
  DecomposeProposal,
  DraftTask,
} from '@smarttask/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { isConclusive } from '../../metrics/domain/skill-evidence';
import { SkillEvidenceService } from '../../metrics/skill-evidence.service';
import { addDays, toDate } from '../../workload/domain/calendar';
import { difficultyFactor } from '../../workload/domain/factors';
import { WorkloadService } from '../../workload/workload.service';
import { mergeSettings } from '../../workspaces/workspace-settings';
import type { CodeBook } from '../context/short-codes';
import { boDau } from '../validator/graph';

export interface AllocatorCandidate {
  userId: string;
  code: string;
  fullName: string;
  shortName: string | null;
  /** Kỹ năng đã hợp nhất giữa bằng chứng thực tế và Skill Matrix (user_skills) */
  skills: Map<string, number>;
  /** Giờ tải hiệu dụng đang gánh ở tuần hiện tại (tuần cao điểm) */
  weekEffLoad: number;
  /** Năng lực hiệu dụng tuần hiện tại */
  weekEffCap: number;
  /** Tổng giờ trống trong cửa sổ sprint / 4 tuần */
  windowFreeHours: number;
  /** Đang nghỉ trọn cửa sổ */
  onFullLeave: boolean;
}

export interface AllocationTaskInput {
  draftKey: string;
  title: string;
  estimateHours: number;
  difficulty: number;
  requiredSkills: Array<{ skillId: string; minLevel: number }>;
  llmAssigneeCode?: string;
  /** true khi người dùng chỉ định đích danh người này trong câu lệnh — giữ nguyên người họ chọn, chỉ cảnh báo nếu quá tải */
  explicitAssignee?: boolean;
  reason?: string;
}

export interface AllocationDecision {
  draftKey: string;
  assigneeCode: string;
  assigneeName: string;
  utilizationBefore: number;
  utilizationAfter: number;
  reassigned: boolean;
  overloadWarning: boolean;
  reason: string;
}

export interface DeterministicAllocationOutput {
  decisions: Record<string, AllocationDecision>;
  reassignedCount: number;
  filledCount: number;
  allOverloadedKeys: string[];
}

/**
 * Hàm THUẦN phân công tất định theo Skill Matrix + tải hiện tại + tải cộng dồn (cumulative workload).
 * - Không bao giờ giao người đang nghỉ trọn kỳ.
 * - Nếu LLM đã gợi ý người hợp lệ còn dư tải (<= overloadAt & <= windowFreeHours) thì giữ nguyên và cộng dồn tải.
 * - Nếu LLM bỏ trống (Lỗi A) hoặc gợi ý người đã quá tải / vượt ngưỡng (Lỗi B) thì tự động chọn ứng viên
 *   có điểm (SkillMatch + Headroom) cao nhất mà không vượt ngưỡng quá tải.
 * - Cộng dồn tải ngay sau mỗi task để tránh dồn nhiều task vào cùng 1 người rảnh ban đầu.
 */
export function allocateTasksDeterministically(
  tasks: AllocationTaskInput[],
  candidates: AllocatorCandidate[],
  thresholds: { high: number; full: number; overload: number },
): DeterministicAllocationOutput {
  const decisions: Record<string, AllocationDecision> = {};
  const allOverloadedKeys: string[] = [];
  let reassignedCount = 0;
  let filledCount = 0;

  const eligible = candidates.filter((c) => !c.onFullLeave);
  if (!eligible.length) {
    return { decisions, reassignedCount, filledCount, allOverloadedKeys };
  }

  // Trạng thái tải cộng dồn theo từng thành viên trong cùng 1 lượt phân rã
  const sim = new Map(
    eligible.map((c) => [
      c.code,
      {
        weekLoad: c.weekEffLoad,
        weekCap: c.weekEffCap > 0 ? c.weekEffCap : 36,
        windowFree: c.windowFreeHours,
      },
    ]),
  );
  const byCode = new Map(eligible.map((c) => [c.code, c]));

  const skillScoreOf = (
    c: AllocatorCandidate,
    req: Array<{ skillId: string; minLevel: number }>,
  ): { ratio: number; fullMatch: boolean } => {
    if (!req.length) return { ratio: 0.7, fullMatch: true };
    let sum = 0;
    let allMet = true;
    for (const r of req) {
      const lv = c.skills.get(r.skillId) ?? 0;
      if (lv < r.minLevel) allMet = false;
      sum += Math.min(1, lv / Math.max(1, r.minLevel));
    }
    return { ratio: sum / req.length, fullMatch: allMet };
  };

  const commit = (
    task: AllocationTaskInput,
    cand: AllocatorCandidate,
    effAdd: number,
    reassigned: boolean,
    wasEmpty: boolean,
    overloadWarning: boolean,
    reason: string,
  ) => {
    const st = sim.get(cand.code)!;
    const utilBefore = round2(st.weekLoad / st.weekCap);
    st.weekLoad = round2(st.weekLoad + effAdd);
    st.windowFree = round2(Math.max(0, st.windowFree - task.estimateHours));
    const utilAfter = round2(st.weekLoad / st.weekCap);
    if (wasEmpty) filledCount += 1;
    else if (reassigned) reassignedCount += 1;
    if (overloadWarning) allOverloadedKeys.push(task.draftKey);
    decisions[task.draftKey] = {
      draftKey: task.draftKey,
      assigneeCode: cand.code,
      assigneeName: cand.shortName ?? cand.fullName,
      utilizationBefore: utilBefore,
      utilizationAfter: utilAfter,
      reassigned,
      overloadWarning,
      reason,
    };
  };

  for (const task of tasks) {
    const est = Math.max(0.5, task.estimateHours || 4);
    const effAdd = round2(est * difficultyFactor(task.difficulty || 3));
    const llmCand = task.llmAssigneeCode
      ? byCode.get(task.llmAssigneeCode)
      : undefined;

    // 1. Kiểm tra nếu LLM đã chọn đúng người hợp lệ và KHÔNG làm người đó quá tải (hoặc user chỉ định đích danh)
    if (llmCand) {
      const st = sim.get(llmCand.code)!;
      const utilBefore = st.weekLoad / st.weekCap;
      const utilAfter = (st.weekLoad + effAdd) / st.weekCap;
      const fitsWindow = est <= st.windowFree + 0.01;
      const fitsLoad = utilAfter <= thresholds.overload;
      if (task.explicitAssignee) {
        const pctBefore = Math.round(utilBefore * 100);
        const pctAfter = Math.round(utilAfter * 100);
        const overloaded = !fitsLoad || !fitsWindow;
        const baseReason = overloaded
          ? `Giữ đúng chỉ định của PM (${pctBefore}% → ${pctAfter}%, cảnh báo vượt tải)`
          : task.reason?.trim()
            ? `${task.reason.trim()} (tải ${pctBefore}% → ${pctAfter}%)`
            : `Theo chỉ định của PM (${pctBefore}% → ${pctAfter}%)`;
        commit(task, llmCand, effAdd, false, false, overloaded, baseReason);
        continue;
      }
      const { ratio } = skillScoreOf(llmCand, task.requiredSkills);
      // Giữ gợi ý LLM nếu còn tải an toàn VÀ (không yêu cầu skill hoặc có ít nhất 1 chút skill liên quan, hoặc không ai có skill tốt hơn mà còn tải)
      const betterSkilledAvailable =
        task.requiredSkills.length > 0 &&
        ratio === 0 &&
        eligible.some((other) => {
          if (other.code === llmCand.code) return false;
          const ost = sim.get(other.code)!;
          return (
            (ost.weekLoad + effAdd) / ost.weekCap <= thresholds.overload &&
            est <= ost.windowFree + 0.01 &&
            skillScoreOf(other, task.requiredSkills).ratio > 0
          );
        });

      if (fitsLoad && fitsWindow && !betterSkilledAvailable) {
        const pctAfter = Math.round(utilAfter * 100);
        const pctBefore = Math.round(utilBefore * 100);
        const baseReason = task.reason?.trim()
          ? `${task.reason.trim()} (tải ${pctBefore}% → ${pctAfter}%)`
          : `Phù hợp kỹ năng & còn dư tải (${pctBefore}% → ${pctAfter}%)`;
        commit(task, llmCand, effAdd, false, false, false, baseReason);
        continue;
      }
    }

    // 2. Chấm điểm toàn bộ ứng viên theo Skill Matrix + tải còn dư (cumulative)
    const scored = eligible.map((c) => {
      const st = sim.get(c.code)!;
      const utilBefore = st.weekLoad / st.weekCap;
      const utilAfter = (st.weekLoad + effAdd) / st.weekCap;
      const fitsLoad = utilAfter <= thresholds.overload;
      const fitsWindow = est <= st.windowFree + 0.01;
      const safe = fitsLoad && fitsWindow;
      const { ratio, fullMatch } = skillScoreOf(c, task.requiredSkills);
      // Ưu tiên cứng người không quá tải (safe) > khớp kỹ năng > còn dư tải > tránh vượt full (90%)
      const headroom = Math.max(0, thresholds.overload - utilAfter);
      const fullPenalty =
        utilAfter > thresholds.full ? (utilAfter - thresholds.full) * 40 : 0;
      const score =
        (safe ? 1000 : 0) +
        ratio * 120 +
        (fullMatch ? 20 : 0) +
        headroom * 65 -
        utilAfter * 30 -
        fullPenalty;
      return { c, utilBefore, utilAfter, safe, ratio, fullMatch, score };
    });
    scored.sort((a, b) => b.score - a.score);

    const best = scored[0];
    const wasEmpty = !task.llmAssigneeCode;
    const reassigned = !wasEmpty && best.c.code !== task.llmAssigneeCode;
    const pctBefore = Math.round(best.utilBefore * 100);
    const pctAfter = Math.round(best.utilAfter * 100);
    const name = best.c.shortName ?? best.c.fullName;

    let reason: string;
    if (!best.safe) {
      reason = `Cảnh báo quá tải toàn nhóm: tạm đề xuất ${name} (ít quá tải nhất, ${pctBefore}% → ${pctAfter}%) — PM cần cân nhắc dời hạn hoặc san sẻ.`;
    } else if (reassigned && llmCand) {
      const oldName = llmCand.shortName ?? llmCand.fullName;
      reason = `Tự động chuyển từ ${oldName} (quá tải/thiếu khớp) sang ${name} (${best.fullMatch ? 'đủ kỹ năng' : `khớp ${Math.round(best.ratio * 100)}%`}, tải ${pctBefore}% → ${pctAfter}%).`;
    } else {
      reason = `Gợi ý theo Skill Matrix & tải trống: ${name} (${best.fullMatch ? 'đủ kỹ năng' : `khớp ${Math.round(best.ratio * 100)}%`}, tải ${pctBefore}% → ${pctAfter}%).`;
    }

    commit(task, best.c, effAdd, reassigned, wasEmpty, !best.safe, reason);
  }

  return { decisions, reassignedCount, filledCount, allOverloadedKeys };
}

/**
 * Service phân công tất định gắn vào pipeline AI (Bước 1):
 * Đảm bảo mọi task trong DECOMPOSE_PROPOSAL / CREATE_TASK_DRAFT đều có mã người làm hợp lệ (tránh "Chưa giao")
 * và không bao giờ tự động nhồi việc cho nhân sự đang quá tải khi vẫn còn người khả dụng.
 */
@Injectable()
export class DeterministicAllocatorService {
  private readonly logger = new Logger(DeterministicAllocatorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly workload: WorkloadService,
    private readonly evidence: SkillEvidenceService,
  ) {}

  async enforceForProposal<T extends DecomposeProposal | CreateTaskDraft>(
    action: T,
    ctx: {
      projectId: string;
      workspaceId: string;
      sprintId: string | null;
      codes: CodeBook;
      /** Giờ đã giữ chỗ bởi các bản nháp DRAFT khác trong cùng phiên */
      pendingDraftHoursByUser?: Map<string, number>;
      /** Câu lệnh người dùng để nhận diện người được chỉ định đích danh (không tự ý đổi người) */
      userPrompt?: string;
      today?: Date;
    },
  ): Promise<{ action: T; summary: DeterministicAllocationOutput }> {
    const today = toDate(ctx.today ?? new Date());
    const sprintId =
      (action.sprint ? ctx.codes.idOf('s', action.sprint) : undefined) ??
      ctx.sprintId;
    const sprint = sprintId
      ? await this.prisma.sprint.findFirst({
          where: {
            id: sprintId,
            projectId: ctx.projectId,
            status: { not: 'CLOSED' },
          },
          select: { startDate: true, endDate: true },
        })
      : null;
    const windowFrom =
      sprint && toDate(sprint.startDate) > today
        ? toDate(sprint.startDate)
        : today;
    const windowTo = sprint ? toDate(sprint.endDate) : addDays(today, 27);
    const days = Math.max(
      1,
      Math.round((windowTo.getTime() - windowFrom.getTime()) / 86_400_000) + 1,
    );

    const [projectMembers, skills, offs, ws] = await Promise.all([
      this.prisma.projectMember.findMany({
        where: { projectId: ctx.projectId },
        orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
        select: {
          userId: true,
          user: { select: { id: true, fullName: true, shortName: true } },
        },
      }),
      this.prisma.skill.findMany({
        where: { workspaceId: ctx.workspaceId, isActive: true },
        select: { id: true, name: true, aliases: { select: { alias: true } } },
      }),
      this.prisma.userTimeOff.findMany({
        where: {
          fromDate: { lte: windowTo },
          toDate: { gte: windowFrom },
          kind: { not: 'PARTIAL' },
        },
        select: { userId: true, fromDate: true, toDate: true },
      }),
      this.prisma.workspace.findUniqueOrThrow({
        where: { id: ctx.workspaceId },
        select: { settings: true },
      }),
    ]);

    // Loại bỏ VIEWER
    const viewers = new Set(
      (
        await this.prisma.workspaceMember.findMany({
          where: {
            workspaceId: ctx.workspaceId,
            role: 'VIEWER',
            userId: { in: projectMembers.map((m) => m.userId) },
          },
          select: { userId: true },
        })
      ).map((v) => v.userId),
    );
    const assignable = projectMembers.filter((m) => !viewers.has(m.userId));
    if (!assignable.length) {
      return {
        action,
        summary: {
          decisions: {},
          reassignedCount: 0,
          filledCount: 0,
          allOverloadedKeys: [],
        },
      };
    }

    const memberIds = assignable.map((m) => m.userId);
    const settings = mergeSettings(ws.settings, {});
    const [{ users: workloads }, evidenceProfiles, declaredSkills] =
      await Promise.all([
        this.workload.computeUsers(ctx.workspaceId, memberIds, windowFrom, 2, {
          today,
        }),
        this.evidence.profiles(ctx.workspaceId, memberIds, today),
        this.prisma.userSkill.findMany({
          where: {
            userId: { in: memberIds },
            skill: { workspaceId: ctx.workspaceId },
          },
          select: { userId: true, skillId: true, level: true },
        }),
      ]);

    const wlById = new Map(workloads.map((u) => [u.userId, u]));
    const candidates: AllocatorCandidate[] = await Promise.all(
      assignable.map(async (m) => {
        const code = ctx.codes.codeOf('u', m.userId) ?? ctx.codes.assign('u', m.userId);
        const u = wlById.get(m.userId);
        const w0 = u?.weeks[0];
        const freeDays = await this.workload.freeByDay(
          ctx.workspaceId,
          m.userId,
          windowFrom,
          days,
          today,
        );
        const pendingHours = ctx.pendingDraftHoursByUser?.get(m.userId) ?? 0;
        const windowFreeHours = Math.max(
          0,
          round2(
            freeDays.reduce((s, d) => s + d.freeHours, 0) - pendingHours,
          ),
        );
        const onFullLeave = offs.some(
          (o) =>
            o.userId === m.userId &&
            toDate(o.fromDate) <= windowFrom &&
            toDate(o.toDate) >= windowTo,
        );
        const skillMap = new Map<string, number>();
        for (const ds of declaredSkills.filter((x) => x.userId === m.userId)) {
          skillMap.set(ds.skillId, ds.level);
        }
        for (const ev of evidenceProfiles.get(m.userId) ?? []) {
          if (isConclusive(ev)) {
            skillMap.set(ev.skillId, ev.level);
          }
        }
        return {
          userId: m.userId,
          code,
          fullName: m.user.fullName,
          shortName: m.user.shortName,
          skills: skillMap,
          weekEffLoad: round2((w0?.effLoadHours ?? 0) + pendingHours),
          weekEffCap: w0?.effCapacityHours ?? settings.defaultCapacityHours * 0.9,
          windowFreeHours,
          onFullLeave,
        };
      }),
    );

    const skillByNorm = new Map<string, string>();
    for (const s of skills) {
      for (const n of [s.name, ...s.aliases.map((a) => a.alias)]) {
        skillByNorm.set(boDau(n), s.id);
        skillByNorm.set(boDau(n).replace(/\s+/g, ''), s.id);
      }
    }
    const resolveSkillId = (raw: string): string | null => {
      if (/^k\d+$/.test(raw)) return ctx.codes.idOf('k', raw) ?? null;
      return (
        skillByNorm.get(boDau(raw)) ??
        skillByNorm.get(boDau(raw).replace(/\s+/g, '')) ??
        null
      );
    };

    const rawItems: Array<DraftTask & { assignee?: string }> =
      action.type === 'DECOMPOSE_PROPOSAL' ? action.tasks : action.drafts;

    const normPrompt = ctx.userPrompt ? boDau(ctx.userPrompt) : '';
    const isExplicitlyMentioned = (code?: string): boolean => {
      if (!code || !normPrompt) return false;
      const cand = candidates.find((c) => c.code === code);
      if (!cand) return false;
      const tokens = [
        cand.fullName,
        cand.shortName ?? '',
        cand.fullName.trim().split(/\s+/).pop() ?? '',
      ]
        .map((n) => boDau(n))
        .filter((n) => n.length >= 2);
      return tokens.some((tok) =>
        new RegExp(`(^|\\s)${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(
          normPrompt,
        ),
      );
    };

    const inputs: AllocationTaskInput[] = rawItems.map((t) => {
      const llmCode = t.assignee ?? t.suggestedAssignee;
      return {
        draftKey: t.draftKey,
        title: t.title,
        estimateHours: t.estimateHours ?? 4,
        difficulty: t.difficulty ?? 3,
        requiredSkills: (t.requiredSkills ?? [])
          .map((rs) => ({
            skillId: resolveSkillId(rs.skill),
            minLevel: rs.minLevel ?? 1,
          }))
          .filter((x): x is { skillId: string; minLevel: number } => !!x.skillId),
        llmAssigneeCode: llmCode,
        explicitAssignee: isExplicitlyMentioned(llmCode),
        reason: t.reason,
      };
    });

    const summary = allocateTasksDeterministically(
      inputs,
      candidates,
      settings.workload.thresholds,
    );

    if (summary.filledCount > 0 || summary.reassignedCount > 0) {
      this.logger.log(
        `[DeterministicAllocator] đã điền ${summary.filledCount}, điều chỉnh chống quá tải ${summary.reassignedCount} task cho dự án ${ctx.projectId}`,
      );
    }

    // Áp kết quả phân công vào bản copy của action
    const applyToItem = <I extends DraftTask & { assignee?: string }>(
      item: I,
      includeAssigneeField: boolean,
    ): I => {
      const dec = summary.decisions[item.draftKey];
      if (!dec) return item;
      return {
        ...item,
        suggestedAssignee: dec.assigneeCode,
        ...(includeAssigneeField ? { assignee: dec.assigneeCode } : {}),
        reason: dec.reason.slice(0, 600),
      };
    };

    // Đồng bộ phần tóm tắt phân công trong reply nếu backend đã điền/điều chỉnh người làm
    let reply = action.reply ?? '';
    if (summary.filledCount > 0 || summary.reassignedCount > 0) {
      const byPerson = new Map<string, string[]>();
      for (const item of rawItems) {
        const dec = summary.decisions[item.draftKey];
        if (!dec) continue;
        const list = byPerson.get(dec.assigneeName) ?? [];
        list.push(item.draftKey);
        byPerson.set(dec.assigneeName, list);
      }
      const dist = [...byPerson.entries()]
        .map(([name, keys]) => `${name} (${keys.join(', ')})`)
        .join(' · ');
      const note = `Phân công cân bằng theo Skill Matrix & tải hiện tại: ${dist}.`;
      reply = reply
        ? `${reply.slice(0, 1500)}\n\n${note}`
        : note;
      reply = reply.slice(0, 2000);
    }

    const updatedAction =
      action.type === 'DECOMPOSE_PROPOSAL'
        ? ({
            ...action,
            reply,
            tasks: action.tasks.map((t) => applyToItem(t, false)),
          } as T)
        : ({
            ...action,
            reply,
            drafts: action.drafts.map((d) => applyToItem(d, true)),
          } as T);

    return { action: updatedAction, summary };
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
