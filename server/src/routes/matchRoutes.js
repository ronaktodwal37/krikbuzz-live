import { Router } from "express";
import { getMatches, getMatchBalls } from "../controllers/matchController.js";

const router = Router();

router.get("/", getMatches);
router.get("/:id/balls", getMatchBalls);

export default router;
