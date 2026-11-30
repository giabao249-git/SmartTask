import {
  structuredActionSchema,
  type AskClarification,
  type ChatResponse,
  type StructuredAction,
} from '@smarttask/shared';
import type { CodeBook } from '../context/short-codes';
import { boDau } from '../validator/graph';

export interface ParseMemberInfo {
  id: string;
  code: string;
  fullName: string;
  shortName?: string | null;
  aliases?: string[];
}

export interface ParseTaskInfo {
  id: string;
  code: string;
  key: string;
  title: string;
}

export interface ParseContext {
  codes?: CodeBook;
  members?: ParseMemberInfo[];
  tasks?: ParseTaskInfo[];
}

export interface UnresolvedMemberRef {
  raw: string;
  path: string;
  candidates: ParseMemberInfo[];
}

export interface ParseResult {
  action: StructuredAction;
  /** true khi JSON/zod thất bại → action là CHAT_RESPONSE { parseFailed } và caller ghi raw_response */
  parseFailed: boolean;
  issues?: string[];
  /** Những chỗ đã nắn lại hình dạng trước khi kiểm schema — để theo dõi model nào hay sai (05 §5). */
  repairs?: string[];
  /** Tên thành viên mơ hồ (trùng tên) hoặc không tồn tại được phát hiện ở bước parse */
  unresolvedMembers?: UnresolvedMemberRef[];
}

/**
 * Chuỗi LLM → structured action (docs 05 §5): hàm THUẦN, không ném lỗi — thất bại thì trả CHAT_RESPONSE có cờ
 * `parseFailed` kèm văn bản thô đã cắt, để lượt chat không vỡ và log vẫn lần ra được nguyên nhân.
 * Kế thừa `smart-scheduler/learned-knowledge.parser.ts` (Table_Calendar).
 */
export function parseStructuredAction(
  raw: string,
  ctx?: ParseContext,
): ParseResult {
  const text = stripFences(raw ?? '');
  const json = tryParseJson(text);
  if (json === undefined) return failed(text, ['Không phải JSON']);
  const repairs: string[] = [];
  const unresolved: UnresolvedMemberRef[] = [];
  const normalized = normalizeAction(json, repairs, ctx, unresolved);

  // Nếu có tên nhân sự mơ hồ (trùng nhiều người) hoặc không tồn tại → trả lời/hỏi lại thân thiện thay vì 503
  if (unresolved.length > 0) {
    const ambiguous = unresolved.find((u) => u.candidates.length > 1);
    if (ambiguous) {
      const ask: AskClarification = {
        type: 'ASK_CLARIFICATION',
        schemaVersion: 1,
        reply: `Có ${ambiguous.candidates.length} thành viên trùng tên "${ambiguous.raw}". Bạn muốn chọn ai?`,
        question: `Chọn chính xác thành viên cho "${ambiguous.raw}":`,
        options: ambiguous.candidates.slice(0, 10).map((c) => ({
          code: c.code,
          label: c.shortName && c.shortName !== c.fullName
            ? `${c.fullName} (${c.shortName})`
            : c.fullName,
        })),
      };
      return {
        action: ask,
        parseFailed: false,
        repairs: [...repairs, `Tên mơ hồ "${ambiguous.raw}" → ASK_CLARIFICATION`],
        unresolvedMembers: unresolved,
      };
    }
    const unknownNames = [...new Set(unresolved.map((u) => `"${u.raw}"`))];
    const reply: ChatResponse = {
      type: 'CHAT_RESPONSE',
      schemaVersion: 1,
      reply: `Không tìm thấy thành viên ${unknownNames.join(', ')} trong dự án này. Bạn kiểm tra lại tên hoặc danh sách thành viên giúp mình nhé.`,
    };
    return {
      action: reply,
      parseFailed: false,
      repairs: [...repairs, `Tên không tồn tại ${unknownNames.join(', ')} → CHAT_RESPONSE`],
      unresolvedMembers: unresolved,
    };
  }

  const parsed = structuredActionSchema.safeParse(normalized);
  if (!parsed.success)
    return failed(
      text,
      parsed.error.issues.map(
        (i) => `${i.path.join('.') || '(root)'}: ${i.message}`,
      ),
      repairs,
    );
  return {
    action: parsed.data,
    parseFailed: false,
    ...(repairs.length ? { repairs } : {}),
  };
}

