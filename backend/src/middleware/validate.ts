import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';
import { ApiError } from '../lib/ApiError.js';

type Source = 'body' | 'query';

/** Validates a request source against a zod schema; replaces the source with the parsed value. */
export function validate(schema: ZodType, source: Source = 'body') {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const input = source === 'body' ? req.body : req.query;
    const result = schema.safeParse(input);
    if (!result.success) {
      throw new ApiError(400, 'VALIDATION', 'Invalid request', result.error.flatten());
    }
    if (source === 'body') req.body = result.data;
    else req.query = result.data as Record<string, string>;
    next();
  };
}
