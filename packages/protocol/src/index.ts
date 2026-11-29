import { z } from "zod";

export const DateStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD");

export const ThreadKindSchema = z.enum(["daily", "weekly", "decision", "experiment", "chat"]);
export type ThreadKind = z.infer<typeof ThreadKindSchema>;

export const ThreadSchema = z.object({
  id: z.string(),
  kind: ThreadKindSchema,
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Thread = z.infer<typeof ThreadSchema>;

export const RatingSchema = z.enum(["A", "B", "C"]);
export type Rating = z.infer<typeof RatingSchema>;

export const CheckinStateSchema = z.object({
  day: DateStringSchema,
  mainOutputDone: z.boolean(),
  mainOutputNote: z.string(),
  englishDone: z.boolean(),
  englishMode: z.string(),
  rating: z.union([RatingSchema, z.literal("")]),
  hasSection: z.boolean(),
});
export type CheckinState = z.infer<typeof CheckinStateSchema>;

export const CheckinActionSchema = z.enum([
  "toggle_main",
  "main_done",
  "english_std",
  "english_mvh",
  "english_skip",
  "rate_A",
  "rate_B",
  "rate_C",
]);
export type CheckinAction = z.infer<typeof CheckinActionSchema>;

export const CheckinRequestSchema = z.object({
  day: DateStringSchema.optional(),
  action: CheckinActionSchema.optional(),
  text: z.string().max(4000).optional(),
  clientRequestId: z.string().max(128).optional(),
});
export type CheckinRequest = z.infer<typeof CheckinRequestSchema>;

export const DecisionStatusSchema = z.enum(["open", "reviewed"]);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const DecisionSchema = z.object({
  id: z.string(),
  path: z.string(),
  createdAt: DateStringSchema,
  reviewAt: DateStringSchema,
  title: z.string(),
  thesis: z.string(),
  expectedOutcome: z.string(),
  keyRisk: z.string(),
  status: DecisionStatusSchema,
  outcome: z.string().optional(),
  lesson: z.string().optional(),
  isDue: z.boolean().default(false),
});
export type Decision = z.infer<typeof DecisionSchema>;

export const CreateDecisionRequestSchema = z.object({
  title: z.string().min(2).max(200),
  thesis: z.string().min(2).max(2000),
  expectedOutcome: z.string().min(2).max(2000),
  keyRisk: z.string().min(2).max(2000),
  reviewInDays: z.number().int().min(1).max(365).default(30),
  challengeWithCoach: z.boolean().default(false),
  clientRequestId: z.string().max(128).optional(),
});
export type CreateDecisionRequest = z.infer<typeof CreateDecisionRequestSchema>;

export const ReviewDecisionRequestSchema = z.object({
  outcome: z.string().min(2).max(2000),
  lesson: z.string().min(2).max(2000),
  proposePrincipleUpgrade: z.boolean().default(false),
});
export type ReviewDecisionRequest = z.infer<typeof ReviewDecisionRequestSchema>;

export const ExperimentStatusSchema = z.enum(["active", "kept", "killed", "mutated"]);
export type ExperimentStatus = z.infer<typeof ExperimentStatusSchema>;

export const ExperimentSchema = z.object({
  id: z.string(),
  path: z.string(),
  title: z.string(),
  hypothesis: z.string(),
  metric: z.string(),
  startDate: DateStringSchema,
  endDate: DateStringSchema,
  status: ExperimentStatusSchema,
  evidenceCount: z.number().int().nonnegative(),
});
export type Experiment = z.infer<typeof ExperimentSchema>;

export const CreateExperimentRequestSchema = z.object({
  title: z.string().min(2).max(200),
  hypothesis: z.string().min(2).max(2000),
  metric: z.string().min(2).max(500),
  durationDays: z.number().int().min(3).max(90).default(14),
});
export type CreateExperimentRequest = z.infer<typeof CreateExperimentRequestSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const DiffApprovalSchema = z.object({
  id: z.string(),
  threadId: z.string().nullable(),
  path: z.string(),
  reason: z.string(),
  diff: z.string(),
  proposedContent: z.string(),
  status: ApprovalStatusSchema,
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  commitSha: z.string().nullable(),
});
export type DiffApproval = z.infer<typeof DiffApprovalSchema>;

export const CreateApprovalRequestSchema = z.object({
  threadId: z.string().optional(),
  path: z.string().min(1),
  reason: z.string().min(2).max(1000),
  proposedContent: z.string().min(1),
});
export type CreateApprovalRequest = z.infer<typeof CreateApprovalRequestSchema>;

export const ResolveApprovalRequestSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  commitMessage: z.string().max(300).optional(),
});
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequestSchema>;

export const EvidenceCitationSchema = z.object({
  source: z.string(),
  path: z.string(),
  line: z.number().int().positive(),
  snippet: z.string(),
});
export type EvidenceCitation = z.infer<typeof EvidenceCitationSchema>;

