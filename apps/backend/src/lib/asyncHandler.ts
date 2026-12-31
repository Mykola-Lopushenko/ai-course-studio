import type { NextFunction, Request, Response } from "express";

/**
 * Express 4 does not forward a rejected promise from an async route handler
 * to the error middleware automatically - an unawaited rejection would
 * otherwise crash the process or hang the request. Wrap every async
 * controller with this so a thrown HttpError (or anything else) reaches
 * errorHandler.
 */
export function asyncHandler<
  Req extends Request = Request,
  Res extends Response = Response,
>(fn: (req: Req, res: Res, next: NextFunction) => Promise<unknown>) {
  return (req: Req, res: Res, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}
