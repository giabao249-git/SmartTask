import {
  dataQuerySpecSchema,
  decomposeProposalSchema,
  structuredActionSchema,
  type UpdateTaskDraft,
} from '@smarttask/shared';
import { allocateTasksDeterministically } from '../allocator/deterministic-allocator.service';
import { CodeBook } from '../context/short-codes';
import { parseStructuredAction } from '../parser/response-parser';
import {
  assignServerKeys,
  filterItems,
  issuesByKey,
  itemsOf,
  patchItem,
  type ProposalAction,
} from '../proposals/draft-items';
import { ActionValidatorService } from '../validator/action-validator.service';

describe('ResponseParser — sửa nhiều việc, đa ý định & ngoại lệ tên nhân sự', () => {
  const makeCtx = () => {
    const codes = new CodeBook();
    codes.assign('u', 'uid-an'); // u1
    codes.assign('u', 'uid-binh'); // u2
    codes.assign('u', 'uid-minh1'); // u3
    codes.assign('u', 'uid-minh2'); // u4
    codes.assign('t', 'tid-1'); // t1
    codes.assign('t', 'tid-2'); // t2
    return {
      codes,
      members: [
        { id: 'uid-an', code: 'u1', fullName: 'Nguyễn Văn An', shortName: 'An', aliases: [] },
        { id: 'uid-binh', code: 'u2', fullName: 'Trần Thị Bình', shortName: 'Bình', aliases: [] },
        { id: 'uid-minh1', code: 'u3', fullName: 'Lê Quang Minh', shortName: 'Minh BE', aliases: [] },
        { id: 'uid-minh2', code: 'u4', fullName: 'Phạm Đức Minh', shortName: 'Minh FE', aliases: [] },
      ],
      tasks: [
        { id: 'tid-1', code: 't1', key: 'ST-1', title: 'API đăng nhập' },
        { id: 'tid-2', code: 't2', key: 'ST-2', title: 'UI đăng nhập' },
      ],
    };
  };

  it('sửa nhiều bản nháp với các patch KHÁC NHAU qua updates[]', () => {
    const r = parseStructuredAction(
      JSON.stringify({
        type: 'UPDATE_TASK_DRAFT',
        reply: 'Đã sửa d1 và d2.',
        sprint: null,
        patch: null,
        targetDraftKeys: [],
        updates: [
          { targetDraftKeys: ['D1'], patch: { estimateHours: 4, suggestedAssignee: 'An' } },
          { targetDraftKeys: ['d02'], patch: { estimateHours: 6, priority: 'HIGH', suggestedAssignee: 'Bình' } },
        ],
      }),
      makeCtx(),
    );
    expect(r.parseFailed).toBe(false);
    expect(r.action.type).toBe('UPDATE_TASK_DRAFT');
    if (r.action.type === 'UPDATE_TASK_DRAFT') {
      expect(r.action.updates).toHaveLength(2);
      expect(r.action.updates![0]).toMatchObject({
        targetDraftKeys: ['d1'],
        patch: { estimateHours: 4, suggestedAssignee: 'u1' },
      });
      expect(r.action.updates![1]).toMatchObject({
        targetDraftKeys: ['d2'],
        patch: { estimateHours: 6, priority: 'HIGH', suggestedAssignee: 'u2' },
      });
    }
  });

  it('cứu dữ liệu khi LLM nhét >= 2 việc sửa vào mảng tasks[] thay vì updates[]', () => {
    const r = parseStructuredAction(
      JSON.stringify({
        type: 'UPDATE_TASK_DRAFT',
        reply: 'Đã sửa d1 và d3.',
        tasks: [
          { draftKey: 'd1', estimateHours: 3, suggestedAssignee: 'u1' },
          { draftKey: 'd3', priority: 'URGENT', suggestedAssignee: 'u2' },
        ],
      }),
      makeCtx(),
    );
    expect(r.parseFailed).toBe(false);
    expect(r.action.type).toBe('UPDATE_TASK_DRAFT');
    if (r.action.type === 'UPDATE_TASK_DRAFT') {
      expect(r.action.updates).toHaveLength(2);
      expect(r.action.updates![0].targetDraftKeys).toEqual(['d1']);
      expect(r.action.updates![1].targetDraftKeys).toEqual(['d3']);
    }
  });

  it('giải mã khoá hiển thị ST-1, ST-2 thành targetTasks ["t1","t2"]', () => {
    const r = parseStructuredAction(
      JSON.stringify({
        type: 'UPDATE_TASK_DRAFT',
        reply: 'Đề xuất đổi cột.',
        targetTask: 'ST-1, ST-2',
        patch: { status: 'Đang làm', priority: 'HIGH' },
      }),
      makeCtx(),
    );
    expect(r.parseFailed).toBe(false);
    expect(r.action).toMatchObject({
      type: 'UPDATE_TASK_DRAFT',
      targetTasks: ['t1', 't2'],
      patch: { status: 'Đang làm', priority: 'HIGH' },
    });
  });

  it('tên trùng 2 người ("Minh") → trả ASK_CLARIFICATION với chip thay vì lỗi 503', () => {
    const r = parseStructuredAction(
      JSON.stringify({
        type: 'UPDATE_TASK_DRAFT',
        reply: 'Đổi sang Minh',
        targetDraftKeys: ['d1'],
        patch: { suggestedAssignee: 'Minh' },
      }),
      makeCtx(),
    );
    expect(r.parseFailed).toBe(false);
    expect(r.action.type).toBe('ASK_CLARIFICATION');
    if (r.action.type === 'ASK_CLARIFICATION') {
      expect(r.action.options.map((o) => o.code)).toEqual(['u3', 'u4']);
    }
  });

  it('nhân sự không tồn tại → trả CHAT_RESPONSE lịch sự thay vì crash 503', () => {
    const r = parseStructuredAction(
      JSON.stringify({
        type: 'UPDATE_TASK_DRAFT',
        reply: 'Đổi sang người lạ',
        targetDraftKeys: ['d1'],
        patch: { suggestedAssignee: 'Nguyễn Văn Không Tồn Tại' },
      }),
      makeCtx(),
    );
    expect(r.parseFailed).toBe(false);
    expect(r.action.type).toBe('CHAT_RESPONSE');
    expect(r.action.reply).toContain('Không tìm thấy thành viên');
  });

  it('parse BATCH_ACTIONS đa ý định (DISCARD + CREATE + UPDATE + UNDO)', () => {
    const r = parseStructuredAction(
      JSON.stringify({
        type: 'BATCH_ACTIONS',
        reply: 'Đã thực hiện cả 3 yêu cầu.',
        operations: [
          { op: 'DISCARD', targetDraftKeys: ['D2'] },
          {
            op: 'CREATE',
            drafts: [{ draftKey: 'd1a', title: 'Viết unit test', estimateHours: 4, assignee: 'An' }],
          },
          { op: 'UPDATE', targetDraftKeys: ['d4'], patch: { suggestedAssignee: 'Bình' } },
        ],
      }),
      makeCtx(),
    );
    expect(r.parseFailed).toBe(false);
    expect(r.action.type).toBe('BATCH_ACTIONS');
    if (r.action.type === 'BATCH_ACTIONS') {
      expect(r.action.operations).toHaveLength(3);
      expect(r.action.operations[0].targetDraftKeys).toEqual(['d2']);
      expect(r.action.operations[1].drafts![0].draftKey).toBe('d1');
      expect(r.action.operations[1].drafts![0].assignee).toBe('u1');
      expect(r.action.operations[2].patch?.suggestedAssignee).toBe('u2');
    }
  });
});

