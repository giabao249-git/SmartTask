import type { AiPurpose } from '@prisma/client';
import {
  QUERY_INTENTS,
  dueRangePresetSchema,
  prioritySchema,
  taskTypeSchema,
} from '@smarttask/shared';

/**
 * JSON Schema đầu ra theo mục đích — ép nhà cung cấp trả đúng cấu trúc (Gemini `responseSchema`, Ollama `format`).
 * Viết PHẲNG (một object, `type` là enum, trường tuỳ chọn theo type) thay vì oneOf vì Gemini chỉ hỗ trợ tập con
 * OpenAPI; zod ở ResponseParser mới là nơi kiểm chặt.
 */
export type JsonSchema = Record<string, unknown>;

const str = (description?: string): JsonSchema => ({
  type: 'string',
  ...(description ? { description } : {}),
});
const num = (description?: string): JsonSchema => ({
  type: 'number',
  ...(description ? { description } : {}),
});
const int = (description?: string): JsonSchema => ({
  type: 'integer',
  ...(description ? { description } : {}),
});
const arr = (items: JsonSchema, description?: string): JsonSchema => ({
  type: 'array',
  items,
  ...(description ? { description } : {}),
});
const obj = (
  properties: Record<string, JsonSchema>,
  required: string[] = [],
): JsonSchema => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});

const draftTask: JsonSchema = {
  ...obj(
    {
      draftKey: str('d1, d2, …'),
      title: str(),
      description: str(),
      estimateHours: num('0.5–40'),
      taskType: {
        type: 'string',
        enum: ['STORY', 'TASK', 'BUG'],
      },
      priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
      difficulty: int('1–5'),
      requiredSkills: arr(
        obj({ skill: str('mã k'), minLevel: int('1–5') }, ['skill']),
      ),
      subtasks: arr(obj({ title: str(), estimateHours: num() }, ['title'])),
      dependsOn: arr(str('draftKey khác')),
      suggestedAssignee: str(
        'BẮT BUỘC điền mã u (VD: u2, u3) của thành viên phù hợp Skill Matrix và còn giờ trống',
      ),
      start: str('YYYY-MM-DD'),
      due: str('YYYY-MM-DD'),
      sprint: str('mã s'),
      reason: str('lý do chọn người và ước lượng'),
    },
    ['draftKey', 'title', 'estimateHours', 'suggestedAssignee'],
  ),
  propertyOrdering: [
    'draftKey',
    'title',
    'estimateHours',
    'difficulty',
    'requiredSkills',
    'suggestedAssignee',
    'reason',
    'taskType',
    'priority',
    'start',
    'due',
    'sprint',
    'description',
    'subtasks',
    'dependsOn',
  ],
};

const patchProperties: Record<string, JsonSchema> = {
  title: str(),
  taskType: { type: 'string', enum: ['STORY', 'TASK', 'BUG'] },
  subtasks: arr(obj({ title: str(), estimateHours: num() }, ['title'])),
  subtasksMode: {
    type: 'string',
    enum: ['replace', 'append'],
    description: 'replace (mặc định) hoặc append để nối thêm subtask',
  },
  description: { type: 'string', nullable: true },
  estimateHours: { type: 'number', nullable: true },
  priority: {
    type: 'string',
    enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'],
  },
  difficulty: int(),
  requiredSkills: arr(obj({ skill: str(), minLevel: int() }, ['skill'])),
  dependsOn: arr(str()),
  suggestedAssignee: {
    type: 'string',
    nullable: true,
    description: 'mã u; null = bỏ giao',
  },
  start: { type: 'string', nullable: true, description: 'YYYY-MM-DD' },
  due: { type: 'string', nullable: true, description: 'YYYY-MM-DD' },
  sprint: { type: 'string', nullable: true, description: 'mã s' },
  status: str('CHỈ cho task thật: tên cột hoặc statusKey (TODO/IN_PROGRESS/DONE/Đang làm…)'),
};

const patchOrdering = [
  'estimateHours',
  'difficulty',
  'suggestedAssignee',
  'due',
  'start',
  'priority',
  'status',
  'sprint',
  'title',
  'description',
  'taskType',
  'requiredSkills',
  'dependsOn',
  'subtasks',
  'subtasksMode',
];

const patchObjectSchema: JsonSchema = {
  ...obj(patchProperties),
  propertyOrdering: patchOrdering,
};