/**
 * Nắn hình dạng đầu ra trước khi kiểm schema — sửa các tật cố hữu của structured output phẳng:
 * model điền chuỗi rỗng/null cho trường không dùng, lệch key assignee/assigneeId, trả tên/UUID/ST-n thay vì mã uN/tN,
 * nhét draftKey vào `targetTask`, hoặc đặt phần sửa vào mảng `tasks` thay vì `patch`/`updates`.
 */
export function normalizeAction(
  raw: unknown,
  repairs: string[],
  ctx?: ParseContext,
  unresolved: UnresolvedMemberRef[] = [],
): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const a = { ...(raw as Record<string, unknown>) };
  dropEmptyCodes(a, repairs, '');

  // Bỏ toàn bộ trường null ở root (schema Gemini/Ollama phẳng hay điền null cho trường không dùng)
  for (const [k, v] of Object.entries(a)) {
    if (v === null) {
      delete a[k];
      continue;
    }
    // Bỏ mảng rỗng cho các trường không bắt buộc của type hiện tại
    if (Array.isArray(v) && v.length === 0 && isOptionalEmptyRootArray(a.type, k)) {
      delete a[k];
    }
  }

  // Chuẩn hoá trường assignee bị lệch key hoặc trả tên/UUID thay vì mã uN
  if (a.type === 'DECOMPOSE_PROPOSAL' && Array.isArray(a.tasks)) {
    a.tasks = a.tasks.map((item, idx) =>
      normalizeTaskDraftItem(item, 'suggestedAssignee', `tasks[${idx}]`, idx, repairs, ctx, unresolved),
    );
  } else if (a.type === 'CREATE_TASK_DRAFT' && Array.isArray(a.drafts)) {
    a.drafts = a.drafts.map((item, idx) =>
      normalizeTaskDraftItem(item, 'assignee', `drafts[${idx}]`, idx, repairs, ctx, unresolved),
    );
  } else if (a.type === 'ASSIGN_PROPOSAL' && Array.isArray(a.assignments)) {
    a.assignments = a.assignments.map((item, idx) => {
      const norm = normalizeTaskAssignee(item, 'assignee', `assignments[${idx}]`, repairs, ctx, false, unresolved);
      if (isObject(norm) && typeof norm.task === 'string') {
        const tc = resolveTaskCode(norm.task, ctx);
        if (tc && tc !== norm.task) {
          repairs.push(`assignments[${idx}].task ("${norm.task}") → "${tc}"`);
          norm.task = tc;
        }
      }
      return norm;
    });
  } else if (a.type === 'REBALANCE_PROPOSAL' && Array.isArray(a.moves)) {
    a.moves = a.moves.map((item, idx) => {
      if (!isObject(item)) return item;
      const out = { ...item };
      if (typeof out.task === 'string') {
        const tc = resolveTaskCode(out.task, ctx);
        if (tc && tc !== out.task) {
          repairs.push(`moves[${idx}].task ("${out.task}") → "${tc}"`);
          out.task = tc;
        }
      }
      for (const f of ['from', 'to'] as const) {
        if (typeof out[f] === 'string') {
          const r = resolveMemberDetailed(out[f], ctx);
          if (r.code) out[f] = r.code;
          else if (r.ambiguous || r.unknown) {
            unresolved.push({ raw: out[f], path: `moves[${idx}].${f}`, candidates: r.candidates });
          }
        }
      }
      return out;
    });
  }

  if (a.type === 'DISCARD_DRAFT') {
    if (Array.isArray(a.targetDraftKeys)) {
      a.targetDraftKeys = normalizeDraftKeyList(a.targetDraftKeys, repairs, 'targetDraftKeys');
    }
  }

  if (a.type === 'UPDATE_TASK_DRAFT') {
    normalizeUpdateAction(a, repairs, ctx, unresolved);
    // Không có gì để sửa thì đây là câu trả lời, không phải đề xuất sửa việc
    const hasPatch = isObject(a.patch) && Object.keys(a.patch).length > 0;
    const hasUpdates = Array.isArray(a.updates) && a.updates.length > 0;
    const hasSwap = isObject(a.swapAssignees) && !!a.swapAssignees.userA && !!a.swapAssignees.userB;
    if (!hasPatch && !hasUpdates && !hasSwap) {
      repairs.push('UPDATE_TASK_DRAFT không có patch → CHAT_RESPONSE');
      return {
        type: 'CHAT_RESPONSE',
        schemaVersion: a.schemaVersion ?? 1,
        reply: typeof a.reply === 'string' ? a.reply : '',
      };
    }
  }

  if (a.type === 'BATCH_ACTIONS' && Array.isArray(a.operations)) {
    a.operations = a.operations
      .filter((op) => isObject(op))
      .map((op, idx) => normalizeBatchOperation(op, idx, repairs, ctx, unresolved));
  }

  return a;
}

