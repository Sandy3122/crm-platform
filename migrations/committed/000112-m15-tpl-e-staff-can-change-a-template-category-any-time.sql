--! Previous: sha1:72e019d7a1c4d42ae33b164321d58f692a3e7c8f
--! Hash: sha1:e1d1a45ff2545f8ae8832e5b8d4809f30c3bba8f
--! Message: M15-TPL-E staff can change a template category any time

-- Write the migration here. Expand/contract only (PADR-025).

----------------------------------------------------------------------------------------------
-- M15-TPL-E (owner, 2027-01-01): staff may change a WhatsApp template's platform category at any time, not only while
-- it awaits one. Since M15-TPL the sync gives every template WhatsApp's own category at once, so the old rule of
-- 000039 block 12e (a change only while `awaiting_platform_category`) left the "Category in the CRM" picker working on
-- no row. The effective category stays the generated column of 000010 (the stricter of the platform category and
-- Meta's), so a template Meta calls MARKETING is effective marketing whatever staff choose. The other rule of the
-- guard stays: the flag only goes from true to false. `create or replace` of the same function (same language and
-- settings, same trigger), so it is idempotent and the running release, which only ever changes the category of an
-- awaiting row, works with it unchanged.
----------------------------------------------------------------------------------------------
create or replace function inbound.whatsapp_template_category_guard() returns trigger
  language plpgsql as $$
begin
  if new.awaiting_platform_category and not old.awaiting_platform_category then
    raise exception 'a template cannot be put back to awaiting its category' using errcode = '23514';
  end if;
  return new;
end
$$;
