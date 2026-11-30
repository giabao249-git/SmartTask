import { z } from 'zod';
import { dataQuerySpecSchema } from './data-query';
import {
  prioritySchema,
  riskLevelSchema,
  shortCode,
  taskTypeSchema,
} from './primitives';

export { prioritySchema, riskLevelSchema, shortCode, taskTypeSchema };

/**
 * Structured action — đầu ra duy nhất của LLM (docs/04-kien-truc/05 §4).
 * Discriminated union theo `type`; luôn có `reply` (văn bản hiển thị) và `schemaVersion`.
 * LLM chỉ được trả MÃ NGẮN (u1/t1/s1/k1) do ContextBuilder cấp; Validator đổi về UUID, mã lạ = lỗi UNKNOWN_CODE.
 * Web dùng cùng schema này để render thẻ theo `type`.
 */
export const STRUCTURED_ACTION_SCHEMA_VERSION = 1;

export const draftKeySchema = z
  .string()
  .regex(/^d\d{1,3}$/, 'draftKey dạng d1, d2…');


const base = {
  schemaVersion: z
    .number()
    .int()
    .default(STRUCTURED_ACTION_SCHEMA_VERSION),
  reply: z.string().max(2000).default(''),
};

export const requiredSkillRefSchema = z.object({
  /** Mã k trong danh mục; LLM lỡ trả tên ("ReactJS") thì Validator chuẩn hoá qua alias, không khớp → bỏ + cảnh báo. */
  skill: z.string().min(1).max(60),
  minLevel: z.number().int().min(1).max(5).default(1),
});

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export const draftTaskSchema = z.object({
  draftKey: draftKeySchema,
  title: z.string().min(1).max(200),
  description: z.string().max(4000).optional(),
  estimateHours: z.number().min(0).max(400).optional(),
  taskType: taskTypeSchema.optional(),
  priority: prioritySchema.optional(),
  difficulty: z.number().int().min(1).max(5).optional(),
  requiredSkills: z.array(requiredSkillRefSchema).max(10).default([]),
  subtasks: z
    .array(
      z.object({
        title: z.string().min(1).max(200),
        estimateHours: z.number().min(0).max(400).optional(),
      }),
    )
    .max(20)
    .default([]),
  dependsOn: z.array(draftKeySchema).max(20).default([]),
  suggestedAssignee: shortCode('u').optional(),
  start: isoDay.optional(),
  due: isoDay.optional(),
  sprint: shortCode('s').optional(),
  reason: z.string().max(600).optional(),
});
export type DraftTask = z.infer<typeof draftTaskSchema>;

export const decomposeProposalSchema = z.object({
  type: z.literal('DECOMPOSE_PROPOSAL'),
  ...base,
  tasks: z.array(draftTaskSchema).min(1).max(25),
  assumptions: z.array(z.string().max(400)).max(20).default([]),
  sprint: shortCode('s').optional(),
});
export type DecomposeProposal = z.infer<typeof decomposeProposalSchema>;

export const createTaskDraftSchema = z.object({
  type: z.literal('CREATE_TASK_DRAFT'),
  ...base,
  drafts: z
    .array(
      draftTaskSchema.extend({
        assignee: shortCode('u').optional(),
        start: isoDay.optional(),
        due: isoDay.optional(),
      }),
    )
    .min(1)
    .max(25),
  sprint: shortCode('s').optional(),
});
export type CreateTaskDraft = z.infer<typeof createTaskDraftSchema>;

/**
 * Phần vá cho một bản nháp hoặc task thật (docs 12 §1 #3, #5). Trường nào không gửi = giữ nguyên;
 * `null` = xoá giá trị (bỏ người, bỏ hạn). Mã u/s/k như trong ngữ cảnh.
 */
