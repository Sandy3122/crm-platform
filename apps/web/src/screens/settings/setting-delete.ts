// The delete calls of the settings kinds that share one route shape (PADR-107, M15-DEL2): `GET {base}/{id}/usage`,
// `DELETE {base}/{id}` and `POST {base}/{id}/move-and-delete {replacement_id}`. One entry per kind, written out, because the
// API client is typed by literal path. The Delete dialog (records/delete-dialog.tsx) calls these.
import { api } from '@/api/client';
import type { WriteHeaders } from '@/records/write';

export type DeletableResource =
  | 'inquiry-stages'
  | 'inquiry-sources'
  | 'inquiry-lost-reasons'
  | 'referrers'
  | 'products'
  | 'contact-tags';

const key = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

export function settingDeletion(resource: DeletableResource) {
  switch (resource) {
    case 'inquiry-stages':
      return {
        usage: (id: string) => api().GET('/v1/inquiry-stages/{id}/usage', { params: { path: { id } } }),
        remove: (id: string, h: WriteHeaders) =>
          api().DELETE('/v1/inquiry-stages/{id}', { params: { path: { id }, header: key(h) } }),
        move: (id: string, to: string, h: WriteHeaders) =>
          api().POST('/v1/inquiry-stages/{id}/move-and-delete', {
            params: { path: { id }, header: key(h) },
            body: { replacement_id: to },
          }),
      };
    case 'inquiry-sources':
      return {
        usage: (id: string) => api().GET('/v1/inquiry-sources/{id}/usage', { params: { path: { id } } }),
        remove: (id: string, h: WriteHeaders) =>
          api().DELETE('/v1/inquiry-sources/{id}', { params: { path: { id }, header: key(h) } }),
        move: (id: string, to: string, h: WriteHeaders) =>
          api().POST('/v1/inquiry-sources/{id}/move-and-delete', {
            params: { path: { id }, header: key(h) },
            body: { replacement_id: to },
          }),
      };
    case 'inquiry-lost-reasons':
      return {
        usage: (id: string) => api().GET('/v1/inquiry-lost-reasons/{id}/usage', { params: { path: { id } } }),
        remove: (id: string, h: WriteHeaders) =>
          api().DELETE('/v1/inquiry-lost-reasons/{id}', { params: { path: { id }, header: key(h) } }),
        move: (id: string, to: string, h: WriteHeaders) =>
          api().POST('/v1/inquiry-lost-reasons/{id}/move-and-delete', {
            params: { path: { id }, header: key(h) },
            body: { replacement_id: to },
          }),
      };
    case 'referrers':
      return {
        usage: (id: string) => api().GET('/v1/referrers/{id}/usage', { params: { path: { id } } }),
        remove: (id: string, h: WriteHeaders) =>
          api().DELETE('/v1/referrers/{id}', { params: { path: { id }, header: key(h) } }),
        move: (id: string, to: string, h: WriteHeaders) =>
          api().POST('/v1/referrers/{id}/move-and-delete', {
            params: { path: { id }, header: key(h) },
            body: { replacement_id: to },
          }),
      };
    case 'products':
      return {
        usage: (id: string) => api().GET('/v1/products/{id}/usage', { params: { path: { id } } }),
        remove: (id: string, h: WriteHeaders) =>
          api().DELETE('/v1/products/{id}', { params: { path: { id }, header: key(h) } }),
        move: (id: string, to: string, h: WriteHeaders) =>
          api().POST('/v1/products/{id}/move-and-delete', {
            params: { path: { id }, header: key(h) },
            body: { replacement_id: to },
          }),
      };
    case 'contact-tags':
      return {
        usage: (id: string) => api().GET('/v1/contact-tags/{id}/usage', { params: { path: { id } } }),
        remove: (id: string, h: WriteHeaders) =>
          api().DELETE('/v1/contact-tags/{id}', { params: { path: { id }, header: key(h) } }),
        move: (id: string, to: string, h: WriteHeaders) =>
          api().POST('/v1/contact-tags/{id}/move-and-delete', {
            params: { path: { id }, header: key(h) },
            body: { replacement_id: to },
          }),
      };
  }
}
