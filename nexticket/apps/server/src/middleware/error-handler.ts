import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import { HttpError } from '../lib/errors.js';

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
};

/**
 * Last-resort error handler. Known errors return their safe message; anything else is
 * logged with the request id and returned as a generic 500 so internals (SQL, stack
 * traces, file paths) never leak to clients.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    const requestId = res.locals.requestId as string | undefined;
    if (err instanceof HttpError) {
      res.status(err.status).json({
        error: { code: err.code, message: err.message, details: err.details, requestId },
      });
      return;
    }
    if (err instanceof ZodError) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Request validation failed',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          requestId,
        },
      });
      return;
    }
    // body-parser errors (malformed JSON, payload too large) carry a status.
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status < 500) {
      res.status(status).json({ error: { code: 'BAD_REQUEST', message: 'Malformed request', requestId } });
      return;
    }
    logger.error({ err, requestId, method: req.method, path: req.path }, 'Unhandled request error');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'An unexpected error occurred', requestId } });
  };
}
