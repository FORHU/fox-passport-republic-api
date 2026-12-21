import type { NextFunction, Request, Response } from "express";

/**
 * For every response that can carry a private Place's address (api#840), also
 * when it doesn't: no browser, proxy or shared device keeps a copy that
 * outlives the viewer's access.
 */
export function privateNoStore(
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  res.setHeader("Cache-Control", "private, no-store");
  next();
}
