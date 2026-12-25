// The one submit path of every record form (M1-18c1, PADR-013): create (POST) and edit (PATCH, merge patch).
// - One Idempotency-Key per submit, kept only for an identical re-send after an unknown outcome (write-rules.ts).
// - An edit sends the record's ETag as If-Match (the live one: after "Reload" it is the new one).
// - A refusal becomes words: field errors under their field, anything else in the form message; an error with no
//   field to sit under is never dropped.
// - After a save the record and the lists of that resource are read again (a write answers `{id, version}` only).
// - A second press while one is running does nothing (a ref, because two presses can land before a re-render).
// Form state belongs to the component that uses this (React state): nothing is kept here after it unmounts.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { unwrap } from '@/api/client';
import { ApiError, problemMessage } from '@/api/errors';
import { useFormErrors } from '@/components/patterns/form-pattern';
import { msg } from '@/nav/labels';
import type { RecordRead } from './read';
import { createKeyKeeper, isUnknownOutcome, isWrongState, placeFieldErrors } from './write-rules';

type ApiResult<W> = { data?: W; error?: unknown; response: Response };

export interface WriteHeaders {
  idempotencyKey: string;
  /** set on an edit only */
  ifMatch?: string;
}

export interface WriteOptions<B, W> {
  /** the name in the API path (`contacts`, `companies`): its cached reads are read again after a save */
  resource: string;
  /** an edit or an action: the record's id (it is what "Reload" reads again). A create has none. */
  recordId?: string;
  /** an edit: the live ETag from useRecord */
  etag?: string | null;
  /**
   * `if-match` (the default when there is a record id): an edit, which sends the ETag as If-Match and sends nothing
   * without one. `none`: an action on a record (stage change, complete, close...), which the contract does not fence
   * with If-Match: it sends no If-Match (and some carry `expected_version` in the body, from the caller).
   */
  precondition?: 'if-match' | 'none';
  /** other query keys to read again after a save (a Contact's lists live under `['contacts', id, ...]`) */
  also?: readonly (readonly unknown[])[];
  /** which rendered field a server field name belongs to (null: the form shows no such field) */
  place: (serverField: string) => string | null;
  send: (body: B, headers: WriteHeaders) => Promise<ApiResult<W>>;
  /**
   * After a 409 or 410 the record is read again so the screen agrees with the server. A form in a sheet sets this:
   * the re-read then waits until the sheet closes (`refresh()`), because a 410 turns the page into "erased" and a 409
   * for a merged record moves it to the survivor, and either would take the sheet (and its message) away.
   */
  deferRefresh?: boolean;
  /** the screen's own words for a field error code (null for the shared words in api/errors.ts) */
  fieldWords?: (serverField: string, code: string) => string | null;
  /**
   * A refusal the screen answers itself (a question to ask before the action may go on, as the lock-out dialog
   * does). It does two things: it acts on the refusal (the screen opens its question, using `body`, the body that
   * was actually sent), and its answer says whether the refusal is handled. Return true and nothing is shown or
   * counted as a failure, and the lists are not read again.
   */
  answers?: (error: ApiError, body: B) => boolean;
  /**
   * A 404 on a write to this record means somebody removed it (a record that has no 410 of its own): it then behaves like
   * a 410: the form is read-only (Close only) and the lists are read again.
   */
  goneOn404?: boolean;
  /**
   * A 412 (someone else changed the record) reads the resource's lists and the `also` keys again, so a control that shows
   * the record (a switch, a button on a row) follows the latest version at once and its next press carries the new
   * `If-Match`. For one-press controls that have no form to keep; a form uses Reload instead.
   */
  refreshOnConflict?: boolean;
  /** words of the screen's own for a refusal (it can use the tenant's record words); null for the default */
  messageFor?: (error: ApiError) => string | null;
}

