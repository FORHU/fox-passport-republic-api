import { Request, Response } from "express";
import Joi from "joi";
import FileSvc from "./file.service";
import S3Svc from "../s3/s3.service";
import {
  AppError,
  sendAppError,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import { documentUploadsUnavailable } from "../../utils/document-uploads";
import { isPrivateUploadPurpose } from "../../utils/file-signature";

export default class FileCtrl {
  static async uploadDirect(req: Request, res: Response) {
    try {
      const file = req.file;
      const userId = req.user?.userId;

      if (!file) {
        return res.status(400).json({ message: "No file uploaded" });
      }

      if (!userId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // 1. Upload to S3 from backend (images are resized/re-encoded to WebP)
      const stored = await S3Svc.uploadFile(userId, file);
      const { key, contentType } = stored;
      // Only a video has these: where its poster frame is, how long it runs,
      // and how big the stored file is.
      const video =
        "posterUrl" in stored
          ? {
              posterUrl: stored.posterUrl,
              durationSec: stored.durationSec,
              sizeBytes: stored.sizeBytes,
              width: stored.width,
              height: stored.height,
            }
          : {};

      // 2. Public URL: a video has its own address, in its own bucket
      const url = stored.url ?? (await S3Svc.generateDownloadUrl(key)).url;

      // 3. Register in DB — contentType reflects what's actually stored,
      // not the original upload's mimetype, since images get transcoded.
      const dbFile = await FileSvc.createFile({
        name: file.originalname,
        type: contentType,
        url: url,
        uploadedBy: userId,
      });

      return res.status(201).json({
        success: true,
        message: "File uploaded and registered successfully",
        fileId: dbFile.id,
        key: key,
        url: url,
        file: { url, ...video },
        ...video,
      });
    } catch (e: unknown) {
      const error = e as Error;
      console.error("[FileCtrl] Upload error:", error);
      // A video the server has nowhere to keep says so (503), not 400.
      const status = error instanceof AppError ? error.status : 400;
      return res.status(status).json({
        success: false,
        message: error.message,
        code: (error as AppError).code,
      });
    }
  }

  // POST /files/upload-private — an identity document (ID, clearance, proof
  // of funds), or with `purpose=portfolio` a portfolio / resume (PDF or Word
  // only, app#371). Answers with the record's id only: there is no URL to
  // hand back, and the uploader never needs one.
  static async uploadPrivate(req: Request, res: Response) {
    const file = req.file;
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    const uploadsOff = documentUploadsUnavailable("private file upload");
    if (uploadsOff) return sendAppError(res, uploadsOff, { success: true });
    if (!file) return res.status(400).json({ message: "No file uploaded" });
    const purpose = req.body?.purpose ?? "document";
    if (!isPrivateUploadPurpose(purpose)) {
      return res
        .status(400)
        .json({ success: false, message: "Unknown upload purpose" });
    }
    try {
      const dbFile = await FileSvc.storePrivateDocument(userId, file, purpose);
      return res.status(201).json({
        success: true,
        fileId: dbFile.id,
        file: dbFile,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // POST /files/create — registers an image the browser uploaded through a
  // presigned URL. Takes the upload's key, not a URL: the server checks the
  // object's bytes and builds the URL itself, so nothing but a verified
  // upload of the caller's own can become a File.
  static async createFile(req: Request, res: Response) {
    const schema = Joi.object({
      key: Joi.string().min(1).required(),
      name: Joi.string().min(1).required(),
    });

    const { error, value } = schema.validate(req.body, { stripUnknown: true });
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      const uploadedBy = req.user?.userId;
      if (!uploadedBy) {
        return res.status(401).json({ message: "Unauthorized" });
      }
      const file = await FileSvc.registerUpload(
        String(uploadedBy),
        value.key,
        value.name,
      );
      return res
        .status(201)
        .json({ message: "File created successfully", file });
    } catch (e: unknown) {
      const err = e as Error;
      return res
        .status(e instanceof AppError ? e.status : 400)
        .json({ message: err?.message || "Failed to create file" });
    }
  }
}