describe('DraftItems — sửa start/due/sprint/subtasks append & multi real-task updates', () => {
  it('DECOMPOSE_PROPOSAL giữ nguyên start/due, sprint riêng từng task và subtasksMode=append', () => {
    const dec = decomposeProposalSchema.parse({
      type: 'DECOMPOSE_PROPOSAL',
      reply: 'ok',
      sprint: 's1',
      tasks: [
        {
          draftKey: 'd1',
          title: 'Task 1',
          estimateHours: 6,
          subtasks: [{ title: 'Sub 1', estimateHours: 2 }],
        },
        {
          draftKey: 'd2',
          title: 'Task 2',
          estimateHours: 4,
        },
      ],
    });
    const patched = patchItem(dec, 'd1', {
      start: '2026-12-01',
      due: '2026-12-10',
      sprint: 's2',
      subtasks: [{ title: 'Sub 2', estimateHours: 2 }],
      subtasksMode: 'append',
    }) as typeof dec;
    expect(patched.tasks[0]).toMatchObject({
      start: '2026-12-01',
      due: '2026-12-10',
      sprint: 's2',
    });
    expect(patched.tasks[0].subtasks).toHaveLength(2);
    // Không ghi đè sprint của toàn bộ proposal khi chỉ sửa 1 trong 2 task
    expect(patched.sprint).toBe('s1');
    expect(patched.tasks[1].sprint).toBeUndefined();
  });

  it('UPDATE_TASK_DRAFT nhiều task thật: cấp key d5..d6 riêng từng task, filterItems duyệt 1 phần, issuesByKey gắn đúng', () => {
    const upd = structuredActionSchema.parse({
      type: 'UPDATE_TASK_DRAFT',
      reply: 'Sửa 2 task thật',
      targetTasks: ['t1', 't2'],
      patch: { priority: 'HIGH', estimateHours: 2 },
    }) as UpdateTaskDraft;
    const { action: keyed, count } = assignServerKeys(upd as ProposalAction, 5);
    expect(count).toBe(2);
    expect(itemsOf(keyed).map((i) => ({ k: i.draftKey, t: i.task }))).toEqual([
      { k: 'd5', t: 't1' },
      { k: 'd6', t: 't2' },
    ]);
    const sub = filterItems(keyed, ['d6']) as UpdateTaskDraft;
    expect(sub.updates).toHaveLength(1);
    expect(sub.updates![0].targetTask).toBe('t2');

    const mapped = issuesByKey(keyed, {
      errors: [{ path: 'updates[1].patch.status', code: 'UNKNOWN_COLUMN', message: 'Không thấy cột' }],
      warnings: [],
    });
    expect(mapped.byKey.d6).toHaveLength(1);
    expect(mapped.byKey.d5).toBeUndefined();
  });
});

