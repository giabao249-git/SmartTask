import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AiPurpose, ChatRole, Prisma } from '@prisma/client';
import type {
  BatchActions,
  CreateTaskDraft,
  DraftPatch,
  RebalanceProposal,
  StructuredAction,
  SwapAssignees,
  TaskUpdateFilter,
  TaskUpdateOp,
  UpdateTaskDraft,
  ValidationIssue,
  ValidationResult,
} from '@smarttask/shared';
import { ProjectAccessService } from '../../common/access/project-access.service';
import { AppError } from '../../common/app-error';
import { PrismaService } from '../../prisma/prisma.service';
import { AI_EVENTS, type AiSessionUpdatedPayload } from '../ai.events';
import { AiConfigService } from '../ai-config/ai-config.service';
import { AiService } from '../ai.service';
import { DeterministicAllocatorService } from '../allocator/deterministic-allocator.service';
import type { BuiltContext } from '../context/context-builder.service';
import { CodeBook, type CodeMap } from '../context/short-codes';
import type { ChatDto, CreateSessionDto, PatchSessionDto } from '../dto/ai.dto';
import {
  assignServerKeys,
  filterItems,
  isProposalAction,
  itemsOf,
  patchItem,
  type ItemStatusMap,
  type ProposalAction,
} from '../proposals/draft-items';
import {
  ProposalsService,
  type ProposalPayload,
  type ProposalRow,
} from '../proposals/proposals.service';
import { AiProviderService } from '../provider/ai-provider.service';
import { QuotaService } from '../quota/quota.service';
import { AiQueryService, trimQueryResult } from '../query/query.service';
import {
  ActionValidatorService,
  type DecomposeValidation,
} from '../validator/action-validator.service';
import { boDau } from '../validator/graph';

const HISTORY_LIMIT = 20;

