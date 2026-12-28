import { ZodError, type ZodTypeAny, type z } from 'zod';
import { badRequest } from './errors';

/** Parses input with a Zod schema, converting failures into a 400 AppError. */
export function parseOrThrow<S extends ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw badRequest('validation_error', 'request validation failed', flattenIssues(result.error));
  }
  return result.data;
}

export function flattenIssues(error: ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || '(root)',
    message: issue.message,
  }));
}