const whereFilterSchema: JsonSchema = obj({
  scope: { type: 'string', enum: ['DRAFT', 'REAL_TASKS'] },
  assignee: { type: 'string', nullable: true, description: 'mã u; null = chưa giao' },
  status: { type: 'string', enum: ['TODO', 'IN_PROGRESS', 'OPEN', 'DONE'] },
  taskType: { type: 'string', enum: ['STORY', 'TASK', 'BUG'] },
  priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
  skill: str('mã k'),
  keyword: str('từ khoá tiêu đề/mô tả'),
});

const taskUpdateOpSchema: JsonSchema = obj(
  {
    targetTask: str('mã task thật tN'),
    targetTasks: arr(str('mã task thật tN')),
    targetDraftKeys: arr(str('mã bản nháp dN')),
    where: whereFilterSchema,
    patch: patchObjectSchema,
    reason: str(),
  },
  ['patch'],
);

const draftItemCreateSchema: JsonSchema = obj(
  {
    ...(draftTask.properties as Record<string, JsonSchema>),
    assignee: str('mã u'),
  },
  ['draftKey', 'title'],
);

const batchOperationSchema: JsonSchema = obj(
  {
    op: {
      type: 'string',
      enum: ['UPDATE', 'CREATE', 'DISCARD', 'SPLIT', 'MERGE', 'REBALANCE', 'SWAP', 'UNDO'],
    },
    targetDraftKeys: arr(str('mã dN')),
    targetTasks: arr(str('mã tN')),
    where: whereFilterSchema,
    patch: patchObjectSchema,
    drafts: arr(draftItemCreateSchema),
    sprint: str('mã s'),
    all: { type: 'boolean' },
    sourceDraftKey: str('SPLIT: mã dN nguồn'),
    sourceDraftKeys: arr(str('MERGE: danh sách dN nguồn')),
    scope: { type: 'string', enum: ['DRAFT', 'REAL_TASKS', 'BOTH'] },
    overloadedUser: str('REBALANCE: mã u đang quá tải'),
    userA: str('SWAP: mã u người thứ nhất'),
    userB: str('SWAP: mã u người thứ hai'),
    steps: int('UNDO: số bước hoàn tác (1–5)'),
    reason: str(),
  },
  ['op'],
);

