import { Router } from "express";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import {
  getFinanceBreakdown,
  getFinanceLedger,
  getFinanceSeries,
  getFinanceSummary,
  getFinanceTeacherStatement,
} from "./finance.controller.js";
import {
  financeBreakdownQuerySchema,
  financeDateFilterQuerySchema,
  financeLedgerQuerySchema,
  financeSeriesQuerySchema,
  financeTeacherParamsSchema,
  financeTeacherQuerySchema,
} from "./finance.validation.js";

const financeRouter = Router();

financeRouter.get(
  "/summary",
  isValid(financeDateFilterQuerySchema, "query"),
  asyncHandler(getFinanceSummary)
);

financeRouter.get(
  "/series",
  isValid(financeSeriesQuerySchema, "query"),
  asyncHandler(getFinanceSeries)
);

financeRouter.get(
  "/breakdown",
  isValid(financeBreakdownQuerySchema, "query"),
  asyncHandler(getFinanceBreakdown)
);

financeRouter.get(
  "/ledger",
  isValid(financeLedgerQuerySchema, "query"),
  asyncHandler(getFinanceLedger)
);

financeRouter.get(
  "/teachers/:teacherId",
  isValid(financeTeacherParamsSchema, "params"),
  isValid(financeTeacherQuerySchema, "query"),
  asyncHandler(getFinanceTeacherStatement)
);

export default financeRouter;
