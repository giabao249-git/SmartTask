import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AiLogStatus, AiProposalKind, AiPurpose } from '@prisma/client';
import {
  draftPatchSchema,
  type StructuredAction,
  type ValidationIssue,
  type ValidationResult,
} from '@smarttask/shared';
import { ProjectAccessService } from '../common/access/project-access.service';
import { AppError } from '../common/app-error';
import { ForecastService } from '../forecast/forecast.service';
import { isConclusive } from '../metrics/domain/skill-evidence';
import { SkillEvidenceService } from '../metrics/skill-evidence.service';
import { PrismaService } from '../prisma/prisma.service';
import { WorkloadService } from '../workload/workload.service';

import {
  AiConfigService,
  type ResolvedAiConfig,
} from './ai-config/ai-config.service';
import { hashPrompt } from './ai-config/crypto.util';
import { DeterministicAllocatorService } from './allocator/deterministic-allocator.service';
import {
  ContextBuilderService,
  type BuildInput,
  type BuiltContext,
} from './context/context-builder.service';
import { CodeBook } from './context/short-codes';
import type {
  ApplyProposalDto,
  DecomposeDto,
  PatchItemDto,
} from './dto/ai.dto';
import {
  filterItems,
  type ItemStatusMap,
  type ProposalAction,
} from './proposals/draft-items';
import { applyEdits } from './executor/apply-edits';
import { ExecutorService } from './executor/executor.service';
import { parseStructuredAction } from './parser/response-parser';
import {
  ProposalsService,
  type ProposalPayload,
  type ProposalRow,
} from './proposals/proposals.service';
import {
  AiProviderService,
  type AiCallResult,
} from './provider/ai-provider.service';
import { QuotaService } from './quota/quota.service';
import {
  ActionValidatorService,
  type DecomposeValidation,
} from './validator/action-validator.service';

export interface TurnUsage {
  provider: string;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  durationMs: number;
  estimatedCost: number;
  attempts: number;
  promptChars: number;
}

const EXPLAIN_CACHE_MS = 6 * 3600_000;

interface ExplainCacheEntry {
  riskLevel: string;
  remainingHours: number;
  result: {
    action: StructuredAction;
    validation: ValidationResult;
    usage: TurnUsage;
  };
  cachedUntil: Date;
}

