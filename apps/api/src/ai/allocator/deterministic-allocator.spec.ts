import { calculateMape } from '../../metrics/metrics.service';
import {
  allocateTasksDeterministically,
  type AllocatorCandidate,
  type AllocationTaskInput,
} from './deterministic-allocator.service';

const THRESHOLDS = { high: 0.7, full: 1.0, overload: 1.1 };

const makeCandidate = (
  over: Partial<AllocatorCandidate> & { code: string; fullName: string },
): AllocatorCandidate => ({
  userId: `id-${over.code}`,
  shortName: over.fullName.split(' ').pop() ?? over.fullName,
  skills: new Map(),
  weekEffLoad: 0,
  weekEffCap: 36,
  windowFreeHours: 36,
  onFullLeave: false,
  ...over,
});

describe('DeterministicAllocator — Lỗi A & Lỗi B', () => {
  it('Lỗi A: tự động điền suggestedAssignee theo Skill Matrix khi LLM bỏ trống', () => {
    const candidates: AllocatorCandidate[] = [
      makeCandidate({
        code: 'u1',
        fullName: 'Trần Bình Minh',
        skills: new Map([['k-be', 4]]),
        weekEffLoad: 12,
        weekEffCap: 36,
        windowFreeHours: 24,
      }),
      makeCandidate({
        code: 'u2',
        fullName: 'Lê Quốc Huy',
        skills: new Map([['k-fe', 4]]),
        weekEffLoad: 10,
        weekEffCap: 36,
        windowFreeHours: 26,
      }),
    ];
    const tasks: AllocationTaskInput[] = [
      {
        draftKey: 'd1',
        title: 'API xác thực',
        estimateHours: 6,
        difficulty: 3,
        requiredSkills: [{ skillId: 'k-be', minLevel: 3 }],
      },
      {
        draftKey: 'd2',
        title: 'Màn hình đăng nhập',
        estimateHours: 6,
        difficulty: 3,
        requiredSkills: [{ skillId: 'k-fe', minLevel: 3 }],
      },
    ];

    const out = allocateTasksDeterministically(tasks, candidates, THRESHOLDS);
    expect(out.filledCount).toBe(2);
    expect(out.decisions.d1.assigneeCode).toBe('u1');
    expect(out.decisions.d2.assigneeCode).toBe('u2');
    expect(out.allOverloadedKeys).toEqual([]);
  });

  it('Lỗi B: không giao cho nhân sự đã quá tải (135%) khi còn nhân sự khả dụng', () => {
    const candidates: AllocatorCandidate[] = [
      makeCandidate({
        code: 'u1',
        fullName: 'Trần Bình Minh',
        skills: new Map([['k-be', 5]]),
        weekEffLoad: 48.6, // 135% tải
        weekEffCap: 36,
        windowFreeHours: 0,
      }),
      makeCandidate({
        code: 'u2',
        fullName: 'Nguyễn Quang',
        skills: new Map([['k-be', 3]]),
        weekEffLoad: 10,
        weekEffCap: 36,
        windowFreeHours: 26,
      }),
    ];
    const tasks: AllocationTaskInput[] = [
      {
        draftKey: 'd1',
        title: 'Viết API báo cáo',
        estimateHours: 8,
        difficulty: 3,
        requiredSkills: [{ skillId: 'k-be', minLevel: 3 }],
        llmAssigneeCode: 'u1', // LLM cố tình gán cho người quá tải
      },
    ];

    const out = allocateTasksDeterministically(tasks, candidates, THRESHOLDS);
    expect(out.reassignedCount).toBe(1);
    expect(out.decisions.d1.assigneeCode).toBe('u2');
    expect(out.decisions.d1.overloadWarning).toBe(false);
    expect(out.decisions.d1.utilizationAfter).toBeLessThanOrEqual(1.1);
  });

  it('Lỗi B (cumulative workload): phân bổ 5 task không dồn quá ngưỡng vào 1 người rảnh ban đầu', () => {
    const candidates: AllocatorCandidate[] = [
      makeCandidate({
        code: 'u1',
        fullName: 'Nguyễn An',
        skills: new Map([['k-fe', 4]]),
        weekEffLoad: 10,
        weekEffCap: 36,
        windowFreeHours: 36,
      }),
      makeCandidate({
        code: 'u2',
        fullName: 'Lê Bình',
        skills: new Map([['k-fe', 4]]),
        weekEffLoad: 10,
        weekEffCap: 36,
        windowFreeHours: 36,
      }),
    ];
    // 5 task × 8h = 40h; mỗi người chỉ còn ~29.6h trước ngưỡng 110% (39.6h)
    const tasks: AllocationTaskInput[] = Array.from({ length: 5 }, (_, i) => ({
      draftKey: `d${i + 1}`,
      title: `Task FE ${i + 1}`,
      estimateHours: 8,
      difficulty: 3,
      requiredSkills: [{ skillId: 'k-fe', minLevel: 3 }],
    }));

    const out = allocateTasksDeterministically(tasks, candidates, THRESHOLDS);
    const assigned = Object.values(out.decisions).map((d) => d.assigneeCode);
    const countU1 = assigned.filter((c) => c === 'u1').length;
    const countU2 = assigned.filter((c) => c === 'u2').length;

    // Phải chia đều (3-2 hoặc 2-3), không ai vượt ngưỡng quá tải
    expect(Math.abs(countU1 - countU2)).toBeLessThanOrEqual(1);
    expect(out.allOverloadedKeys).toEqual([]);
    for (const d of Object.values(out.decisions)) {
      expect(d.utilizationAfter).toBeLessThanOrEqual(1.1);
    }
  });

  it('gắn cờ cảnh báo khi toàn bộ nhóm đều đã đầy/quá tải và bỏ qua người đang nghỉ trọn kỳ', () => {
    const candidates: AllocatorCandidate[] = [
      makeCandidate({
        code: 'u1',
        fullName: 'Người nghỉ phép',
        weekEffLoad: 0,
        weekEffCap: 36,
        windowFreeHours: 36,
        onFullLeave: true,
      }),
      makeCandidate({
        code: 'u2',
        fullName: 'Minh',
        weekEffLoad: 44,
        weekEffCap: 36,
        windowFreeHours: 0,
      }),
      makeCandidate({
        code: 'u3',
        fullName: 'Huy',
        weekEffLoad: 38,
        weekEffCap: 36,
        windowFreeHours: 0,
      }),
    ];
    const tasks: AllocationTaskInput[] = [
      {
        draftKey: 'd1',
        title: 'Task gấp',
        estimateHours: 6,
        difficulty: 3,
        requiredSkills: [],
      },
    ];

    const out = allocateTasksDeterministically(tasks, candidates, THRESHOLDS);
    expect(out.decisions.d1.assigneeCode).toBe('u3'); // ít quá tải hơn u2, không chọn u1 đang nghỉ
    expect(out.decisions.d1.overloadWarning).toBe(true);
    expect(out.allOverloadedKeys).toEqual(['d1']);
  });
});

describe('calculateMape — Lỗi C (chỉ số lệch giờ MAPE)', () => {
  it('tính đúng (1/n) * sum(|Actual - Estimated| / Actual) * 100%', () => {
    // Task 1: |10 - 8| / 10 = 20%; Task 2: |5 - 6| / 5 = 20% → MAPE = 20.0%
    const res = calculateMape([
      { estimated: 8, actual: 10 },
      { estimated: 6, actual: 5 },
    ]);
    expect(res).toEqual({ mape: 20, sampleSize: 2 });
  });

  it('xử lý an toàn edge case actual = 0, null, hoặc chưa có task hoàn thành', () => {
    expect(calculateMape([])).toEqual({ mape: null, sampleSize: 0 });
    expect(
      calculateMape([
        { estimated: 8, actual: 0 },
        { estimated: 5, actual: null },
        { estimated: null, actual: 4 },
      ]),
    ).toEqual({ mape: null, sampleSize: 0 });
    // Chỉ tính mẫu hợp lệ (|10 - 8| / 10 = 20%)
    expect(
      calculateMape([
        { estimated: 8, actual: 0 },
        { estimated: 8, actual: 10 },
      ]),
    ).toEqual({ mape: 20, sampleSize: 1 });
  });
});