export const TurnItemSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string(),
    seq: z.number().int().nonnegative(),
    threadId: z.string(),
    type: z.literal("message"),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    createdAt: z.string(),
  }),
  z.object({
    id: z.string(),
    seq: z.number().int().nonnegative(),
    threadId: z.string(),
    type: z.literal("tool_event"),
    tool: z.string(),
    summary: z.string(),
    citations: z.array(EvidenceCitationSchema),
    createdAt: z.string(),
  }),
  z.object({
    id: z.string(),
    seq: z.number().int().nonnegative(),
    threadId: z.string(),
    type: z.literal("widget"),
    widget: z.enum(["morning_card", "checkin_card", "weekly_stats", "decision_card", "command_approval", "checkpoint"]),
    payload: z.record(z.unknown()),
    createdAt: z.string(),
  }),
  z.object({
    id: z.string(),
    seq: z.number().int().nonnegative(),
    threadId: z.string(),
    type: z.literal("approval"),
    approvalId: z.string(),
    path: z.string(),
    reason: z.string(),
    diff: z.string(),
    status: ApprovalStatusSchema,
    commitSha: z.string().nullable(),
    createdAt: z.string(),
  }),
]);
export type TurnItem = z.infer<typeof TurnItemSchema>;

export const SendMessageRequestSchema = z.object({
  text: z.string().min(1).max(16000),
  speed: z.enum(["fast", "deep"]).default("fast"),
  clientRequestId: z.string().max(128).optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const AnomalySchema = z.object({
  kind: z.enum(["streak_break", "okr_stall", "open_commitment", "decision_due", "alignment_drift"]),
  severity: z.enum(["high", "medium"]),
  message: z.string(),
});
export type Anomaly = z.infer<typeof AnomalySchema>;

export const OkrObjectiveSchema = z.object({
  code: z.string(),
  title: z.string(),
  progressValues: z.array(z.number()),
  stalledTwoWeeks: z.boolean(),
});
export type OkrObjective = z.infer<typeof OkrObjectiveSchema>;

export const IdentityCommitSchema = z.object({
  sha: z.string(),
  date: z.string(),
  subject: z.string(),
  files: z.array(z.string()),
});
export type IdentityCommit = z.infer<typeof IdentityCommitSchema>;

export const SensorSnapshotSchema = z.object({
  capturedAt: z.string(),
  calendarEvents: z.array(
    z.object({
      calendar: z.string(),
      title: z.string(),
      start: z.string(),
      end: z.string(),
    }),
  ),
  gitActivity7d: z.array(
    z.object({
      repo: z.string(),
      commits: z.number().int().nonnegative(),
      lastCommitAt: z.string(),
    }),
  ),
  aiUsage: z.object({
    codexThreadsToday: z.number().int().nonnegative(),
    codexTokensToday: z.number().int().nonnegative(),
    codexThreads7d: z.number().int().nonnegative(),
  }),
  mobileEnergy: z
    .object({
      date: DateStringSchema,
      sleepHours: z.number().optional(),
      activeMinutes: z.number().optional(),
      energyScore: z.number().min(1).max(10).optional(),
    })
    .nullable(),
});
export type SensorSnapshot = z.infer<typeof SensorSnapshotSchema>;

export const MobileSensorIngestSchema = z.object({
  date: DateStringSchema,
  sleepHours: z.number().min(0).max(24).optional(),
  activeMinutes: z.number().min(0).max(1440).optional(),
  energyScore: z.number().min(1).max(10).optional(),
});
export type MobileSensorIngest = z.infer<typeof MobileSensorIngestSchema>;

export const HabitDayPointSchema = z.object({
  day: DateStringSchema,
  mainOutputDone: z.boolean(),
  englishDone: z.boolean(),
  rating: z.union([RatingSchema, z.literal("")]),
});
export type HabitDayPoint = z.infer<typeof HabitDayPointSchema>;

export const MirrorDashboardSchema = z.object({
  date: DateStringSchema,
  weekday: z.string(),
  vaultPath: z.string(),
  habits: z.object({
    windowDays: z.number().int(),
    mainOutputDoneDays: z.number().int(),
    mainOutputStreak: z.number().int(),
    englishDoneDays: z.number().int(),
    englishStreak: z.number().int(),
    ratings: z.object({ A: z.number().int(), B: z.number().int(), C: z.number().int() }),
    today: CheckinStateSchema,
    history30d: z.array(HabitDayPointSchema),
  }),
  okrs: z.array(OkrObjectiveSchema),
  dueDecisions: z.array(DecisionSchema),
  activeExperiments: z.array(ExperimentSchema),
  pendingApprovalsCount: z.number().int().nonnegative(),
  anomalies: z.array(AnomalySchema),
  identityTimeline: z.array(IdentityCommitSchema),
  sensors: SensorSnapshotSchema,
});
export type MirrorDashboard = z.infer<typeof MirrorDashboardSchema>;

export const ServerEventSchema = z.discriminatedUnion("event", [
  z.object({
    seq: z.number().int().nonnegative(),
    event: z.literal("run.delta"),
    threadId: z.string(),
    runId: z.string(),
    delta: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    event: z.literal("item.created"),
    item: TurnItemSchema,
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    event: z.literal("item.updated"),
    item: TurnItemSchema,
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    event: z.literal("approval.resolved"),
    approval: DiffApprovalSchema,
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    event: z.literal("checkin.updated"),
    checkin: CheckinStateSchema,
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    event: z.literal("vault.synced"),
    path: z.string(),
  }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;