function normalizeUpdateAction(
  a: Record<string, unknown>,
  repairs: string[],
  ctx: ParseContext | undefined,
  unresolved: UnresolvedMemberRef[],
): void {
  const draftKeys = new Set<string>();
  const taskCodes = new Set<string>();

  const collectDraft = (v: unknown) => {
    const dk = normalizeDraftKey(v);
    if (dk) draftKeys.add(dk);
  };
  const collectTaskOrDraft = (v: unknown, fieldPath: string) => {
    if (typeof v !== 'string') return;
    // Hỗ trợ LLM trả nhiều mã trong 1 chuỗi: "t1, t2" hoặc "d1, d3"
    const tokens = v.split(/[,;\s]+/).filter(Boolean);
    for (const tok of tokens) {
      const dk = normalizeDraftKey(tok);
      if (dk) {
        draftKeys.add(dk);
        repairs.push(`${fieldPath} "${tok}" là draftKey → targetDraftKeys`);
        continue;
      }
      const tc = resolveTaskCode(tok, ctx);
      if (tc) {
        taskCodes.add(tc);
        if (tc !== tok) repairs.push(`${fieldPath} "${tok}" → "${tc}"`);
      }
    }
  };

  if (typeof a.targetDraftKey === 'string') collectDraft(a.targetDraftKey);
  if (Array.isArray(a.targetDraftKeys)) {
    for (const k of a.targetDraftKeys) {
      const dk = normalizeDraftKey(k);
      if (dk) draftKeys.add(dk);
      else if (typeof k === 'string') {
        const tc = resolveTaskCode(k, ctx);
        if (tc) {
          taskCodes.add(tc);
          repairs.push(`targetDraftKeys "${k}" là task thật → targetTasks`);
        }
      }
    }
  }
  if (typeof a.targetTask === 'string') {
    collectTaskOrDraft(a.targetTask, 'targetTask');
  }
  if (Array.isArray(a.targetTasks)) {
    for (const k of a.targetTasks) collectTaskOrDraft(k, 'targetTasks');
  }

  delete a.targetDraftKey;
  if (draftKeys.size) a.targetDraftKeys = [...draftKeys];
  else delete a.targetDraftKeys;

  if (taskCodes.size === 1 && !a.targetTasks) {
    a.targetTask = [...taskCodes][0];
    delete a.targetTasks;
  } else if (taskCodes.size >= 1) {
    a.targetTasks = [...taskCodes];
    delete a.targetTask;
  } else {
    delete a.targetTask;
    delete a.targetTasks;
  }

  // Normalize `where`
  if (isObject(a.where)) {
    a.where = normalizeWhereFilter(a.where, 'where', repairs, ctx, unresolved);
  }

  // Normalize `swapAssignees`
  if (isObject(a.swapAssignees)) {
    const sw = { ...a.swapAssignees };
    for (const f of ['userA', 'userB'] as const) {
      if (typeof sw[f] === 'string') {
        const r = resolveMemberDetailed(sw[f], ctx);
        if (r.code) sw[f] = r.code;
        else if (r.ambiguous || r.unknown) {
          unresolved.push({ raw: sw[f], path: `swapAssignees.${f}`, candidates: r.candidates });
        }
      }
    }
    a.swapAssignees = sw;
  }

  // Normalize `updates[]` nếu có
  if (Array.isArray(a.updates)) {
    const cleanUpdates: Record<string, unknown>[] = [];
    a.updates.forEach((u, idx) => {
      if (!isObject(u)) return;
      const nu = normalizeUpdateOp(u, `updates[${idx}]`, repairs, ctx, unresolved);
      if (nu) cleanUpdates.push(nu);
    });
    if (cleanUpdates.length) a.updates = cleanUpdates;
    else delete a.updates;
  }

  // Fallback: phần sửa nằm trong mảng tasks/drafts (hình dạng của DECOMPOSE) thay vì `patch` / `updates`
  if (!isObject(a.patch) && !Array.isArray(a.updates)) {
    const rawItems = [a.tasks, a.drafts].find(
      (v) => Array.isArray(v) && v.length >= 1,
    ) as unknown[] | undefined;
    if (rawItems && rawItems.length === 1 && isObject(rawItems[0])) {
      const item = rawItems[0];
      const { draftKey, reason, ...rest } = item;
      const patch = extractPatchFields(rest);
      if (Object.keys(patch).length) {
        a.patch = patch;
        const dk = normalizeDraftKey(draftKey);
        if (!draftKeys.size && dk) a.targetDraftKeys = [dk];
        if (typeof reason === 'string' && !a.resolutionReason)
          a.resolutionReason = reason;
        repairs.push(
          `patch thiếu → dựng từ ${Array.isArray(a.tasks) ? 'tasks[0]' : 'drafts[0]'} (${Object.keys(patch).join(', ')})`,
        );
      }
    } else if (rawItems && rawItems.length >= 2) {
      // Sửa nhiều việc nhưng LLM nhét vào tasks[]/drafts[] → chuyển toàn bộ sang updates[]!
      const builtUpdates: Record<string, unknown>[] = [];
      rawItems.forEach((rawIt, idx) => {
        if (!isObject(rawIt)) return;
        const { draftKey, targetTask, task, reason, ...rest } = rawIt;
        const rawPatch = extractPatchFields(rest);
        if (!Object.keys(rawPatch).length) return;
        const normPatch = normalizePatchObject(rawPatch, `updates[${idx}].patch`, repairs, ctx, unresolved);
        const entry: Record<string, unknown> = { patch: normPatch };
        const dk = normalizeDraftKey(draftKey);
        const tc = typeof targetTask === 'string'
          ? resolveTaskCode(targetTask, ctx)
          : typeof task === 'string'
            ? resolveTaskCode(task, ctx)
            : null;
        if (dk) entry.targetDraftKeys = [dk];
        else if (tc) entry.targetTask = tc;
        if (typeof reason === 'string') entry.reason = reason;
        if (entry.targetDraftKeys || entry.targetTask) builtUpdates.push(entry);
      });
      if (builtUpdates.length) {
        a.updates = builtUpdates;
        repairs.push(`patch thiếu → dựng ${builtUpdates.length} mục updates[] từ mảng tasks/drafts`);
      }
    }
  }

  if (isObject(a.patch)) {
    a.patch = normalizePatchObject(a.patch, 'patch', repairs, ctx, unresolved);
    if (!Object.keys(a.patch as Record<string, unknown>).length) {
      delete a.patch;
    }
  }
  delete a.tasks;
  delete a.drafts;
}

