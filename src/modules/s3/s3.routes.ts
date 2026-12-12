import express from "express";
import { S3Controller } from "./s3.controller";
import { authenticate } from "../../middleware/auth.middleware";

const router = express.Router();

router.post("/get-presigned-url", authenticate, S3Controller.getPutUrl);

export default router;
