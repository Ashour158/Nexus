import { z } from 'zod';

// Imported principals can be UUIDs or provider-specific keys. Keep the exact
// identity (including case), but require one safe, bounded URL segment.
export const DirectoryUserId = z.string().min(1).max(160)
  .regex(/^[\p{L}\p{M}\p{N}._~:@+|-]+$/u, 'Invalid directory user ID')
  .refine(id => id !== '.' && id !== '..', 'Invalid directory user ID');

export const DirectoryUserParam = z.object({ id: DirectoryUserId });
