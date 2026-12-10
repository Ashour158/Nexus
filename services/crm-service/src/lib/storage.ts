/**
 * Storage service client — uploads base64-encoded files to the storage service's
 * internal object route and returns the storage key. Falls back to a timestamped
 * manual path when no content is provided.
 *
 * The route is the internal one: this service holds no user JWT, so it calls
 * POST /api/v1/internal/files/upload with the mesh token in x-service-token and the
 * tenant from the caller's own authenticated request in x-tenant-id. The storage
 * service stores the bytes as a FileAttachment row, so quota accounting and orphan
 * reconciliation see it like any other upload.
 */

export type StorageEntityType = 'DEAL' | 'CONTACT' | 'ACCOUNT' | 'LEAD';

export interface StorageUploadPayload {
  fileName: string;
  mimeType: string;
  contentBase64?: string;
  /** Tenant of the caller's request; the storage service will not accept a bare call. */
  tenantId: string;
  entityType: StorageEntityType;
  entityId: string;
  /** The user the upload is attributed to. */
  uploadedBy: string;
}

export async function uploadToStorage(payload: StorageUploadPayload): Promise<string> {
  if (!payload.contentBase64) {
    return `manual/${Date.now()}-${payload.fileName}`;
  }
  const base = process.env.STORAGE_SERVICE_URL ?? 'http://localhost:3008';
  const token = process.env.INTERNAL_SERVICE_TOKEN ?? '';
  const res = await fetch(`${base}/api/v1/internal/files/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-service-token': token,
      'x-tenant-id': payload.tenantId,
    },
    body: JSON.stringify({
      entityType: payload.entityType,
      entityId: payload.entityId,
      filename: payload.fileName,
      mimeType: payload.mimeType,
      uploadedBy: payload.uploadedBy,
      contentBase64: payload.contentBase64,
    }),
  });
  if (!res.ok) {
    throw new Error(`Storage upload failed (${res.status})`);
  }
  const body = (await res.json()) as { data?: { storageKey?: string } };
  const storageKey = body.data?.storageKey;
  if (!storageKey) {
    throw new Error('Storage upload failed (storage service returned no storage key)');
  }
  return storageKey;
}
