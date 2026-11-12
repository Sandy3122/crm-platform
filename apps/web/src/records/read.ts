// The read of one record, without React (so it runs in plain node: read.test.ts). useRecord (hooks.ts) is this
// inside a TanStack Query. Besides the record it keeps the ETag the server sent: the version the next edit sends
// back as If-Match (PADR-013). Relative imports only.
import { etagOf, unwrap } from '../api/client';
import { resolveSurvivor } from './outcome';

type ApiResult<T> = { data?: T; error?: unknown; response: Response };

export interface RecordRead<T> {
  record: T;
  /** set when the id asked for was merged: the id of the record the browser was sent to (301) */
  survivorId: string | null;
  /** the strong ETag of this version (null if the server sent none): `If-Match` on the next PATCH */
  etag: string | null;
}

export async function readRecord<T>(
  apiResource: string,
  id: string,
  fetcher: (id: string) => Promise<ApiResult<T>>,
): Promise<RecordRead<T>> {
  const result = await fetcher(id);
  const survivorId = resolveSurvivor(result.response, apiResource, id);
  const etag = etagOf(result.response);
  return { record: await unwrap(result), survivorId, etag };
}
