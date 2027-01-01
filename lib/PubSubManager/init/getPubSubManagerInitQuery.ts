import { tryCatchV2 } from "prostgles-types";
import { version } from "../../../package.json";
import type { DboBuilder } from "../../DboBuilder/DboBuilder";
import { pgp } from "../../DboBuilder/DboBuilderTypes";
import { USER_SESSION_SETTING } from "../../DboBuilder/sessionSettings";
import { CREATE_VALIDATE_SCHEMA_FUNCTION_SQL } from "../../JSONBSchemaValidation/validateJSONBSchemaSQL";
import {
  asValue,
  DELIMITER,
  EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID,
  NOTIF_CHANNEL,
  NOTIF_TYPE,
} from "../PubSubManagerUtils";
import { getDataWatchFunctionQuery } from "./getDataWatchFunctionQuery";

export const DB_OBJ_NAMES = {
  trigger_add_remove_func: "prostgles.trigger_add_remove_func",
  data_watch_func: "prostgles.prostgles_trigger_function",
  data_notification_func: "prostgles.enqueue_data_notification",
  schema_watch_func: "prostgles.schema_watch_func",
  schema_watch_trigger: "prostgles_schema_watch_trigger_new",
  schema_watch_trigger_drop: "prostgles_schema_watch_trigger_new_drop",
} as const;

export const PUBSUB_INIT_LOCK =
  "PERFORM pg_advisory_xact_lock(hashtextextended('prostgles.pubsub.init', 0));";

const PROSTGLES_SCHEMA_EXISTS_QUERY = `
  SELECT 1 
  FROM information_schema.columns 
  WHERE table_schema = 'prostgles'
  AND   table_name   = 'versions'
  AND   column_name   = 'schema_md5'
`;
const PROSTGLES_SCHEMA_VERSION_OK_QUERY = `
  SELECT 1 
  FROM prostgles.versions
  WHERE (string_to_array(version, '.')::int[] > string_to_array(\${version}, '.')::int[])
  OR (string_to_array(version, '.')::int[] = string_to_array(\${version}, '.')::int[])
  AND schema_md5 = \${schema_md5}
`;