export const draftPatchSchema = z
  .object({
    title: z.string().min(1).max(200),
    description: z.string().max(4000).nullable(),
    estimateHours: z.number().min(0).max(400).nullable(),
    taskType: taskTypeSchema,
    priority: prioritySchema,
    difficulty: z.number().int().min(1).max(5),
    requiredSkills: z.array(requiredSkillRefSchema).max(10),
    subtasks: z
      .array(
        z.object({
          title: z.string().min(1).max(200),
          estimateHours: z.number().min(0).max(400).optional(),
        }),
      )
      .max(20),
    /** Cách áp dụng subtasks: replace (mặc định) hoặc append (nối thêm vào danh sách hiện có) */
    subtasksMode: z.enum(['replace', 'append']),
    dependsOn: z.array(draftKeySchema).max(20),
    /** Người thực hiện — với task thật là thay toàn bộ danh sách bằng một người; null = bỏ giao */
    suggestedAssignee: shortCode('u').nullable(),
    start: isoDay.nullable(),
    due: isoDay.nullable(),
    sprint: shortCode('s').nullable(),
    /** Chỉ cho task thật: mã cột đích theo statusKey hoặc tên cột (todo/doing/done/đang làm…) */
    status: z.string().max(40),
  })
  .partial();
export type DraftPatch = z.infer<typeof draftPatchSchema>;

/** Bộ lọc tất định để backend chọn nhóm task/draft cần sửa hàng loạt (tránh LLM tự liệt kê sót). */
export const taskUpdateFilterSchema = z.object({
  scope: z.enum(['DRAFT', 'REAL_TASKS']).default('DRAFT'),
  /** Mã u; null = chỉ các việc chưa giao */
  assignee: shortCode('u').nullable().optional(),
  status: z.enum(['TODO', 'IN_PROGRESS', 'OPEN', 'DONE']).optional(),
  taskType: taskTypeSchema.optional(),
  priority: prioritySchema.optional(),
  skill: shortCode('k').optional(),
  keyword: z.string().max(100).optional(),
});
export type TaskUpdateFilter = z.infer<typeof taskUpdateFilterSchema>;

/** Một mục sửa độc lập trong lô sửa nhiều việc (hỗ trợ mỗi việc một patch khác nhau). */
export const taskUpdateOpSchema = z.object({
  /** Server cấp khi lưu đề xuất sửa task thật vào phiên (kind TASK_UPDATE) */
  draftKey: draftKeySchema.optional(),
  targetTask: shortCode('t').optional(),
  targetTasks: z.array(shortCode('t')).max(50).optional(),
  targetDraftKey: draftKeySchema.optional(),
  targetDraftKeys: z.array(draftKeySchema).max(50).optional(),
  where: taskUpdateFilterSchema.optional(),
  patch: draftPatchSchema,
  reason: z.string().max(400).optional(),
});
export type TaskUpdateOp = z.infer<typeof taskUpdateOpSchema>;

/** Hoán đổi công việc giữa 2 nhân sự (chạy đồng thời trên snapshot, không bị ghi đè nối tiếp). */
export const swapAssigneesSchema = z.object({
  userA: shortCode('u'),
  userB: shortCode('u'),
  scope: z.enum(['DRAFT', 'REAL_TASKS', 'BOTH']).default('DRAFT'),
});
export type SwapAssignees = z.infer<typeof swapAssigneesSchema>;

/**
 * Sửa bản nháp đang mở trong phiên (`targetDraftKey` / `targetDraftKeys` / `updates` / `where` / `swapAssignees`)
 * hoặc đề xuất sửa 1 hoặc nhiều TASK THẬT (`targetTask` / `targetTasks` / `updates` — tạo proposal kind TASK_UPDATE).
 */
export const updateTaskDraftSchema = z.object({
  type: z.literal('UPDATE_TASK_DRAFT'),
  ...base,
  /** Server cấp khi lưu đề xuất sửa 1 task thật vào phiên (kind TASK_UPDATE) */
  draftKey: draftKeySchema.optional(),
  targetTask: shortCode('t').optional(),
  targetTasks: z.array(shortCode('t')).max(50).optional(),
  targetDraftKey: draftKeySchema.optional(),
  targetDraftKeys: z.array(draftKeySchema).max(50).optional(),
  where: taskUpdateFilterSchema.optional(),
  patch: draftPatchSchema.default({}),
  /** Sửa nhiều việc với các patch khác nhau (hỗ trợ cả draft lẫn task thật). */
  updates: z.array(taskUpdateOpSchema).max(50).optional(),
  /** Hoán đổi toàn bộ việc giữa 2 nhân sự. */
  swapAssignees: swapAssigneesSchema.optional(),
  resolutionReason: z.string().max(600).optional(),
});
export type UpdateTaskDraft = z.infer<typeof updateTaskDraftSchema>;

