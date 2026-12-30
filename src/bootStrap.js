import cors from "cors";
import { cleanupRequestUploads } from "./middleware/upload-cleanup.js";
import { asyncHandler } from "./middleware/asyncHandler.js";
import { handleBunnyWebhook } from "./modules/lesson/lesson.controller.js";
import { memoryRateLimit } from "./middleware/rate-limit.js";
import { globalErrorHandling } from "./utils/appError.js";
import { myLearningRouter, playbackRouter } from "./modules/learning/learning.router.js";
import { flushPendingPushDispatches, hasPendingPushWork, runWithPushContext } from "./modules/notification/push.provider.js";
import { processNotificationFanout } from "./modules/notification/notification.utils.js";
import adminRouter from "./modules/admin/admin.router.js";
import {
  academicRouter,
  authRouter,
  courseRouter,
  dashboardRouter,
  deviceRouter,
  inquiryRouter,
  lessonRouter,
  productRouter,
  teacherRouter,
  teacherStudentsRouter,
  userRouter,
  orderRouter,
  paymentRouter,
  orderApprovalRouter,
  entitlementRouter,
  ledgerRouter,
  learningRouter,
  questionRouter,
  assessmentRouter,
  attemptRouter,
  gradingRouter,
  notificationRouter,
  ratingRouter,
  settingsRouter,
  jobsRouter,
  auditRouter,
} from "./modules/index.js";

// Register shared middleware and the application's API routers.
export const bootStrap = (app, express) => {
  if (process.env.NODE_ENV === "production" && (Buffer.byteLength(process.env.SECRET_KEY || "", "utf8") < 32 || process.env.ACCESS_TOKEN_TTL === "none")) {
    throw new Error("Production requires a SECRET_KEY of at least 32 bytes and an expiring access token");
  }
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  // parse req (preserve rawBody on webhook paths for cryptographic HMAC verification)
  app.use(express.json({
    limit: "100kb",
    inflate: false,
    verify: (req, _res, buf) => {
      if (req.originalUrl?.startsWith("/api/webhooks/")) {
        req.rawBody = buf.toString("utf8");
      }
    },
  }));
  app.use(cleanupRequestUploads);
  // On Vercel serverless, flush queued FCM pushes & course fanout rows before the response freezes the runtime.
  app.use((req, res, next) => {
    if (!process.env.VERCEL) return next();
    return runWithPushContext(() => {
      const originalJson = res.json.bind(res);
      let flushed = false;
      res.json = (body) => {
        if (flushed || res.statusCode < 200 || res.statusCode >= 400 || !hasPendingPushWork()) {
          return originalJson(body);
        }
        flushed = true;
        void flushPendingPushDispatches({ runCourseFanout: processNotificationFanout })
          .catch(() => {})
          .finally(() => {
            if (!res.headersSent) originalJson(body);
          });
        return res;
      };
      return next();
    });
  });
  // cors edit
  const corsOptions = {
    origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(",").map((origin) => origin.trim()).filter(Boolean) : false,
    methods: "GET,HEAD,PUT,PATCH,POST,DELETE",
    credentials: true,
    exposedHeaders: ["Retry-After"],
    maxAge: 86400,
  };
  app.use(cors(corsOptions));
  // routes
  const apiRateLimit = memoryRateLimit({ scope: "api-ip", limit: 1000, windowMs: 60000 });
  app.use("/api", (req, res, next) => req.path.startsWith("/jobs/") || req.path.startsWith("/webhooks/") ? next() : apiRateLimit(req, res, next));
  app.post("/api/webhooks/bunny", asyncHandler(handleBunnyWebhook));
  app.use("/api/auth", authRouter);
  app.use("/api/devices", deviceRouter);
  app.use("/api/users", userRouter);
  app.use("/api/academic", academicRouter);
  app.use("/api/teachers", teacherRouter);
  app.use("/api/teacher", teacherStudentsRouter);
  app.use("/api/courses", courseRouter);
  app.use("/api/lessons", lessonRouter);
  app.use("/api/products", productRouter);
  app.use("/api/orders", orderRouter);
  app.use("/api/payments", paymentRouter);
  app.use("/api/order-approval", orderApprovalRouter);
  app.use("/api/entitlements", entitlementRouter);
  app.use("/api/ledger", ledgerRouter);
  app.use("/api/learning", learningRouter);
  app.use("/api/me", myLearningRouter);
  app.use("/api/playback", playbackRouter);
  app.use("/api/questions", questionRouter);
  app.use("/api/assessments", assessmentRouter);
  app.use("/api/attempts", attemptRouter);
  app.use("/api/grading", gradingRouter);
  app.use("/api/notifications", notificationRouter);
  app.use("/api/ratings", ratingRouter);
  app.use("/api/settings", settingsRouter);
  app.use("/api/jobs", jobsRouter);
  app.use("/api/audit-logs", auditRouter);
  app.use("/api/dashboard", dashboardRouter);
  app.use("/api/inquiries", inquiryRouter);
  app.use("/api/admin", adminRouter);
  // global error
  app.use(globalErrorHandling);
};
