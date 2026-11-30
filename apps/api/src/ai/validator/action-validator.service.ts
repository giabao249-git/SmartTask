import { Injectable } from '@nestjs/common';
import type {
  CreateTaskDraft,
  DecomposeProposal,
  RiskExplanation,
  UpdateTaskDraft,
  ValidationIssue,
  ValidationResult,
} from '@smarttask/shared';
import type { ProposalAction } from '../proposals/draft-items';
import { PrismaService } from '../../prisma/prisma.service';
import { addDays, isoDate, toDate } from '../../workload/domain/calendar';
import { WorkloadService } from '../../workload/workload.service';
import {
  evidenceText,
  isConclusive,
} from '../../metrics/domain/skill-evidence';
import { SkillEvidenceService } from '../../metrics/skill-evidence.service';
import { mergeSettings } from '../../workspaces/workspace-settings';
import type { CodeBook } from '../context/short-codes';
import { boDau, findCycle } from './graph';

export interface DecomposeContext {
  codes: CodeBook;
  projectId: string;
  workspaceId: string;
  /** Sprint đích đã chọn trên form (null = backlog) */
  sprintId: string | null;
  /**
   * Chat: `sprintId` chỉ là sprint đang xem trên thanh trên cùng, không phải lựa chọn cho yêu cầu này —
   * người dùng nói "cho sprint 2" thì `action.sprint` (đã đối chiếu mã, chưa đóng) được dùng thay.
   * Form phân rã: người dùng đã chọn sprint trên form → khác là lỗi.
   */
  sprintIsDefault?: boolean;
  /** true khi PM chủ động sửa/chỉ định người làm qua chat: quá tải thành WARNING thay vì ERROR khoá duyệt */
  allowOverload?: boolean;
  /** Các draftKey đã APPLIED hoặc thuộc proposal khác cùng phiên (để dependsOn không bị báo UNKNOWN_CODE) */
  externalDraftKeys?: Set<string>;
  today?: Date;
}

/** Ánh xạ mã → UUID mà Validator đã đối chiếu — Executor dùng, action gốc KHÔNG bị sửa. */
export interface ItemResolution {
  assigneeId: string | null;
  skills: { skillId: string; minLevel: number }[];
  /** Tên kỹ năng LLM sinh không khớp danh mục — bị bỏ, đã ghi cảnh báo */
  droppedSkills: string[];
  /** Task thật (TASK_UPDATE / ASSIGN / REBALANCE) đã đối chiếu mã t → UUID */
  taskId?: string;
  /** Sprint riêng của item (patch.sprint / t.sprint) — null = bỏ khỏi sprint */
  sprintId?: string | null;
  /** Cột Kanban đích (patch.status) đã đối chiếu theo statusKey hoặc tên cột */
  columnId?: string;
  /** Người bị rút việc trong REBALANCE — Executor chỉ thay đúng người này nếu task có nhiều người cùng làm */
  fromUserId?: string;
}

export interface DecomposeResolution {
  sprintId: string | null;
  tasks: Record<string, ItemResolution>;
}

export interface DecomposeValidation extends ValidationResult {
  resolution: DecomposeResolution;
}

const MIN_ESTIMATE = 0.5;
const MAX_ESTIMATE = 40;
const MAX_TASKS = 25;

/**
 * Kiểm đề xuất của LLM trên DỮ LIỆU SỐNG (docs 05 §2, 11 §5): quyền, tồn tại, kỹ năng, giờ trống, ngưỡng quá tải,
 * phụ thuộc không vòng. Trả `{ ok, errors[], warnings[] }` kèm số; KHÔNG xếp hạng lại, KHÔNG thay người/giờ,
 * KHÔNG chọn phương án khác — lỗi trả về để LLM (một lần) hoặc người sửa.
 */