describe('ActionValidator — Net Load Delta (hoán đổi), cột Kanban & allowOverload', () => {
  const U_AN = '11111111-1111-4111-8111-111111111111';
  const U_BINH = '22222222-2222-4222-8222-222222222222';
  const T1 = '33333333-3333-4333-8333-333333333333';
  const T2 = '44444444-4444-4444-8444-444444444444';
  const COL_DOING = '55555555-5555-4555-8555-555555555555';
  const PROJECT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const WS = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  it('hoán đổi 2 task 8h giữa An (90%) và Bình (90%) → Net Load Delta = 0h, KHÔNG cảnh báo Burnout ảo', async () => {
    const book = new CodeBook();
    book.assign('u', U_AN); // u1
    book.assign('u', U_BINH); // u2
    book.assign('t', T1); // t1 (của An)
    book.assign('t', T2); // t2 (của Bình)

    const prisma = {
      projectMember: {
        findMany: jest.fn().mockResolvedValue([{ userId: U_AN }, { userId: U_BINH }]),
      },
      workspaceMember: { findMany: jest.fn().mockResolvedValue([]) },
      task: {
        findFirst: jest.fn().mockImplementation(({ where }: { where: { id: string } }) =>
          Promise.resolve(
            where.id === T1
              ? { id: T1, estimateHours: 8, remainingHours: 8, assignees: [{ userId: U_AN }] }
              : { id: T2, estimateHours: 8, remainingHours: 8, assignees: [{ userId: U_BINH }] },
          ),
        ),
      },
    };
    const workload = {
      computeUsers: jest.fn().mockResolvedValue({
        settings: { workload: { thresholds: { overload: 1.1 } } },
        users: [
          { userId: U_AN, fullName: 'An', weeks: [{ effLoadHours: 36, effCapacityHours: 40, utilization: 0.9 }] },
          { userId: U_BINH, fullName: 'Bình', weeks: [{ effLoadHours: 36, effCapacityHours: 40, utilization: 0.9 }] },
        ],
      }),
    };
    const svc = new ActionValidatorService(prisma as never, workload as never, {} as never);
    const res = await svc.validateAssignments(
      [
        { draftKey: 'd1', task: 't1', from: 'u1', assignee: 'u2' },
        { draftKey: 'd2', task: 't2', from: 'u2', assignee: 'u1' },
      ],
      { codes: book, projectId: PROJECT, workspaceId: WS, sprintId: null },
    );
    expect(res.ok).toBe(true);
    expect(res.warnings.filter((w) => w.code === 'ASSIGN_OVERLOAD')).toHaveLength(0);
    // Vì cả 2 có delta = 0 nên thậm chí không cần báo quá tải
    expect(workload.computeUsers).not.toHaveBeenCalled();
  });

  it('validateTaskUpdate giải mã patch.status="Đang làm" sang columnId thật của dự án', async () => {
    const book = new CodeBook();
    book.assign('t', T1); // t1
    const prisma = {
      boardColumn: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'col-todo', name: 'Cần làm', statusKey: 'TODO' },
          { id: COL_DOING, name: 'Đang làm', statusKey: 'IN_PROGRESS' },
        ]),
      },
      workspaceMember: { findMany: jest.fn().mockResolvedValue([]) },
      task: {
        findFirst: jest.fn().mockResolvedValue({
          id: T1,
          startDate: null,
          dueDate: null,
          completedAt: null,
          number: 1,
          estimateHours: 4,
          remainingHours: 4,
          assignees: [],
        }),
      },
    };
    const svc = new ActionValidatorService(prisma as never, {} as never, {} as never);
    const res = await svc.validateTaskUpdate(
      {
        type: 'UPDATE_TASK_DRAFT',
        schemaVersion: 1,
        reply: '',
        draftKey: 'd1',
        targetTask: 't1',
        patch: { status: 'Đang làm' },
      },
      { codes: book, projectId: PROJECT, workspaceId: WS, sprintId: null },
    );
    expect(res.ok).toBe(true);
    expect(res.resolution.tasks.d1.columnId).toBe(COL_DOING);
  });
});