function normalizeUpdateOp(
  u: Record<string, unknown>,
  path: string,
  repairs: string[],
  ctx: ParseContext | undefined,
  unresolved: UnresolvedMemberRef[],
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  const dks = new Set<string>();
  const tcs = new Set<string>();

  if (typeof u.draftKey === 'string') {
    const dk = normalizeDraftKey(u.draftKey);
    if (dk) out.draftKey = dk;
  }
  if (typeof u.targetDraftKey === 'string') {
    const dk = normalizeDraftKey(u.targetDraftKey);
    if (dk) dks.add(dk);
  }
  if (Array.isArray(u.targetDraftKeys)) {
    for (const k of u.targetDraftKeys) {
      const dk = normalizeDraftKey(k);
      if (dk) dks.add(dk);
      else if (typeof k === 'string') {
        const tc = resolveTaskCode(k, ctx);
        if (tc) tcs.add(tc);
      }
    }
  }
  if (typeof u.targetTask === 'string') {
    for (const tok of u.targetTask.split(/[,;\s]+/).filter(Boolean)) {
      const dk = normalizeDraftKey(tok);
      if (dk) dks.add(dk);
      else {
        const tc = resolveTaskCode(tok, ctx);
        if (tc) tcs.add(tc);
      }
    }
  }
  if (Array.isArray(u.targetTasks)) {
    for (const k of u.targetTasks) {
      if (typeof k !== 'string') continue;
      const dk = normalizeDraftKey(k);
      if (dk) dks.add(dk);
      else {
        const tc = resolveTaskCode(k, ctx);
        if (tc) tcs.add(tc);
      }
    }
  }
  if (dks.size) out.targetDraftKeys = [...dks];
  if (tcs.size === 1 && !u.targetTasks) out.targetTask = [...tcs][0];
  else if (tcs.size >= 1) out.targetTasks = [...tcs];

  if (isObject(u.where)) {
    out.where = normalizeWhereFilter(u.where, `${path}.where`, repairs, ctx, unresolved);
  }
  if (isObject(u.patch)) {
    out.patch = normalizePatchObject(u.patch, `${path}.patch`, repairs, ctx, unresolved);
  }
  if (typeof u.reason === 'string' && u.reason.trim()) out.reason = u.reason.trim();
  if (!isObject(out.patch) || !Object.keys(out.patch).length) return null;
  return out;
}

