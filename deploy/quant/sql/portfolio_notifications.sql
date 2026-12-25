-- Optional deployment migration. Run only on the reviewed source schema(s).
-- Payload is account identity only; existing account-scoped API reads supply the data.
BEGIN;
CREATE OR REPLACE FUNCTION omb_portfolio_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE account_key text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        account_key := CASE WHEN TG_TABLE_NAME = 'accounts' THEN to_jsonb(OLD)->>'id'
                            ELSE to_jsonb(OLD)->>'account_id' END;
    ELSE
        account_key := CASE WHEN TG_TABLE_NAME = 'accounts' THEN to_jsonb(NEW)->>'id'
                            ELSE to_jsonb(NEW)->>'account_id' END;
    END IF;
    IF account_key IS NOT NULL THEN
        PERFORM pg_notify('omb_portfolio_changed', account_key);
    END IF;
    IF TG_OP = 'UPDATE' AND TG_TABLE_NAME <> 'accounts'
       AND to_jsonb(OLD)->>'account_id' IS DISTINCT FROM account_key THEN
        PERFORM pg_notify('omb_portfolio_changed', to_jsonb(OLD)->>'account_id');
    END IF;
    RETURN NULL;
END;
$$;
DO $$
DECLARE source_table text;
BEGIN
    FOREACH source_table IN ARRAY ARRAY[
        'accounts','orders','trades','positions','account_asset_snapshots',
        'binance_account_snapshots','hyperliquid_positions',
        'hyperliquid_account_snapshots','hyperliquid_trades','agent_runs'
    ] LOOP
        IF to_regclass(format('%I.%I', current_schema(), source_table)) IS NOT NULL THEN
            EXECUTE format('DROP TRIGGER IF EXISTS omb_portfolio_notify ON %I.%I', current_schema(),source_table);
            EXECUTE format('CREATE TRIGGER omb_portfolio_notify AFTER INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION omb_portfolio_changed()', current_schema(),source_table);
        END IF;
    END LOOP;
END;
$$;
COMMIT;