describe('DeterministicAllocator — tôn trọng explicitAssignee khi PM chỉ định đích danh', () => {
  it('giữ nguyên người PM chỉ định dù đang vượt ngưỡng quá tải (kèm cờ overloadWarning)', () => {
    const out = allocateTasksDeterministically(
      [
        {
          draftKey: 'd1',
          title: 'Task PM ép giao An',
          estimateHours: 8,
          difficulty: 3,
          requiredSkills: [],
          llmAssigneeCode: 'u1',
          explicitAssignee: true,
        },
        {
          draftKey: 'd2',
          title: 'Task AI tự chọn',
          estimateHours: 8,
          difficulty: 3,
          requiredSkills: [],
          llmAssigneeCode: 'u1',
          explicitAssignee: false,
        },
      ],
      [
        {
          userId: 'an',
          code: 'u1',
          fullName: 'An',
          shortName: 'An',
          skills: new Map(),
          weekEffLoad: 42,
          weekEffCap: 36,
          windowFreeHours: 0,
          onFullLeave: false,
        },
        {
          userId: 'binh',
          code: 'u2',
          fullName: 'Bình',
          shortName: 'Bình',
          skills: new Map(),
          weekEffLoad: 8,
          weekEffCap: 36,
          windowFreeHours: 32,
          onFullLeave: false,
        },
      ],
      { high: 0.75, full: 0.9, overload: 1.1 },
    );
    expect(out.decisions.d1.assigneeCode).toBe('u1');
    expect(out.decisions.d1.overloadWarning).toBe(true);
    expect(out.decisions.d2.assigneeCode).toBe('u2');
    expect(out.decisions.d2.reassigned).toBe(true);
  });
});

describe('DataQuery — ESTIMATION_ACCURACY (MAPE) & DRAFT_SUMMARY', () => {
  it('dataQuerySpecSchema chấp nhận ESTIMATION_ACCURACY (có filter user) và DRAFT_SUMMARY', () => {
    const q1 = dataQuerySpecSchema.parse({
      intent: 'ESTIMATION_ACCURACY',
      filters: { user: 'u1', minLevel: null, range: null },
    });
    expect(q1.intent).toBe('ESTIMATION_ACCURACY');
    expect(q1.filters).toEqual({ user: 'u1' });

    const q2 = dataQuerySpecSchema.parse({
      intent: 'DRAFT_SUMMARY',
      filters: { user: null, minLevel: null, range: null },
    });
    expect(q2.intent).toBe('DRAFT_SUMMARY');
    expect(q2.filters).toEqual({});
  });
});

