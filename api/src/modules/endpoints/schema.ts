import { z } from 'zod';

export const CreateEndpointSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  description: z.string().trim().max(500).nullish(),
  eventTypes: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
  active: z.boolean().optional(),
  rateLimitRps: z.number().int().min(1).max(10_000).optional(),
});

export const UpdateEndpointSchema = CreateEndpointSchema.partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' });

export const RotateSecretSchema = z
  .object({
    gracePeriodSeconds: z
      .number()
      .int()
      .min(0)
      .max(7 * 24 * 60 * 60)
      .default(24 * 60 * 60),
  })
  .default({});

export const EndpointIdParams = z.object({ id: z.string().uuid() });

export type CreateEndpointInput = z.infer<typeof CreateEndpointSchema>;
export type UpdateEndpointInput = z.infer<typeof UpdateEndpointSchema>;
