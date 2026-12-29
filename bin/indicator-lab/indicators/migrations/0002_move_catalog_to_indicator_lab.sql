DO $$
BEGIN
    IF to_regclass('indicators.catalog') IS NOT NULL THEN
        ALTER TABLE indicators.catalog SET SCHEMA indicator_lab;
    END IF;
END;
$$;