/** "bỏ cái thứ năm", "xoá hết nháp" — item → DISCARDED (docs 12 §1 #4). */
export const discardDraftSchema = z.object({
  type: z.literal('DISCARD_DRAFT'),
  ...base,
  targetDraftKeys: z.array(draftKeySchema).max(50).default([]),
  all: z.boolean().default(false),
  resolutionReason: z.string().max(600).optional(),
});
export type DiscardDraft = z.infer<typeof discardDraftSchema>;

/** Một thao tác nguyên tử trong lô đa ý định (BATCH_ACTIONS). */
export const batchOperationSchema = z.object({
  op: z.enum([
    'UPDATE',
    'CREATE',
    'DISCARD',
    'SPLIT',
    'MERGE',
    'REBALANCE',
    'SWAP',
    'UNDO',
  ]),
  targetDraftKeys: z.array(draftKeySchema).max(50).optional(),
  targetTasks: z.array(shortCode('t')).max(50).optional(),
  where: taskUpdateFilterSchema.optional(),
  patch: draftPatchSchema.optional(),
  drafts: z
    .array(
      draftTaskSchema.extend({
        assignee: shortCode('u').optional(),
      }),
    )
    .max(25)
    .optional(),
  sprint: shortCode('s').optional(),
  all: z.boolean().optional(),
  sourceDraftKey: draftKeySchema.optional(),
  sourceDraftKeys: z.array(draftKeySchema).max(25).optional(),
  scope: z.enum(['DRAFT', 'REAL_TASKS', 'BOTH']).optional(),
  overloadedUser: shortCode('u').optional(),
  userA: shortCode('u').optional(),
  userB: shortCode('u').optional(),
  steps: z.number().int().min(1).max(5).optional(),
  reason: z.string().max(400).optional(),
});
export type BatchOperation = z.infer<typeof batchOperationSchema>;

/** Đa ý định / Tách / Gộp / Hoàn tác / Cân bằng tải hỗn hợp trong cùng một lượt chat. */
export const batchActionsSchema = z.object({
  type: z.literal('BATCH_ACTIONS'),
  ...base,
  operations: z.array(batchOperationSchema).min(1).max(20),
  resolutionReason: z.string().max(600).optional(),
});
export type BatchActions = z.infer<typeof batchActionsSchema>;

export const assignProposalSchema = z.object({
  type: z.literal('ASSIGN_PROPOSAL'),
  ...base,
  assignments: z
    .array(
      z.object({
        /** Server cấp khi lưu vào phiên (d{seq}); LLM không cần gửi */
        draftKey: draftKeySchema.optional(),
        task: z.string().min(1),
        assignee: shortCode('u'),
        start: z.string().optional(),
        due: z.string().optional(),
        reason: z.string().max(600).optional(),
        alternatives: z
          .array(
            z.object({ assignee: shortCode('u'), tradeoff: z.string().max(300) }),
          )
          .max(3)
          .default([]),
      }),
    )
    .max(100),
  unassigned: z
    .array(z.object({ task: z.string(), why: z.string().max(300) }))
    .default([]),
  fairnessEstimate: z.string().max(300).optional(),
  warnings: z.array(z.string().max(300)).default([]),
});

export type AssignProposal = z.infer<typeof assignProposalSchema>;

export const rebalanceProposalSchema = z.object({
  type: z.literal('REBALANCE_PROPOSAL'),
  ...base,
  moves: z
    .array(
      z.object({
        draftKey: draftKeySchema.optional(),
        task: shortCode('t'),
        from: shortCode('u'),
        to: shortCode('u'),
        reason: z.string().max(600).optional(),
      }),
    )
    .max(100),
});

export type RebalanceProposal = z.infer<typeof rebalanceProposalSchema>;

export const riskExplanationSchema = z.object({
  type: z.literal('RISK_EXPLANATION'),
  ...base,
  /** Phải TRÙNG mức backend đã tính — Validator kiểm. */
  riskLevel: riskLevelSchema,
  causes: z
    .array(
      z.object({
        code: z.string().max(40).optional(),
        text: z.string().max(400),
      }),
    )
    .max(10)
    .default([]),
  recommendations: z.array(z.string().max(400)).max(10).default([]),
});
export type RiskExplanation = z.infer<typeof riskExplanationSchema>;

