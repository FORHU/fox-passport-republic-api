import { Router } from "express";
import RoleRequestController from "./role-request.controller";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";
import multer from "multer";
import {
  MULTER_FIELD_ARRAY_INDEX_LIMIT,
  safeMulter,
} from "../../middleware/safeMulter";

const upload = safeMulter({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15MB per file
    fieldArrayIndexLimit: MULTER_FIELD_ARRAY_INDEX_LIMIT,
  },
});

// The file fields accepted in a role application
const applicationFiles = upload.fields([
  { name: "validId1", maxCount: 1 },
  { name: "nbiFile", maxCount: 1 },
  { name: "tinIdFile", maxCount: 1 },
  { name: "birPermitFile", maxCount: 1 },
  { name: "selfieFile", maxCount: 1 },
  { name: "portfolioFile", maxCount: 1 }, // host applications only
  { name: "backgroundClearanceFile", maxCount: 1 }, // Event Coordinators (api#527)
]);

const router = Router();

// User routes
router.get("/my", authenticate, RoleRequestController.listMine);
router.post(
  "/apply",
  authenticate,
  applicationFiles,
  RoleRequestController.apply,
);
router.patch(
  "/:id/resubmit-documents",
  authenticate,
  RoleRequestController.resubmitDocuments,
);
// The applicant takes back their own open application (api#367); ownership
// is checked in the service.
router.patch("/:id/withdraw", authenticate, RoleRequestController.withdraw);

// Admin routes
router.get(
  "/list",
  authenticate,
  requirePermission("roles:manage"),
  RoleRequestController.list,
);
router.patch(
  "/review/:id",
  authenticate,
  requirePermission("roles:manage"),
  RoleRequestController.review,
);

export default router;