export const RESPONSE_SCHEMAS: Record<AiPurpose, JsonSchema> = {
  DECOMPOSE: obj(
    {
      type: {
        type: 'string',
        enum: ['DECOMPOSE_PROPOSAL', 'ASK_CLARIFICATION', 'CHAT_RESPONSE'],
      },
      reply: str('văn bản hiển thị ≤ 600 ký tự'),
      sprint: str('mã s'),
      tasks: arr(draftTask),
      assumptions: arr(str()),
      question: str('khi ASK_CLARIFICATION'),
      options: arr(obj({ code: str(), label: str() }, ['code', 'label'])),
    },
    ['type', 'reply', 'tasks'],
  ),
  EXPLAIN: obj(
    {
      type: { type: 'string', enum: ['RISK_EXPLANATION', 'CHAT_RESPONSE'] },
      reply: str(),
      riskLevel: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'UNKNOWN'] },
      causes: arr(obj({ code: str(), text: str() }, ['text'])),
      recommendations: arr(str()),
    },
    ['type', 'reply', 'riskLevel'],
  ),
  ASSIGN: obj({ type: str(), reply: str() }, ['type', 'reply']),
  // Chat: một schema PHẲNG gộp mọi trường của 12 loại action — Gemini không có oneOf; zod kiểm chặt sau
  CHAT: obj(
    {
      type: {
        type: 'string',
        enum: [
          'DECOMPOSE_PROPOSAL',
          'CREATE_TASK_DRAFT',
          'UPDATE_TASK_DRAFT',
          'DISCARD_DRAFT',
          'BATCH_ACTIONS',
          'ASSIGN_PROPOSAL',
          'REBALANCE_PROPOSAL',
          'RISK_EXPLANATION',
          'MEMORY_PROPOSAL',
          'ASK_CLARIFICATION',
          'CHAT_RESPONSE',
          'DATA_QUERY',
        ],
      },
      // DATA_QUERY: chỉ ý định + bộ lọc; backend chạy truy vấn và vẽ khối (docs 14)
      query: obj(
        {
          // Sinh từ packages/shared — thêm ý định không phải sửa tay ở đây (docs 02/07 D5)
          intent: { type: 'string', enum: [...QUERY_INTENTS] },
          sprint: str('mã s, "__all" hoặc "__backlog"'),
          filters: obj(
            {
              assignee: arr(str('mã u hoặc "me"')),
              status: { type: 'string', enum: ['OPEN', 'DONE', 'ALL'] },
              taskType: arr({
                type: 'string',
                enum: [...taskTypeSchema.options],
              }),
              priority: arr({
                type: 'string',
                enum: [...prioritySchema.options],
              }),
              dueRange: obj({
                preset: {
                  type: 'string',
                  enum: [...dueRangePresetSchema.options],
                },
                from: str('YYYY-MM-DD'),
                to: str('YYYY-MM-DD'),
              }),
              unassignedOnly: { type: 'boolean' },
              q: str('từ khoá tiêu đề'),
              skill: str('mã k'),
              minLevel: {
                type: 'integer',
                nullable: true,
                description:
                  'WHO_KNOWS_SKILL/BUS_FACTOR: "mức 4" → 4; không nêu → null',
              },
              task: str('mã t'),
              draft: str(
                'mã bản nháp dN — TASK_CANDIDATES hỏi về việc chưa ghi',
              ),
              user: {
                type: 'string',
                nullable: true,
                description:
                  'MEMBER_PROFILE/ACTIVITY_FEED/ESTIMATION_ACCURACY: mã u, "tôi" → "me"; không nêu người → null',
              },
              groupUsageBy: {
                type: 'string',
                enum: ['day', 'purpose', 'user'],
              },
              lastN: int('SPRINT_VELOCITY: số sprint đã đóng gần nhất, 1–10'),
              range: {
                type: 'string',
                nullable: true,
                enum: ['TODAY', 'YESTERDAY', 'THIS_WEEK'],
                description:
                  'ACTIVITY_FEED: BẮT BUỘC khi câu có mốc — "hôm nay" → TODAY, "hôm qua" → YESTERDAY, "tuần này" → THIS_WEEK',
              },
            },
            // Gemini bỏ sót các bộ lọc này dù câu hỏi có nêu (đo 28/09: "mức 4", "hôm nay", "tôi đã làm gì") → bắt buộc nêu, được null
            ['minLevel', 'range', 'user'],
          ),
          groupBy: {
            type: 'string',
            enum: ['NONE', 'DUE_DATE', 'ASSIGNEE', 'COLUMN', 'PRIORITY'],
          },
          limit: int('1–100, mặc định 25'),
        },
        ['intent', 'filters'],
      ),
      reply: str('văn bản hiển thị ≤ 600 ký tự'),
      sprint: {
        type: 'string',
        nullable: true,
        description:
          'DECOMPOSE/CREATE: mã s của sprint người dùng nêu ("cho sprint 2"); không nêu hoặc type khác → null',
      },
      tasks: arr(draftTask),
      drafts: arr(draftItemCreateSchema),
      assumptions: arr(str()),
      targetTask: str(
        'CHỈ mã task thật dạng tN khi sửa 1 task đã có; nhiều task thật đặt ở targetTasks hoặc updates[]. Bản nháp dN đặt ở targetDraftKeys. Không dùng thì bỏ hẳn.',
      ),
      targetTasks: arr(
        str('mã task thật tN'),
        'UPDATE_TASK_DRAFT: danh sách nhiều task thật cần áp cùng một patch',
      ),
      targetDraftKeys: arr(
        str('draftKey đang mở, dạng dN'),
        'UPDATE_TASK_DRAFT/DISCARD_DRAFT: bản nháp cần sửa/bỏ; type khác → []',
      ),
      where: whereFilterSchema,
      updates: arr(
        taskUpdateOpSchema,
        'UPDATE_TASK_DRAFT: danh sách nhiều lệnh sửa với patch khác nhau cho từng task/draft',
      ),
      swapAssignees: obj(
        {
          userA: str('mã u người 1'),
          userB: str('mã u người 2'),
          scope: { type: 'string', enum: ['DRAFT', 'REAL_TASKS', 'BOTH'] },
        },
        ['userA', 'userB'],
      ),
      operations: arr(
        batchOperationSchema,
        'BATCH_ACTIONS: danh sách thao tác đa ý định (UPDATE/CREATE/DISCARD/SPLIT/MERGE/REBALANCE/SWAP/UNDO)',
      ),
      all: { type: 'boolean', description: 'DISCARD_DRAFT: bỏ mọi nháp' },
      // Đo với Gemini 28/09: không có mô tả thì model hay bỏ hẳn patch rồi vẫn viết "đã điều chỉnh" trong reply
      patch: {
        ...patchObjectSchema,
        description:
          'UPDATE_TASK_DRAFT (đơn hoặc cùng patch): BẮT BUỘC — chỉ các trường cần đổi, ví dụ {"estimateHours":8,"difficulty":4}; nếu dùng updates[] hoặc type khác → null',
        nullable: true,
      },
      resolutionReason: str(),
      assignments: arr(
        obj(
          {
            task: str('mã t'),
            assignee: str('mã u'),
            start: str(),
            due: str(),
            reason: str(),
            alternatives: arr(
              obj({ assignee: str(), tradeoff: str() }, [
                'assignee',
                'tradeoff',
              ]),
            ),
          },
          ['task', 'assignee'],
        ),
      ),
      unassigned: arr(obj({ task: str(), why: str() }, ['task', 'why'])),
      warnings: arr(str()),
      moves: arr(
        obj({ task: str(), from: str(), to: str(), reason: str() }, [
          'task',
          'from',
          'to',
        ]),
      ),
      riskLevel: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'UNKNOWN'] },
      causes: arr(obj({ code: str(), text: str() }, ['text'])),
      recommendations: arr(str()),
      memory: obj(
        {
          kind: {
            type: 'string',
            enum: ['PERSONAL', 'SCHEDULE', 'ASSIGNMENT', 'CAPACITY', 'PROJECT'],
          },
          content: str(),
        },
        ['kind', 'content'],
      ),
      question: str(),
      options: arr(obj({ code: str(), label: str() }, ['code', 'label'])),
      dataRef: str(),
      suggestApply: { type: 'boolean' },
    },
    // Gemini bỏ hẳn trường tuỳ chọn dù người dùng đã nêu (đo 28/09: "cho sprint 2", "đổi 8 giờ" → không có
    // sprint/patch) → bắt buộc phải nêu, được phép null; parser bỏ null trước khi kiểm zod
    ['type', 'reply', 'sprint', 'targetDraftKeys', 'patch'],
  ),
  GENERAL: obj({ type: str(), reply: str() }, ['type', 'reply']),
};