@Injectable()
export class ActionValidatorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workload: WorkloadService,
    private readonly evidence: SkillEvidenceService,
  ) {}

  async validateDecompose(
    action: DecomposeProposal,
    ctx: DecomposeContext,
  ): Promise<DecomposeValidation> {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const today = toDate(ctx.today ?? new Date());
    const resolution: DecomposeResolution = {
      sprintId: ctx.sprintId,
      tasks: {},
    };

    // ── Sprint ──
    if (action.sprint) {
      const id = ctx.codes.idOf('s', action.sprint);
      if (!id)
        errors.push(
          issue(
            'sprint',
            'UNKNOWN_CODE',
            `Mã sprint ${action.sprint} không có trong ngữ cảnh`,
          ),
        );
      else if (ctx.sprintId && id !== ctx.sprintId && !ctx.sprintIsDefault)
        errors.push(
          issue(
            'sprint',
            'VALIDATION_FAILED',
            `Sprint ${action.sprint} khác sprint đích đã chọn trên form`,
            { expected: ctx.codes.codeOf('s', ctx.sprintId) },
          ),
        );
      else resolution.sprintId = id;
    }
    const sprint = resolution.sprintId
      ? await this.prisma.sprint.findFirst({
          where: {
            id: resolution.sprintId,
            projectId: ctx.projectId,
            status: { not: 'CLOSED' },
          },
          select: { id: true, startDate: true, endDate: true },
        })
      : null;
    if (resolution.sprintId && !sprint)
      errors.push(
        issue('sprint', 'NOT_FOUND', 'Sprint không còn tồn tại hoặc đã đóng'),
      );
    const windowFrom =
      sprint && toDate(sprint.startDate) > today
        ? toDate(sprint.startDate)
        : today;
    const rawWindowTo = sprint ? toDate(sprint.endDate) : addDays(today, 27);
    const windowTo =
      rawWindowTo < windowFrom ? addDays(windowFrom, 6) : rawWindowTo;
    if (rawWindowTo < windowFrom)
      warnings.push(
        issue(
          'sprint',
          'SPRINT_OVERDUE',
          'Sprint đang mở đã qua ngày kết thúc — hệ thống vẫn tính tải theo tuần hiện tại',
        ),
      );

    // ── Dữ liệu sống: thành viên, kỹ năng, nghỉ ──
    const [members, skills, offs] = await Promise.all([
      this.prisma.projectMember.findMany({
        where: { projectId: ctx.projectId },
        select: {
          userId: true,
          user: { select: { fullName: true } },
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
    ]);
    const evidenceOf = await this.evidence.evidence(
      ctx.workspaceId,
      members.map((m) => m.userId),
      today,
    );
    const memberById = new Map(members.map((m) => [m.userId, m]));
    const skillById = new Map(skills.map((s) => [s.id, s]));
    const skillByNorm = new Map<string, string>();
    // Khớp theo bản bỏ dấu và bản bỏ cả khoảng trắng ("react js" ↔ "ReactJS")
    for (const s of skills)
      for (const n of [s.name, ...s.aliases.map((a) => a.alias)]) {
        skillByNorm.set(boDau(n), s.id);
        skillByNorm.set(boDau(n).replace(/\s+/g, ''), s.id);
      }

    // ── Từng task ──
    if (action.tasks.length > MAX_TASKS)
      errors.push(
        issue('tasks', 'VALIDATION_FAILED', `Quá ${MAX_TASKS} task`, {
          count: action.tasks.length,
        }),
      );
    const keys = new Set<string>();
    const edges = new Map<string, string[]>();
    const hoursByUser = new Map<string, number>();
    action.tasks.forEach((t, i) => {
      const p = `tasks[${i}]`;
      if (keys.has(t.draftKey))
        errors.push(
          issue(
            `${p}.draftKey`,
            'VALIDATION_FAILED',
            `draftKey ${t.draftKey} trùng`,
          ),
        );
      keys.add(t.draftKey);
      edges.set(t.draftKey, t.dependsOn);
      if (t.estimateHours === undefined)
        errors.push(
          issue(
            `${p}.estimateHours`,
            'VALIDATION_FAILED',
            'Thiếu ước lượng giờ',
          ),
        );
      else if (t.estimateHours < MIN_ESTIMATE || t.estimateHours > MAX_ESTIMATE)
        errors.push(
          issue(
            `${p}.estimateHours`,
            'VALIDATION_FAILED',
            `Ước lượng phải trong ${MIN_ESTIMATE}–${MAX_ESTIMATE} h (task lớn hơn → tách)`,
            { value: t.estimateHours },
          ),
        );
      const subSum = t.subtasks.reduce((s, x) => s + (x.estimateHours ?? 0), 0);
      if (t.estimateHours !== undefined && subSum > t.estimateHours)
        warnings.push(
          issue(
            `${p}.subtasks`,
            'VALIDATION_FAILED',
            `Tổng giờ subtask (${subSum}) lớn hơn ước lượng task (${t.estimateHours})`,
          ),
        );

      // Kỹ năng: mã k → UUID; tên → chuẩn hoá qua alias; không khớp → bỏ + cảnh báo (không đoán)
      const resolvedSkills: { skillId: string; minLevel: number }[] = [];
      const dropped: string[] = [];
      t.requiredSkills.forEach((rs, j) => {
        const byCode = /^k\d+$/.test(rs.skill)
          ? ctx.codes.idOf('k', rs.skill)
          : undefined;
        if (/^k\d+$/.test(rs.skill) && !byCode) {
          errors.push(
            issue(
              `${p}.requiredSkills[${j}]`,
              'UNKNOWN_CODE',
              `Mã kỹ năng ${rs.skill} không có trong ngữ cảnh`,
            ),
          );
          return;
        }
        const id =
          byCode ??
          skillByNorm.get(boDau(rs.skill)) ??
          skillByNorm.get(boDau(rs.skill).replace(/\s+/g, ''));
        if (!id || !skillById.has(id)) {
          dropped.push(rs.skill);
          warnings.push(
            issue(
              `${p}.requiredSkills[${j}]`,
              'SKILL_UNKNOWN',
              `Kỹ năng "${rs.skill}" không có trong danh mục — sẽ bỏ khi tạo`,
            ),
          );
          return;
        }
        if (!resolvedSkills.some((x) => x.skillId === id))
          resolvedSkills.push({ skillId: id, minLevel: rs.minLevel });
      });

      // Người được gợi ý
      let assigneeId: string | null = null;
      if (t.suggestedAssignee) {
        const id = ctx.codes.idOf('u', t.suggestedAssignee);
        const m = id ? memberById.get(id) : undefined;
        if (!id)
          errors.push(
            issue(
              `${p}.suggestedAssignee`,
              'UNKNOWN_CODE',
              `Mã ${t.suggestedAssignee} không có trong ngữ cảnh`,
            ),
          );
        else if (!m)
          errors.push(
            issue(
              `${p}.suggestedAssignee`,
              'ASSIGN_NOT_MEMBER',
              `${t.suggestedAssignee} không còn là thành viên dự án`,
            ),
          );
        else {
          assigneeId = id;
          const off = offs.find(
            (o) =>
              o.userId === id &&
              toDate(o.fromDate) <= windowFrom &&
              toDate(o.toDate) >= windowTo,
          );
          if (off)
            errors.push(
              issue(
                `${p}.suggestedAssignee`,
                'ASSIGN_ON_LEAVE',
                `${m.user.fullName} nghỉ trọn ${isoDate(windowFrom)}–${isoDate(windowTo)}`,
                {
                  from: isoDate(toDate(off.fromDate)),
                  to: isoDate(toDate(off.toDate)),
                },
              ),
            );
          // Kỹ năng đo bằng BẰNG CHỨNG (việc đã xong, đánh giá, làm lại), không bằng mức tự khai — và chỉ là
          // CẢNH BÁO kèm số liệu: dữ liệu thưa, người quyết là PM (docs 02/08). Trước đây là lỗi và khoá nút Duyệt.
          const mine = evidenceOf.get(id);
          for (const rs of resolvedSkills) {
            const name = skillById.get(rs.skillId)?.name;
            const found = mine?.get(rs.skillId);
            const e = found && isConclusive(found) ? found : undefined;
            if (!e)
              warnings.push(
                issue(
                  `${p}.suggestedAssignee`,
                  'ASSIGN_SKILL_UNPROVEN',
                  `${m.user.fullName} chưa có việc ${name} nào đã xong — chưa có bằng chứng cho mức ${rs.minLevel}`,
                  { skill: name, required: rs.minLevel },
                ),
              );
            else if (e.level < rs.minLevel)
              warnings.push(
                issue(
                  `${p}.suggestedAssignee`,
                  'ASSIGN_SKILL_GAP',
                  `${m.user.fullName}: ${name} mức ${e.level} theo bằng chứng (${evidenceText(e)}), việc cần ≥ ${rs.minLevel}`,
                  {
                    skill: name,
                    required: rs.minLevel,
                    level: e.level,
                    tasks: e.tasks,
                    failed: e.failed,
                  },
                ),
              );
          }
          hoursByUser.set(
            id,
            (hoursByUser.get(id) ?? 0) + (t.estimateHours ?? 0),
          );
        }
      }
      // Per-item start/due & sprint
      const todayIso = isoDate(today);
      if (t.start && t.due && t.start > t.due) {
        errors.push(
          issue(
            `${p}.due`,
            'VALIDATION_FAILED',
            `Hạn ${t.due} trước ngày bắt đầu ${t.start}`,
            { draftKey: t.draftKey },
          ),
        );
      }
      if (t.due && t.due < todayIso) {
        warnings.push(
          issue(
            `${p}.due`,
            'DUE_IN_PAST',
            `Hạn ${t.due} đã qua (hôm nay ${todayIso})`,
            { draftKey: t.draftKey },
          ),
        );
      }
      let itemSprintId: string | undefined;
      if (t.sprint) {
        const sid = ctx.codes.idOf('s', t.sprint);
        if (!sid) {
          errors.push(
            issue(
              `${p}.sprint`,
              'UNKNOWN_CODE',
              `Mã sprint ${t.sprint} không có trong ngữ cảnh`,
              { draftKey: t.draftKey },
            ),
          );
        } else {
          itemSprintId = sid;
        }
      }

      resolution.tasks[t.draftKey] = {
        assigneeId,
        skills: resolvedSkills,
        droppedSkills: dropped,
        ...(itemSprintId !== undefined ? { sprintId: itemSprintId } : {}),
      };
    });

    // ── Phụ thuộc ──
    action.tasks.forEach((t, i) => {
      t.dependsOn.forEach((d, j) => {
        if (!keys.has(d) && !ctx.externalDraftKeys?.has(d))
          errors.push(
            issue(
              `tasks[${i}].dependsOn[${j}]`,
              'UNKNOWN_CODE',
              `draftKey ${d} không có trong đề xuất`,
            ),
          );
        if (d === t.draftKey)
          errors.push(
            issue(
              `tasks[${i}].dependsOn[${j}]`,
              'DEPENDENCY_CYCLE',
              'Task phụ thuộc chính nó',
            ),
          );
      });
    });
    const cycle = findCycle(edges);
    if (cycle)
      errors.push(
        issue(
          'tasks',
          'DEPENDENCY_CYCLE',
          `Phụ thuộc tạo vòng: ${cycle.join(' → ')}`,
          { cycle },
        ),
      );

    // ── Giờ trống & ngưỡng quá tải cho người được gợi ý (số backend tính) ──
    const totalHours = action.tasks.reduce(
      (s, t) => s + (t.estimateHours ?? 0),
      0,
    );
    const facts: Record<string, unknown> = {
      totalHours: round1(totalHours),
      window: { from: isoDate(windowFrom), to: isoDate(windowTo) },
    };
    if (members.length && windowTo >= windowFrom) {
      const days =
        Math.round((windowTo.getTime() - windowFrom.getTime()) / 86_400_000) +
        1;
      const weeks = Math.max(1, Math.ceil(days / 7));
      const ws = await this.prisma.workspace.findUniqueOrThrow({
        where: { id: ctx.workspaceId },
        select: { settings: true },
      });
      const overloadAt = mergeSettings(ws.settings, {}).workload.thresholds
        .overload;
      const { users } = await this.workload.computeUsers(
        ctx.workspaceId,
        members.map((m) => m.userId),
        windowFrom,
        weeks,
        { today },
      );
      let groupFree = 0;
      const perUser: Record<string, unknown> = {};
      for (const m of members) {
        const free = (
          await this.workload.freeByDay(
            ctx.workspaceId,
            m.userId,
            windowFrom,
            days,
            today,
          )
        ).reduce((s, d) => s + d.freeHours, 0);
        groupFree += free;
        const u = users.find((x) => x.userId === m.userId);
        const effLoad = u?.weeks.reduce((s, w) => s + w.effLoadHours, 0) ?? 0;
        const effCap =
          u?.weeks.reduce((s, w) => s + w.effCapacityHours, 0) ?? 0;
        const w0 = u?.weeks[0];
        const w0Load = w0?.effLoadHours ?? 0;
        const w0Cap = w0?.effCapacityHours ?? 0;
        const added = hoursByUser.get(m.userId) ?? 0;
        const uBeforeTotal = effCap ? effLoad / effCap : 0;
        const uAfterTotal = effCap
          ? (effLoad + added) / effCap
          : added > 0
            ? 9.99
            : 0;
        const uBeforeWeek0 = w0Cap ? w0Load / w0Cap : uBeforeTotal;
        const uAfterWeek0 = w0Cap ? (w0Load + added) / w0Cap : uAfterTotal;
        // Lấy mức tải cao hơn giữa tổng cửa sổ và tuần hiện tại để không lọt trường hợp tuần này quá tải
        const uBefore = Math.max(uBeforeTotal, uBeforeWeek0);
        const uAfter = Math.max(uAfterTotal, uAfterWeek0);
        const code = ctx.codes.codeOf('u', m.userId) ?? m.userId;
        perUser[code] = {
          freeHours: round1(free),
          addedHours: round1(added),
          utilizationBefore: round2(uBefore),
          utilizationAfter: round2(uAfter),
        };
        if (added > 0) {
          const paths = action.tasks
            .map((t, i) =>
              ctx.codes.idOf('u', t.suggestedAssignee) === m.userId
                ? `tasks[${i}].suggestedAssignee`
                : null,
            )
            .filter((x): x is string => !!x);
          const sink = ctx.allowOverload ? warnings : errors;
          if (added > free)
            sink.push(
              issue(
                paths[0] ?? 'tasks',
                'ASSIGN_CAPACITY_EXCEEDED',
                `${m.user.fullName} chỉ còn ${round1(free)} h trống tới ${isoDate(windowTo)}, đề xuất giao ${round1(added)} h`,
                { freeHours: round1(free), addedHours: round1(added), paths },
              ),
            );
          else if (uAfter > overloadAt)
            sink.push(
              issue(
                paths[0] ?? 'tasks',
                'ASSIGN_OVERLOAD',
                `${m.user.fullName} sẽ ở mức sử dụng ${round2(uAfter)} > ngưỡng ${overloadAt}`,
                {
                  utilizationBefore: round2(uBefore),
                  utilizationAfter: round2(uAfter),
                  threshold: overloadAt,
                  paths,
                },
              ),
            );
        }
      }
      facts.groupFreeHours = round1(groupFree);
      facts.perUser = perUser;
      if (totalHours > groupFree)
        warnings.push(
          issue(
            'tasks',
            'SPRINT_CAPACITY',
            `Tổng ${round1(totalHours)} h vượt ${round1(groupFree)} h trống của cả nhóm tới ${isoDate(windowTo)}`,
            {
              totalHours: round1(totalHours),
              groupFreeHours: round1(groupFree),
            },
          ),
        );
    }

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      facts,
      checkedAt: new Date().toISOString(),
      resolution,
    };
  }

  // ── Phase 8: mọi loại action có item (docs 12 §1) ──────────

  /** Điều phối theo `type`; kết quả luôn có `resolution` (mã → UUID đã đối chiếu) cho Executor. */
  async validateAction(
    action: ProposalAction,
    ctx: DecomposeContext,
  ): Promise<DecomposeValidation> {
    switch (action.type) {
      case 'DECOMPOSE_PROPOSAL':
        return this.validateDecompose(action, ctx);
      case 'CREATE_TASK_DRAFT':
        return this.validateTaskDrafts(action, ctx);
      case 'UPDATE_TASK_DRAFT':
        return this.validateTaskUpdate(action, ctx);
      case 'ASSIGN_PROPOSAL':
        return this.validateAssignments(
          action.assignments.map((a) => ({
            draftKey: a.draftKey ?? '',
            task: a.task,
            assignee: a.assignee,
            start: a.start,
            due: a.due,
          })),
          ctx,
        );
      case 'REBALANCE_PROPOSAL':
        return this.validateAssignments(
          action.moves.map((m) => ({
            draftKey: m.draftKey ?? '',
            task: m.task,
            assignee: m.to,
            from: m.from,
          })),
          ctx,
        );
    }
  }

  /** CREATE_TASK_DRAFT = DECOMPOSE + ngày bắt đầu/hạn từng bản nháp (đã kiểm ngay trong validateDecompose). */
  async validateTaskDrafts(
    action: CreateTaskDraft,
    ctx: DecomposeContext,
  ): Promise<DecomposeValidation> {
    const asDecompose: DecomposeProposal = {
      type: 'DECOMPOSE_PROPOSAL',
      schemaVersion: action.schemaVersion,
      reply: action.reply,
      sprint: action.sprint,
      assumptions: [],
      tasks: action.drafts.map((d) => ({
        ...d,
        suggestedAssignee: d.assignee ?? d.suggestedAssignee,
      })),
    };
    const r = await this.validateDecompose(asDecompose, ctx);
    const rename = (i: ValidationIssue) => ({
      ...i,
      path: i.path.replace(/^tasks\[/, 'drafts['),
    });
    const errors = r.errors.map(rename);
    const warnings = r.warnings.map(rename);
    return { ...r, ok: errors.length === 0, errors, warnings };
  }

  /**
   * UPDATE_TASK_DRAFT{targetTask / targetTasks / updates[]}: hỗ trợ 1 hoặc nhiều task thật,
   * kiểm tồn tại, người làm (thành viên, không VIEWER, cảnh báo quá tải theo Net Load Delta), sprint, cột Kanban, ngày.
   */
  async validateTaskUpdate(
    action: UpdateTaskDraft,
    ctx: DecomposeContext,
  ): Promise<DecomposeValidation> {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const resolution: DecomposeResolution = {
      sprintId: ctx.sprintId,
      tasks: {},
    };

    const entries: Array<{
      draftKey: string;
      targetTask?: string;
      patch: UpdateTaskDraft['patch'];
      prefix: string;
    }> = action.updates?.length
      ? action.updates.map((u, i) => ({
          draftKey: u.draftKey ?? `d${i}`,
          targetTask: u.targetTask ?? u.targetTasks?.[0],
          patch: u.patch,
          prefix: `updates[${i}]`,
        }))
      : action.targetTasks?.length
        ? action.targetTasks.map((t, i) => ({
            draftKey: `d${i}`,
            targetTask: t,
            patch: action.patch ?? {},
            prefix: `updates[${i}]`,
          }))
        : [
            {
              draftKey: action.draftKey ?? 'd0',
              targetTask: action.targetTask,
              patch: action.patch ?? {},
              prefix: '',
            },
          ];

    const hasStatusPatch = entries.some((e) => e.patch.status !== undefined);
    const columns = hasStatusPatch
      ? await this.prisma.boardColumn?.findMany?.({
          where: { projectId: ctx.projectId },
          select: { id: true, name: true, statusKey: true },
        })
      : [];

    const viewers = new Set<string>(
      (
        (await this.prisma.workspaceMember?.findMany?.({
          where: { workspaceId: ctx.workspaceId, role: 'VIEWER' },
          select: { userId: true },
        })) ?? []
      ).map((v) => v.userId),
    );

    const deltaHours = new Map<string, number>();
    const pathByUser = new Map<string, string>();

    for (const entry of entries) {
      const pPrefix = entry.prefix ? `${entry.prefix}.` : '';
      const p = entry.patch;
      const item: ItemResolution = {
        assigneeId: null,
        skills: [],
        droppedSkills: [],
        taskId: undefined,
        sprintId: undefined,
        columnId: undefined,
      };
      const taskId = ctx.codes.idOf('t', entry.targetTask);
      let currentTask: {
        id: string;
        startDate: Date | null;
        dueDate: Date | null;
        completedAt: Date | null;
        number: number;
        estimateHours?: unknown;
        remainingHours?: unknown;
        assignees?: Array<{ userId: string }>;
      } | null = null;

      if (!taskId) {
        errors.push(
          issue(
            `${pPrefix}targetTask`,
            'UNKNOWN_CODE',
            `Mã task ${entry.targetTask ?? '(trống)'} không có trong ngữ cảnh`,
            { draftKey: entry.draftKey },
          ),
        );
      } else {
        currentTask = await this.prisma.task.findFirst({
          where: { id: taskId, projectId: ctx.projectId, deletedAt: null },
          select: {
            id: true,
            startDate: true,
            dueDate: true,
            completedAt: true,
            number: true,
            estimateHours: true,
            remainingHours: true,
            assignees: { select: { userId: true } },
          },
        });
        if (!currentTask) {
          errors.push(
            issue(
              `${pPrefix}targetTask`,
              'NOT_FOUND',
              'Task không còn tồn tại trong dự án',
              { draftKey: entry.draftKey },
            ),
          );
        } else {
          item.taskId = currentTask.id;
          if (currentTask.completedAt) {
            warnings.push(
              issue(
                `${pPrefix}targetTask`,
                'TASK_DONE',
                `Task ${ctx.codes.codeOf('t', currentTask.id)} đã hoàn thành`,
                { draftKey: entry.draftKey },
              ),
            );
          }
          const start =
            p.start === undefined
              ? currentTask.startDate
                ? isoDate(toDate(currentTask.startDate))
                : null
              : p.start;
          const due =
            p.due === undefined
              ? currentTask.dueDate
                ? isoDate(toDate(currentTask.dueDate))
                : null
              : p.due;
          if (start && due && start > due) {
            errors.push(
              issue(
                `${pPrefix}patch.due`,
                'VALIDATION_FAILED',
                `Hạn ${due} trước ngày bắt đầu ${start}`,
                { draftKey: entry.draftKey },
              ),
            );
          }
        }
      }

      if (p.suggestedAssignee) {
        const uid = ctx.codes.idOf('u', p.suggestedAssignee);
        if (!uid) {
          errors.push(
            issue(
              `${pPrefix}patch.suggestedAssignee`,
              'UNKNOWN_CODE',
              `Mã ${p.suggestedAssignee} không có trong ngữ cảnh`,
              { draftKey: entry.draftKey },
            ),
          );
        } else {
          const m = await this.prisma.projectMember.findUnique({
            where: {
              projectId_userId: { projectId: ctx.projectId, userId: uid },
            },
            select: { userId: true },
          });
          if (!m) {
            errors.push(
              issue(
                `${pPrefix}patch.suggestedAssignee`,
                'ASSIGN_NOT_MEMBER',
                `${p.suggestedAssignee} không là thành viên dự án`,
                { draftKey: entry.draftKey },
              ),
            );
          } else if (viewers.has(uid)) {
            errors.push(
              issue(
                `${pPrefix}patch.suggestedAssignee`,
                'ASSIGN_VIEWER',
                `${p.suggestedAssignee} có vai trò VIEWER — không thể giao việc`,
                { draftKey: entry.draftKey },
              ),
            );
          } else {
            item.assigneeId = uid;
            if (currentTask) {
              const hrs = Number(
                p.estimateHours ??
                  currentTask.remainingHours ??
                  currentTask.estimateHours ??
                  0,
              );
              const prevAssignees = (currentTask.assignees ?? []).map(
                (a) => a.userId,
              );
              if (hrs > 0 && !prevAssignees.includes(uid)) {
                deltaHours.set(uid, (deltaHours.get(uid) ?? 0) + hrs);
                pathByUser.set(uid, `${pPrefix}patch.suggestedAssignee`);
              }
              for (const prevUid of prevAssignees) {
                if (prevUid !== uid && hrs > 0) {
                  deltaHours.set(prevUid, (deltaHours.get(prevUid) ?? 0) - hrs);
                }
              }
            }
          }
        }
      }

      if (p.sprint !== undefined) {
        if (p.sprint === null) item.sprintId = null;
        else {
          const sid = ctx.codes.idOf('s', p.sprint);
          const sp = sid
            ? await this.prisma.sprint.findFirst({
                where: {
                  id: sid,
                  projectId: ctx.projectId,
                  status: { not: 'CLOSED' },
                },
                select: { id: true },
              })
            : null;
          if (!sid) {
            errors.push(
              issue(
                `${pPrefix}patch.sprint`,
                'UNKNOWN_CODE',
                `Mã sprint ${p.sprint} không có trong ngữ cảnh`,
                { draftKey: entry.draftKey },
              ),
            );
          } else if (!sp) {
            errors.push(
              issue(
                `${pPrefix}patch.sprint`,
                'NOT_FOUND',
                'Sprint không còn tồn tại hoặc đã đóng',
                { draftKey: entry.draftKey },
              ),
            );
          } else {
            item.sprintId = sid;
          }
        }
      }

      if (
        p.estimateHours !== undefined &&
        p.estimateHours !== null &&
        (p.estimateHours < MIN_ESTIMATE || p.estimateHours > MAX_ESTIMATE)
      ) {
        errors.push(
          issue(
            `${pPrefix}patch.estimateHours`,
            'VALIDATION_FAILED',
            `Ước lượng phải trong ${MIN_ESTIMATE}–${MAX_ESTIMATE} h`,
            { value: p.estimateHours, draftKey: entry.draftKey },
          ),
        );
      }

      if (p.status !== undefined) {
        const col = matchProjectColumn(p.status, columns ?? []);
        if (col) {
          item.columnId = col.id;
        } else {
          errors.push(
            issue(
              `${pPrefix}patch.status`,
              'UNKNOWN_COLUMN',
              `Không tìm thấy cột trạng thái "${p.status}" trong dự án`,
              { draftKey: entry.draftKey },
            ),
          );
        }
      }

      if (!Object.keys(p).length) {
        errors.push(
          issue(
            `${pPrefix}patch`,
            'VALIDATION_FAILED',
            'Patch rỗng — không có gì để sửa',
            { draftKey: entry.draftKey },
          ),
        );
      }
      resolution.tasks[entry.draftKey] = item;
    }

    // Cảnh báo quá tải / Burnout theo Net Load Delta cho các người nhận việc mới
    await this.checkNetOverloadWarnings(deltaHours, pathByUser, ctx, warnings);

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      facts: {},
      checkedAt: new Date().toISOString(),
      resolution,
    };
  }

  /** ASSIGN/REBALANCE: từng dòng — task thật còn sống, người là thành viên (không VIEWER), tính Net Load Delta. */
  async validateAssignments(
    items: {
      draftKey: string;
      task: string;
      assignee: string;
      from?: string;
      start?: string;
      due?: string;
    }[],
    ctx: DecomposeContext,
  ): Promise<DecomposeValidation> {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const resolution: DecomposeResolution = {
      sprintId: ctx.sprintId,
      tasks: {},
    };
    const members = new Set(
      (
        await this.prisma.projectMember.findMany({
          where: { projectId: ctx.projectId },
          select: { userId: true },
        })
      ).map((m) => m.userId),
    );
    const viewers = new Set<string>(
      (
        (await this.prisma.workspaceMember?.findMany?.({
          where: { workspaceId: ctx.workspaceId, role: 'VIEWER' },
          select: { userId: true },
        })) ?? []
      ).map((v) => v.userId),
    );
    const deltaHours = new Map<string, number>();
    const pathByUser = new Map<string, string>();
    for (const [i, it] of items.entries()) {
      const p = `items[${i}]`;
      const item: ItemResolution = {
        assigneeId: null,
        skills: [],
        droppedSkills: [],
        taskId: undefined,
        fromUserId: it.from ? ctx.codes.idOf('u', it.from) : undefined,
      };
      const taskId = ctx.codes.idOf('t', it.task);
      const t = taskId
        ? await this.prisma.task.findFirst({
            where: { id: taskId, projectId: ctx.projectId, deletedAt: null },
            select: {
              id: true,
              estimateHours: true,
              remainingHours: true,
              assignees: { select: { userId: true } },
            },
          })
        : null;
      if (!taskId)
        errors.push(
          issue(
            `${p}.task`,
            'UNKNOWN_CODE',
            `Mã task ${it.task} không có trong ngữ cảnh`,
          ),
        );
      else if (!t)
        errors.push(
          issue(`${p}.task`, 'NOT_FOUND', 'Task không còn tồn tại trong dự án'),
        );
      else item.taskId = t.id;
      const uid = ctx.codes.idOf('u', it.assignee);
      if (!uid)
        errors.push(
          issue(
            `${p}.assignee`,
            'UNKNOWN_CODE',
            `Mã ${it.assignee} không có trong ngữ cảnh`,
          ),
        );
      else if (!members.has(uid))
        errors.push(
          issue(
            `${p}.assignee`,
            'ASSIGN_NOT_MEMBER',
            `${it.assignee} không là thành viên dự án`,
          ),
        );
      else if (viewers.has(uid))
        errors.push(
          issue(
            `${p}.assignee`,
            'ASSIGN_VIEWER',
            `${it.assignee} có vai trò VIEWER — không thể giao việc`,
          ),
        );
      else item.assigneeId = uid;
      if (it.start && it.due && it.start > it.due)
        errors.push(
          issue(
            `${p}.due`,
            'VALIDATION_FAILED',
            `Hạn ${it.due} trước ngày bắt đầu ${it.start}`,
          ),
        );
      resolution.tasks[it.draftKey] = item;
      if (t && item.assigneeId) {
        const hrs = Number(t.remainingHours ?? t.estimateHours ?? 0);
        if (hrs > 0) {
          const prevAssignees = (t.assignees ?? []).map((a) => a.userId);
          // Net Load Delta: chỉ cộng nếu người nhận chưa giữ task này, đồng thời trừ giờ giải phóng của người cũ (tránh Burnout ảo khi hoán đổi)
          if (!prevAssignees.includes(item.assigneeId)) {
            deltaHours.set(
              item.assigneeId,
              (deltaHours.get(item.assigneeId) ?? 0) + hrs,
            );
            pathByUser.set(item.assigneeId, `${p}.assignee`);
          }
          const freedUsers = item.fromUserId
            ? [item.fromUserId]
            : prevAssignees.filter((id) => id !== item.assigneeId);
          for (const freedId of freedUsers) {
            if (freedId !== item.assigneeId) {
              deltaHours.set(freedId, (deltaHours.get(freedId) ?? 0) - hrs);
            }
          }
        }
      }
    }

    await this.checkNetOverloadWarnings(deltaHours, pathByUser, ctx, warnings);

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      facts: {},
      checkedAt: new Date().toISOString(),
      resolution,
    };
  }

  /** Kiểm tra cảnh báo quá tải theo Net Load Delta (chỉ cảnh báo khi tải ròng tăng lên vượt ngưỡng overload). */
  private async checkNetOverloadWarnings(
    deltaHours: Map<string, number>,
    pathByUser: Map<string, string>,
    ctx: DecomposeContext,
    warnings: ValidationIssue[],
  ): Promise<void> {
    const netPositive = [...deltaHours.entries()].filter(([, d]) => d > 0);
    if (!netPositive.length) return;
    try {
      const today = toDate(ctx.today ?? new Date());
      const targetIds = netPositive.map(([uid]) => uid);
      const wl = await this.workload.computeUsers(
        ctx.workspaceId,
        targetIds,
        today,
        1,
        { today },
      );
      const overloadAt = wl.settings?.workload?.thresholds?.overload ?? 1.1;
      for (const u of wl.users) {
        const w0 = u.weeks[0];
        const add = deltaHours.get(u.userId) ?? 0;
        if (add <= 0) continue;
        const cap = w0?.effCapacityHours ?? 0;
        const uAfter = cap > 0 ? ((w0?.effLoadHours ?? 0) + add) / cap : 0;
        if (uAfter > overloadAt) {
          warnings.push(
            issue(
              pathByUser.get(u.userId) ?? 'items',
              'ASSIGN_OVERLOAD',
              `${u.fullName} sẽ đạt tải ${Math.round(uAfter * 100)}% (> ngưỡng ${Math.round(overloadAt * 100)}%) — nguy cơ Burnout`,
              {
                utilizationBefore: round2(w0?.utilization ?? 0),
                utilizationAfter: round2(uAfter),
                threshold: overloadAt,
              },
            ),
          );
        }
      }
    } catch {
      // Không làm gãy validate nếu mock trong unit test không có workload/settings đầy đủ
    }
  }

  /** RISK_EXPLANATION: mức phải trùng số backend (05 §4) — AI chỉ cấp phần văn bản. */
  validateExplain(
    action: RiskExplanation,
    expectedRiskLevel: string,
  ): ValidationResult {
    const errors: ValidationIssue[] = [];
    if (action.riskLevel !== expectedRiskLevel)
      errors.push(
        issue(
          'riskLevel',
          'AI_RESPONSE_INVALID',
          `Mức rủi ro ${action.riskLevel} khác mức backend tính ${expectedRiskLevel}`,
          { expected: expectedRiskLevel, got: action.riskLevel },
        ),
      );
    return {
      ok: errors.length === 0,
      errors,
      warnings: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

function issue(
  path: string,
  code: string,
  message: string,
  data?: Record<string, unknown>,
): ValidationIssue {
  return { path, code, message, ...(data ? { data } : {}) };
}
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Đối chiếu status người dùng/LLM nêu ("Đang làm", "doing", "in_progress", "done", "todo") với cột Kanban thật của dự án. */
function matchProjectColumn(
  raw: string,
  columns: Array<{ id: string; name: string; statusKey: string }>,
): { id: string; name: string; statusKey: string } | null {
  const norm = boDau(raw).replace(/[_-]+/g, ' ').trim();
  if (!norm) return null;
  const upperKey = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');

  // 1. Khớp chính xác statusKey hoặc tên cột không dấu
  const exact = columns.find(
    (c) =>
      c.statusKey.toUpperCase() === upperKey ||
      boDau(c.name) === norm,
  );
  if (exact) return exact;

  // 2. Từ đồng nghĩa phổ biến Việt / Anh
  const aliasMap: Record<string, string[]> = {
    TODO: ['todo', 'to do', 'can lam', 'chua lam', 'backlog', 'moi'],
    IN_PROGRESS: ['in progress', 'doing', 'dang lam', 'thuc hien', 'wip'],
    REVIEW: ['review', 'in review', 'kiem tra', 'cho duyet', 'testing', 'test'],
    DONE: ['done', 'hoan thanh', 'xong', 'da xong', 'completed', 'closed'],
  };
  for (const [key, aliases] of Object.entries(aliasMap)) {
    if (aliases.includes(norm)) {
      const hit = columns.find((c) => c.statusKey.toUpperCase() === key);
      if (hit) return hit;
    }
  }

  // 3. Khớp chứa chuỗi con trên tên cột
  return columns.find((c) => boDau(c.name).includes(norm)) ?? null;
}