describe('ChatService — Partial Failure, Swap đồng thời, Lọc where, DRAFT-only validation & Undo', () => {
  // Import trực tiếp để test logic stage() & proposals.undoLast() không cần DB thật
  const { ChatService } = require('./chat.service') as typeof import('./chat.service');
  const { ProposalsService } = require('../proposals/proposals.service') as typeof import('../proposals/proposals.service');

  const U_AN = '11111111-1111-4111-8111-111111111111';
  const U_BINH = '22222222-2222-4222-8222-222222222222';
  const U_MINH = '33333333-3333-4333-8333-333333333333';

  function makeProposalRow() {
    const action = decomposeProposalSchema.parse({
      type: 'DECOMPOSE_PROPOSAL',
      reply: 'Đề xuất 4 việc',
      sprint: 's1',
      tasks: [
        { draftKey: 'd1', title: 'Setup DB', estimateHours: 16, suggestedAssignee: 'u1' },
        { draftKey: 'd2', title: 'API Auth', estimateHours: 16, suggestedAssignee: 'u1' },
        { draftKey: 'd3', title: 'Frontend Login UI', estimateHours: 4, suggestedAssignee: 'u1', priority: 'LOW' },
        { draftKey: 'd4', title: 'Frontend Dashboard UI', estimateHours: 4, suggestedAssignee: 'u2', priority: 'MEDIUM' },
      ],
    });
    return {
      id: 'prop-1',
      projectId: 'proj-1',
      userId: U_AN,
      sessionId: 'sess-1',
      messageId: 'msg-1',
      kind: 'DECOMPOSE',
      status: 'DRAFT',
      version: 2,
      payload: {
        request: { sprintId: null },
        action,
        proposed: action,
        history: [
          {
            version: 1,
            action: decomposeProposalSchema.parse({
              ...action,
              tasks: action.tasks.map((t) =>
                t.draftKey === 'd3' ? { ...t, estimateHours: 8 } : t,
              ),
            }),
            itemStatus: { d1: 'APPLIED', d2: 'DISCARDED', d3: 'DRAFT', d4: 'DRAFT' },
            summary: 'Trước v2',
            at: new Date().toISOString(),
          },
        ],
      },
      codeMap: {
        users: { u1: U_AN, u2: U_BINH },
        tasks: { t1: 'old-real-task-uuid' },
        sprints: { s1: 'sprint-1' },
        skills: {},
      },
      itemStatus: { d1: 'APPLIED', d2: 'DISCARDED', d3: 'DRAFT', d4: 'DRAFT' },
      appliedMap: { d1: 'real-task-1' },
      validationResult: null,
      appliedById: null,
      appliedAt: null,
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(),
    };
  }

  function makeChatService() {
    const validateAction = jest.fn().mockResolvedValue({
      ok: true,
      errors: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
      resolution: { sprintId: null, tasks: {} },
    });
    const prisma = {
      aiProposal: {
        update: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({ ...makeProposalRow(), ...data, version: 3 }),
        ),
      },
    };
    const events = { emit: jest.fn() };
    const proposals = new ProposalsService(prisma as never, {} as never, events as never);
    const chat = new ChatService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { validateAction } as never,
      proposals,
      {} as never,
      events as never,
      {} as never,
    );
    return { chat, proposals, validateAction, prisma };
  }

  it('Partial Failure + DRAFT-only validation + bảo toàn codeMap cũ (không ghi đè t1)', async () => {
    const { chat, validateAction } = makeChatService();
    const row = makeProposalRow();
    // Lượt chat mới có thứ tự code KHÁC: u1=An, u2=Minh (mới!), t1=new-task-uuid
    const turnCodes = new CodeBook();
    turnCodes.assign('u', U_AN); // u1
    turnCodes.assign('u', U_MINH); // u2 (Minh ở lượt mới, nhưng trong proposal cũ u2 là Bình!)
    turnCodes.assign('t', 'new-real-task-uuid'); // t1 mới

    const ctx = {
      codes: turnCodes,
      meta: { sprintId: null },
      facts: {},
    };
    const action: UpdateTaskDraft = {
      type: 'UPDATE_TASK_DRAFT',
      schemaVersion: 1,
      reply: 'Đã sửa d1..d4.',
      targetDraftKeys: ['d1', 'd2', 'd3', 'd4'],
      patch: { priority: 'URGENT', suggestedAssignee: 'u2' }, // giao Minh (u2 của lượt mới)
    };

    const res = await (chat as unknown as {
      stage: (...args: unknown[]) => Promise<{
        effects: Array<{ kind: string; action?: ProposalAction; codeMap?: { users: Record<string, string>; tasks: Record<string, string> } }>;
        action: StructuredAction;
        batchMeta?: { appliedKeys: string[]; skipped: string[] };
      }>;
    }).stage(action, ctx, [row], 5, U_AN, 'ws-1', 'proj-1', 'Sửa d1..d4 sang Minh');

    // d3 & d4 sửa thành công; d1 (APPLIED) & d2 (DISCARDED) bị bỏ qua không crash cả batch!
    expect(res.batchMeta?.appliedKeys).toEqual(['d3', 'd4']);
    expect(res.batchMeta?.skipped).toHaveLength(2);
    expect(res.action.reply).toContain('Bỏ qua 2 mục');

    // Validator CHỈ nhận 2 item DRAFT (d3, d4) — không tính trùng 32h của d1 (APPLIED) và d2 (DISCARDED)!
    const validatedAction = validateAction.mock.calls[0][0] as ProposalAction;
    expect(itemsOf(validatedAction).map((i) => i.draftKey)).toEqual(['d3', 'd4']);

    // Minh được cấp mã u3 trong row.codeMap (KHÔNG ghi đè u2=Bình hay t1=old-real-task-uuid!)
    const patchEffect = res.effects[0];
    expect(patchEffect.codeMap?.users.u2).toBe(U_BINH);
    expect(patchEffect.codeMap?.users.u3).toBe(U_MINH);
    expect(patchEffect.codeMap?.tasks.t1).toBe('old-real-task-uuid');
    const patchedItems = itemsOf(patchEffect.action!);
    expect(patchedItems.find((i) => i.draftKey === 'd3')?.assignee).toBe('u3');
    expect(patchedItems.find((i) => i.draftKey === 'd4')?.assignee).toBe('u3');
  });

  it('swapAssignees trên Draft hoán đổi ĐỒNG THỜI d3 (An) ⇄ d4 (Bình) không ghi đè nối tiếp', async () => {
    const { chat } = makeChatService();
    const row = makeProposalRow();
    const turnCodes = new CodeBook();
    turnCodes.assign('u', U_AN); // u1
    turnCodes.assign('u', U_BINH); // u2

    const res = await (chat as unknown as {
      stage: (...args: unknown[]) => Promise<{
        effects: Array<{ kind: string; action?: ProposalAction }>;
      }>;
    }).stage(
      {
        type: 'UPDATE_TASK_DRAFT',
        schemaVersion: 1,
        reply: 'Đã hoán đổi việc của An và Bình.',
        patch: {},
        swapAssignees: { userA: 'u1', userB: 'u2', scope: 'DRAFT' },
      },
      { codes: turnCodes, meta: { sprintId: null }, facts: {} },
      [row],
      5,
      U_AN,
      'ws-1',
      'proj-1',
    );
    const items = itemsOf(res.effects[0].action!);
    // d3 (vốn An u1) → sang Bình (u2); d4 (vốn Bình u2) → sang An (u1)
    expect(items.find((i) => i.draftKey === 'd3')?.assignee).toBe('u2');
    expect(items.find((i) => i.draftKey === 'd4')?.assignee).toBe('u1');
  });

  it('lọc tất định where (assignee=An + keyword="Frontend") chỉ sửa đúng d3', async () => {
    const { chat } = makeChatService();
    const row = makeProposalRow();
    const turnCodes = new CodeBook();
    turnCodes.assign('u', U_AN); // u1
    turnCodes.assign('u', U_BINH); // u2

    const res = await (chat as unknown as {
      stage: (...args: unknown[]) => Promise<{
        batchMeta?: { appliedKeys: string[] };
      }>;
    }).stage(
      {
        type: 'UPDATE_TASK_DRAFT',
        schemaVersion: 1,
        reply: 'Đã chuyển task Frontend của An sang Bình.',
        where: { scope: 'DRAFT', assignee: 'u1', keyword: 'Frontend' },
        patch: { suggestedAssignee: 'u2' },
      },
      { codes: turnCodes, meta: { sprintId: null }, facts: {} },
      [row],
      5,
      U_AN,
      'ws-1',
      'proj-1',
    );
    expect(res.batchMeta?.appliedKeys).toEqual(['d3']);
  });

  it('ProposalsService.undoLast khôi phục chính xác snapshot v1 (d3 từ 4h → 8h) và giữ nguyên item APPLIED', async () => {
    const { proposals } = makeChatService();
    const row = makeProposalRow();
    const undone = await proposals.undoLast(row as never, 1);
    expect(undone).not.toBeNull();
    expect(undone!.restoredVersion).toBe(1);
    const restoredAction = (undone!.row.payload as unknown as { action: ProposalAction }).action;
    expect(itemsOf(restoredAction).find((i) => i.draftKey === 'd3')?.estimateHours).toBe(8);
    expect((undone!.row.itemStatus as Record<string, string>).d1).toBe('APPLIED');
  });
});