function normalizeBatchOperation(
  op: Record<string, unknown>,
  idx: number,
  repairs: string[],
  ctx: ParseContext | undefined,
  unresolved: UnresolvedMemberRef[],
): Record<string, unknown> {
  const path = `operations[${idx}]`;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(op)) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  if (typeof out.op === 'string') out.op = out.op.toUpperCase();

  if (Array.isArray(out.targetDraftKeys)) {
    out.targetDraftKeys = normalizeDraftKeyList(out.targetDraftKeys, repairs, `${path}.targetDraftKeys`);
    if (!(out.targetDraftKeys as string[]).length) delete out.targetDraftKeys;
  }
  if (Array.isArray(out.targetTasks)) {
    const tcs: string[] = [];
    for (const t of out.targetTasks) {
      if (typeof t !== 'string') continue;
      const tc = resolveTaskCode(t, ctx);
      if (tc) tcs.push(tc);
    }
    if (tcs.length) out.targetTasks = [...new Set(tcs)];
    else delete out.targetTasks;
  }
  if (typeof out.sourceDraftKey === 'string') {
    const dk = normalizeDraftKey(out.sourceDraftKey);
    if (dk) out.sourceDraftKey = dk;
    else delete out.sourceDraftKey;
  }
  if (Array.isArray(out.sourceDraftKeys)) {
    out.sourceDraftKeys = normalizeDraftKeyList(out.sourceDraftKeys, repairs, `${path}.sourceDraftKeys`);
  }
  if (isObject(out.where)) {
    out.where = normalizeWhereFilter(out.where, `${path}.where`, repairs, ctx, unresolved);
  }
  if (isObject(out.patch)) {
    out.patch = normalizePatchObject(out.patch, `${path}.patch`, repairs, ctx, unresolved);
  }
  if (Array.isArray(out.drafts)) {
    out.drafts = out.drafts.map((item, j) =>
      normalizeTaskDraftItem(item, 'assignee', `${path}.drafts[${j}]`, j, repairs, ctx, unresolved),
    );
  }
  for (const field of ['overloadedUser', 'userA', 'userB'] as const) {
    if (typeof out[field] === 'string') {
      const r = resolveMemberDetailed(out[field], ctx);
      if (r.code) out[field] = r.code;
      else if (r.ambiguous || r.unknown) {
        unresolved.push({ raw: out[field], path: `${path}.${field}`, candidates: r.candidates });
      }
    }
  }
  return out;
}

function normalizeWhereFilter(
  raw: Record<string, unknown>,
  path: string,
  repairs: string[],
  ctx: ParseContext | undefined,
  unresolved: UnresolvedMemberRef[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === '') continue;
    if (k === 'assignee') {
      if (v === null) {
        out.assignee = null;
      } else if (typeof v === 'string') {
        const r = resolveMemberDetailed(v, ctx);
        if (r.code) {
          if (r.code !== v) repairs.push(`${path}.assignee ("${v}") → "${r.code}"`);
          out.assignee = r.code;
        } else if (r.ambiguous || r.unknown) {
          unresolved.push({ raw: v, path: `${path}.assignee`, candidates: r.candidates });
        }
      }
      continue;
    }
    if (v !== null) out[k] = v;
  }
  return out;
}

function normalizePatchObject(
  raw: Record<string, unknown>,
  path: string,
  repairs: string[],
  ctx: ParseContext | undefined,
  unresolved: UnresolvedMemberRef[],
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    // Giữ null chỉ cho các trường nullable trong draftPatchSchema
    if (v === null && !NULLABLE_PATCH_FIELDS.has(k)) continue;
    cleaned[k] = v;
  }
  const withAssignee = normalizeTaskAssignee(
    cleaned,
    'suggestedAssignee',
    path,
    repairs,
    ctx,
    true,
    unresolved,
  ) as Record<string, unknown>;
  if (Array.isArray(withAssignee.dependsOn)) {
    withAssignee.dependsOn = normalizeDraftKeyList(withAssignee.dependsOn, repairs, `${path}.dependsOn`);
  }
  return withAssignee;
}