export const memoryProposalSchema = z.object({
  type: z.literal('MEMORY_PROPOSAL'),
  ...base,
  memory: z.object({
    kind: z.enum(['PERSONAL', 'SCHEDULE', 'ASSIGNMENT', 'CAPACITY', 'PROJECT']),
    content: z.string().min(1).max(1000),
    suggestedStructured: z.record(z.unknown()).optional(),
  }),
});

export const askClarificationSchema = z.object({
  type: z.literal('ASK_CLARIFICATION'),
  ...base,
  question: z.string().min(1).max(1000),
  options: z
    .array(z.object({ code: z.string().max(40), label: z.string().max(200) }))
    .max(10)
    .default([]),
});
export type AskClarification = z.infer<typeof askClarificationSchema>;

export const chatResponseSchema = z.object({
  type: z.literal('CHAT_RESPONSE'),
  ...base,
  /** Ví dụ `workload:week:u1` để UI vẽ thẻ số từ backend. */
  dataRef: z.string().max(120).optional(),
  /** Đặt bởi ResponseParser khi JSON/zod thất bại — không phải LLM. */
  parseFailed: z.boolean().optional(),
  /** "Duyệt đi", "ok tạo hết": KHÔNG ghi gì — UI chỉ nhấp nháy nút Duyệt (docs 12 §1 #12). */
  suggestApply: z.boolean().optional(),
});
export type ChatResponse = z.infer<typeof chatResponseSchema>;

/**
 * Tra cứu dữ liệu: LLM chọn ý định + bộ lọc, backend chạy truy vấn thật rồi đính `blocks`
 * vào tin trả lời (docs 14). LLM KHÔNG được tự điền số vào `reply` cho phần tra cứu.
 */
export const dataQueryActionSchema = z.object({
  type: z.literal('DATA_QUERY'),
  ...base,
  query: dataQuerySpecSchema,
});
export type DataQueryAction = z.infer<typeof dataQueryActionSchema>;

export const structuredActionSchema = z.discriminatedUnion('type', [
  decomposeProposalSchema,
  createTaskDraftSchema,
  updateTaskDraftSchema,
  discardDraftSchema,
  batchActionsSchema,
  assignProposalSchema,
  rebalanceProposalSchema,
  riskExplanationSchema,
  memoryProposalSchema,
  askClarificationSchema,
  chatResponseSchema,
  dataQueryActionSchema,
]);
export type StructuredAction = z.infer<typeof structuredActionSchema>;
export type StructuredActionType = StructuredAction['type'];

/** Kết quả Validator — chỉ báo, không sửa (05 §2). */
export interface ValidationIssue {
  /** Đường dẫn trong action, ví dụ `tasks[2].suggestedAssignee` */
  path: string;
  code: string;
  message: string;
  data?: Record<string, unknown>;
}
export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  /** Số liệu backend tính kèm để UI hiển thị (tổng giờ, năng lực còn lại…). */
  facts?: Record<string, unknown>;
  checkedAt: string;
}

/** Trạng thái từng item trong `ai_proposals.item_status` (docs 12 §2). */
export const DRAFT_ITEM_STATUSES = ['DRAFT', 'APPLIED', 'DISCARDED'] as const;
export type DraftItemStatus = (typeof DRAFT_ITEM_STATUSES)[number];

export const subtaskDraftItemSchema = z.object({
  title: z.string().min(1).max(200),
  estimateHours: z.number().min(0).max(400).optional(),
});
export type SubtaskDraftItem = z.infer<typeof subtaskDraftItemSchema>;

export const decomposeSubtasksResponseSchema = z.object({
  subtasks: z.array(subtaskDraftItemSchema).min(1).max(20),
});
export type DecomposeSubtasksResponse = z.infer<typeof decomposeSubtasksResponseSchema>;

export const batchSubtasksDtoSchema = z.object({
  subtasks: z.array(subtaskDraftItemSchema).min(1).max(20),
});
export type BatchSubtasksInput = z.infer<typeof batchSubtasksDtoSchema>;

export const reassignMoveSchema = z.object({
  taskId: z.string().uuid(),
  assigneeId: z.string().uuid(),
  reason: z.string().max(600).optional(),
});
export type ReassignMove = z.infer<typeof reassignMoveSchema>;

export const reassignBatchSchema = z.object({
  moves: z.array(reassignMoveSchema).min(1).max(100),
  reason: z.string().max(600).optional(),
});
export type ReassignBatchInput = z.infer<typeof reassignBatchSchema>;

