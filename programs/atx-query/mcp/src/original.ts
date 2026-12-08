import { z } from "zod";
export const originalInput = z.strictObject({
  document_id: z.string().regex(/^(?:sha256|metadata):[a-f0-9]{64}$/),
  corpus: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/)
    .optional(),
});
export const mediaTypes = [
  "application/octet-stream",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/rtf",
  "image/png",
  "image/jpeg",
  "image/tiff",
  "application/zip",
] as const;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const safeFilename = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/)
  .refine((value) => !/[. ]$/.test(value));
export const originalRow = z.object({
  sha256,
  object_key: z.string().max(100),
  bucket: z.string().max(63),
  version_id: z
    .string()
    .regex(/^[\x21-\x7e]{1,1024}$/)
    .refine((value) => value !== "null"),
  byte_length: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  media_type: z.enum(mediaTypes),
  filename: safeFilename,
  verified_at: z
    .string()
    .max(64)
    .refine((value) => Number.isFinite(Date.parse(value))),
});
export const originalOutput = z.strictObject({
  document_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  sha256,
  byte_length: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  media_type: z.enum(mediaTypes),
  filename: safeFilename,
  download_url: z.string().url().max(16384),
  expires_at: z.string().datetime(),
});
export function objectKey(sha: string) {
  return `originals/sha256/${sha.slice(0, 2)}/${sha}`;
}