const getInitQuery = (debugMode: boolean | undefined) => `
/* ${EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID} */

DO
$do$
BEGIN
        ${PUBSUB_INIT_LOCK}

        /* Recheck after waiting for another initializer. Legacy versions lack schema_md5. */
        IF EXISTS (${PROSTGLES_SCHEMA_EXISTS_QUERY}) THEN
            IF EXISTS (${PROSTGLES_SCHEMA_VERSION_OK_QUERY}) THEN
                RETURN;
            END IF;
        END IF;

        CREATE SCHEMA IF NOT EXISTS prostgles;
        COMMENT ON SCHEMA prostgles IS 'Used by prostgles-server to enable data/schema change tracking through subscribe/sync/watchSchema';

        /* Preserve live registrations and queued changes when upgrading compatible schemas. */
        IF to_regclass('prostgles.data_notifications') IS NULL OR NOT EXISTS (${PROSTGLES_SCHEMA_EXISTS_QUERY}) THEN
            DROP FUNCTION IF EXISTS ${DB_OBJ_NAMES.schema_watch_func}() CASCADE;
            DROP FUNCTION IF EXISTS ${DB_OBJ_NAMES.data_watch_func}() CASCADE;
            DROP FUNCTION IF EXISTS ${DB_OBJ_NAMES.data_notification_func}(TEXT, TEXT);
            DROP FUNCTION IF EXISTS ${DB_OBJ_NAMES.trigger_add_remove_func}() CASCADE;
            DROP TABLE IF EXISTS prostgles.data_notifications, prostgles.app_triggers, prostgles.apps, prostgles.versions CASCADE;
        END IF;

        ${CREATE_VALIDATE_SCHEMA_FUNCTION_SQL}

        CREATE TABLE IF NOT EXISTS prostgles.versions(
          version TEXT PRIMARY KEY,
          schema_md5 TEXT NOT NULL,
          added_at TIMESTAMP NOT NULL DEFAULT now()
        );
        COMMENT ON TABLE prostgles.versions IS 'Stores the prostgles schema creation query hash and package version number to identify when a newer schema needs to be re-created';

        DELETE FROM prostgles.versions;
        INSERT INTO prostgles.versions(version, schema_md5)
        VALUES(${asValue(version)}, \${schema_md5});


        CREATE OR REPLACE FUNCTION prostgles.random_string(length INTEGER DEFAULT 33) RETURNS TEXT AS $$
          DECLARE 
              chars TEXT[] := '{0,1,2,3,4,5,6,7,8,9,A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P,Q,R,S,T,U,V,W,X,Y,Z,a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,q,r,s,t,u,v,w,x,y,z}';
              result TEXT := '';
              i INTEGER := 0;
          BEGIN

            IF length < 0 THEN
                RAISE exception 'Given length cannot be less than 0';
            END IF;

            FOR i IN 1..length LOOP
                result := result || chars[1+random()*(array_length(chars, 1)-1)];
            END LOOP;

            RETURN result;

          END;
        $$ language plpgsql;
        COMMENT ON FUNCTION prostgles.random_string IS 'UUIDs without installing pgcrypto';


        CREATE OR REPLACE FUNCTION prostgles.debug(VARIADIC args TEXT[]) RETURNS VOID AS $$     
          BEGIN

            --PERFORM pg_notify('debug', concat_ws(' ', args));
            IF
                NOT EXISTS (
                    SELECT 1 
                    FROM information_schema.tables 
                    WHERE  table_schema = 'prostgles'
                    AND    table_name   = 'debug'
                )
            THEN
              CREATE TABLE IF NOT EXISTS prostgles.debug(m TEXT);
            END IF;

            INSERT INTO prostgles.debug(m) VALUES(concat_ws(' ', args));

          END;
        $$ LANGUAGE plpgsql;
        COMMENT ON FUNCTION prostgles.debug IS 'Used for internal debugging';


        CREATE OR REPLACE FUNCTION prostgles.user(key text default null)
        RETURNS TEXT AS $$
        DECLARE user_text text;
        DECLARE user_jsonb JSONB = '{}'::JSONB;
        BEGIN
          user_text := current_setting(${asValue(USER_SESSION_SETTING)}, true);
          IF length(user_text) > 0 THEN
            user_jsonb := user_text::JSONB;
          END IF;
        
          IF length(key) > 0 THEN
            RETURN jsonb_extract_path_text(user_jsonb, key);
          END IF;
          RETURN user_jsonb;
        END;
        $$ LANGUAGE plpgsql STABLE PARALLEL SAFE;
        COMMENT ON FUNCTION prostgles."user" IS 'Used for row level security';
 
        CREATE OR REPLACE FUNCTION prostgles.user_id()
        RETURNS UUID AS $$ 
        BEGIN
          RETURN prostgles.user('id')::UUID;
        END;
        $$ LANGUAGE plpgsql STABLE PARALLEL SAFE;
        COMMENT ON FUNCTION prostgles.user_id IS 'Session user id';

        CREATE OR REPLACE FUNCTION prostgles.user_type()
        RETURNS TEXT AS $$ 
        BEGIN
          RETURN prostgles.user('type')::TEXT;
        END;
        $$ LANGUAGE plpgsql STABLE PARALLEL SAFE;
        COMMENT ON FUNCTION prostgles.user_type IS 'Session user type'; 

        CREATE TABLE IF NOT EXISTS prostgles.apps (
          id                  TEXT PRIMARY KEY DEFAULT prostgles.random_string(),
          added               TIMESTAMP DEFAULT NOW(),
          application_name    TEXT,
          watching_schema_tag_names     _TEXT,
          check_frequency_ms  INTEGER NOT NULL  
        );
        COMMENT ON TABLE prostgles.apps IS 'Keep track of prostgles server apps connected to db to combine common triggers. Heartbeat used due to no logout triggers in postgres';

        CREATE UNLOGGED TABLE IF NOT EXISTS prostgles.data_notifications (
          app_id TEXT NOT NULL REFERENCES prostgles.apps(id) ON DELETE CASCADE,
          id BIGINT GENERATED ALWAYS AS IDENTITY,
          payload TEXT NOT NULL,
          PRIMARY KEY (app_id, id)
        );
        COMMENT ON TABLE prostgles.data_notifications IS 'Transient committed data changes polled per app; subscriptions and syncs refresh after reconnection';

        -- Writers need no additional table privileges; condition checks still run as the writer.
        CREATE OR REPLACE FUNCTION ${DB_OBJ_NAMES.data_notification_func}(
          notification_app_id TEXT, notification_payload TEXT
        ) RETURNS VOID AS $$
          INSERT INTO prostgles.data_notifications (app_id, payload)
          -- Lock before inserting so concurrent orphan cleanup can safely remove the app.
          SELECT id, notification_payload FROM prostgles.apps
          WHERE id = notification_app_id
          FOR KEY SHARE;
        $$ LANGUAGE SQL SECURITY DEFINER SET search_path = pg_catalog;

        CREATE TABLE IF NOT EXISTS prostgles.app_triggers (
          /* Stable notification IDs, capped at JavaScript's maximum safe integer. */
          table_condition_id BIGINT GENERATED BY DEFAULT AS IDENTITY (MAXVALUE 9007199254740991) UNIQUE,
          app_id          TEXT NOT NULL,
          table_name      TEXT NOT NULL,
          condition       TEXT NOT NULL,
          condition_hash  TEXT NOT NULL,
          
          /** If defined, will check which columns changed which will then be used in the sub notification logic */
          columns_info    JSONB ,

          /* The view from the root subscription, found in the condition.
              We need this because old_table/new_table data is not reflected in the view inside the AFTER trigger
          */
          related_view_name     TEXT, 
          related_view_def      TEXT, /* view definition */

          inserted        TIMESTAMP NOT NULL DEFAULT NOW(),
          last_used       TIMESTAMP NOT NULL DEFAULT NOW(),
          PRIMARY KEY (app_id, table_name, condition_hash)
        );
        COMMENT ON TABLE prostgles.app_triggers IS 'Tables and conditions that are currently subscribed/synced';


        CREATE OR REPLACE VIEW prostgles.v_triggers AS
        SELECT *
          , (ROW_NUMBER() OVER( ORDER BY table_name, condition ))::text AS id 
        FROM prostgles.app_triggers;
        COMMENT ON VIEW prostgles.v_triggers IS 'Augment trigger table with natural IDs';

        ${getDataWatchFunctionQuery(debugMode)}

        CREATE OR REPLACE FUNCTION ${DB_OBJ_NAMES.trigger_add_remove_func}() RETURNS TRIGGER 
        AS $$

            DECLARE
                affected_table TEXT;
                operation RECORD;
                trigger_name TEXT;
                legacy_name NAME;
                existing_trigger RECORD;
                start_time BIGINT := EXTRACT(EPOCH FROM now()) * 1000;
            BEGIN
                FOR affected_table IN SELECT DISTINCT table_name FROM changed_rows ORDER BY table_name
                LOOP
                    /* Recheck committed trigger state after concurrent registrations or removals. */
                    PERFORM pg_advisory_xact_lock(hashtextextended('prostgles.app_triggers.' || affected_table, 0));
                    IF TG_OP = 'DELETE' AND EXISTS (
                        SELECT 1 FROM prostgles.app_triggers WHERE table_name = affected_table
                    ) THEN
                        CONTINUE;
                    END IF;

                    FOR operation IN
                        SELECT * FROM (VALUES
                            ('insert', 'NEW TABLE AS new_table'),
                            ('update', 'OLD TABLE AS old_table NEW TABLE AS new_table'),
                            ('delete', 'OLD TABLE AS old_table')
                        ) AS operations(action, transition_tables)
                    LOOP
                        /* Keep existing names unless PostgreSQL would truncate the operation suffix. */
                        trigger_name := concat_ws('_', 'prostgles_triggers', affected_table, operation.action);
                        legacy_name := trigger_name::name;
                        IF trigger_name <> legacy_name::text THEN
                            trigger_name := concat_ws('_', 'prostgles_triggers', md5(affected_table), operation.action);
                        END IF;

                        /* A rename keeps the original trigger name. For truncated legacy names,
                           match the relation and transition tables to distinguish shared prefixes. */
                        FOR existing_trigger IN
                            SELECT tgrelid::regclass AS target_table, tgname, tgenabled
                            FROM pg_catalog.pg_trigger
                            WHERE tgfoid = '${DB_OBJ_NAMES.data_watch_func}()'::regprocedure
                            AND (TG_OP <> 'DELETE' OR tgenabled <> 'D')
                            AND (
                                (tgname = trigger_name AND (TG_OP = 'DELETE' OR tgrelid = to_regclass(affected_table)))
                                OR (
                                    tgname = legacy_name AND tgrelid = to_regclass(affected_table)
                                    AND (tgnewtable IS NOT NULL) = (operation.action <> 'delete')
                                    AND (tgoldtable IS NOT NULL) = (operation.action <> 'insert')
                                )
                            )
                        LOOP
                            IF TG_OP = 'DELETE' THEN
                                BEGIN
                                    EXECUTE format('ALTER TABLE %s DISABLE TRIGGER %I', existing_trigger.target_table, existing_trigger.tgname);
                                EXCEPTION WHEN insufficient_privilege THEN
                                    /* TRIGGER grants allow registration, but only owners can disable triggers. */
                                    RAISE NOTICE 'Leaving trigger % on % enabled: %', existing_trigger.tgname, existing_trigger.target_table, SQLERRM;
                                END;
                            ELSIF existing_trigger.tgenabled <> 'O' THEN
                                EXECUTE format('ALTER TABLE %s ENABLE TRIGGER %I', affected_table, existing_trigger.tgname);
                            END IF;
                        END LOOP;

                        IF TG_OP = 'INSERT' AND NOT FOUND THEN
                            EXECUTE format(
                                $q$
                                    /* ${EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID} */
                                    CREATE TRIGGER %1$I
                                    AFTER %3$s ON %2$s
                                    REFERENCING %4$s
                                    FOR EACH STATEMENT EXECUTE PROCEDURE ${DB_OBJ_NAMES.data_watch_func}();
                                $q$,
                                trigger_name, affected_table, operation.action, operation.transition_tables
                            );
                        END IF;
                    END LOOP;
                END LOOP;

                /* Each app caches only its own triggers. Locking unrelated app rows can deadlock orphan cleanup. */
                PERFORM ${DB_OBJ_NAMES.data_notification_func}(
                  app_id,
                  concat_ws(
                    ${asValue(DELIMITER)},
                    ${asValue(NOTIF_TYPE.data_trigger_change)},
                    json_build_object(
                      'TG_OP', TG_OP,
                      'duration', (EXTRACT(EPOCH FROM now()) * 1000) - start_time,
                      'query', ${debugMode ? "LEFT(current_query(), 400)" : "'Only shown in debug mode'"}
                    )
                  )
                )
                FROM (SELECT DISTINCT app_id FROM changed_rows) affected_apps;

                RETURN NULL;
            END;

        $$ LANGUAGE plpgsql;
        COMMENT ON FUNCTION ${DB_OBJ_NAMES.trigger_add_remove_func} IS 'Used to add/remove table watch triggers concurrently ';

        DROP TRIGGER IF EXISTS prostgles_triggers_insert ON prostgles.app_triggers;
        CREATE TRIGGER prostgles_triggers_insert
        AFTER INSERT ON prostgles.app_triggers
        REFERENCING NEW TABLE AS changed_rows
        FOR EACH STATEMENT EXECUTE PROCEDURE ${DB_OBJ_NAMES.trigger_add_remove_func}();
      
        DROP TRIGGER IF EXISTS prostgles_triggers_delete ON prostgles.app_triggers;
        CREATE TRIGGER prostgles_triggers_delete
        AFTER DELETE ON prostgles.app_triggers
        REFERENCING OLD TABLE AS changed_rows
        FOR EACH STATEMENT EXECUTE PROCEDURE ${DB_OBJ_NAMES.trigger_add_remove_func}();
      

        CREATE OR REPLACE FUNCTION ${DB_OBJ_NAMES.schema_watch_func}() RETURNS event_trigger AS $$
            
            DECLARE curr_query TEXT := '';                                       
            DECLARE app RECORD;
            DECLARE objects_changed BOOLEAN := false;   
            
            BEGIN

                IF TG_event = 'ddl_command_end' THEN
                  objects_changed := EXISTS (
                    SELECT * 
                    FROM pg_event_trigger_ddl_commands()
                  );
                END IF;
                IF TG_event = 'sql_drop' THEN
                  objects_changed := EXISTS (
                    SELECT * 
                    FROM pg_event_trigger_dropped_objects()
                  );
                END IF;
    
                /* 
                  This event trigger will outlive a prostgles app instance. 
                  Must ensure it only fires if an app instance is running  
                */
                IF
                  objects_changed 
                  AND EXISTS (
                    SELECT 1 
                    FROM information_schema.tables 
                    WHERE  table_schema = 'prostgles'
                    AND    table_name   = 'apps'
                  )          
                THEN

                    SELECT LEFT(COALESCE(current_query(), ''), 5000)
                    INTO curr_query;
                    
                    FOR app IN 
                      SELECT * 
                      FROM prostgles.apps 
                      WHERE tg_tag = ANY(watching_schema_tag_names)
                      AND curr_query NOT ILIKE '%${EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID}%'
                    LOOP
                      PERFORM pg_notify( 
                        ${asValue(NOTIF_CHANNEL.preffix)} || app.id, 
                        LEFT(concat_ws(
                          ${asValue(DELIMITER)}, 
                          ${asValue(NOTIF_TYPE.schema)}, 
                          tg_tag , 
                          TG_event, 
                          ${debugMode ? "curr_query" : "'Only shown in debug mode'"}
                        ), 7999/4)
                      );
                    END LOOP;

                END IF;

            END;
        $$ LANGUAGE plpgsql;
        COMMENT ON FUNCTION ${DB_OBJ_NAMES.schema_watch_func} IS 'Prostgles internal function used to notify when schema has changed';

END
$do$;
`;

