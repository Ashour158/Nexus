-- Replace just the obsolete top-level key, retaining custom conditions and order.
UPDATE "Stage" s
SET "requiredFields" = (
  SELECT jsonb_agg(CASE WHEN item = '"closeDate"'::jsonb THEN '"expectedCloseDate"'::jsonb ELSE item END ORDER BY ord)
  FROM jsonb_array_elements(s."requiredFields") WITH ORDINALITY AS req(item, ord)
  WHERE item <> '"closeDate"'::jsonb OR NOT (s."requiredFields" ? 'expectedCloseDate')
)
WHERE jsonb_typeof(s."requiredFields") = 'array' AND s."requiredFields" ? 'closeDate';