function normalizeTaskDraftItem(
  item: unknown,
  targetField: 'suggestedAssignee' | 'assignee',
  path: string,
  idx: number,
  repairs: string[],
  ctx: ParseContext | undefined,
  unresolved: UnresolvedMemberRef[],
): unknown {
  if (!isObject(item)) return item;
  const out = normalizeTaskAssignee(item, targetField, path, repairs, ctx, false, unresolved) as Record<string, unknown>;
  // Bảo đảm draftKey hợp lệ dạng dN (tránh d1a hay thiếu draftKey làm fail Zod)
  const dk = normalizeDraftKey(out.draftKey);
  if (dk) {
    out.draftKey = dk;
  } else {
    out.draftKey = `d${idx + 1}`;
    repairs.push(`${path}.draftKey → "d${idx + 1}"`);
  }
  if (Array.isArray(out.dependsOn)) {
    out.dependsOn = normalizeDraftKeyList(out.dependsOn, repairs, `${path}.dependsOn`);
  }
  for (const [k, v] of Object.entries(out)) {
    if (v === null) delete out[k];
  }
  return out;
}

function extractPatchFields(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (PATCH_FIELDS.has(k) || ASSIGNEE_ALIAS_SET.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

const ASSIGNEE_ALIASES = [
  'suggestedAssignee',
  'assignee',
  'assigneeId',
  'assignee_id',
  'assigneeName',
  'assignee_name',
  'assignedTo',
  'assigned_to',
  'member',
] as const;
const ASSIGNEE_ALIAS_SET = new Set<string>(ASSIGNEE_ALIASES);

function normalizeTaskAssignee(
  item: unknown,
  targetField: 'suggestedAssignee' | 'assignee',
  path: string,
  repairs: string[],
  ctx?: ParseContext,
  preserveNull = false,
  unresolved: UnresolvedMemberRef[] = [],
): unknown {
  if (!isObject(item)) return item;
  const out = { ...item };

  // Tìm giá trị assignee từ các alias phổ biến mà LLM (DeepSeek/OpenAI/Gemini) có thể sinh ra
  let rawVal: unknown = out[targetField];
  let sourceKey: string = targetField;
  if (rawVal === undefined || rawVal === '') {
    for (const alias of ASSIGNEE_ALIASES) {
      const v = out[alias];
      if (v !== undefined && v !== '' && (v !== null || preserveNull)) {
        rawVal = v;
        sourceKey = alias;
        break;
      }
    }
  }

  // Nếu là mảng 1 phần tử (VD: assigneeIds: ["u2"])
  if (rawVal === undefined && Array.isArray(out.assigneeIds) && out.assigneeIds.length) {
    rawVal = out.assigneeIds[0];
    sourceKey = 'assigneeIds[0]';
  }

  // Nếu là object { id / code / name }
  if (isObject(rawVal)) {
    rawVal = rawVal.code ?? rawVal.id ?? rawVal.name ?? rawVal.fullName;
  }

  if (rawVal === null && preserveNull) {
    out[targetField] = null;
    for (const alias of ASSIGNEE_ALIASES) {
      if (alias !== targetField) delete out[alias];
    }
    delete out.assigneeIds;
    return out;
  }

  if (typeof rawVal === 'string' && rawVal.trim()) {
    const detailed = resolveMemberDetailed(rawVal.trim(), ctx);
    if (detailed.code) {
      if (sourceKey !== targetField || detailed.code !== rawVal.trim()) {
        repairs.push(`${path}.${sourceKey} ("${rawVal}") → ${targetField}="${detailed.code}"`);
      }
      out[targetField] = detailed.code;
      if (targetField === 'assignee') {
        out.suggestedAssignee = detailed.code;
      }
    } else if (detailed.ambiguous || detailed.unknown) {
      unresolved.push({
        raw: rawVal.trim(),
        path: `${path}.${sourceKey}`,
        candidates: detailed.candidates,
      });
      delete out[targetField];
    } else if (sourceKey !== targetField) {
      // Không có ctx.members → giữ nguyên rawVal để validator xử lý tiếp
      out[targetField] = rawVal.trim();
      repairs.push(`${path}.${sourceKey} → ${targetField}`);
    }
  }

  // Xoá các key thừa không thuộc schema đích
  for (const alias of ASSIGNEE_ALIASES) {
    if (alias !== targetField && !(targetField === 'assignee' && alias === 'suggestedAssignee')) {
      delete out[alias];
    }
  }
  delete out.assigneeIds;
  return out;
}

function resolveMemberDetailed(
  raw: string,
  ctx?: ParseContext,
): {
  code: string | null;
  ambiguous: boolean;
  unknown: boolean;
  candidates: ParseMemberInfo[];
} {
  const s = raw.trim();
  if (!s) return { code: null, ambiguous: false, unknown: false, candidates: [] };

  // Đã là mã ngắn uN
  if (/^u\d{1,4}$/.test(s)) {
    return { code: s, ambiguous: false, unknown: false, candidates: [] };
  }
  // Dạng "u3 (Minh)" hoặc "u3 - Minh"
  const prefixCode = s.match(/^(u\d{1,4})\b/i);
  if (prefixCode) {
    return {
      code: prefixCode[1].toLowerCase(),
      ambiguous: false,
      unknown: false,
      candidates: [],
    };
  }
  // Tra UUID trong CodeBook
  const byId = ctx?.codes?.codeOf('u', s);
  if (byId) return { code: byId, ambiguous: false, unknown: false, candidates: [] };

  const members = ctx?.members;
  if (!members?.length) {
    return { code: null, ambiguous: false, unknown: false, candidates: [] };
  }

  const direct = members.find((m) => m.id === s);
  if (direct) return { code: direct.code, ambiguous: false, unknown: false, candidates: [direct] };

  const norm = boDau(s);
  if (!norm) return { code: null, ambiguous: false, unknown: true, candidates: [] };

  const exactMatches = members.filter((m) => {
    const names = [m.fullName, m.shortName ?? '', ...(m.aliases ?? [])]
      .filter(Boolean)
      .map((n) => boDau(n));
    return names.includes(norm);
  });
  if (exactMatches.length === 1) {
    return { code: exactMatches[0].code, ambiguous: false, unknown: false, candidates: exactMatches };
  }
  if (exactMatches.length > 1) {
    return { code: null, ambiguous: true, unknown: false, candidates: exactMatches };
  }

  const tokenMatches = members.filter((m) => {
    const words = boDau(m.fullName).split(' ').filter(Boolean);
    const lastWord = words[words.length - 1];
    return (
      lastWord === norm ||
      (m.shortName && boDau(m.shortName) === norm) ||
      boDau(m.fullName).includes(norm)
    );
  });
  if (tokenMatches.length === 1) {
    return { code: tokenMatches[0].code, ambiguous: false, unknown: false, candidates: tokenMatches };
  }
  if (tokenMatches.length > 1) {
    return { code: null, ambiguous: true, unknown: false, candidates: tokenMatches };
  }

  return { code: null, ambiguous: false, unknown: true, candidates: [] };
}

/** Chuyển "u3", "u3 (Minh)", UUID hoặc tên thành viên ("Minh", "Trần Bình Minh") về mã ngắn `uN`. */
export function resolveMemberCode(
  raw: string,
  ctx?: ParseContext,
): string | null {
  return resolveMemberDetailed(raw, ctx).code;
}

/** Chuyển "t7", "T7", "ST-12" hoặc UUID task về mã ngắn `tN`. */
export function resolveTaskCode(
  raw: string,
  ctx?: ParseContext,
): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^t\d{1,4}$/i.test(s)) return s.toLowerCase();
  const prefix = s.match(/^(t\d{1,4})\b/i);
  if (prefix) return prefix[1].toLowerCase();
  const byId = ctx?.codes?.codeOf('t', s);
  if (byId) return byId;
  const tasks = ctx?.tasks;
  if (!tasks?.length) return null;
  const upper = s.toUpperCase();
  const byKey = tasks.find((t) => t.key.toUpperCase() === upper || t.id === s);
  if (byKey) return byKey.code;
  return null;
}

