-- store photos in s3
--
-- New photos live in S3 and the row keeps only the object key. Rows created
-- before this keep their inline data_url and still display.

alter table public.repair_photos add column s3_key text;
alter table public.repair_photos alter column data_url drop not null;
alter table public.repair_photos
  add constraint repair_photos_has_content check (data_url is not null or s3_key is not null);

-- The upload route inserts the row as the signed-in user, so the existing
-- insert policy (owner or the assigned technician) still decides who may add.
grant insert (s3_key) on public.repair_photos to authenticated;