/**
 * Điều phối MỘT LƯỢT AI (docs 05 §9): quyền → hạn mức → ContextBuilder (nạp mới) → AiProvider → ResponseParser →
 * DeterministicAllocator → ActionValidator → (gọi lại 1 lần kèm lỗi để LLM tự sửa) → lưu DRAFT.
 * Ghi DB chỉ ở `apply` sau khi PM xác nhận, qua Executor → TasksService.
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly explainCache = new Map<string, ExplainCacheEntry>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccessService,
    private readonly aiConfig: AiConfigService,
    private readonly context: ContextBuilderService,
    private readonly provider: AiProviderService,
    private readonly allocator: DeterministicAllocatorService,
    private readonly validator: ActionValidatorService,
    private readonly proposals: ProposalsService,
    private readonly executor: ExecutorService,
    private readonly quota: QuotaService,
    private readonly forecast: ForecastService,
    private readonly workload: WorkloadService,
    private readonly evidence: SkillEvidenceService,
  ) {}


  // ── UC-28: phân rã yêu cầu ─────────────────────────────────

  async decompose(userId: string, projectId: string, dto: DecomposeDto) {
    const access = await this.access.assertManage(userId, projectId);
    const endpoint = 'POST /projects/:id/ai/decompose';
    const detail = dto.detail ?? 'normal';
    const requirementHash = hashPrompt(
      `${dto.requirement.trim()}|${dto.sprintId ?? ''}|${detail}`,
    );

    // Bấm trùng cùng yêu cầu → trả DRAFT đang mở thay vì gọi mới (05 §7c)
    const open = await this.proposals.findOpenDraft(
      projectId,
      userId,
      AiProposalKind.DECOMPOSE,
    );
    if (
      open &&
      (open.payload as unknown as ProposalPayload).request?.requirementHash ===
        requirementHash
    ) {
      const v = this.proposals.view(open);
      return {
        proposalId: v.id,
        action: v.action,
        validation: v.validation,
        cached: true,
        usage: null,
      };
    }
    await this.quota.assert(
      userId,
      access.workspaceId,
      AiPurpose.DECOMPOSE,
      endpoint,
    );

    return this.proposals.withLock(
      `${projectId}:${userId}:DECOMPOSE`,
      async () => {
        const config = await this.aiConfig.resolve(
          access.workspaceId,
          AiPurpose.DECOMPOSE,
        );
        const buildInput: BuildInput = {
          userId,
          projectId,
          purpose: 'DECOMPOSE',
          sprintId: dto.sprintId,
          requirement: dto.requirement,
          detail,
        };
        const skipAllocator = /\[\[fake:/i.test(dto.requirement);
        let enforcedAction: StructuredAction | null = null;
        const turn = await this.runTurn(
          config,
          buildInput,
          endpoint,
          dto.requirement,
          async (action, ctx) => {
            if (action.type !== 'DECOMPOSE_PROPOSAL') {
              enforcedAction = action;
              return null;
            }
            const nextAction = skipAllocator
              ? action
              : (
                  await this.allocator.enforceForProposal(action, {
                    projectId,
                    workspaceId: access.workspaceId,
                    sprintId: ctx.meta.sprintId,
                    codes: ctx.codes,
                  })
                ).action;
            enforcedAction = nextAction;
            return this.validator.validateDecompose(nextAction, {
              codes: ctx.codes,
              projectId,
              workspaceId: access.workspaceId,
              sprintId: ctx.meta.sprintId,
            });
          },
        );
        const finalAction = enforcedAction ?? turn.action;

        // ASK_CLARIFICATION / CHAT_RESPONSE: không có gì để lưu thành đề xuất — trả về để UI hỏi lại
        if (finalAction.type !== 'DECOMPOSE_PROPOSAL')
          return {
            proposalId: null,
            action: finalAction,
            validation: null,
            cached: false,
            usage: turn.usage,
          };

        const validation = turn.validation as DecomposeValidation;
        const { resolution, ...validationOnly } = validation;
        const row = await this.proposals.createDraft({
          projectId,
          workspaceId: access.workspaceId,
          userId,
          kind: AiProposalKind.DECOMPOSE,
          payload: {
            request: {
              requirement: dto.requirement,
              detail,
              sprintId: turn.ctx.meta.sprintId,
              requirementHash,
            },
            action: finalAction,
            proposed: finalAction,
            resolution,
          },
          codeMap: turn.ctx.codes.toJSON(),
          validation: validationOnly,
        });
        await this.provider.attachLog(turn.logId, { proposalId: row.id });
        return {
          proposalId: row.id,
          action: finalAction,
          validation: validationOnly,
          cached: false,
          usage: turn.usage,
        };
      },
    );
  }

  /** Phân tích và bẻ nhỏ 1 task thành danh sách subtasks bằng AI */
  async decomposeSubtasks(userId: string, taskId: string) {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId, deletedAt: null },
      select: {
        id: true,
        projectId: true,
        title: true,
        description: true,
        type: true,
        difficulty: true,
        estimateHours: true,
        project: { select: { workspaceId: true } },
      },
    });
    if (!task) throw AppError.notFound({ taskId });
    await this.access.assertEdit(userId, task.projectId);

    const endpoint = 'POST /tasks/:id/ai/decompose-subtasks';
    await this.quota.assert(
      userId,
      task.project.workspaceId,
      AiPurpose.DECOMPOSE,
      endpoint,
    );

    const config = await this.aiConfig.resolve(
      task.project.workspaceId,
      AiPurpose.DECOMPOSE,
    );

    const system = `Bạn là trợ lý kỹ thuật thông minh của SmartTask.
Nhiệm vụ: Phân tích một công việc và đề xuất bẻ nhỏ thành danh sách 3 đến 6 việc con (subtasks) cụ thể, thực tế, làm được và kiểm thử được.
Quy định BẮT BUỘC:
- Trả về DUY NHẤT một chuỗi JSON hợp lệ theo định dạng:
{"subtasks":[{"title":"Tiêu đề việc con ngắn gọn","estimateHours":2}]}
- Không bao bọc trong code block markdown (\`\`\`json). Không trả lời thêm bất kỳ câu chào hỏi hay giải thích nào ngoài chuỗi JSON.
- Mỗi việc con:
  + title: Tiêu đề rõ ràng, bắt đầu bằng động từ hành động (VD: "Thiết kế giao diện modal", "Tạo migration database", "Viết unit test cho API").
  + estimateHours: Số giờ ước lượng thực tế từ 1 đến 8.`;

    const userText = `Hãy bẻ nhỏ công việc sau thành các việc con:
- Tiêu đề: ${task.title}
- Mô tả: ${task.description || 'Không có mô tả chi tiết'}
- Loại công việc: ${task.type}
- Độ khó: ${task.difficulty}/5
- Ước lượng tổng: ${task.estimateHours ? task.estimateHours + ' giờ' : 'Chưa xác định'}`;

    try {
      const call = await this.provider.call({
        config,
        purpose: AiPurpose.DECOMPOSE,
        system,
        userText,
        staticHash: hashPrompt(system),
        endpoint,
        workspaceId: task.project.workspaceId,
        userId,
        userMessage: `Bẻ việc con cho task: ${task.title}`,
      });

      let raw = call.text.trim();
      if (raw.startsWith('```')) {
        raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      }

      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.subtasks) && parsed.subtasks.length > 0) {
        return {
          subtasks: parsed.subtasks
            .map((s: { title?: string; estimateHours?: number }) => ({
              title: String(s.title || '').trim().slice(0, 200),
              estimateHours:
                typeof s.estimateHours === 'number' && s.estimateHours > 0
                  ? s.estimateHours
                  : 2,
            }))
            .filter((s: { title: string }) => s.title.length > 0),
        };
      }
    } catch (e) {
      this.logger.warn(`Lỗi phân rã subtasks AI: ${e}`);
    }

    // Fallback nếu LLM bận hoặc đầu ra chưa chuẩn
    return {
      subtasks: [
        {
          title: `Chuẩn bị tài liệu & thiết kế cho "${task.title.slice(0, 50)}"`,
          estimateHours: 2,
        },
        {
          title: `Hiện thực hoá chức năng chính của "${task.title.slice(0, 50)}"`,
          estimateHours: 4,
        },
        {
          title: `Kiểm thử đơn vị & rà soát lỗi`,
          estimateHours: 2,
        },
      ],
    };
  }

  /** Đề xuất cân bằng tải thông minh */
  async getRebalanceRecommendations(
    userId: string,
    projectId: string,
    sprintId?: string,
    requestedWeekIndex?: number,
  ) {
    const access = await this.access.assertManage(userId, projectId);
    const members = await this.prisma.projectMember.findMany({
      where: { projectId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true,
          },
        },
      },
    });

    const memberUserIds = members.map((m) => m.userId);
    if (memberUserIds.length < 2) {
      return {
        summary: 'Dự án cần ít nhất 2 thành viên để thực hiện cân bằng tải.',
        weekIndex: 0,
        weekStart: null,
        weeksSummary: [],
        overloadedCount: 0,
        moves: [],
      };
    }

    const today = new Date();
    // Tính tải TOÀN WORKSPACE để nhất quán với trang Tải công việc (chỉ lọc task thuộc dự án để điều chuyển)
    const [wl, wsMembers, skillsList, evidenceProfiles] = await Promise.all([
      this.workload.computeUsers(access.workspaceId, memberUserIds, today, 4, {
        today,
      }),
      this.prisma.workspaceMember.findMany({
        where: {
          workspaceId: access.workspaceId,
          userId: { in: memberUserIds },
        },
        select: { userId: true, role: true },
      }),
      this.prisma.userSkill.findMany({
        where: {
          userId: { in: memberUserIds },
          skill: { workspaceId: access.workspaceId },
        },
        include: { skill: { select: { id: true, name: true } } },
      }),
      this.evidence.profiles(access.workspaceId, memberUserIds, today),
    ]);
    const viewerIds = new Set(
      wsMembers.filter((w) => w.role === 'VIEWER').map((w) => w.userId),
    );

    const thresholds = wl.settings.workload.thresholds;
    const totalWeeks = wl.users[0]?.weeks.length ?? 0;

    // Tổng hợp số người quá tải theo từng tuần
    const weeksSummary = (wl.users[0]?.weeks ?? []).map((w, idx) => {
      const count = wl.users.filter(
        (u) =>
          (u.weeks[idx]?.utilization ?? 0) >= thresholds.overload ||
          (u.weeks[idx]?.utilization ?? 0) > 1.0,
      ).length;
      return {
        weekIndex: idx,
        weekStart: w.weekStart,
        overloadedCount: count,
      };
    });

    // Xác định tuần cần phân tích:
    // Nếu có requestedWeekIndex hợp lệ thì dùng; nếu không, tự động chọn tuần có tải quá nặng nhất
    let targetWeekIndex = 0;
    if (
      requestedWeekIndex !== undefined &&
      requestedWeekIndex >= 0 &&
      requestedWeekIndex < totalWeeks
    ) {
      targetWeekIndex = requestedWeekIndex;
    } else {
      let maxOverloadScore = -1;
      for (let i = 0; i < totalWeeks; i++) {
        let score = 0;
        for (const u of wl.users) {
          const w = u.weeks[i];
          if (w && (w.utilization >= thresholds.overload || w.utilization > 1.0)) {
            score += 100 + (w.utilization - 1.0) * 100;
          }
        }
        if (score > maxOverloadScore) {
          maxOverloadScore = score;
          targetWeekIndex = i;
        }
      }
    }

    const targetWeek = wl.users[0]?.weeks[targetWeekIndex];
    const targetWeekUsers = wl.users.map((u) => {
      const w = u.weeks[targetWeekIndex];
      return {
        userId: u.userId,
        fullName: u.fullName,
        avatarUrl: u.avatarUrl,
        effLoad: w?.effLoadHours ?? 0,
        effCap: w?.effCapacityHours ?? 0,
        utilization: w?.utilization ?? 0,
        level: w?.level ?? 'NORMAL',
        tasks: (w?.tasks ?? []).filter((t) => t.projectId === projectId),
      };
    });

    const overloaded = targetWeekUsers.filter(
      (u) => u.utilization >= thresholds.overload || u.utilization > 1.0,
    );
    // Loại VIEWER và chấp nhận mọi người còn dưới ngưỡng đầy (thresholds.full)
    const available = targetWeekUsers.filter(
      (u) => !viewerIds.has(u.userId) && u.utilization < thresholds.full,
    );

    if (overloaded.length === 0) {
      return {
        summary:
          'Tất cả thành viên đang làm việc ở mức tải cân bằng, không có ai bị quá tải trong tuần này.',
        weekIndex: targetWeekIndex,
        weekStart: targetWeek?.weekStart ?? null,
        weeksSummary,
        overloadedCount: 0,
        moves: [],
      };
    }

    if (available.length === 0) {
      return {
        summary: `Có ${overloaded.length} thành viên bị quá tải nhưng toàn bộ nhóm đều đang đầy tải trong tuần này. Cân nhắc bổ sung nhân sự hoặc lùi hạn một số công việc.`,
        weekIndex: targetWeekIndex,
        weekStart: targetWeek?.weekStart ?? null,
        weeksSummary,
        overloadedCount: overloaded.length,
        moves: [],
      };
    }

    const candidateTaskIds = overloaded.flatMap((u) =>
      u.tasks.map((t) => t.taskId),
    );
    const detailedTasks = await this.prisma.task.findMany({
      where: {
        id: { in: candidateTaskIds },
        deletedAt: null,
        ...(sprintId && sprintId !== '__all'
          ? sprintId === '__backlog'
            ? { sprintId: null }
            : { sprintId }
          : {}),
      },
      select: {
        id: true,
        number: true,
        title: true,
        priority: true,
        estimateHours: true,
        skills: {
          select: {
            skillId: true,
            minLevel: true,
            skill: { select: { name: true } },
          },
        },
        project: { select: { key: true } },
      },
    });
    const taskDetailsMap = new Map(detailedTasks.map((t) => [t.id, t]));

    // Hợp nhất Skill Matrix (user_skills) + bằng chứng thực tế theo skillId → level
    const userSkillLevels = new Map<string, Map<string, number>>();
    for (const us of skillsList) {
      const m = userSkillLevels.get(us.userId) ?? new Map<string, number>();
      m.set(us.skillId, us.level);
      userSkillLevels.set(us.userId, m);
    }
    for (const [uid, profs] of evidenceProfiles.entries()) {
      const m = userSkillLevels.get(uid) ?? new Map<string, number>();
      for (const ev of profs) {
        if (isConclusive(ev)) m.set(ev.skillId, ev.level);
      }
      userSkillLevels.set(uid, m);
    }

    // Sắp xếp người nhận tiềm năng: người có tải thấp nhất lên đầu
    available.sort((a, b) => a.utilization - b.utilization);

    const moves: Array<{
      taskId: string;
      taskKey: string;
      taskTitle: string;
      estimateHours: number;
      priority: string;
      fromUserId: string;
      fromUserName: string;
      fromUserAvatar: string | null;
      fromBaseLoad: number;
      fromCurrentLoad: number;
      fromNewLoad: number;
      toUserId: string;
      toUserName: string;
      toUserAvatar: string | null;
      toBaseLoad: number;
      toCurrentLoad: number;
      toNewLoad: number;
      reason: string;
      matchingSkills: string[];
    }> = [];

    const baseUtil = new Map(
      targetWeekUsers.map((u) => [u.userId, Math.round(u.utilization * 100) / 100]),
    );
    const simLoad = new Map(
      targetWeekUsers.map((u) => [u.userId, { load: u.effLoad, cap: u.effCap }]),
    );

    for (const ov of overloaded) {
      const transferableTasks = ov.tasks
        .map((t) => ({ ...t, details: taskDetailsMap.get(t.taskId) }))
        .filter((t) => !!t.details);

      transferableTasks.sort(
        (a, b) => (b.remainingHours || 0) - (a.remainingHours || 0),
      );

      for (const t of transferableTasks) {
        const fromState = simLoad.get(ov.userId)!;
        const currentFromUtil =
          fromState.cap > 0 ? fromState.load / fromState.cap : 1;
        if (currentFromUtil <= 1.0 && moves.length > 0) {
          break;
        }

        let bestTarget: (typeof available)[number] | null = null;
        let bestScore = -999;
        let bestMatchedNames: string[] = [];
        const reqSkills = t.details!.skills;

        for (const target of available) {
          if (target.userId === ov.userId) continue;
          const toState = simLoad.get(target.userId)!;
          const newToLoad = toState.load + t.hoursEff;
          const newToUtil = toState.cap > 0 ? newToLoad / toState.cap : 1;

          // Không làm người nhận vượt ngưỡng quá tải
          if (newToUtil > thresholds.overload) {
            continue;
          }

          const targetMap = userSkillLevels.get(target.userId) ?? new Map<string, number>();
          let skillRatio = reqSkills.length ? 0 : 0.7;
          const matched: string[] = [];
          if (reqSkills.length) {
            let sum = 0;
            for (const rs of reqSkills) {
              const lv = targetMap.get(rs.skillId) ?? 0;
              if (lv > 0) matched.push(`${rs.skill.name} L${lv}`);
              sum += Math.min(1, lv / Math.max(1, rs.minLevel));
            }
            skillRatio = sum / reqSkills.length;
          }

          const fullPenalty = newToUtil > thresholds.full ? 20 : 0;
          const score =
            skillRatio * 55 + (1.0 - newToUtil) * 45 - fullPenalty;

          if (score > bestScore) {
            bestScore = score;
            bestTarget = target;
            bestMatchedNames = matched;
          }
        }

        if (bestTarget) {
          const toState = simLoad.get(bestTarget.userId)!;
          const fromCurrentLoad =
            fromState.cap > 0 ? fromState.load / fromState.cap : 1;
          const toCurrentLoad =
            toState.cap > 0 ? toState.load / toState.cap : 0;

          fromState.load = Math.max(0, fromState.load - t.hoursEff);
          toState.load = toState.load + t.hoursEff;

          const fromNewLoad =
            fromState.cap > 0 ? fromState.load / fromState.cap : 0;
          const toNewLoad = toState.cap > 0 ? toState.load / toState.cap : 0;

          const skillText =
            bestMatchedNames.length > 0
              ? `phù hợp kỹ năng (${bestMatchedNames.join(', ')})`
              : 'còn quỹ giờ trống';

          moves.push({
            taskId: t.taskId,
            taskKey: `${t.details!.project.key}-${t.details!.number}`,
            taskTitle: t.details!.title,
            estimateHours: Number(
              t.details!.estimateHours || t.remainingHours || 0,
            ),
            priority: t.details!.priority,
            fromUserId: ov.userId,
            fromUserName: ov.fullName,
            fromUserAvatar: ov.avatarUrl,
            fromBaseLoad: baseUtil.get(ov.userId) ?? Math.round(fromCurrentLoad * 100) / 100,
            fromCurrentLoad: Math.round(fromCurrentLoad * 100) / 100,
            fromNewLoad: Math.round(fromNewLoad * 100) / 100,
            toUserId: bestTarget.userId,
            toUserName: bestTarget.fullName,
            toUserAvatar: bestTarget.avatarUrl,
            toBaseLoad: baseUtil.get(bestTarget.userId) ?? Math.round(toCurrentLoad * 100) / 100,
            toCurrentLoad: Math.round(toCurrentLoad * 100) / 100,
            toNewLoad: Math.round(toNewLoad * 100) / 100,
            reason: `${bestTarget.fullName} ${skillText}, tải ${Math.round(toCurrentLoad * 100)}% → ${Math.round(toNewLoad * 100)}%; giúp giảm ${Math.round((fromCurrentLoad - fromNewLoad) * 100)}% tải cho ${ov.fullName}.`,
            matchingSkills:
              bestMatchedNames.length > 0
                ? bestMatchedNames
                : t.details!.skills.map((s) => s.skill.name),
          });

          if (moves.length >= 6) break;
        }
      }

      if (moves.length >= 6) break;
    }

    const summary =
      moves.length > 0
        ? `Đề xuất điều chuyển ${moves.length} công việc từ ${overloaded.length} nhân sự quá tải sang các thành viên phù hợp Skill Matrix & còn quỹ giờ trống.`
        : `Không tìm được phương án điều chuyển an toàn để không làm quá tải các thành viên khác.`;

    return {
      summary,
      weekIndex: targetWeekIndex,
      weekStart: targetWeek?.weekStart ?? null,
      weeksSummary,
      overloadedCount: overloaded.length,
      moves,
    };
  }


  async getProposal(userId: string, id: string) {

    return this.proposals.view(await this.proposals.get(userId, id));
  }

  /**
   * Duyệt toàn bộ hoặc một phần (`draftKeys`) — docs 12 §5: kiểm `version` (409 PROPOSAL_VERSION_CONFLICT), gộp sửa
   * tay Phase 7 (`edits`), validate lại TẬP CON được duyệt trên dữ liệu sống → Executor → item APPLIED + applied_map.
   * Idempotent theo header Idempotency-Key khi đã APPLIED toàn bộ.
   */
  async apply(
    userId: string,
    id: string,
    dto: ApplyProposalDto,
    idempotencyKey?: string,
  ) {
    let row = await this.proposals.get(userId, id);
    const access = await this.assertCanApply(userId, row);
    const payload = row.payload as unknown as ProposalPayload;
    if (row.status === 'APPLIED' && idempotencyKey && payload.applied)
      return {
        proposalId: row.id,
        proposal: this.proposals.view(row),
        createdTaskIds: payload.applied.taskIds,
        tasks: payload.applied.tasks,
        createdTasks: payload.applied.tasks,
        idempotent: true,
      };
    this.proposals.assertDraft(row);
    this.proposals.assertVersion(row, dto.version);

    // Sửa tay kiểu Phase 7 (thẻ xem trước form): remove → bỏ item; còn lại vá vào action
    let action = payload.action as ProposalAction;
    if (dto.edits?.tasks?.length) {
      const removed = dto.edits.tasks
        .filter((e) => e.remove)
        .map((e) => e.draftKey);
      if (removed.length) row = await this.proposals.discardItems(row, removed);
      const kept = dto.edits.tasks.filter((e) => !e.remove);
      if (kept.length) {
        if (action.type !== 'DECOMPOSE_PROPOSAL')
          throw AppError.unprocessable('VALIDATION_FAILED', {
            fields: [
              'edits.tasks chỉ dùng cho DECOMPOSE — panel chat dùng PATCH /ai/proposals/:id/items/:draftKey',
            ],
          });
        try {
          action = applyEdits(action, kept);
        } catch (e) {
          throw AppError.unprocessable('VALIDATION_FAILED', {
            fields: [String((e as Error).message).slice(0, 500)],
          });
        }
      }
    }

    const items = (row.itemStatus ?? {}) as ItemStatusMap;
    const requested = dto.draftKeys?.length
      ? dto.draftKeys
      : Object.keys(items).filter((k) => items[k] === 'DRAFT');
    for (const k of requested) {
      if (!(k in items))
        throw AppError.unprocessable('UNKNOWN_DRAFT_KEY', { draftKey: k });
      if (items[k] === 'APPLIED')
        throw AppError.conflict('DRAFT_ALREADY_APPLIED', { draftKey: k });
      if (items[k] === 'DISCARDED')
        throw AppError.unprocessable('UNKNOWN_DRAFT_KEY', {
          draftKey: k,
          reason: 'đã bỏ',
        });
    }
    if (!requested.length)
      throw AppError.unprocessable('VALIDATION_FAILED', {
        fields: ['Không còn mục nào để duyệt'],
      });

    const subset = filterItems(action, requested);
    const codes = CodeBook.from(row.codeMap as never);
    const validation = await this.validator.validateAction(subset, {
      codes,
      projectId: row.projectId,
      workspaceId: access.workspaceId,
      sprintId: payload.request.sprintId,
    });
    const { resolution, ...validationOnly } = validation;
    await this.prisma.aiProposal.update({
      where: { id },
      data: {
        payload: { ...payload, action } as never,
        validationResult: validationOnly as never,
      },
    });
    if (!validation.ok)
      throw AppError.unprocessable('PROPOSAL_VALIDATION_FAILED', {
        errors: validation.errors,
        warnings: validation.warnings,
      });
    const result = await this.executor.execute(
      row,
      access.workspaceId,
      subset,
      resolution,
      userId,
      (row.appliedMap ?? {}) as Record<string, string>,
    );
    const updated = await this.proposals.markApplied(
      { ...row, payload: { ...payload, action } as never },
      userId,
      result.applied,
      action,
    );
    return {
      proposalId: row.id,
      proposal: this.proposals.view(updated),
      createdTaskIds: result.applied.map((a) => a.taskId),
      tasks: result.applied,
      createdTasks: result.applied,
      idempotent: false,
    };
  }

  async reject(
    userId: string,
    id: string,
    reason?: string,
    draftKeys?: string[],
  ) {
    const row = await this.proposals.get(userId, id);
    await this.assertCanApply(userId, row);
    return this.proposals.view(
      await this.proposals.reject(userId, id, reason, draftKeys),
    );
  }

  /** Người sửa tay một item trên panel (docs 12 §5) — không qua LLM; chỉ validate các mục còn DRAFT; version +1. */
  async patchItem(
    userId: string,
    id: string,
    draftKey: string,
    dto: PatchItemDto,
  ) {
    const row = await this.proposals.get(userId, id);
    const access = await this.assertCanApply(userId, row);
    this.proposals.assertDraft(row);
    this.proposals.assertVersion(row, dto.version);
    const parsed = draftPatchSchema.safeParse(dto.patch);
    if (!parsed.success)
      throw AppError.unprocessable('VALIDATION_FAILED', {
        fields: parsed.error.issues.map(
          (i) => `patch.${i.path.join('.')}: ${i.message}`,
        ),
      });
    const action = this.proposals.patched(row, draftKey, parsed.data);
    const payload = row.payload as unknown as ProposalPayload;
    const statuses = (row.itemStatus ?? {}) as ItemStatusMap;
    const draftOnlyKeys = Object.keys(statuses).filter(
      (k) => statuses[k] === 'DRAFT',
    );
    const externalDraftKeys = new Set(
      Object.keys(statuses).filter((k) => statuses[k] !== 'DRAFT'),
    );
    const toValidate = draftOnlyKeys.length
      ? filterItems(action, draftOnlyKeys)
      : action;
    const validation = await this.validator.validateAction(toValidate, {
      codes: CodeBook.from(row.codeMap as never),
      projectId: row.projectId,
      workspaceId: access.workspaceId,
      sprintId: payload.request.sprintId,
      externalDraftKeys,
      allowOverload: true,
    });
    const { resolution, ...validationOnly } = validation;
    const updated = await this.proposals.savePatched(
      row,
      action,
      validationOnly,
      resolution,
      {
        editedKey: draftKey,
        historySummary: `Sửa tay ${draftKey}`,
        ...(parsed.data.sprint !== undefined
          ? { sprintId: resolution.sprintId }
          : {}),
      },
    );
    return this.proposals.view(updated);
  }

  /** PM/quản trị, hoặc chính người tạo đề xuất nếu người đó được sửa task trong dự án (thành viên). */
  private async assertCanApply(userId: string, row: ProposalRow) {
    const access = await this.access.resolve(userId, row.projectId);
    if (!access.canManage && !(row.userId === userId && access.canEdit))
      throw AppError.forbidden({
        required: 'PM/quản trị hoặc người tạo đề xuất là thành viên dự án',
      });
    return access;
  }

  // ── UC-31: giải thích rủi ro ───────────────────────────────

  async explain(userId: string, sprintId: string) {
    const sprint = await this.prisma.sprint.findUnique({
      where: { id: sprintId },
      select: { projectId: true },
    });
    if (!sprint) throw AppError.notFound({ sprintId });
    const access = await this.access.assertManage(userId, sprint.projectId);
    const endpoint = 'POST /sprints/:id/forecast/explain';
    const fc = await this.forecast.forecast(userId, sprintId);

    // Cache 6 h theo sprint, chỉ dùng lại khi mức và giờ còn lại chưa đổi (11 §1.1 #19)
    const hit = this.explainCache.get(sprintId);
    if (
      hit &&
      hit.cachedUntil > new Date() &&
      hit.riskLevel === fc.riskLevel &&
      hit.remainingHours === fc.remainingHours
    )
      return {
        ...hit.result,
        forecast: fc,
        cached: true,
        cachedUntil: hit.cachedUntil.toISOString(),
      };

    await this.quota.assert(
      userId,
      access.workspaceId,
      AiPurpose.EXPLAIN,
      endpoint,
    );
    return this.proposals.withLock(
      `EXPLAIN:${sprintId}:${userId}`,
      async () => {
        const config = await this.aiConfig.resolve(
          access.workspaceId,
          AiPurpose.EXPLAIN,
        );
        const turn = await this.runTurn(
          config,
          { userId, projectId: sprint.projectId, purpose: 'EXPLAIN', sprintId },
          endpoint,
          `Giải thích rủi ro sprint ${sprintId}`,
          (action, ctx) =>
            Promise.resolve(
              action.type === 'RISK_EXPLANATION'
                ? this.validator.validateExplain(
                    action,
                    ctx.facts.forecastRiskLevel ?? fc.riskLevel,
                  )
                : null,
            ),
        );
        const validation: ValidationResult = turn.validation ?? {
          ok: false,
          errors: [
            {
              path: 'type',
              code: 'AI_RESPONSE_INVALID',
              message: `Mong đợi RISK_EXPLANATION, nhận ${turn.action.type}`,
            },
          ],
          warnings: [],
          checkedAt: new Date().toISOString(),
        };
        const result = { action: turn.action, validation, usage: turn.usage };
        const cachedUntil = new Date(Date.now() + EXPLAIN_CACHE_MS);
        if (validation.ok)
          this.explainCache.set(sprintId, {
            riskLevel: fc.riskLevel,
            remainingHours: fc.remainingHours,
            result,
            cachedUntil,
          });
        return {
          ...result,
          forecast: fc,
          cached: false,
          cachedUntil: validation.ok ? cachedUntil.toISOString() : null,
        };
      },
    );
  }

  // ── Một lượt gọi: build → call → parse → validate → gọi lại 1 lần ──

  async runTurn(
    config: ResolvedAiConfig,
    buildInput: BuildInput,
    endpoint: string,
    userMessage: string,
    validate: (
      action: StructuredAction,
      ctx: BuiltContext,
    ) => Promise<ValidationResult | null>,
  ): Promise<{
    action: StructuredAction;
    validation: ValidationResult | null;
    ctx: BuiltContext;
    usage: TurnUsage;
    logId: string | null;
  }> {
    let previousErrors: ValidationIssue[] | undefined;
    let maxOutputTokens: number | undefined;
    let usage: TurnUsage | null = null;
    let last: {
      action: StructuredAction;
      validation: ValidationResult | null;
      ctx: BuiltContext;
      logId: string | null;
    } | null = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const ctx = await this.context.build({ ...buildInput, previousErrors });
      const call = await this.provider.call({
        config,
        purpose: config.purpose,
        system: ctx.prompt.system,
        userText: ctx.prompt.userText,
        staticHash: ctx.prompt.staticHash,
        endpoint,
        workspaceId: ctx.meta.workspaceId,
        userId: buildInput.userId,
        userMessage,
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        promptVersions: {
          master: ctx.meta.masterVersion,
          workspace: ctx.meta.workspacePromptVersion,
        },
      });
      usage = accumulate(usage, call, attempt, ctx.prompt.chars);
      const parsed = parseStructuredAction(call.text, {
        codes: ctx.codes,
        members: ctx.meta.members,
        tasks: ctx.meta.tasks,
      });
      if (parsed.repairs?.length)
        this.logger.warn(
          `[AI] đã nắn đầu ra (lần ${attempt}): ${parsed.repairs.join('; ')}`,
        );
      if (parsed.parseFailed) {
        await this.markInvalid(call.logId, call.text, parsed.issues);
        this.logger.warn(
          `[AI] JSON không hợp lệ (lần ${attempt}${call.truncated ? ', TRUNCATED' : ''}): ${parsed.issues?.join('; ')}`,
        );
        last = {
          action: parsed.action,
          validation: null,
          ctx,
          logId: call.logId,
        };
        if (call.truncated) {
          maxOutputTokens = Math.max(
            (config.advanced.maxOutputTokens ?? 4096) * 2,
            8192,
          );
        }
        previousErrors = [
          {
            path: '$',
            code: 'AI_RESPONSE_INVALID',
            message: call.truncated
              ? 'Đầu ra JSON bị cắt cụt vì quá dài. Hãy viết thật gọn (rút ngắn description/reason, dùng updates[]/operations[] thay vì in lại toàn bộ task).'
              : `Đầu ra không đúng schema: ${(parsed.issues ?? []).slice(0, 5).join('; ')}`,
          },
        ];
        continue;
      }
      // CHAT_RESPONSE không ghi gì — reply mà nói "đã cập nhật/đã giao" là sai sự thật (đo với Gemini 28/09:
      // "cái thứ hai đổi 8 giờ" → UPDATE thiếu patch bị nắn thành CHAT_RESPONSE "Đã cập nhật…"). Gọi lại một lần kèm lỗi.
      const noPatch = parsed.repairs?.some((r) => r.startsWith(NO_PATCH));
      const falseClaim = claimsChange(parsed.action);
      if (attempt === 1 && falseClaim) {
        last = {
          action: parsed.action,
          validation: null,
          ctx,
          logId: call.logId,
        };
        previousErrors = [
          {
            path: noPatch ? 'patch' : 'reply',
            code: 'AI_RESPONSE_INVALID',
            message: noPatch
              ? 'UPDATE_TASK_DRAFT thiếu "patch" hoặc "updates". Người dùng muốn sửa 1/nhiều việc thì gửi UPDATE_TASK_DRAFT kèm patch/updates/where/swapAssignees; chỉ trả lời thì dùng CHAT_RESPONSE và không nói "đã cập nhật".'
              : 'CHAT_RESPONSE không thay đổi gì nhưng reply nói đã làm. Muốn sửa/giao/tạo thì trả đúng type đề xuất (UPDATE_TASK_DRAFT/BATCH_ACTIONS/ASSIGN_PROPOSAL/CREATE_TASK_DRAFT); chỉ trả lời thì không nói "đã …".',
          },
        ];
        continue;
      }
      const action =
        noPatch && falseClaim
          ? { ...parsed.action, reply: HONEST_NO_PATCH }
          : parsed.action;
      const validation = await validate(action, ctx);
      last = { action, validation, ctx, logId: call.logId };
      if (!validation || validation.ok) break;
      previousErrors = validation.errors;
    }
    if (!last)
      throw new AppError(
        'AI_PROVIDER_UNAVAILABLE',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    if ((last.action as { parseFailed?: boolean }).parseFailed)
      throw new AppError(
        'AI_RESPONSE_INVALID',
        HttpStatus.SERVICE_UNAVAILABLE,
        { reply: last.action.reply?.slice(0, 300) },
      );
    return { ...last, usage: usage! };
  }

  private async markInvalid(
    logId: string | null,
    raw: string,
    issues?: string[],
  ): Promise<void> {
    if (!logId) return;
    await this.prisma.aiTokenLog
      .update({
        where: { id: logId },
        data: {
          status: AiLogStatus.INVALID_OUTPUT,
          errorMessage: (issues ?? []).join('; ').slice(0, 1000),
          rawResponse: raw.slice(0, 20_000),
        },
      })
      .catch(() => undefined);
  }
}