/**
 * Initialize the prostgles schema and functions needed for realtime data and schema changes
 * undefined returned if the database contains the apropriate prostgles schema
 */
export const getPubSubManagerInitQuery = async function (
  this: DboBuilder,
): Promise<string | undefined> {
  const db = this.prostgles.dbForSchema;
  if (!db) throw new Error("Schema database connection is not initialized");
  const initQuery = getInitQuery(this.prostgles.opts.DEBUG_MODE);
  const { schema_md5 = "none" } = await db.oneOrNone("SELECT md5($1) as schema_md5", [
    initQuery.trim(),
  ]);
  const query = pgp.as.format(initQuery, { schema_md5, version });
  const existingSchema = await db.any(PROSTGLES_SCHEMA_EXISTS_QUERY);
  if (!existingSchema.length) {
    console.log("getPubSubManagerInitQuery: No prostgles.versions table found. Creating...");
    return query;
  }
  const { data: existingSchemaVersions } = await tryCatchV2(async () => {
    const existingSchemaVersions = await db.any(PROSTGLES_SCHEMA_VERSION_OK_QUERY, {
      schema_md5,
      version,
    });
    return existingSchemaVersions;
  });
  if (!existingSchemaVersions?.length) {
    console.log("getPubSubManagerInitQuery: Upgrading prostgles schema...");
    return query;
  }

  return undefined;
};
