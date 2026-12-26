import { z } from "zod";
import {
  createAdminMatch,
  listAdminMatches,
  getAdminMatchDetails,
  getAdminArchivedCycle,
  startAdminMatch,
  pauseAdminMatch,
  resumeAdminMatch,
  completeAdminMatch,
  startNextCycleAdminMatch,
  simulateAdminMatch,
} from "../services/adminMatchService.js";

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const STATUS_VALUES = ["upcoming", "live", "paused", "completed"];

const createMatchSchema = z.object({
  teamA: z
    .string({ error: "teamA is required" })
    .trim()
    .min(2, "teamA must be at least 2 characters")
    .max(60, "teamA must be at most 60 characters"),
  teamB: z
    .string({ error: "teamB is required" })
    .trim()
    .min(2, "teamB must be at least 2 characters")
    .max(60, "teamB must be at most 60 characters"),
  teamAShort: z
    .string()
    .trim()
    .max(10, "teamAShort must be at most 10 characters")
    .optional(),
  teamBShort: z
    .string()
    .trim()
    .max(10, "teamBShort must be at most 10 characters")
    .optional(),
  totalOvers: z
    .number({ error: "totalOvers must be a number" })
    .int("totalOvers must be an integer")
    .min(1, "totalOvers must be at least 1")
    .max(50, "totalOvers cannot exceed 50")
    .optional(),
  tossWinner: z.string().trim().min(1).max(60).nullable().optional(),
  tossDecision: z
    .enum(["bat", "bowl"], {
      error: 'tossDecision must be "bat" or "bowl"',
    })
    .nullable()
    .optional(),
});

const listQuerySchema = z.object({
  status: z.enum(STATUS_VALUES).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const startResumeSchema = z.object({
  intervalMs: z.number().int().min(500).max(60000).optional(),
});

const completeSchema = z.object({
  reason: z.string().trim().max(200).optional(),
});

const simulateSchema = z.object({
  action: z.enum(["start", "step"], {
    error: 'action must be "start" or "step"',
  }),
  intervalMs: z.number().int().min(500).max(60000).optional(),
});

const formatValidationErrors = (issues) =>
  issues.map((issue) => ({
    field: issue.path.join("."),
    message: issue.message,
  }));

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

const parseMatchId = (req, res) => {
  const matchId = typeof req.params.id === "string" ? req.params.id.trim() : "";
  if (!MATCH_ID_PATTERN.test(matchId)) {
    res.status(400).json({ message: "Invalid match ID." });
    return null;
  }
  return matchId;
};

const parseCycleParam = (req, res) => {
  const raw = typeof req.params.cycle === "string" ? req.params.cycle.trim() : "";
  if (!POSITIVE_INT_PATTERN.test(raw)) {
    res.status(400).json({ message: "Invalid cycle parameter. Must be a positive integer." });
    return null;
  }
  const cycle = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(cycle) || cycle < 1) {
    res.status(400).json({ message: "Invalid cycle parameter. Must be a positive integer." });
    return null;
  }
  return cycle;
};

const handleServiceError = (error, res, next) => {
  if (error?.statusCode) {
    return res.status(error.statusCode).json({ message: error.message });
  }
  if (error?.name === "ValidationError") {
    return res.status(400).json({ message: error.message });
  }
  return next(error);
};

export const createMatch = async (req, res, next) => {
  try {
    const parsed = createMatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const match = await createAdminMatch(parsed.data, req.user);
    return res.status(201).json({ match });
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const listMatches = async (req, res, next) => {
  try {
    const parsed = listQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Invalid query parameters",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const result = await listAdminMatches({ ...parsed.data, actor: req.user });
    return res.status(200).json(result);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const getMatchDetails = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const details = await getAdminMatchDetails(matchId, undefined, req.user);
    return res.status(200).json(details);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const getArchivedCycleController = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const cycle = parseCycleParam(req, res);
    if (cycle === null) return undefined;

    const details = await getAdminArchivedCycle(matchId, cycle, undefined, req.user);
    return res.status(200).json(details);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const startMatchController = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const parsed = startResumeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const result = await startAdminMatch(matchId, req.user, parsed.data);
    return res.status(200).json(result);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const pauseMatchController = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const result = await pauseAdminMatch(matchId, req.user);
    return res.status(200).json(result);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const resumeMatchController = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const parsed = startResumeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const result = await resumeAdminMatch(matchId, req.user, parsed.data);
    return res.status(200).json(result);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const completeMatchController = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const parsed = completeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const result = await completeAdminMatch(matchId, req.user, parsed.data);
    return res.status(200).json(result);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const nextCycleMatchController = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const result = await startNextCycleAdminMatch(matchId, req.user);
    return res.status(200).json(result);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};

export const simulateMatch = async (req, res, next) => {
  try {
    const matchId = parseMatchId(req, res);
    if (!matchId) return undefined;

    const parsed = simulateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const result = await simulateAdminMatch(matchId, req.user, parsed.data);
    return res.status(parsed.data.action === "step" ? 201 : 200).json(result);
  } catch (error) {
    return handleServiceError(error, res, next);
  }
};
