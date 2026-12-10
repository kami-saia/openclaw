import { Type } from "typebox";
import {
  bindCreatedGoalContinuation,
  bindResumedGoalContinuation,
  releaseCompletedGoalContinuation,
} from "../../auto-reply/reply/goal-continuation-return.js";
import { SessionGoalTransitionError } from "../../config/sessions/goals-transitions.js";
import {
  createSessionGoal,
  getSessionGoal,
  MODEL_UPDATABLE_SESSION_GOAL_STATUSES,
  resumeSessionGoalByAgent,
  SessionGoalAgentResumeError,
  updateSessionGoalStatus,
} from "../../config/sessions/goals.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { stringEnum } from "../schema/typebox.js";
import {
  type AnyAgentTool,
  ToolInputError,
  jsonResult,
  readPositiveIntegerParam,
  readToolStringParam,
} from "./common.js";

type GoalToolOptions = {
  runId?: string;
  agentSessionKey?: string;
  runSessionKey?: string;
  sessionAgentId?: string;
  config?: OpenClawConfig;
};

const GetGoalToolSchema = Type.Object({});

const CreateGoalToolSchema = Type.Object({
  objective: Type.String({
    description: "Concrete objective; explicit request only.",
  }),
  token_budget: Type.Optional(
    Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
      description: "Positive token budget. Omit or pass null unless explicitly requested.",
    }),
  ),
});

const UpdateGoalToolSchema = Type.Object({
  // FORK: "active" resumes this session's own paused/blocked goal.
  status: stringEnum([...MODEL_UPDATABLE_SESSION_GOAL_STATUSES, "active"] as const, {
    description: "complete | blocked | active (resume own paused/blocked goal).",
  }),
  note: Type.Optional(Type.String({ description: "Short status note." })),
});

function resolveGoalSessionScope(options: GoalToolOptions) {
  const sessionKey = options.runSessionKey?.trim() || options.agentSessionKey?.trim();
  if (!sessionKey) {
    throw new ToolInputError("session key required");
  }
  const parsedSessionAgentId = parseAgentSessionKey(sessionKey)?.agentId;
  const parsedAgentSessionAgentId = parseAgentSessionKey(options.agentSessionKey)?.agentId;
  // Prefer the run session's agent id; fall back to the agent session for legacy tool contexts.
  const agentId = normalizeAgentId(
    parsedSessionAgentId ?? parsedAgentSessionAgentId ?? options.sessionAgentId,
  );
  return {
    sessionKey,
    agentId,
    storePath: resolveSessionStorePathCore(options.config?.session?.store, {
      agentId,
    }),
  };
}

export function createGetGoalTool(options: GoalToolOptions): AnyAgentTool {
  return {
    label: "Get Goal",
    name: "get_goal",
    displaySummary: "Get the current thread goal",
    description:
      "Get the current session goal, including its full objective, status, token usage, and optional budget. Inactive goal status stops automatic pursuit, not work authorized by the current user request; do not require Goal Resume before continuing that work within its actual permissions.",
    parameters: GetGoalToolSchema,
    execute: async () => {
      const snapshot = await getSessionGoal({
        ...resolveGoalSessionScope(options),
        persist: false,
      });
      return jsonResult({
        ...snapshot,
        ...(snapshot.goal && snapshot.goal.status !== "active"
          ? {
              nextAction:
                // FORK: name the self-resume path for paused/blocked goals.
                "This goal is not being pursued automatically. Continue work authorized by the current user request within its actual permissions; Goal Resume is not a prerequisite for this turn. Do not resume the goal merely to execute this turn. To restart pursuit, call update_goal with status active: for a blocked goal once its blocker is resolved or the user asks; for a paused goal when the user asks to continue it, or when it was paused by a failed run (error/timeout note) whose cause is resolved. Do not open a blocking question for Goal Resume: native session controls may require this run to finish first.",
            }
          : {}),
      });
    },
  };
}

