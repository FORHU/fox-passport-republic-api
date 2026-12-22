import FileRepo from "./file.repository";
import S3Svc from "../s3/s3.service";
import type { PrivateUploadPurpose } from "../../utils/file-signature";
import { AppError } from "../../utils/errors";

export const VIDEO_NOT_FOUND = "That video was not found. Upload it again.";
export const NOT_A_VIDEO = "That file is not a video.";

export default class FileSvc {
  /**
   * The `videoFileId` a listing may be saved with. Undefined leaves the video
   * as it is and null removes it; an id must be a public video the caller
   * uploaded, so nobody can show another person's file on their listing.
   */
  static async listingVideo(
    userId: string,
    id: string | null | undefined,
  ): Promise<string | null | undefined> {
    if (id == null) return id;
    const file = await FileRepo.findOwnerAndType(id);
    if (
      !file ||
      file.deletedAt ||
      file.isPrivate ||
      file.uploadedBy !== userId
    ) {
      throw new AppError(VIDEO_NOT_FOUND, 400, "VIDEO_NOT_FOUND");
    }
    if (!file.type.startsWith("video/")) {
      throw new AppError(NOT_A_VIDEO, 400, "NOT_A_VIDEO");
    }
    return id;
  }

  static async createFile(data: {
    url: string;
    name: string;
    type: string;
    uploadedBy: string;
    venueId?: string;
    assetId?: string;
    serviceId?: string;
  }) {
    return FileRepo.createFile({
      url: data.url,
      name: data.name,
      type: data.type,
      uploadedBy: data.uploadedBy,
      venueId: data.venueId ?? null,
      assetId: data.assetId ?? null,
      serviceId: data.serviceId ?? null,
    });
  }

  /**
   * Registers an image uploaded through a presigned URL, once S3Svc has
   * checked that its bytes are a supported image under the user's prefix.
   */
  static async registerUpload(userId: string, key: string, name: string) {
    const { url, contentType } = await S3Svc.verifyUpload(userId, key);
    return FileSvc.createFile({
      url,
      name,
      type: contentType,
      uploadedBy: userId,
    });
  }

  /**
   * Stores an identity document (or, with purpose `portfolio`, a portfolio /
   * resume) in the private bucket and registers it.
   * The record has no URL — see utils/private-files.ts for how it is read.
   */
  static async storePrivateDocument(
    userId: string,
    file: {
      buffer: Buffer;
      originalname: string;
      mimetype: string;
      size: number;
    },
    purpose: PrivateUploadPurpose = "document",
  ) {
    const { key, contentType } = await S3Svc.uploadPrivateFile(
      userId,
      file,
      purpose,
    );
    return FileRepo.createPrivateFile({
      storageKey: key,
      name: file.originalname,
      type: contentType,
      uploadedBy: userId,
    });
  }
}