function normalizeDraftKey(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const m = /^d0*(\d{1,3})$/i.exec(s);
  if (m) return `d${Number(m[1])}`;
  return null;
}

function normalizeDraftKeyList(
  arr: unknown[],
  repairs: string[],
  path: string,
): string[] {
  const out = new Set<string>();
  for (const item of arr) {
    const dk = normalizeDraftKey(item);
    if (dk) {
      if (item !== dk) repairs.push(`${path}: "${String(item)}" → "${dk}"`);
      out.add(dk);
    }
  }
  return [...out];
}

function isOptionalEmptyRootArray(type: unknown, key: string): boolean {
  if (type === 'DECOMPOSE_PROPOSAL' && key === 'tasks') return false;
  if (type === 'CREATE_TASK_DRAFT' && key === 'drafts') return false;
  if (type === 'BATCH_ACTIONS' && key === 'operations') return false;
  if (type === 'ASSIGN_PROPOSAL' && key === 'assignments') return false;
  if (type === 'REBALANCE_PROPOSAL' && key === 'moves') return false;
  return OPTIONAL_ROOT_ARRAYS.has(key);
}

/** Mã ngắn/ngày rỗng ("") = "không dùng trường này" chứ không phải giá trị — bỏ hẳn trước khi kiểm. */
function dropEmptyCodes(
  node: Record<string, unknown>,
  repairs: string[],
  path: string,
): void {
  for (const [k, v] of Object.entries(node)) {
    const at = path ? `${path}.${k}` : k;
    if (v === '' && CODE_FIELDS.has(k)) {
      delete node[k];
      repairs.push(`${at} rỗng → bỏ`);
      continue;
    }
    if (Array.isArray(v)) {
      const cleaned = v.filter((x) => !(x === '' && CODE_FIELDS.has(k)));
      if (cleaned.length !== v.length) {
        node[k] = cleaned;
        repairs.push(`${at} có phần tử rỗng → bỏ`);
      }
      for (const item of cleaned)
        if (isObject(item)) dropEmptyCodes(item, repairs, at);
      continue;
    }
    if (isObject(v)) dropEmptyCodes(v, repairs, at);
  }
}

