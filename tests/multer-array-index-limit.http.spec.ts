import express from "express";
import multer from "multer";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  MULTER_FIELD_ARRAY_INDEX_LIMIT,
  safeMulter,
} from "../src/middleware/safeMulter";

const createUploadApp = () => {
  const app = express();
  const upload = safeMulter({
    storage: multer.memoryStorage(),
    limits: {
      fields: 2,
      parts: 2,
      fieldArrayIndexLimit: MULTER_FIELD_ARRAY_INDEX_LIMIT,
    },
  });

  app.post("/upload", upload.none(), (req, res) => res.json(req.body));
  app.use((error: Error, _req: express.Request, res: express.Response, _next) =>
    res.status(400).json({ message: error.message }),
  );

  return app;
};

describe("Multer field array index limit", () => {
  it("continues to accept scalar multipart fields", async () => {
    const response = await request(createUploadApp())
      .post("/upload")
      .field("documentType", "passport");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ documentType: "passport" });
  });

  it("rejects an oversized array index without crashing the request process", async () => {
    const response = await request(createUploadApp())
      .post("/upload")
      .field("items[4294967294]", "large-index")
      .field("items[name]", "following-field");

    expect(response.status).toBe(400);
  });
});
