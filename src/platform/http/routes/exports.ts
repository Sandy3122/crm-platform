// Tenant export routes (M11-11; PADR-030, PADR-022, PADR-074). Checked before anything is read, through the one
// enforcement point, tenant-wide: starting and downloading need every EXPORT_PERMISSIONS entry (export.run and every
// field-read right: the files carry every field, isolation review M11-11), reading the status needs export.run. The
// caller's own tenant only (the session's; another tenant's export id is the same 404 as an unknown one). Only a staff
// Membership may use them: the result is handed to a person, and the delivery fence re-checks that person (PADR-074);
// a service client is 403.
//
//  POST /v1/exports                     202 { id, state, requested_at }; the plan's exports_per_day is checked first
//                                       (403 plan_limit_reached); Idempotency-Key like every create.
//  GET  /v1/exports/{id}                { id, state, requested_at, finished_at, error_code, manifest }
//  GET  /v1/exports/{id}/files/{name}   the decrypted file, read through the one files helper inside this request; the
//                                       name must be one the manifest lists, and its SHA-256 must match it.
//                                       manifest.json is served from the row's stored manifest. Never a link or a path.
//                                       EXPORT_FILES_DAYS after the export finished its files are removed and this is 404
//                                       (M12-20-F4), unless the tenant is being offboarded.
// Without a files helper (production before the S3 adapter, M11-10) POST and the download answer 503
// `database_unavailable` ("Service not ready"), the same answer as a missing secret store elsewhere.
// Audited: export.requested and export.downloaded, ids and codes only.
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { audit } from '../../audit/index.ts';
import type { Clock } from '../../clock/index.ts';
import {
  EXPORT_PERMISSION,
  EXPORT_PERMISSIONS,
  exportFilesEnded,
  exportFolder,
  MANIFEST_NAME,
  readExport,
  requestExport,
} from '../../export/index.ts';
import { type Files, FilesError } from '../../files/index.ts';
import type { WorkRegistry } from '../../work/index.ts';
import type { Pipeline, PipelineContext } from '../auth.ts';
import { ProblemError } from '../problems.ts';

/** a file name the export can hold: an entity file or the manifest */
const FILE_NAME = /^(?:[a-z][a-z0-9_]{0,62}\.jsonl|manifest\.json)$/;

/** A staff Membership holding each permission tenant-wide (no Location: Grants.has without one is tenant-wide only). */
async function requireStaff(p: PipelineContext, permissions: readonly string[]): Promise<void> {
  for (const permission of permissions) await p.access.require(permission);
  if (p.principal.kind !== 'membership') throw new ProblemError('forbidden');
}

export function registerExportRoutes(
  app: FastifyInstance,
  deps: { pipeline: Pipeline; clock: Clock; registry?: WorkRegistry; files?: Files },
): void {
  const { pipeline, clock } = deps;

  app.post('/v1/exports', async (req, reply) => {
    const r = await pipeline.runWrite(req, async (p) => {
      await requireStaff(p, EXPORT_PERMISSIONS);
      if (!deps.files || !deps.registry) throw new ProblemError('database_unavailable');
      const { id, requestedAt } = await requestExport(
        p.tx,
        { registry: deps.registry, clock },
        { membershipId: p.principal.id, correlationId: String(req.id) },
      );
      await audit(p.tx, {
        actorType: p.principal.kind,
        actorId: p.principal.id,
        action: 'export.requested',
        entityType: 'tenant_export',
        entityId: id,
        correlationId: String(req.id),
      });
      return { status: 202, body: { id, state: 'queued', requested_at: requestedAt.toISOString() } };
    });
    if (r.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(r.status).header('cache-control', 'no-store').send(r.body);
  });

  app.get<{ Params: { id: string } }>('/v1/exports/:id', async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await requireStaff(p, [EXPORT_PERMISSION]);
      const record = await readExport(p.tx, req.params.id);
      if (!record) throw new ProblemError('not_found');
      return record;
    });
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.get<{ Params: { id: string; name: string } }>('/v1/exports/:id/files/:name', async (req, reply) => {
    const { name } = req.params;
    const file = await pipeline.run(req, async (p) => {
      await requireStaff(p, EXPORT_PERMISSIONS);
      const record = await readExport(p.tx, req.params.id);
      // an unknown id, another tenant's id, an export not done and a name the manifest does not list: one 404
      if (record?.state !== 'done' || !record.manifest || !FILE_NAME.test(name))
        throw new ProblemError('not_found');
      // M12-20-F4: after the end date of its files an export is the same 404 (its manifest too: it describes files that are gone)
      if (await exportFilesEnded(p.tx, record, clock.now())) throw new ProblemError('not_found');
      const listed = record.manifest.files.find((f) => f.name === name);
      if (name !== MANIFEST_NAME && !listed) throw new ProblemError('not_found');
      let bytes: Buffer;
      if (!listed) {
        // the manifest: the row's own copy (what GET /v1/exports/{id} shows), never a file that could have been swapped
        bytes = Buffer.from(JSON.stringify(record.manifest), 'utf8');
      } else if (!deps.files) {
        throw new ProblemError('database_unavailable');
      } else {
        try {
          // the tenant is the session's, never taken from the export record or the path
          bytes = await deps.files.get(
            p.principal.tenantId,
            `${exportFolder(record.id, record.manifest)}${name}`,
          );
        } catch (e) {
          if (e instanceof FilesError && e.code === 'not_found') throw new ProblemError('not_found');
          throw new ProblemError('internal_error');
        }
      }
      // the manifest's checksum is checked again before anything is handed out
      if (listed && createHash('sha256').update(bytes).digest('hex') !== listed.sha256)
        throw new ProblemError('internal_error');
      await audit(p.tx, {
        actorType: p.principal.kind,
        actorId: p.principal.id,
        action: 'export.downloaded',
        entityType: 'tenant_export',
        entityId: record.id,
        correlationId: String(req.id),
        data: { file: name },
      });
      return bytes;
    });
    return reply
      .header('cache-control', 'no-store')
      .header('content-type', name.endsWith('.json') ? 'application/json' : 'application/x-ndjson')
      .header('content-disposition', `attachment; filename="${name}"`)
      .header('x-content-type-options', 'nosniff')
      .send(file);
  });
}
