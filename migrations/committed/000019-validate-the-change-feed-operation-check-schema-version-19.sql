--! Previous: sha1:b30a259a7e15d9ce08154f88ce020df45efb0b19
--! Hash: sha1:7bea06965336719e7427b7f49ef182d10dca0adc
--! Message: validate the change-feed operation check; schema version 19

-- Write the migration here. Expand/contract only (PADR-025).

-- M1-08 part 2: validate the widened change-feed operation check added NOT VALID in 000018. In its own
-- transaction, VALIDATE takes SHARE UPDATE EXCLUSIVE, which blocks no reads or writes while it scans. Validating
-- an already valid constraint does nothing, so this is repeatable as written.
alter table platform.change_entry validate constraint change_entry_op_check;

create or replace function platform.schema_version() returns integer
  language sql stable parallel safe as 'select 19';