export function useWrite<B extends object, W>(opts: WriteOptions<B, W>) {
  const queryClient = useQueryClient();
  const errors = useFormErrors();
  const keys = useMemo(() => createKeyKeeper(), []);
  const inFlight = useRef(false);
  const latest = useRef(opts);
  latest.current = opts;
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [stale, setStale] = useState(false);
  const staleRef = useRef(false);
  staleRef.current = stale;
  const [locked, setLocked] = useState(false);
  const [failures, setFailures] = useState(0);
  const [mergedInto, setMergedInto] = useState<string | null>(null);

  /** The record is read again (and every list of the resource), so the screen agrees with the server. */
  const refresh = async () => {
    setStale(false);
    await queryClient.invalidateQueries({ queryKey: [latest.current.resource] });
  };

  // a deferred re-read (409, 410 in a sheet) runs when the form goes away, however it closes (Cancel, Escape, a link)
  useEffect(
    () => () => {
      if (staleRef.current) void queryClient.invalidateQueries({ queryKey: [latest.current.resource] });
    },
    [queryClient],
  );

  const fail = (error: unknown, body: B) => {
    if (error instanceof ApiError && latest.current.answers?.(error, body)) {
      // the screen asks its own question: no message, no failure counted, nothing read again
      setNotice(null);
      setLocked(false);
      setMergedInto(null);
      return;
    }
    setFailures((n) => n + 1);
    setNotice(null);
    setLocked(false);
    setMergedInto(null);
    if (!(error instanceof ApiError)) {
      errors.applyProblem({
        title: msg({
          id: 'form.offline',
          message: 'We could not reach the server. Check your connection and press the button again.',
        }),
      });
      return;
    }
    if (isWrongState(error)) {
      if (latest.current.deferRefresh) setStale(true);
      else void refresh();
    }
    if (error.status === 412 && latest.current.refreshOnConflict) {
      void Promise.all([
        refresh(),
        ...(latest.current.also ?? []).map((queryKey) =>
          queryClient.invalidateQueries({ queryKey: [...queryKey] }),
        ),
      ]);
    }
    if (error.fieldErrors.length > 0) {
      const { placed, unplaced } = placeFieldErrors(
        error.fieldErrors,
        latest.current.place,
        latest.current.fieldWords,
      );
      if (Object.keys(placed).length > 0) {
        errors.applyProblem({ errors: placed }, error.status);
        if (unplaced.length > 0) setNotice(unplaced.join(' '));
      } else {
        errors.applyProblem({ title: unplaced.join(' ') }, error.status);
      }
      return;
    }
    // the record is not what the screen shows any more (merged, erased, archived, removed...): read it again
    const removed = error.status === 404 && latest.current.goneOn404 === true;
    if (error.status === 409 || error.status === 410 || removed) {
      if (error.code !== 'request_in_progress') {
        if (latest.current.deferRefresh) setStale(true);
        else void refresh();
      }
    }
    // erased (410) or merged (409 record_merged): the record cannot be changed any more, so the form is read-only
    if (error.status === 410 || removed || error.code === 'record_merged') setLocked(true);
    if (error.code === 'record_merged') setMergedInto(error.mergedInto);
    errors.applyProblem({ title: latest.current.messageFor?.(error) ?? problemMessage(error) }, error.status);
  };

  /** Sends the form. Resolves with the server's `{id, version}`, or null when it was refused or not sent. */
  const submit = async (body: B): Promise<W | null> => {
    if (inFlight.current) return null;
    const { resource, recordId, etag, send } = latest.current;
    const edit = recordId !== undefined && latest.current.precondition !== 'none';
    errors.clear();
    setNotice(null);
    setReloaded(false);
    setLocked(false);
    setMergedInto(null);
    if (edit && !etag) {
      // nothing to check the change against: the contract needs If-Match, so nothing is sent
      fail(new ApiError({ status: 428, code: 'precondition_required' }), body);
      return null;
    }
    inFlight.current = true;
    setPending(true);
    try {
      const key = keys.begin(body);
      let written: W;
      try {
        written = await unwrap(
          await send(body, { idempotencyKey: key, ...(edit && etag ? { ifMatch: etag } : {}) }),
        );
      } catch (error) {
        keys.settle(isUnknownOutcome(error) ? 'unknown' : 'known');
        fail(error, body);
        return null;
      }
      keys.settle('known');
      // the record and every list of this resource are read again: the write answered `{id, version}` only
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [resource] }),
        ...(latest.current.also ?? []).map((queryKey) =>
          queryClient.invalidateQueries({ queryKey: [...queryKey] }),
        ),
      ]);
      return written;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  /**
   * 412: read the record again for its new version. Resolves with what was read (the form puts the latest values
   * into the fields the person did not touch), or null when it could not be read. What the person typed stays.
   */
  const reload = async (): Promise<RecordRead<unknown> | null> => {
    const { resource, recordId } = latest.current;
    if (recordId === undefined) return null;
    setReloading(true);
    try {
      await queryClient.refetchQueries({ queryKey: [resource, recordId], exact: true });
      const read = queryClient.getQueryData<RecordRead<unknown>>([resource, recordId]) ?? null;
      errors.clear();
      setNotice(null);
      setReloaded(true);
      return read;
    } finally {
      setReloading(false);
    }
  };

  /** Forget the last refusal (a dialog that is opened again for another record starts clean). */
  const reset = () => {
    errors.clear();
    setNotice(null);
    setReloaded(false);
    setLocked(false);
    setMergedInto(null);
  };

  return {
    errors,
    reset,
    /** the message for the whole form (a refusal not tied to a field) */
    message: errors.formError ?? notice,
    /** 412: show the Reload button */
    conflict: errors.isConflict,
    pending,
    submit,
    reload,
    reloading,
    /** the record was just read again after a 412: tell the person their typing is kept */
    reloaded,
    /** how many submits were refused so far: a screen moves focus to the message (or the field) each time it grows */
    failures,
    /** a 409 or 410 left the screen out of date: read it again when the sheet closes */
    stale,
    refresh,
    /** 410 (erased) or 409 record_merged: nothing more can be saved, so the form is read-only and only Close is offered */
    locked,
    /** 409 record_merged: where the record went, when the server said */
    mergedInto,
  };
}