/** Trường dữ liệu quyết định phải sinh TRƯỚC `reply` (Gemini sinh theo `propertyOrdering`). */
const BEFORE_REPLY = [
  'type',
  'sprint',
  'targetDraftKeys',
  'targetTask',
  'targetTasks',
  'where',
  'patch',
  'updates',
  'swapAssignees',
  'operations',
  'all',
  'query',
  'tasks',
  'drafts',
  'assignments',
  'moves',
];

/**
 * Chuyển sang dạng Gemini `Schema` (type viết hoa, bỏ khoá không hỗ trợ). Đo 28/09: `reply` đứng đầu thì model
 * "hứa" trước ("đã điều chỉnh d2") rồi bỏ trống patch/sprint; đặt `reply` CUỐI thì model lặp chữ tới hết token
 * (JSON hỏng) → đưa vài trường quyết định lên trước `reply`, phần còn lại giữ thứ tự.
 */
export function toGeminiSchema(schema: JsonSchema): JsonSchema {
  const out: JsonSchema = {};
  const props = schema.properties as Record<string, JsonSchema> | undefined;
  if (props && 'reply' in props) {
    const first = BEFORE_REPLY.filter((k) => k in props);
    out.propertyOrdering = [
      ...first,
      'reply',
      ...Object.keys(props).filter((k) => k !== 'reply' && !first.includes(k)),
    ];
  }
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'type' && typeof v === 'string') out.type = v.toUpperCase();
    else if (k === 'properties' && v && typeof v === 'object')
      out.properties = Object.fromEntries(
        Object.entries(v as Record<string, JsonSchema>).map(([pk, pv]) => [
          pk,
          toGeminiSchema(pv),
        ]),
      );
    else if (k === 'items' && v && typeof v === 'object')
      out.items = toGeminiSchema(v as JsonSchema);
    else if (
      [
        'enum',
        'required',
        'description',
        'nullable',
        'propertyOrdering',
      ].includes(k)
    )
      out[k] = v;
  }
  return out;
}