const OPTIONAL_ROOT_ARRAYS = new Set([
  'targetDraftKeys',
  'targetTasks',
  'updates',
  'operations',
  'tasks',
  'drafts',
  'assignments',
  'moves',
  'assumptions',
  'options',
  'causes',
  'recommendations',
  'warnings',
  'unassigned',
]);

/** Các trường trong draftPatchSchema được phép mang giá trị null (nghĩa là xoá giá trị). */
const NULLABLE_PATCH_FIELDS = new Set([
  'description',
  'estimateHours',
  'suggestedAssignee',
  'assignee',
  'start',
  'due',
  'sprint',
]);

/** Trường chỉ nhận mã ngắn hoặc ngày — không bao giờ có nghĩa khi là chuỗi rỗng. */
const CODE_FIELDS = new Set([
  'targetTask',
  'targetTasks',
  'targetDraftKey',
  'targetDraftKeys',
  'sourceDraftKey',
  'sourceDraftKeys',
  'overloadedUser',
  'userA',
  'userB',
  'sprint',
  'suggestedAssignee',
  'assignee',
  'skill',
  'user',
  'task',
  'draft',
  'from',
  'to',
  'start',
  'due',
  'status',
  'dataRef',
  'preset',
]);

/** Trường được phép chuyển từ item sang `patch` (khớp draftPatchSchema). */
const PATCH_FIELDS = new Set([
  'title',
  'description',
  'estimateHours',
  'taskType',
  'priority',
  'difficulty',
  'requiredSkills',
  'subtasks',
  'subtasksMode',
  'dependsOn',
  'suggestedAssignee',
  'start',
  'due',
  'sprint',
  'status',
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function failed(
  text: string,
  issues: string[],
  repairs: string[] = [],
): ParseResult {
  const action: ChatResponse = {
    type: 'CHAT_RESPONSE',
    schemaVersion: 1,
    reply: text.slice(0, 600),
    parseFailed: true,
  };
  return {
    action,
    parseFailed: true,
    issues,
    ...(repairs.length ? { repairs } : {}),
  };
}

/** Bỏ ```json … ``` và văn bản lạc quanh object đầu tiên. */
export function stripFences(raw: string): string {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first > 0 || (last >= 0 && last < s.length - 1))
    if (first >= 0 && last > first) s = s.slice(first, last + 1);
  return s;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