function accumulate(
  prev: TurnUsage | null,
  call: AiCallResult,
  attempts: number,
  promptChars: number,
): TurnUsage {
  return {
    provider: call.provider,
    model: call.model,
    inputTokens: (prev?.inputTokens ?? 0) + call.usage.inputTokens,
    cachedInputTokens:
      (prev?.cachedInputTokens ?? 0) + call.usage.cachedInputTokens,
    outputTokens: (prev?.outputTokens ?? 0) + call.usage.outputTokens,
    durationMs: (prev?.durationMs ?? 0) + call.durationMs,
    estimatedCost:
      Math.round(((prev?.estimatedCost ?? 0) + call.estimatedCost) * 1e8) / 1e8,
    attempts,
    promptChars,
  };
}

const NO_PATCH = 'UPDATE_TASK_DRAFT không có patch';
const HONEST_NO_PATCH =
  'Mình chưa thay đổi gì — chưa xác định được cần sửa trường nào. Bạn nói rõ giúp, ví dụ “d2 đổi 8 giờ, độ khó 4”.';

/** CHAT_RESPONSE mà reply khẳng định đã ghi/đề xuất — không thể đúng vì loại này không ghi gì. */
export function claimsChange(action: StructuredAction): boolean {
  if (action.type !== 'CHAT_RESPONSE' || action.suggestApply) return false;
  return /(^|[\s,.;:])đã\s+(cập nhật|điều chỉnh|thay đổi|đổi|sửa|giao|chuyển|tạo|thêm|xo[áa]|bỏ|đề xuất)/i.test(
    action.reply ?? '',
  );
}
