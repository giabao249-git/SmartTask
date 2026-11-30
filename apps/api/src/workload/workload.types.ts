import type { WorkloadLevel } from '@prisma/client';

export interface TaskContribution {
  taskId: string;
  key: string;
  title: string;
  projectId: string;
  remainingHours: number;
  share: number;
  hoursInWeek: number;
  hoursEff: number;
  factors: { ear: number; difficulty: number; skillGap: number };
  overdue: boolean;
  dueDate: string | null;
}

export interface WeekLoad {
  weekStart: string;
  loadHours: number;
  effLoadHours: number;
  capacityHours: number;
  effCapacityHours: number;
  meetingHours: number;
  timeOffHours: number;
  utilization: number;
  level: WorkloadLevel;
  riskScore: number;
  riskLabel: 'NORMAL' | 'WATCH' | 'BURNOUT_RISK';
  riskBreakdown: Record<string, number>;
  switchPenalty: number;
  projectsOpen: number;
  tasks: TaskContribution[];
}

export interface UserWorkload {
  userId: string;
  fullName: string;
  shortName: string | null;
  avatarUrl: string | null;
  mape: number | null;
  mapeSampleSize: number;
  weeks: WeekLoad[];
}

export interface DayFree {
  date: string;
  freeHours: number;
  busyHours: number;
  plannedHours: number;
  focusBlocks: number;
  isWorkday: boolean;
}

export interface AssignmentTargetImpact {
  userId: string;
  fullName: string;
  shortName: string | null;
  avatarUrl: string | null;
  utilizationBefore: number;
  utilizationAfter: number;
  levelBefore: WorkloadLevel;
  levelAfter: WorkloadLevel;
  burnoutScoreBefore: number;
  burnoutScoreAfter: number;
  burnoutLabelBefore: 'NORMAL' | 'WATCH' | 'BURNOUT_RISK';
  burnoutLabelAfter: 'NORMAL' | 'WATCH' | 'BURNOUT_RISK';
  effLoadBefore: number;
  effLoadAfter: number;
  effCapacityHours: number;
  addedHoursEff: number;
  isWarning: boolean;
  isBurnout: boolean;
  reason: string;
}

export interface ReallocationCandidate {
  userId: string;
  fullName: string;
  shortName: string | null;
  avatarUrl: string | null;
  utilizationBefore: number;
  utilizationAfter: number;
  levelAfter: WorkloadLevel;
  burnoutScoreAfter: number;
  skillMatchPct: number;
  matchedSkills: string[];
  reason: string;
}

export interface AssignmentImpactResult {
  hasWarning: boolean;
  hasBurnoutRisk: boolean;
  thresholds: { high: number; full: number; overload: number };
  targets: AssignmentTargetImpact[];
  suggestions: ReallocationCandidate[];
}