export function createCreateGoalTool(options: GoalToolOptions): AnyAgentTool {
  return {
    label: "Create Goal",
    name: "create_goal",
    displaySummary: "Create a thread goal",
    description:
      "Create a goal only when explicitly requested by the user or system instructions. Set a positive token_budget only when a budget is explicitly requested; otherwise omit it or pass null. A completed goal is replaced with a fresh active goal and fresh accounting. Fails if an unfinished goal exists; do not complete or clear unfinished work to replace it.",
    parameters: CreateGoalToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const objective = readToolStringParam(params, "objective", { required: true });
      const tokenBudget = readPositiveIntegerParam(params, "token_budget", {
        message: "token_budget must be a positive integer",
      });
      const scope = resolveGoalSessionScope(options);
      const goal = await createSessionGoal({
        ...scope,
        actor: { type: "agent", id: scope.sessionKey },
        objective,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      });
      bindCreatedGoalContinuation({ ...scope, runId: options.runId, goalId: goal.id });
      return jsonResult({ status: "created", goal });
    },
  };
}

export function createUpdateGoalTool(options: GoalToolOptions): AnyAgentTool {
  return {
    label: "Update Goal",
    name: "update_goal",
    displaySummary: "Complete, block or resume a thread goal",
    description:
      "Mark the session goal complete only when the full objective is verified and no required work remains. Keep working while you can make meaningful progress within the session's authorization. Mark the goal blocked immediately when a confirmed authorization limit prevents a required action and no meaningful authorized work remains. A failed capability check alone leaves authorization for the required action unknown. Follow the normal approval flow while an approval is pending. For other blockers, wait until the same blocker recurs on at least three consecutive goal turns and no meaningful progress is possible without user input or an external change. Count those turns from the most recent resume. Difficulty, incomplete work, or a nearly exhausted budget do not justify completion or blocking. Set status active to resume this session's own goal: a blocked goal once its blocker is resolved or the user asks; a paused goal when the user asks to continue it, or when a failed run (error/timeout note) paused it and the cause is resolved. Budget-limited or exhausted goals stay with the user. After updating the goal, give the requested visible final response. If blocked, explain what would unblock the goal.",
    parameters: UpdateGoalToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const requestedStatus = readToolStringParam(params, "status", { required: true });
      const note = readToolStringParam(params, "note");
      // FORK: self-resume of this session's own goal.
      if (requestedStatus === "active") {
        const scope = resolveGoalSessionScope(options);
        try {
          const goal = await resumeSessionGoalByAgent({
            ...scope,
            actor: { type: "agent", id: scope.sessionKey },
            ...(note ? { note } : {}),
          });
          bindResumedGoalContinuation({ ...scope, runId: options.runId, goalId: goal.id });
          return jsonResult({
            status: "updated",
            goal,
            nextAction:
              "Goal resumed; automatic pursuit continues after this turn. Keep working on it now and provide the requested visible final response.",
          });
        } catch (err) {
          if (
            err instanceof SessionGoalAgentResumeError ||
            err instanceof SessionGoalTransitionError
          ) {
            return jsonResult({
              status: "error",
              error: err.message,
              nextAction:
                "Do not retry the resume. Continue this turn and tell the user what is needed to resume the goal.",
            });
          }
          throw err;
        }
      }
      const status = MODEL_UPDATABLE_SESSION_GOAL_STATUSES.find(
        (candidate) => candidate === requestedStatus,
      );
      if (status === undefined) {
        throw new ToolInputError(
          `status must be one of ${[...MODEL_UPDATABLE_SESSION_GOAL_STATUSES, "active"].join(", ")}`,
        );
      }
      const scope = resolveGoalSessionScope(options);
      try {
        const goal = await updateSessionGoalStatus({
          ...scope,
          actor: { type: "agent", id: scope.sessionKey },
          status,
          ...(note ? { note } : {}),
        });
        if (goal.status === "complete") {
          releaseCompletedGoalContinuation({ ...scope, runId: options.runId, goalId: goal.id });
        }
        return jsonResult({
          status: "updated",
          goal,
          nextAction:
            "Goal status was updated, but no reply was sent to the user. Continue this turn and provide the requested visible final response.",
        });
      } catch (err) {
        if (err instanceof SessionGoalTransitionError) {
          return jsonResult({
            status: "error",
            error: err.message,
            nextAction:
              "Do not retry update_goal. No active goal requires a status change — continue this turn and provide your response to the user.",
          });
        }
        throw err;
      }
    },
  };
}
