import { Router } from "express";
import { rateLimit, loginAccountKey } from "../../middleware/rate-limit.js";
import { forgotPassword, resetPassword } from "./password-reset.controller.js";
import { AppError } from "../../utils/appError.js";
import { messages } from "../../utils/constant/messages.js";
import { isAuthenticated } from "../../middleware/authentication.js";
import { isValid } from "../../middleware/vaildation.js";
import { asyncHandler } from "../../middleware/asyncHandler.js";
import { cloudUploads } from "../../utils/multer-cloud.js";
import {
  loginSchema,
  registerSchema,
  registerStudentSchema,
  updateUserSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  registrationOptionsSchema,
  changePasswordSchema,
  refreshSessionSchema,
  deleteAccountSchema,
  deletionDecisionSchema,
} from "./auth.validation.js";
import {
  getUserProfile,
  login,
  logout,
  register,
  updateUserProfile,
  getRegistrationOptions,
  changePassword,
  changePasswordWithSession,
  refreshSession,
  deleteMyAccount,
  reactivateMyAccount,
  permanentlyDeleteMyAccount,
} from "./auth.controller.js";

const authRouter = Router();

authRouter.get(
  "/registration-options",
  isValid(registrationOptionsSchema, "query"),
  asyncHandler(getRegistrationOptions)
);

// Close public account creation through an environment setting when needed.
export const allowPublicRegistration = (req, res, next) => {
  if (process.env.ALLOW_PUBLIC_REGISTRATION === "false") {
    return next(new AppError(messages.user.registrationClosed, 403));
  }

  next();
};

// Public authentication routes (phone + password; accounts are verified immediately).
authRouter.post(
  "/register/student",
  rateLimit({ scope: "registration", limit: 5, windowMs: 3600000 }),
  allowPublicRegistration,
  isValid(registerStudentSchema),
  asyncHandler(register)
);
authRouter.post(
  "/register",
  rateLimit({ scope: "registration", limit: 5, windowMs: 3600000 }),
  allowPublicRegistration,
  isValid(registerSchema),
  asyncHandler(register)
);

authRouter.post(
  "/login",
  rateLimit({ scope: "login-ip", limit: 30, windowMs: 900000 }),
  isValid(loginSchema),
  rateLimit({ scope: "login-account", limit: 10, windowMs: 900000, key: loginAccountKey }),
  asyncHandler(login)
);
authRouter.post(
  "/refresh",
  rateLimit({ scope: "refresh-ip", limit: 30, windowMs: 900000 }),
  isValid(refreshSessionSchema),
  asyncHandler(refreshSession)
);

// WhatsApp-only password recovery routes.
authRouter.post(
  "/forgot-password",
  rateLimit({ scope: "forgot-ip", limit: 10, windowMs: 900000 }),
  isValid(forgotPasswordSchema),
  rateLimit({ scope: "forgot-account", limit: 5, windowMs: 900000, key: loginAccountKey }),
  asyncHandler(forgotPassword)
);
authRouter.post(
  "/reset-password",
  rateLimit({ scope: "reset-ip", limit: 20, windowMs: 900000 }),
  isValid(resetPasswordSchema),
  rateLimit({ scope: "reset-account", limit: 10, windowMs: 900000, key: loginAccountKey }),
  asyncHandler(resetPassword)
);

// Authenticated account routes.
authRouter.post("/logout", isAuthenticated(), asyncHandler(logout));
authRouter.post("/change-password", isAuthenticated(), isValid(changePasswordSchema), asyncHandler(changePasswordWithSession));
authRouter.patch("/password", isAuthenticated(), isValid(changePasswordSchema), asyncHandler(changePassword));

authRouter.get("/", isAuthenticated(), asyncHandler(getUserProfile));
authRouter.get("/me", isAuthenticated(), asyncHandler(getUserProfile));

const optionalProfileImageUpload = (req, res, next) => {
  if (req.is?.("multipart/form-data")) {
    return cloudUploads({}).single("profileImage")(req, res, next);
  }
  return next();
};

authRouter.patch("/me", isAuthenticated(), optionalProfileImageUpload, isValid(updateUserSchema), asyncHandler(updateUserProfile));
authRouter.delete(
  "/me",
  isAuthenticated(),
  rateLimit({ scope: "delete-account", limit: 5, windowMs: 3600000, key: (req) => req.authUser.id }),
  isValid(deleteAccountSchema),
  asyncHandler(deleteMyAccount)
);
authRouter.post(
  "/me/reactivate",
  rateLimit({ scope: "account-reactivate-ip", limit: 15, windowMs: 900000 }),
  isValid(deletionDecisionSchema),
  asyncHandler(reactivateMyAccount)
);
authRouter.post(
  "/me/delete-permanently",
  rateLimit({ scope: "account-delete-permanent-ip", limit: 10, windowMs: 3600000 }),
  isValid(deletionDecisionSchema),
  asyncHandler(permanentlyDeleteMyAccount)
);
authRouter.put("/update", isAuthenticated(), isValid(updateUserSchema), asyncHandler(updateUserProfile));

export default authRouter;