const SESSION_SELECT = {
  id: true,
  userId: true,
  workspaceId: true,
  projectId: true,
  title: true,
  nextDraftSeq: true,
  lastTurnAt: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;
type SessionRow = Prisma.ChatSessionGetPayload<{
  select: typeof SESSION_SELECT;
}>;

/** Một hiệu ứng nguyên tử chờ ghi sau khi LLM trả và Validator kiểm — chỉ ghi khi lượt kết thúc bình thường. */
type StagedEffect =
  | {
      kind: 'create';
      action: ProposalAction;
      keyMap: Record<string, string>;
      keyCount: number;
      firstSeq: number;
      codeMap: CodeMap;
      validation: DecomposeValidation | null;
    }
  | {
      kind: 'patch';
      row: ProposalRow;
      action: ProposalAction;
      codeMap: CodeMap;
      sprintId?: string | null;
      historySummary: string;
      validation: DecomposeValidation;
    }
  | {
      kind: 'discard';
      row: ProposalRow;
      keys: string[] | 'all';
      reason?: string;
    }
  | {
      kind: 'undo';
      row: ProposalRow;
      steps: number;
    };

export interface BatchMeta {
  appliedKeys: string[];
  skipped: string[];
  summaries: string[];
}

/**
 * Chat theo phiên (docs 12): mỗi lượt = 1 lượt LLM; bản nháp sống ở DB (`ai_proposals.session_id`), UI vẽ từ server.
 * Không có lượt chat nào ghi task thật — chỉ `POST /ai/proposals/:id/apply` (AiService.apply) ghi.
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  /** Cache idempotent ngắn hạn (10 phút) theo clientMessageId để retry sau rớt mạng không tạo trùng tin/proposal */
  private readonly idempotencyCache = new Map<
    string,
    { expiresAt: number; result: unknown }
  >();
  private readonly inFlightClientIds = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccessService,
    private readonly ai: AiService,
    private readonly aiConfig: AiConfigService,
    private readonly provider: AiProviderService,
    private readonly allocator: DeterministicAllocatorService,
    private readonly validator: ActionValidatorService,
    private readonly proposals: ProposalsService,
    private readonly quota: QuotaService,
    private readonly events: EventEmitter2,
    private readonly query: AiQueryService,
  ) {}

  // ── Phiên ──────────────────────────────────────────────────

  async listSessions(
    userId: string,
    projectId?: string,
    includeArchived = false,
  ) {
    const rows = await this.prisma.chatSession.findMany({
      where: {
        userId,
        ...(projectId ? { projectId } : {}),
        ...(includeArchived ? {} : { archivedAt: null }),
      },
      orderBy: [
        { lastTurnAt: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ],
      take: 100,
      select: {
        ...SESSION_SELECT,
        _count: { select: { messages: true } },
        proposals: { where: { status: 'DRAFT' }, select: { kind: true } },
      },
    });
    return rows.map((r) => ({
      ...this.sessionView(r),
      messageCount: r._count.messages,
      openDrafts: r.proposals.length,
      openKinds: [...new Set(r.proposals.map((p) => p.kind))],
    }));
  }

  async createSession(userId: string, dto: CreateSessionDto) {
    const access = await this.access.assertEdit(userId, dto.projectId);
    const row = await this.prisma.chatSession.create({
      data: {
        userId,
        workspaceId: access.workspaceId,
        projectId: dto.projectId,
        title: dto.title ?? null,
      },
      select: SESSION_SELECT,
    });
    this.emitSession(row, 'created');
    return this.sessionView(row);
  }

  /** `{session, messages[], proposals[]}` — dùng khi mở lại; chỉ chủ phiên. */
  async getSession(userId: string, id: string) {
    const row = await this.own(userId, id);
    const [messages, proposals] = await Promise.all([
      this.prisma.chatMessage.findMany({
        where: { sessionId: id },
        orderBy: { createdAt: 'asc' },
        take: 500,
        select: {
          id: true,
          role: true,
          text: true,
          structuredData: true,
          schemaVersion: true,
          parseFailed: true,
          createdAt: true,
        },
      }),
      this.proposals.ofSession(id),
    ]);
    return {
      session: this.sessionView(row),
      messages,
      proposals: proposals.map((p) => this.proposals.view(p)),
    };
  }

  async sessionProposals(userId: string, id: string) {
    await this.own(userId, id);
    return (await this.proposals.ofSession(id)).map((p) =>
      this.proposals.view(p),
    );
  }

  async patchSession(userId: string, id: string, dto: PatchSessionDto) {
    await this.own(userId, id);
    const row = await this.prisma.chatSession.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.archived !== undefined
          ? { archivedAt: dto.archived ? new Date() : null }
          : {}),
      },
      select: SESSION_SELECT,
    });
    this.emitSession(
      row,
      dto.archived !== undefined
        ? dto.archived
          ? 'archived'
          : 'reopened'
        : 'renamed',
    );
    return this.sessionView(row);
  }

  /** Xoá phiên: DRAFT của phiên → REJECTED (giữ lịch sử feedback), APPLIED giữ lại (session_id SetNull). */
  async deleteSession(userId: string, id: string): Promise<void> {
    const row = await this.own(userId, id);
    for (const p of await this.proposals.openInSession(id))
      await this.proposals.discardItems(p, 'all', 'xoá phiên');
    await this.prisma.chatSession.delete({ where: { id } });
    this.emitSession(row, 'deleted');
  }

  // ── Một lượt chat ──────────────────────────────────────────

  async chat(userId: string, dto: ChatDto) {
    const access = await this.access.assertEdit(userId, dto.projectId);
    const endpoint = 'POST /ai/chat';
    const idemKey = dto.clientMessageId
      ? `${userId}:${dto.projectId}:${dto.clientMessageId}`
      : null;

    if (idemKey) {
      const now = Date.now();
      const cached = this.idempotencyCache.get(idemKey);
      if (cached && cached.expiresAt > now) {
        this.logger.log(
          `[AI Chat] Trả kết quả idempotent cho clientMessageId=${dto.clientMessageId} (tránh double-book)`,
        );
        return cached.result as Awaited<
          ReturnType<ChatService['executeChatTurn']>
        >;
      }
      if (this.inFlightClientIds.has(idemKey)) {
        throw AppError.conflict('AI_TURN_IN_PROGRESS', {
          clientMessageId: dto.clientMessageId,
        });
      }
      this.inFlightClientIds.add(idemKey);
    }

    try {
      const result = await this.executeChatTurn(userId, dto, access, endpoint);
      if (idemKey) {
        const now = Date.now();
        if (this.idempotencyCache.size >= 500) {
          for (const [k, v] of this.idempotencyCache) {
            if (v.expiresAt <= now) this.idempotencyCache.delete(k);
          }
          if (this.idempotencyCache.size >= 500) {
            const firstKey = this.idempotencyCache.keys().next().value;
            if (firstKey) this.idempotencyCache.delete(firstKey);
          }
        }
        this.idempotencyCache.set(idemKey, {
          expiresAt: now + 10 * 60_000,
          result,
        });
      }
      return result;
    } finally {
      if (idemKey) this.inFlightClientIds.delete(idemKey);
    }
  }

  private async executeChatTurn(
    userId: string,
    dto: ChatDto,
    access: { workspaceId: string },
    endpoint: string,
  ) {
    const session = dto.sessionId
      ? await this.own(userId, dto.sessionId)
      : await this.prisma.chatSession.create({
          data: {
            userId,
            workspaceId: access.workspaceId,
            projectId: dto.projectId,
            title: dto.text.slice(0, 80),
          },
          select: SESSION_SELECT,
        });
    if (session.projectId !== dto.projectId)
      throw AppError.unprocessable('VALIDATION_FAILED', {
        fields: ['sessionId thuộc dự án khác'],
      });
    if (session.archivedAt)
      throw AppError.conflict('CONFLICT', {
        reason: 'Phiên đã lưu trữ — mở lại trước',
      });

    return this.proposals.withLock(
      `session:${session.id}`,
      async () => {
        await this.quota.assert(
          userId,
          access.workspaceId,
          AiPurpose.CHAT,
          endpoint,
        );
        const userMsg = await this.prisma.chatMessage.create({
          data: { sessionId: session.id, role: ChatRole.USER, text: dto.text },
          select: { id: true, createdAt: true },
        });
        const [open, history, nextSeq] = await Promise.all([
          this.proposals.ofSession(session.id),
          this.prisma.chatMessage.findMany({
            where: { sessionId: session.id, id: { not: userMsg.id } },
            orderBy: { createdAt: 'desc' },
            take: HISTORY_LIMIT,
            select: { role: true, text: true, structuredData: true },
          }),
          this.proposals.nextSeq(session.id),
        ]);
        const config = await this.aiConfig.resolve(
          access.workspaceId,
          AiPurpose.CHAT,
        );

        const hold: {
          effects: StagedEffect[];
          action: StructuredAction | null;
          batchMeta: BatchMeta | null;
        } = {
          effects: [],
          action: null,
          batchMeta: null,
        };
        const turn = await this.runTurnOrRecord(session.id, () =>
          this.ai.runTurn(
            config,
            {
              userId,
              projectId: dto.projectId,
              purpose: 'CHAT',
              sprintId: dto.sprintId,
              requirement: dto.text,
              session: {
                id: session.id,
                nextDraftSeq: nextSeq,
                proposals: open,
                messages: history.reverse(),
                selectedCode: dto.selectedCode,
              },
            },
            endpoint,
            dto.text,
            async (action, ctx) => {
              const r = await this.stage(
                action,
                ctx,
                open,
                nextSeq,
                userId,
                access.workspaceId,
                dto.projectId,
                dto.text,
              );
              hold.effects = r.effects;
              hold.action = r.action;
              hold.batchMeta = r.batchMeta ?? null;
              return r.validation;
            },
          ),
        );
        let action = hold.action ?? turn.action;

        // Tránh lệch trạng thái tin nhắn và DB: nếu là action sửa/bỏ/batch nhưng không có thay đổi nào được dàn → đổi thành CHAT_RESPONSE trung thực
        if (
          hold.effects.length === 0 &&
          (action.type === 'UPDATE_TASK_DRAFT' ||
            action.type === 'DISCARD_DRAFT' ||
            action.type === 'BATCH_ACTIONS')
        ) {
          const reason =
            turn.validation?.errors?.[0]?.message ??
            hold.batchMeta?.skipped?.[0] ??
            'Chưa tìm thấy bản nháp hoặc công việc hợp lệ để thay đổi.';
          action = {
            type: 'CHAT_RESPONSE',
            schemaVersion: action.schemaVersion ?? 1,
            reply: `Mình chưa thực hiện thay đổi nào: ${reason}`,
          };
        }

        // Tra cứu (docs 14): chỉ đọc, KHÔNG đụng bản nháp
        const queryResult =
          action.type === 'DATA_QUERY'
            ? await this.query
                .run(action.query, {
                  userId,
                  projectId: dto.projectId,
                  codes: turn.ctx.codes,
                  sessionId: session.id,
                })
                .catch((e: unknown) => {
                  const code = e instanceof AppError ? e.code : 'INTERNAL';
                  this.logger.warn(
                    `Tra cứu ${action.query.intent} lỗi: ${code}`,
                  );
                  return {
                    intent: action.query.intent,
                    generatedAt: new Date().toISOString(),
                    source: { endpoint: '', params: {}, rowCount: 0 },
                    blocks: [
                      {
                        kind: 'note' as const,
                        text: `Không tra cứu được (${code}). Bạn thử hỏi lại rõ hơn giúp nhé.`,
                        tone: 'warning' as const,
                      },
                    ],
                  };
                })
            : null;

        // Đính kèm validation + batchMeta + codeMap để ActionCard đồng bộ 100% với DraftRail
        const structuredPayload = queryResult
          ? {
              ...action,
              queryResult: trimQueryResult(queryResult),
              codeMap: turn.ctx.codes.toJSON(),
            }
          : {
              ...action,
              ...(turn.validation ? { validation: turn.validation } : {}),
              ...(hold.batchMeta ? { batchMeta: hold.batchMeta } : {}),
            };

        const assistant = await this.prisma.chatMessage.create({
          data: {
            sessionId: session.id,
            role: ChatRole.ASSISTANT,
            text: action.reply ?? '',
            structuredData: structuredPayload as unknown as Prisma.InputJsonValue,
            schemaVersion: action.schemaVersion ?? 1,
            parseFailed: !!(action as { parseFailed?: boolean }).parseFailed,
          },
          select: { id: true, createdAt: true },
        });
        await this.provider.attachLog(turn.logId, { messageId: assistant.id });
        await this.commit(
          hold.effects,
          session,
          assistant.id,
          dto.text,
        );
        const updatedSession = await this.prisma.chatSession.update({
          where: { id: session.id },
          data: { lastTurnAt: new Date() },
          select: SESSION_SELECT,
        });
        this.emitSession(updatedSession, 'turn');
        const proposals = (await this.proposals.ofSession(session.id)).map(
          (p) => this.proposals.view(p),
        );
        return {
          sessionId: session.id,
          session: this.sessionView(updatedSession),
          message: {
            id: assistant.id,
            role: 'ASSISTANT',
            text: action.reply ?? '',
            createdAt: assistant.createdAt,
          },
          userMessageId: userMsg.id,
          action,
          validation: turn.validation,
          batchMeta: hold.batchMeta,
          proposals,
          usage: turn.usage,
        };
      },
      'AI_TURN_IN_PROGRESS',
    );
  }

  // ── Dàn việc (Stage) ───────────────────────────────────────

  private async stage(
    action: StructuredAction,
    ctx: BuiltContext,
    open: ProposalRow[],
    nextSeq: number,
    userId: string,
    workspaceId: string,
    projectId: string,
    userText?: string,
  ): Promise<{
    effects: StagedEffect[];
    action: StructuredAction;
    validation: ValidationResult | null;
    batchMeta?: BatchMeta;
  }> {
    const vctx = {
      codes: ctx.codes,
      projectId,
      workspaceId,
      sprintId: ctx.meta.sprintId,
      sprintIsDefault: true,
    };

    // 1. UPDATE_TASK_DRAFT (hỗ trợ sửa 1/nhiều draft đồng nhất/dị biệt, sửa nhiều task thật, lọc where, hoán đổi swapAssignees)
    if (action.type === 'UPDATE_TASK_DRAFT') {
      return this.stageUpdateAction(
        action,
        ctx,
        open,
        nextSeq,
        workspaceId,
        projectId,
        userText,
      );
    }

    // 2. BATCH_ACTIONS (đa ý định: UPDATE/CREATE/DISCARD/SPLIT/MERGE/REBALANCE/SWAP/UNDO trong 1 lượt)
    if (action.type === 'BATCH_ACTIONS') {
      return this.stageBatchActions(
        action,
        ctx,
        open,
        nextSeq,
        userId,
        workspaceId,
        projectId,
        userText,
      );
    }

    // 3. DISCARD_DRAFT (có xử lý partial failure nếu 1 số key đã bỏ/duyệt)
    if (action.type === 'DISCARD_DRAFT') {
      if (action.all) {
        const draftRows = open.filter((r) =>
          Object.values((r.itemStatus ?? {}) as ItemStatusMap).some(
            (st) => st === 'DRAFT',
          ),
        );
        return {
          effects: draftRows.map((row) => ({
            kind: 'discard' as const,
            row,
            keys: 'all' as const,
            reason: action.resolutionReason,
          })),
          action,
          validation: null,
        };
      }
      const { found, issues } = this.proposals.locate(
        open,
        action.targetDraftKeys,
      );
      if (found.size === 0) {
        return {
          effects: [],
          action,
          validation: failed(
            issues.length
              ? issues
              : [
                  {
                    path: 'targetDraftKeys',
                    code: 'UNKNOWN_DRAFT_KEY',
                    message: 'Không tìm thấy bản nháp nào để bỏ',
                  },
                ],
          ),
        };
      }
      const byRow = new Map<string, { row: ProposalRow; keys: string[] }>();
      for (const [k, row] of found) {
        byRow.set(row.id, {
          row,
          keys: [...(byRow.get(row.id)?.keys ?? []), k],
        });
      }
      const skipped = issues.map((i) => i.message);
      const reply = skipped.length
        ? appendNote(action.reply, `Bỏ qua ${skipped.length} mục: ${skipped.join('; ')}.`)
        : action.reply;
      return {
        effects: [...byRow.values()].map((r) => ({
          kind: 'discard' as const,
          row: r.row,
          keys: r.keys,
          reason: action.resolutionReason,
        })),
        action: { ...action, reply },
        validation: null,
        batchMeta: {
          appliedKeys: [...found.keys()],
          skipped,
          summaries: [`Bỏ ${found.size} bản nháp (${[...found.keys()].join(', ')})`],
        },
      };
    }

    // 4. Proposal mới (DECOMPOSE_PROPOSAL / CREATE_TASK_DRAFT / ASSIGN_PROPOSAL / REBALANCE_PROPOSAL)
    if (isProposalAction(action)) {
      const { action: keyed, keyMap, count } = assignServerKeys(action, nextSeq);
      const skipAllocator = /\[\[fake:/i.test(userText ?? '');
      let finalKeyed: ProposalAction = keyed;
      if (
        !skipAllocator &&
        (keyed.type === 'DECOMPOSE_PROPOSAL' ||
          keyed.type === 'CREATE_TASK_DRAFT')
      ) {
        const pendingDraftHoursByUser = this.collectPendingDraftHours(open, ctx.codes);
        const enforced = await this.allocator.enforceForProposal(keyed, {
          projectId,
          workspaceId,
          sprintId: ctx.meta.sprintId,
          codes: ctx.codes,
          pendingDraftHoursByUser,
          userPrompt: userText,
        });
        finalKeyed = enforced.action;
      }
      const externalDraftKeys = this.allSessionDraftKeys(open);
      const allowOverload = this.userAcceptsOverload(userText);
      const v = await this.validator.validateAction(finalKeyed, {
        ...vctx,
        externalDraftKeys,
        allowOverload,
      });
      return {
        effects: [
          {
            kind: 'create',
            action: finalKeyed,
            keyMap,
            keyCount: count,
            firstSeq: nextSeq,
            codeMap: ctx.codes.toJSON(),
            validation: v,
          },
        ],
        action: finalKeyed,
        validation: v,
      };
    }

    // 5. RISK_EXPLANATION
    if (action.type === 'RISK_EXPLANATION') {
      const expected = ctx.facts.forecastRiskLevel;
      return {
        effects: [],
        action,
        validation: expected
          ? this.validator.validateExplain(action, expected)
          : failed([
              {
                path: 'riskLevel',
                code: 'SPRINT_NOT_ACTIVE',
                message:
                  'Chưa có sprint đang chạy hoặc đang chọn — không có mức rủi ro để giải thích',
              },
            ]),
      };
    }

    return { effects: [], action, validation: null };
  }

  // ── Xử lý UPDATE_TASK_DRAFT (đồng nhất, dị biệt, where, nhiều task thật, hoán đổi) ──

  private async stageUpdateAction(
    action: UpdateTaskDraft,
    ctx: BuiltContext,
    open: ProposalRow[],
    nextSeq: number,
    workspaceId: string,
    projectId: string,
    userText?: string,
  ): Promise<{
    effects: StagedEffect[];
    action: StructuredAction;
    validation: ValidationResult | null;
    batchMeta?: BatchMeta;
  }> {
    const effects: StagedEffect[] = [];
    const appliedKeys: string[] = [];
    const skipped: string[] = [];
    const summaries: string[] = [];
    const merged: ValidationResult = {
      ok: true,
      errors: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
      facts: {},
    };
    let seqCursor = nextSeq;

    // Nhánh 1: Hoán đổi việc giữa 2 nhân sự (swapAssignees)
    if (action.swapAssignees) {
      const sw = await this.buildSwapEffects(
        action.swapAssignees,
        ctx,
        open,
        seqCursor,
        workspaceId,
        projectId,
      );
      effects.push(...sw.effects);
      appliedKeys.push(...sw.appliedKeys);
      skipped.push(...sw.skipped);
      summaries.push(...sw.summaries);
      mergeValidation(merged, sw.validation);
      seqCursor = sw.nextSeq;
      if (effects.length === 0) {
        return {
          effects: [],
          action,
          validation: failed([
            {
              path: 'swapAssignees',
              code: 'NOT_FOUND',
              message:
                skipped[0] ?? 'Không tìm thấy công việc nào của hai thành viên này để hoán đổi.',
            },
          ]),
          batchMeta: { appliedKeys, skipped, summaries },
        };
      }
      const reply = skipped.length
        ? appendNote(action.reply, `Lưu ý: ${skipped.join('; ')}.`)
        : action.reply;
      return {
        effects,
        action: { ...action, reply },
        validation: merged,
        batchMeta: { appliedKeys, skipped, summaries },
      };
    }

    // Chuẩn hoá toàn bộ danh sách lệnh sửa về dạng thống nhất TaskUpdateOp[]
    const rawOps: TaskUpdateOp[] = action.updates?.length
      ? action.updates
      : [
          {
            targetTask: action.targetTask,
            targetTasks: action.targetTasks,
            targetDraftKey: action.targetDraftKey,
            targetDraftKeys: action.targetDraftKeys,
            where: action.where,
            patch: action.patch ?? {},
            reason: action.resolutionReason,
          },
        ];

    // Phân giải điều kiện `where` và tách thành draftPatches vs realTaskPatches
    const draftOps: Array<{ draftKey: string; patch: DraftPatch }> = [];
    const realTaskOps: Array<{
      targetTask: string;
      patch: DraftPatch;
      reason?: string;
    }> = [];

    for (const op of rawOps) {
      if (!op.patch || !Object.keys(op.patch).length) {
        skipped.push('Bỏ qua 1 lệnh có patch rỗng');
        continue;
      }
      const explicitDrafts = [
        ...(op.targetDraftKey ? [op.targetDraftKey] : []),
        ...(op.targetDraftKeys ?? []),
      ];
      const explicitReal = [
        ...(op.targetTask ? [op.targetTask] : []),
        ...(op.targetTasks ?? []),
      ];

      for (const dk of explicitDrafts) {
        draftOps.push({ draftKey: dk, patch: op.patch });
      }
      for (const tk of explicitReal) {
        realTaskOps.push({
          targetTask: tk,
          patch: op.patch,
          reason: op.reason,
        });
      }

      if (op.where) {
        if (op.where.scope === 'REAL_TASKS') {
          const matchedTasks = await this.resolveWhereRealTasks(
            projectId,
            ctx.meta.sprintId,
            op.where,
            ctx.codes,
          );
          if (!matchedTasks.length) {
            skipped.push('Không tìm thấy task thật nào khớp điều kiện lọc');
          } else {
            for (const tk of matchedTasks) {
              realTaskOps.push({
                targetTask: tk,
                patch: op.patch,
                reason: op.reason ?? action.resolutionReason,
              });
            }
          }
        } else {
          const matchedDrafts = this.resolveWhereDrafts(open, op.where, ctx.codes);
          if (!matchedDrafts.length) {
            skipped.push('Không tìm thấy bản nháp nào khớp điều kiện lọc');
          } else {
            for (const dk of matchedDrafts) {
              draftOps.push({ draftKey: dk, patch: op.patch });
            }
          }
        }
      }
    }

    if (!draftOps.length && !realTaskOps.length) {
      return {
        effects: [],
        action,
        validation: failed([
          {
            path: 'targetDraftKeys',
            code: 'UNKNOWN_DRAFT_KEY',
            message:
              skipped[0] ??
              'Thiếu targetDraftKeys / targetTasks / where (không xác định được việc cần sửa)',
          },
        ]),
        batchMeta: { appliedKeys, skipped, summaries },
      };
    }

    // Áp dụng các lệnh sửa DRAFT (có Partial Failure + CodeBook an toàn + chỉ validate DRAFT-only)
    if (draftOps.length) {
      const draftRes = await this.applyDraftPatches(
        draftOps,
        open,
        ctx,
        workspaceId,
        projectId,
      );
      effects.push(...draftRes.effects);
      appliedKeys.push(...draftRes.appliedKeys);
      skipped.push(...draftRes.skipped);
      summaries.push(...draftRes.summaries);
      mergeValidation(merged, draftRes.validation);
    }

    // Tạo proposal TASK_UPDATE cho 1 hoặc nhiều TASK THẬT
    if (realTaskOps.length) {
      const realAction: UpdateTaskDraft =
        realTaskOps.length === 1 && !action.updates?.length && !action.targetTasks?.length && !action.where
          ? {
              ...action,
              targetTask: realTaskOps[0].targetTask,
              targetTasks: undefined,
              updates: undefined,
              patch: realTaskOps[0].patch,
            }
          : {
              type: 'UPDATE_TASK_DRAFT',
              schemaVersion: action.schemaVersion ?? 1,
              reply: action.reply,
              patch: {},
              updates: realTaskOps.map((o) => ({
                targetTask: o.targetTask,
                patch: o.patch,
                reason: o.reason,
              })),
              resolutionReason: action.resolutionReason,
            };
      const { action: keyed, keyMap, count } = assignServerKeys(
        realAction,
        seqCursor,
      );
      seqCursor += count;
      const v = await this.validator.validateAction(keyed, {
        codes: ctx.codes,
        projectId,
        workspaceId,
        sprintId: ctx.meta.sprintId,
        sprintIsDefault: true,
        allowOverload: true,
      });
      effects.push({
        kind: 'create',
        action: keyed,
        keyMap,
        keyCount: count,
        firstSeq: seqCursor - count,
        codeMap: ctx.codes.toJSON(),
        validation: v,
      });
      const newKeys = itemsOf(keyed).map((i) => i.draftKey);
      appliedKeys.push(...newKeys);
      summaries.push(`Đề xuất sửa ${realTaskOps.length} công việc thật`);
      mergeValidation(merged, v);

      // Nếu chỉ có 1 proposal sửa task thật (tương thích ngược với e2e cũ) → trả về action đã cấp draftKey
      if (!draftOps.length) {
        const reply = skipped.length
          ? appendNote(keyed.reply, `Lưu ý: ${skipped.join('; ')}.`)
          : keyed.reply;
        return {
          effects,
          action: { ...keyed, reply },
          validation: merged,
          batchMeta: { appliedKeys, skipped, summaries },
        };
      }
    }

    // Nếu không có bất kỳ effect nào thành công → trả validation failed để LLM retry
    if (!effects.length) {
      return {
        effects: [],
        action,
        validation: failed(
          skipped.length
            ? skipped.map((m, i) => ({
                path: `updates[${i}]`,
                code: 'UNKNOWN_DRAFT_KEY',
                message: m,
              }))
            : [
                {
                  path: 'targetDraftKeys',
                  code: 'UNKNOWN_DRAFT_KEY',
                  message: 'Không sửa được mục nào',
                },
              ],
        ),
        batchMeta: { appliedKeys, skipped, summaries },
      };
    }

    const reply = skipped.length
      ? appendNote(
          action.reply,
          `Đã cập nhật ${appliedKeys.length} mục (${appliedKeys.join(', ')}). Bỏ qua ${skipped.length} mục: ${skipped.join('; ')}.`,
        )
      : action.reply;

    // Bảo toàn userText usage nếu có
    void userText;
    return {
      effects,
      action: { ...action, reply },
      validation: merged,
      batchMeta: { appliedKeys, skipped, summaries },
    };
  }

  // ── Xử lý BATCH_ACTIONS (Đa ý định / Split / Merge / Rebalance / Swap / Undo) ──

  private async stageBatchActions(
    action: BatchActions,
    ctx: BuiltContext,
    open: ProposalRow[],
    nextSeq: number,
    userId: string,
    workspaceId: string,
    projectId: string,
    userText?: string,
  ): Promise<{
    effects: StagedEffect[];
    action: StructuredAction;
    validation: ValidationResult | null;
    batchMeta: BatchMeta;
  }> {
    // Bản sao làm việc trong bộ nhớ để nhiều thao tác liên tiếp (VD: DISCARD + CREATE + UPDATE) không giẫm chân nhau
    const workingRows = new Map<
      string,
      {
        row: ProposalRow;
        action: ProposalAction;
        book: CodeBook;
        statuses: ItemStatusMap;
        dirtyPatch: boolean;
        discardKeys: Set<string>;
        discardAll: boolean;
        sprintId?: string | null;
        reasons: string[];
      }
    >();
    for (const row of open) {
      const payload = row.payload as unknown as ProposalPayload;
      if (!isProposalAction(payload.action)) continue;
      workingRows.set(row.id, {
        row,
        action: payload.action,
        book: CodeBook.from(row.codeMap as never),
        statuses: { ...((row.itemStatus ?? {}) as ItemStatusMap) },
        dirtyPatch: false,
        discardKeys: new Set<string>(),
        discardAll: false,
        reasons: [],
      });
    }

    const effects: StagedEffect[] = [];
    const appliedKeys: string[] = [];
    const skipped: string[] = [];
    const summaries: string[] = [];
    const merged: ValidationResult = {
      ok: true,
      errors: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
      facts: {},
    };
    let seqCursor = nextSeq;

    const findWorkingByKey = (key: string) => {
      for (const w of workingRows.values()) {
        if (key in w.statuses) return w;
      }
      return null;
    };

    const currentOpenRows = (): ProposalRow[] =>
      [...workingRows.values()].map((w) => ({
        ...w.row,
        payload: {
          ...(w.row.payload as unknown as ProposalPayload),
          action: w.action,
        } as unknown as Prisma.JsonValue,
        itemStatus: w.statuses as unknown as Prisma.JsonValue,
        codeMap: w.book.toJSON() as unknown as Prisma.JsonValue,
      }));

    for (const op of action.operations) {
      switch (op.op) {
        case 'DISCARD': {
          if (op.all) {
            let count = 0;
            for (const w of workingRows.values()) {
              const draftKs = Object.keys(w.statuses).filter(
                (k) => w.statuses[k] === 'DRAFT',
              );
              if (draftKs.length) {
                w.discardAll = true;
                for (const k of draftKs) {
                  w.statuses[k] = 'DISCARDED';
                  appliedKeys.push(k);
                  count++;
                }
              }
            }
            if (count > 0) summaries.push(`Bỏ toàn bộ ${count} bản nháp đang mở`);
            else skipped.push('Không còn bản nháp nào đang mở để bỏ');
            break;
          }
          const keys = op.targetDraftKeys ?? [];
          let removedCount = 0;
          for (const k of keys) {
            const w = findWorkingByKey(k);
            if (!w || w.statuses[k] === 'DISCARDED') {
              skipped.push(`${k} không tồn tại hoặc đã bị bỏ`);
            } else if (w.statuses[k] === 'APPLIED') {
              skipped.push(`${k} đã được duyệt thành task thật — không thể bỏ nháp`);
            } else {
              w.statuses[k] = 'DISCARDED';
              w.discardKeys.add(k);
              appliedKeys.push(k);
              removedCount++;
            }
          }
          if (removedCount > 0)
            summaries.push(`Bỏ ${removedCount} bản nháp`);
          break;
        }

        case 'UPDATE': {
          const patch = op.patch;
          if (!patch || !Object.keys(patch).length) {
            skipped.push('Bỏ qua lệnh UPDATE thiếu patch');
            break;
          }
          const targetDrafts = [...(op.targetDraftKeys ?? [])];
          const targetReal = [...(op.targetTasks ?? [])];
          if (op.where) {
            if (op.where.scope === 'REAL_TASKS') {
              targetReal.push(
                ...(await this.resolveWhereRealTasks(
                  projectId,
                  ctx.meta.sprintId,
                  op.where,
                  ctx.codes,
                )),
              );
            } else {
              targetDrafts.push(
                ...this.resolveWhereDrafts(currentOpenRows(), op.where, ctx.codes),
              );
            }
          }
          let patchedCount = 0;
          for (const dk of new Set(targetDrafts)) {
            const w = findWorkingByKey(dk);
            if (!w || w.statuses[dk] === 'DISCARDED') {
              skipped.push(`${dk} không tồn tại hoặc đã bỏ`);
              continue;
            }
            if (w.statuses[dk] === 'APPLIED') {
              skipped.push(`${dk} đã duyệt thành task thật`);
              continue;
            }
            try {
              const translated = translatePatchCodes(patch, ctx.codes, w.book);
              const next = patchItem(w.action, dk, translated);
              if (!next) {
                skipped.push(`Không vá được ${dk}`);
                continue;
              }
              w.action = next;
              w.dirtyPatch = true;
              if (patch.sprint !== undefined && itemsOf(w.action).length === 1) {
                w.sprintId = patch.sprint ? (ctx.codes.idOf('s', patch.sprint) ?? null) : null;
              }
              w.reasons.push(`Sửa ${dk}`);
              appliedKeys.push(dk);
              patchedCount++;
            } catch (e) {
              skipped.push(`Lỗi vá ${dk}: ${String((e as Error).message).slice(0, 120)}`);
            }
          }
          if (patchedCount > 0) summaries.push(`Cập nhật ${patchedCount} bản nháp`);

          if (targetReal.length) {
            const realAction: UpdateTaskDraft = {
              type: 'UPDATE_TASK_DRAFT',
              schemaVersion: 1,
              reply: action.reply,
              patch: {},
              updates: [...new Set(targetReal)].map((tk) => ({
                targetTask: tk,
                patch,
                reason: op.reason,
              })),
            };
            const { action: keyed, keyMap, count } = assignServerKeys(
              realAction,
              seqCursor,
            );
            seqCursor += count;
            const v = await this.validator.validateAction(keyed, {
              codes: ctx.codes,
              projectId,
              workspaceId,
              sprintId: ctx.meta.sprintId,
              sprintIsDefault: true,
              allowOverload: true,
            });
            effects.push({
              kind: 'create',
              action: keyed,
              keyMap,
              keyCount: count,
              firstSeq: seqCursor - count,
              codeMap: ctx.codes.toJSON(),
              validation: v,
            });
            const ks = itemsOf(keyed).map((i) => i.draftKey);
            appliedKeys.push(...ks);
            summaries.push(`Đề xuất sửa ${ks.length} task thật`);
            mergeValidation(merged, v);
          }
          break;
        }

        case 'CREATE':
        case 'SPLIT':
        case 'MERGE': {
          // Với SPLIT/MERGE: bỏ các draft nguồn trước
          if (op.op === 'SPLIT' && op.sourceDraftKey) {
            const w = findWorkingByKey(op.sourceDraftKey);
            if (!w || w.statuses[op.sourceDraftKey] !== 'DRAFT') {
              skipped.push(`Không thể tách ${op.sourceDraftKey} (không còn DRAFT)`);
              break;
            }
            w.statuses[op.sourceDraftKey] = 'DISCARDED';
            w.discardKeys.add(op.sourceDraftKey);
            appliedKeys.push(op.sourceDraftKey);
          }
          if (op.op === 'MERGE' && op.sourceDraftKeys?.length) {
            let validCount = 0;
            for (const k of op.sourceDraftKeys) {
              const w = findWorkingByKey(k);
              if (w && w.statuses[k] === 'DRAFT') {
                w.statuses[k] = 'DISCARDED';
                w.discardKeys.add(k);
                appliedKeys.push(k);
                validCount++;
              } else {
                skipped.push(`${k} không còn DRAFT để gộp`);
              }
            }
            if (!validCount) break;
          }
          if (!op.drafts?.length) {
            skipped.push(`Lệnh ${op.op} thiếu danh sách drafts mới`);
            break;
          }
          const createAction: CreateTaskDraft = {
            type: 'CREATE_TASK_DRAFT',
            schemaVersion: 1,
            reply: action.reply,
            drafts: op.drafts,
            sprint: op.sprint,
          };
          const { action: keyed, keyMap, count } = assignServerKeys(
            createAction,
            seqCursor,
          );
          seqCursor += count;
          const skipAllocator = /\[\[fake:/i.test(userText ?? '');
          let finalKeyed: ProposalAction = keyed;
          if (!skipAllocator && keyed.type === 'CREATE_TASK_DRAFT') {
            const pending = this.collectPendingDraftHours(
              currentOpenRows(),
              ctx.codes,
            );
            const enforced = await this.allocator.enforceForProposal(keyed, {
              projectId,
              workspaceId,
              sprintId: ctx.meta.sprintId,
              codes: ctx.codes,
              pendingDraftHoursByUser: pending,
              userPrompt: userText,
            });
            finalKeyed = enforced.action;
          }
          const externalDraftKeys = this.allSessionDraftKeys(currentOpenRows());
          const v = await this.validator.validateAction(finalKeyed, {
            codes: ctx.codes,
            projectId,
            workspaceId,
            sprintId: ctx.meta.sprintId,
            sprintIsDefault: true,
            externalDraftKeys,
            allowOverload: this.userAcceptsOverload(userText),
          });
          effects.push({
            kind: 'create',
            action: finalKeyed,
            keyMap,
            keyCount: count,
            firstSeq: seqCursor - count,
            codeMap: ctx.codes.toJSON(),
            validation: v,
          });
          const ks = itemsOf(finalKeyed).map((i) => i.draftKey);
          appliedKeys.push(...ks);
          summaries.push(
            op.op === 'SPLIT'
              ? `Tách ${op.sourceDraftKey} thành ${ks.length} việc (${ks.join(', ')})`
              : op.op === 'MERGE'
                ? `Gộp ${op.sourceDraftKeys?.join(', ')} thành ${ks.join(', ')}`
                : `Thêm ${ks.length} việc mới (${ks.join(', ')})`,
          );
          mergeValidation(merged, v);
          break;
        }

        case 'SWAP': {
          if (!op.userA || !op.userB) {
            skipped.push('Lệnh SWAP thiếu userA hoặc userB');
            break;
          }
          const sw = await this.buildSwapEffects(
            { userA: op.userA, userB: op.userB, scope: op.scope ?? 'DRAFT' },
            ctx,
            currentOpenRows(),
            seqCursor,
            workspaceId,
            projectId,
          );
          // Đồng bộ các bản patch vào workingRows hoặc đẩy thẳng effects
          for (const ef of sw.effects) {
            if (ef.kind === 'patch') {
              const w = workingRows.get(ef.row.id);
              if (w) {
                w.action = ef.action;
                w.book = CodeBook.from(ef.codeMap);
                w.dirtyPatch = true;
                w.reasons.push(ef.historySummary);
                continue;
              }
            }
            effects.push(ef);
          }
          appliedKeys.push(...sw.appliedKeys);
          skipped.push(...sw.skipped);
          summaries.push(...sw.summaries);
          mergeValidation(merged, sw.validation);
          seqCursor = sw.nextSeq;
          break;
        }

        case 'REBALANCE': {
          const scope = op.scope ?? (workingRows.size > 0 ? 'BOTH' : 'REAL_TASKS');
          let movedAny = false;

          // 1) Cân bằng tải cho bản nháp DRAFT đang mở bằng DeterministicAllocator
          if (scope === 'DRAFT' || scope === 'BOTH') {
            const overloadedUid = op.overloadedUser
              ? ctx.codes.idOf('u', op.overloadedUser)
              : undefined;
            for (const w of workingRows.values()) {
              if (
                w.action.type !== 'DECOMPOSE_PROPOSAL' &&
                w.action.type !== 'CREATE_TASK_DRAFT'
              )
                continue;
              const draftKs = Object.keys(w.statuses).filter(
                (k) => w.statuses[k] === 'DRAFT',
              );
              if (!draftKs.length) continue;
              const subset = filterItems(w.action, draftKs) as
                | Extract<ProposalAction, { type: 'DECOMPOSE_PROPOSAL' }>
                | Extract<ProposalAction, { type: 'CREATE_TASK_DRAFT' }>;
              // Xoá tạm assignee của người quá tải (hoặc toàn bộ nếu cân bằng cả team) để allocator phân bổ lại tất định
              const cleared: typeof subset =
                subset.type === 'DECOMPOSE_PROPOSAL'
                  ? {
                      ...subset,
                      tasks: subset.tasks.map((t) => {
                        const uid = t.suggestedAssignee
                          ? w.book.idOf('u', t.suggestedAssignee)
                          : undefined;
                        if (!overloadedUid || uid === overloadedUid) {
                          return { ...t, suggestedAssignee: undefined };
                        }
                        return t;
                      }),
                    }
                  : {
                      ...subset,
                      drafts: subset.drafts.map((d) => {
                        const code = d.assignee ?? d.suggestedAssignee;
                        const uid = code ? w.book.idOf('u', code) : undefined;
                        if (!overloadedUid || uid === overloadedUid) {
                          return {
                            ...d,
                            assignee: undefined,
                            suggestedAssignee: undefined,
                          };
                        }
                        return d;
                      }),
                    };
              const rebalanced = await this.allocator.enforceForProposal(cleared, {
                projectId,
                workspaceId,
                sprintId:
                  (w.row.payload as unknown as ProposalPayload).request.sprintId ??
                  ctx.meta.sprintId,
                codes: ctx.codes,
              });
              const rebalancedItems = itemsOf(rebalanced.action);
              let changedInRow = 0;
              for (const item of rebalancedItems) {
                if (!item.assignee) continue;
                const oldItem = itemsOf(w.action).find(
                  (x) => x.draftKey === item.draftKey,
                );
                const newUid = ctx.codes.idOf('u', item.assignee);
                const oldUid = oldItem?.assignee
                  ? w.book.idOf('u', oldItem.assignee)
                  : undefined;
                if (newUid && newUid !== oldUid) {
                  const localCode = w.book.assign('u', newUid);
                  const patched = patchItem(w.action, item.draftKey, {
                    suggestedAssignee: localCode,
                  });
                  if (patched) {
                    w.action = patched;
                    w.dirtyPatch = true;
                    appliedKeys.push(item.draftKey);
                    changedInRow++;
                    movedAny = true;
                  }
                }
              }
              if (changedInRow > 0) {
                w.reasons.push(`Cân bằng tải ${changedInRow} bản nháp`);
                summaries.push(`Tự động san sẻ ${changedInRow} bản nháp theo Skill Matrix & giờ trống`);
              }
            }
          }

          // 2) Cân bằng tải cho TASK THẬT bằng thuật toán tất định của backend (AiService.getRebalanceRecommendations)
          if (scope === 'REAL_TASKS' || scope === 'BOTH') {
            try {
              const rec = await this.ai.getRebalanceRecommendations(
                userId,
                projectId,
                ctx.meta.sprintId ?? undefined,
              );
              const overloadedUid = op.overloadedUser
                ? ctx.codes.idOf('u', op.overloadedUser)
                : undefined;
              const recMoves = rec.moves as Array<{
                taskId: string;
                fromUserId: string;
                toUserId: string;
                reason: string;
              }>;
              const moves = recMoves
                .filter((m) => !overloadedUid || m.fromUserId === overloadedUid)
                .map((m) => ({
                  task: ctx.codes.assign('t', m.taskId),
                  from: ctx.codes.assign('u', m.fromUserId),
                  to: ctx.codes.assign('u', m.toUserId),
                  reason: m.reason,
                }));
              if (moves.length) {
                const rebAction: RebalanceProposal = {
                  type: 'REBALANCE_PROPOSAL',
                  schemaVersion: 1,
                  reply: rec.summary,
                  moves,
                };
                const { action: keyed, keyMap, count } = assignServerKeys(
                  rebAction,
                  seqCursor,
                );
                seqCursor += count;
                const v = await this.validator.validateAction(keyed, {
                  codes: ctx.codes,
                  projectId,
                  workspaceId,
                  sprintId: ctx.meta.sprintId,
                  sprintIsDefault: true,
                });
                effects.push({
                  kind: 'create',
                  action: keyed,
                  keyMap,
                  keyCount: count,
                  firstSeq: seqCursor - count,
                  codeMap: ctx.codes.toJSON(),
                  validation: v,
                });
                const ks = itemsOf(keyed).map((i) => i.draftKey);
                appliedKeys.push(...ks);
                summaries.push(`Đề xuất điều chuyển ${ks.length} công việc thật giảm tải`);
                mergeValidation(merged, v);
                movedAny = true;
              }
            } catch (e) {
              this.logger.warn(`REBALANCE task thật lỗi: ${String(e)}`);
            }
          }

          if (!movedAny) {
            skipped.push(
              'Hiện tại tải của nhóm đã tương đối cân bằng hoặc không tìm thấy phương án điều chuyển an toàn mà không làm quá tải người khác',
            );
          }
          break;
        }

        case 'UNDO': {
          const steps = op.steps ?? 1;
          // Tìm proposal gần nhất trong phiên có snapshot lịch sử
          const candidate = [...open]
            .reverse()
            .find((r) => {
              const p = r.payload as unknown as ProposalPayload;
              return (p.history?.length ?? 0) > 0;
            });
          if (!candidate) {
            skipped.push('Chưa có lịch sử chỉnh sửa nào trong phiên để hoàn tác');
            break;
          }
          effects.push({ kind: 'undo', row: candidate, steps });
          summaries.push(`Hoàn tác ${steps} bước chỉnh sửa gần nhất`);
          break;
        }
      }
    }

    // Tổng hợp các bản discard và patch từ workingRows (chỉ validate DRAFT-only!)
    for (const w of workingRows.values()) {
      if (w.discardAll) {
        effects.push({
          kind: 'discard',
          row: w.row,
          keys: 'all',
          reason: action.resolutionReason,
        });
      } else if (w.discardKeys.size > 0) {
        effects.push({
          kind: 'discard',
          row: w.row,
          keys: [...w.discardKeys],
          reason: action.resolutionReason,
        });
      }
      if (w.dirtyPatch) {
        const draftOnlyKeys = Object.keys(w.statuses).filter(
          (k) => w.statuses[k] === 'DRAFT',
        );
        if (draftOnlyKeys.length > 0) {
          const externalKeys = this.allSessionDraftKeys(currentOpenRows());
          const subset = filterItems(w.action, draftOnlyKeys);
          const v = await this.validator.validateAction(subset, {
            codes: w.book,
            projectId,
            workspaceId,
            sprintId:
              w.sprintId !== undefined
                ? w.sprintId
                : (w.row.payload as unknown as ProposalPayload).request.sprintId,
            sprintIsDefault: true,
            externalDraftKeys: externalKeys,
            allowOverload: true,
          });
          effects.push({
            kind: 'patch',
            row: w.row,
            action: w.action,
            codeMap: w.book.toJSON(),
            sprintId: w.sprintId,
            historySummary: w.reasons.join(', ') || 'Cập nhật hàng loạt',
            validation: v,
          });
          mergeValidation(merged, v);
        }
      }
    }

    const extraNotes: string[] = [];
    if (skipped.length) extraNotes.push(`Lưu ý bỏ qua: ${skipped.join('; ')}.`);
    const reply = extraNotes.length
      ? appendNote(action.reply, extraNotes.join(' '))
      : action.reply;

    return {
      effects,
      action: { ...action, reply },
      validation: effects.length ? merged : null,
      batchMeta: { appliedKeys, skipped, summaries },
    };
  }

  // ── Helper dùng chung: vá DRAFT an toàn + lọc điều kiện + hoán đổi ──

  private async applyDraftPatches(
    ops: Array<{ draftKey: string; patch: DraftPatch }>,
    open: ProposalRow[],
    ctx: BuiltContext,
    workspaceId: string,
    projectId: string,
  ): Promise<{
    effects: StagedEffect[];
    appliedKeys: string[];
    skipped: string[];
    summaries: string[];
    validation: ValidationResult;
  }> {
    const keys = [...new Set(ops.map((o) => o.draftKey))];
    const { found, issues } = this.proposals.locate(open, keys);
    const skipped = issues.map((i) => i.message);
    const appliedKeys: string[] = [];
    const byRow = new Map<
      string,
      {
        row: ProposalRow;
        action: ProposalAction;
        book: CodeBook;
        sprintId?: string | null;
        patchedKeys: string[];
      }
    >();

    for (const op of ops) {
      const row = found.get(op.draftKey);
      if (!row) continue; // đã ghi vào skipped bởi locate()
      const entry = byRow.get(row.id) ?? {
        row,
        action: (row.payload as unknown as ProposalPayload)
          .action as ProposalAction,
        book: CodeBook.from(row.codeMap as never),
        patchedKeys: [],
      };
      try {
        // Dịch mã từ ctx.codes lượt hiện tại → mã ổn định trong row.codeMap (KHÔNG ghi đè mã cũ)
        const translated = translatePatchCodes(op.patch, ctx.codes, entry.book);
        const next = patchItem(entry.action, op.draftKey, translated);
        if (!next) {
          skipped.push(`Không vá được ${op.draftKey}`);
          continue;
        }
        entry.action = next;
        entry.patchedKeys.push(op.draftKey);
        if (op.patch.sprint !== undefined && itemsOf(entry.action).length === 1) {
          entry.sprintId = op.patch.sprint
            ? (ctx.codes.idOf('s', op.patch.sprint) ?? null)
            : null;
        }
        byRow.set(row.id, entry);
        appliedKeys.push(op.draftKey);
      } catch (e) {
        skipped.push(
          `Không sửa được ${op.draftKey}: ${String((e as Error).message).slice(0, 150)}`,
        );
      }
    }

    const effects: StagedEffect[] = [];
    const merged: ValidationResult = {
      ok: true,
      errors: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
      facts: {},
    };
    const externalKeys = this.allSessionDraftKeys(open);

    for (const entry of byRow.values()) {
      const statuses = (entry.row.itemStatus ?? {}) as ItemStatusMap;
      const draftOnlyKeys = Object.keys(statuses).filter(
        (k) => statuses[k] === 'DRAFT',
      );
      // CHỈ validate các mục còn DRAFT để tránh tính trùng giờ của các mục đã APPLIED/DISCARDED!
      const toValidate = draftOnlyKeys.length
        ? filterItems(entry.action, draftOnlyKeys)
        : entry.action;
      const v = await this.validator.validateAction(toValidate, {
        codes: entry.book,
        projectId,
        workspaceId,
        sprintId:
          entry.sprintId !== undefined
            ? entry.sprintId
            : (entry.row.payload as unknown as ProposalPayload).request.sprintId,
        sprintIsDefault: true,
        externalDraftKeys: externalKeys,
        allowOverload: true,
      });
      effects.push({
        kind: 'patch',
        row: entry.row,
        action: entry.action,
        codeMap: entry.book.toJSON(),
        sprintId: entry.sprintId,
        historySummary: `Sửa ${[...new Set(entry.patchedKeys)].join(', ')}`,
        validation: v,
      });
      mergeValidation(merged, v);
    }

    return {
      effects,
      appliedKeys: [...new Set(appliedKeys)],
      skipped,
      summaries: appliedKeys.length
        ? [`Cập nhật ${new Set(appliedKeys).size} bản nháp (${[...new Set(appliedKeys)].join(', ')})`]
        : [],
      validation: merged,
    };
  }

  private async buildSwapEffects(
    swap: SwapAssignees,
    ctx: BuiltContext,
    open: ProposalRow[],
    startSeq: number,
    workspaceId: string,
    projectId: string,
  ): Promise<{
    effects: StagedEffect[];
    appliedKeys: string[];
    skipped: string[];
    summaries: string[];
    validation: ValidationResult;
    nextSeq: number;
  }> {
    const uidA = ctx.codes.idOf('u', swap.userA);
    const uidB = ctx.codes.idOf('u', swap.userB);
    const merged: ValidationResult = {
      ok: true,
      errors: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
      facts: {},
    };
    if (!uidA || !uidB || uidA === uidB) {
      return {
        effects: [],
        appliedKeys: [],
        skipped: ['Cần 2 thành viên hợp lệ và khác nhau để hoán đổi công việc'],
        summaries: [],
        validation: merged,
        nextSeq: startSeq,
      };
    }

    const effects: StagedEffect[] = [];
    const appliedKeys: string[] = [];
    const skipped: string[] = [];
    const summaries: string[] = [];
    let seqCursor = startSeq;

    if (swap.scope === 'DRAFT' || swap.scope === 'BOTH') {
      // Snapshot ĐỒNG THỜI trước khi sửa để không bị ghi đè nối tiếp A→B rồi lại B→A!
      const ops: Array<{ draftKey: string; patch: DraftPatch }> = [];
      for (const row of open) {
        const payload = row.payload as unknown as ProposalPayload;
        if (!isProposalAction(payload.action)) continue;
        const statuses = (row.itemStatus ?? {}) as ItemStatusMap;
        const book = CodeBook.from(row.codeMap as never);
        for (const item of itemsOf(payload.action)) {
          if ((statuses[item.draftKey] ?? 'DRAFT') !== 'DRAFT') continue;
          if (!item.assignee) continue;
          const uid = book.idOf('u', item.assignee);
          if (uid === uidA) {
            ops.push({
              draftKey: item.draftKey,
              patch: { suggestedAssignee: swap.userB },
            });
          } else if (uid === uidB) {
            ops.push({
              draftKey: item.draftKey,
              patch: { suggestedAssignee: swap.userA },
            });
          }
        }
      }
      if (ops.length) {
        const res = await this.applyDraftPatches(
          ops,
          open,
          ctx,
          workspaceId,
          projectId,
        );
        effects.push(...res.effects);
        appliedKeys.push(...res.appliedKeys);
        skipped.push(...res.skipped);
        summaries.push(`Hoán đổi ${res.appliedKeys.length} bản nháp giữa 2 thành viên`);
        mergeValidation(merged, res.validation);
      }
    }

    if (swap.scope === 'REAL_TASKS' || swap.scope === 'BOTH') {
      const tasks = await this.prisma.task.findMany({
        where: {
          projectId,
          deletedAt: null,
          completedAt: null,
          parentId: null,
          assignees: { some: { userId: { in: [uidA, uidB] } } },
        },
        select: {
          id: true,
          assignees: { select: { userId: true } },
        },
      });
      const moves: RebalanceProposal['moves'] = [];
      for (const t of tasks) {
        const ids = t.assignees.map((a) => a.userId);
        const hasA = ids.includes(uidA);
        const hasB = ids.includes(uidB);
        if (hasA && hasB) continue; // cả hai cùng giữ thì không cần đổi
        const tCode = ctx.codes.assign('t', t.id);
        if (hasA) {
          moves.push({
            task: tCode,
            from: swap.userA,
            to: swap.userB,
            reason: 'Hoán đổi công việc theo yêu cầu',
          });
        } else if (hasB) {
          moves.push({
            task: tCode,
            from: swap.userB,
            to: swap.userA,
            reason: 'Hoán đổi công việc theo yêu cầu',
          });
        }
      }
      if (moves.length) {
        const reb: RebalanceProposal = {
          type: 'REBALANCE_PROPOSAL',
          schemaVersion: 1,
          reply: 'Đề xuất hoán đổi công việc',
          moves,
        };
        const { action: keyed, keyMap, count } = assignServerKeys(reb, seqCursor);
        seqCursor += count;
        const v = await this.validator.validateAction(keyed, {
          codes: ctx.codes,
          projectId,
          workspaceId,
          sprintId: ctx.meta.sprintId,
          sprintIsDefault: true,
        });
        effects.push({
          kind: 'create',
          action: keyed,
          keyMap,
          keyCount: count,
          firstSeq: seqCursor - count,
          codeMap: ctx.codes.toJSON(),
          validation: v,
        });
        const ks = itemsOf(keyed).map((i) => i.draftKey);
        appliedKeys.push(...ks);
        summaries.push(`Đề xuất hoán đổi ${ks.length} công việc thật`);
        mergeValidation(merged, v);
      }
    }

    if (!effects.length) {
      skipped.push('Không tìm thấy việc mở nào của hai thành viên này để hoán đổi');
    }

    return {
      effects,
      appliedKeys,
      skipped,
      summaries,
      validation: merged,
      nextSeq: seqCursor,
    };
  }

  /** Lọc tất định danh sách draftKey đang DRAFT theo điều kiện `where`. */
  private resolveWhereDrafts(
    open: ProposalRow[],
    where: TaskUpdateFilter,
    turnCodes: CodeBook,
  ): string[] {
    const targetAssigneeUid =
      where.assignee === undefined
        ? undefined
        : where.assignee === null
          ? null
          : (turnCodes.idOf('u', where.assignee) ?? null);
    const targetSkillId = where.skill
      ? turnCodes.idOf('k', where.skill)
      : undefined;
    const normKeyword = where.keyword ? boDau(where.keyword) : null;
    const matched: string[] = [];

    for (const row of open) {
      const payload = row.payload as unknown as ProposalPayload;
      if (!isProposalAction(payload.action)) continue;
      const statuses = (row.itemStatus ?? {}) as ItemStatusMap;
      const book = CodeBook.from(row.codeMap as never);
      const action = payload.action;
      const rawTasks =
        action.type === 'DECOMPOSE_PROPOSAL'
          ? action.tasks
          : action.type === 'CREATE_TASK_DRAFT'
            ? action.drafts
            : [];
      const rawByKey = new Map(rawTasks.map((t) => [t.draftKey, t]));

      for (const item of itemsOf(action)) {
        if ((statuses[item.draftKey] ?? 'DRAFT') !== 'DRAFT') continue;
        if (targetAssigneeUid !== undefined) {
          const itemUid = item.assignee ? (book.idOf('u', item.assignee) ?? null) : null;
          if (itemUid !== targetAssigneeUid) continue;
        }
        if (where.taskType && item.taskType !== where.taskType) continue;
        if (where.priority && item.priority !== where.priority) continue;
        if (targetSkillId) {
          const raw = rawByKey.get(item.draftKey);
          const hasSkill = raw?.requiredSkills?.some(
            (rs) => book.idOf('k', rs.skill) === targetSkillId,
          );
          if (!hasSkill) continue;
        }
        if (normKeyword) {
          const raw = rawByKey.get(item.draftKey);
          const haystack = boDau(
            [
              item.title,
              raw?.description ?? '',
              ...(raw?.subtasks?.map((s) => s.title) ?? []),
              ...(item.skills ?? []),
            ].join(' '),
          );
          if (!haystack.includes(normKeyword)) continue;
        }
        matched.push(item.draftKey);
      }
    }
    return matched;
  }

  /** Lọc tất định các TASK THẬT trong DB theo điều kiện `where` rồi cấp mã tN vào `turnCodes`. */
  private async resolveWhereRealTasks(
    projectId: string,
    sprintId: string | null,
    where: TaskUpdateFilter,
    turnCodes: CodeBook,
  ): Promise<string[]> {
    const targetAssigneeUid =
      where.assignee === undefined
        ? undefined
        : where.assignee === null
          ? null
          : turnCodes.idOf('u', where.assignee);
    const targetSkillId = where.skill
      ? turnCodes.idOf('k', where.skill)
      : undefined;

    const dbWhere: Prisma.TaskWhereInput = {
      projectId,
      deletedAt: null,
      parentId: null,
      ...(sprintId ? { sprintId } : {}),
      ...(where.taskType ? { type: where.taskType } : {}),
      ...(where.priority ? { priority: where.priority } : {}),
    };

    if (where.status === 'DONE') {
      dbWhere.completedAt = { not: null };
    } else if (where.status === 'TODO') {
      dbWhere.completedAt = null;
      dbWhere.column = { statusKey: 'TODO' };
    } else if (where.status === 'IN_PROGRESS') {
      dbWhere.completedAt = null;
      dbWhere.column = { statusKey: 'IN_PROGRESS' };
    } else {
      dbWhere.completedAt = null;
    }

    if (targetAssigneeUid === null) {
      dbWhere.assignees = { none: {} };
    } else if (targetAssigneeUid) {
      dbWhere.assignees = { some: { userId: targetAssigneeUid } };
    }
    if (targetSkillId) {
      dbWhere.skills = { some: { skillId: targetSkillId } };
    }

    const tasks = await this.prisma.task.findMany({
      where: dbWhere,
      orderBy: { number: 'asc' },
      take: 50,
      select: {
        id: true,
        title: true,
        description: true,
        skills: { select: { skill: { select: { name: true } } } },
      },
    });
    const normKeyword = where.keyword ? boDau(where.keyword) : null;
    const filtered = normKeyword
      ? tasks.filter((t) =>
          boDau(
            [
              t.title,
              t.description ?? '',
              ...t.skills.map((s) => s.skill.name),
            ].join(' '),
          ).includes(normKeyword),
        )
      : tasks;

    return filtered.map((t) => turnCodes.assign('t', t.id));
  }

  private collectPendingDraftHours(
    open: ProposalRow[],
    turnCodes: CodeBook,
  ): Map<string, number> {
    const pending = new Map<string, number>();
    for (const row of open) {
      if (row.status !== 'DRAFT') continue;
      const rowPayload = row.payload as unknown as ProposalPayload;
      const rowStatuses = (row.itemStatus ?? {}) as ItemStatusMap;
      const rowMap = (row.codeMap ?? {}) as { users?: Record<string, string> };
      if (!isProposalAction(rowPayload.action)) continue;
      for (const it of itemsOf(rowPayload.action)) {
        if ((rowStatuses[it.draftKey] ?? 'DRAFT') !== 'DRAFT') continue;
        if (!it.assignee || !it.estimateHours) continue;
        const uid =
          rowMap.users?.[it.assignee] ?? turnCodes.idOf('u', it.assignee);
        if (uid) {
          pending.set(uid, (pending.get(uid) ?? 0) + it.estimateHours);
        }
      }
    }
    return pending;
  }

  private allSessionDraftKeys(open: ProposalRow[]): Set<string> {
    const keys = new Set<string>();
    for (const row of open) {
      for (const k of Object.keys((row.itemStatus ?? {}) as ItemStatusMap)) {
        keys.add(k);
      }
    }
    return keys;
  }

  private userAcceptsOverload(userText?: string): boolean {
    if (!userText) return false;
    const norm = boDau(userText);
    return /(chap nhan qua tai|cu giao|mac ke qua tai|toi chiu trach nhiem|override|van giao)/.test(
      norm,
    );
  }

  // ── Ghi DB (Commit) ────────────────────────────────────────

  private async commit(
    effects: StagedEffect[],
    session: SessionRow,
    messageId: string,
    text: string,
  ): Promise<void> {
    // Theo dõi row mới nhất theo id nếu cùng 1 row vừa discard vừa patch trong BATCH_ACTIONS
    const latestRow = new Map<string, ProposalRow>();

    for (const ef of effects) {
      switch (ef.kind) {
        case 'create': {
          const { resolution, ...validation } =
            ef.validation ?? ({} as DecomposeValidation);
          await this.proposals.createInSession({
            session: {
              id: session.id,
              projectId: session.projectId!,
              workspaceId: session.workspaceId,
              userId: session.userId,
            },
            messageId,
            action: ef.action,
            keyMap: ef.keyMap,
            keyCount: ef.keyCount,
            firstSeq: ef.firstSeq,
            codeMap: ef.codeMap,
            validation: ef.validation ? validation : null,
            resolution,
            text,
          });
          break;
        }
        case 'discard': {
          const cur = latestRow.get(ef.row.id) ?? ef.row;
          const updated = await this.proposals.discardItems(
            cur,
            ef.keys,
            ef.reason,
          );
          latestRow.set(ef.row.id, updated);
          break;
        }
        case 'patch': {
          const cur = latestRow.get(ef.row.id) ?? ef.row;
          const { resolution, ...validation } = ef.validation;
          const updated = await this.proposals.savePatched(
            cur,
            ef.action,
            validation,
            resolution,
            {
              replaceCodeMap: ef.codeMap,
              sprintId: ef.sprintId,
              historySummary: ef.historySummary,
            },
          );
          latestRow.set(ef.row.id, updated);
          break;
        }
        case 'undo': {
          const cur = latestRow.get(ef.row.id) ?? ef.row;
          const undone = await this.proposals.undoLast(cur, ef.steps);
          if (undone) latestRow.set(ef.row.id, undone.row);
          break;
        }
      }
    }
  }

  private async own(userId: string, id: string): Promise<SessionRow> {
    const row = await this.prisma.chatSession.findUnique({
      where: { id },
      select: SESSION_SELECT,
    });
    if (!row || row.userId !== userId)
      throw AppError.notFound({ sessionId: id });
    return row;
  }

  private sessionView(r: SessionRow) {
    return {
      id: r.id,
      projectId: r.projectId,
      workspaceId: r.workspaceId,
      title: r.title,
      nextDraftSeq: r.nextDraftSeq,
      lastTurnAt: r.lastTurnAt,
      archivedAt: r.archivedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  private async runTurnOrRecord<T>(
    sessionId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'INTERNAL';
      const message =
        e instanceof AppError ? e.message : 'Lỗi hệ thống khi gọi AI';
      await this.prisma.chatMessage
        .create({
          data: {
            sessionId,
            role: ChatRole.ASSISTANT,
            text: `Lượt này không hoàn tất: ${message} (${code}). Bạn gửi lại giúp nhé.`,
            parseFailed: true,
          },
        })
        .catch(() => undefined);
      throw e;
    }
  }

  private emitSession(row: SessionRow, change: string): void {
    const payload: AiSessionUpdatedPayload = {
      userId: row.userId,
      sessionId: row.id,
      projectId: row.projectId,
      change,
      at: new Date(),
    };
    this.events.emit(AI_EVENTS.sessionUpdated, payload);
  }
}

/**
 * Dịch mã ngắn (u/s/k) trong `patch` từ `turnCodes` (lượt chat hiện tại) sang `rowBook` (codeMap ổn định của proposal cũ).
 * Đảm bảo không bao giờ ghi đè mã cũ của proposal khi vá nhiều lượt.
 */
function translatePatchCodes(
  patch: DraftPatch,
  turnCodes: CodeBook,
  rowBook: CodeBook,
): DraftPatch {
  const out: DraftPatch = { ...patch };
  if (typeof patch.suggestedAssignee === 'string') {
    const uid = turnCodes.idOf('u', patch.suggestedAssignee);
    if (uid) out.suggestedAssignee = rowBook.assign('u', uid);
  }
  if (typeof patch.sprint === 'string') {
    const sid = turnCodes.idOf('s', patch.sprint);
    if (sid) out.sprint = rowBook.assign('s', sid);
  }
  if (patch.requiredSkills?.length) {
    out.requiredSkills = patch.requiredSkills.map((rs) => {
      if (/^k\d+$/.test(rs.skill)) {
        const kid = turnCodes.idOf('k', rs.skill);
        if (kid) return { ...rs, skill: rowBook.assign('k', kid) };
      }
      return rs;
    });
  }
  return out;
}

function mergeValidation(target: ValidationResult, src: ValidationResult): void {
  target.errors.push(...src.errors);
  target.warnings.push(...src.warnings);
  target.ok = target.ok && src.ok;
}

function appendNote(reply: string, note: string): string {
  const base = (reply ?? '').trim();
  if (!base) return note.slice(0, 2000);
  if (base.includes(note)) return base;
  return `${base}\n\n${note}`.slice(0, 2000);
}

function failed(errors: ValidationIssue[]): ValidationResult {
  return {
    ok: false,
    errors,
    warnings: [],
    checkedAt: new Date().toISOString(),
  };
}
