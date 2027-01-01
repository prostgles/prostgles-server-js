import { strict as assert } from "node:assert";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import prostgles, { type ProstglesInitOptions } from "prostgles-server";
import { getConnectionDetails } from "prostgles-server/dist/DboBuilder/runSql/getAdminClient";
import { Prostgles, type DB } from "prostgles-server/dist/Prostgles";
import { deleteApp } from "prostgles-server/dist/PubSubManager/deleteOrphanedTriggers";
import { Server } from "socket.io";
import type prostglesClient from "../client/node_modules/prostgles-client";
import type { SubscribeParams } from "prostgles-types";
import { DELIMITER, NOTIF_TYPE } from "prostgles-server/dist/PubSubManager/PubSubManagerUtils";
import type { DBHandlerServerInternal } from "./serverTypes";

export const testSubscriptionNotifications = async (db: DB, dbo: DBHandlerServerInternal) => {
  await test("startup without realtime needs no access to prostgles.apps", async (t) => {
    await dbo.items!.dboBuilder.getPubSubManager();
    const role = `notification_reader_${process.pid}`;
    await db.none(
      `CREATE ROLE $1~;
       GRANT USAGE ON SCHEMA prostgles TO $1~;
       GRANT SELECT ON prostgles.data_notifications TO $1~`,
      [role],
    );
    t.after(() => db.none("DROP OWNED BY $1~; DROP ROLE $1~", [role]));
    assert(typeof db.$cn === "object");
    const dbConnection = { ...db.$cn, options: `-c role=${role}` };
    const reader = await prostgles({ dbConnection, disableRealtime: true, onReady: () => {} });
    try {
      await reader._db.one(`
        SELECT 1 WHERE has_table_privilege('prostgles.data_notifications', 'SELECT')
        AND NOT has_table_privilege('prostgles.apps', 'SELECT')
      `);
    } finally {
      await reader.destroy();
    }
  });

  await test("shutdown isolates long table names and retries timed-out cleanup", async (t) => {
    const manager = await dbo.items!.dboBuilder.getPubSubManager();
    const prefix = "subscription_tables_sharing_a_long_name_prefix_";
    const blockedTable = prefix + "blocked";
    const freeTable = prefix + "free";
    await db.none("CREATE TABLE $1~ (id int PRIMARY KEY); CREATE TABLE $2~ (id int PRIMARY KEY)", [
      blockedTable,
      freeTable,
    ]);
    t.after(() => db.none("DROP TABLE $1~, $2~", [blockedTable, freeTable]));
    const server = new Prostgles({ dbConnection: db.$cn, onReady: () => {} });
    const instance = await server.init(() => {}, { type: "init" });
    t.after(async () => {
      await instance.destroy();
    });
    for (const tableName of [blockedTable, freeTable]) {
      await instance.db[tableName]!.subscribe!({}, { skipFirst: true }, () => {});
    }
    await db.tx(async (holder) => {
      await holder.none("LOCK TABLE $1~ IN ROW EXCLUSIVE MODE", [blockedTable]);
      await assert.rejects(
        Promise.race([instance.destroy(), delay(3000, undefined, { ref: false })]),
        AggregateError,
      );
      await holder.one(
        `SELECT 1 FROM prostgles.apps JOIN prostgles.app_triggers ON app_id = id
         WHERE id = $1 AND table_name = $2`,
        [server.appId, blockedTable],
      );
      const enabledTriggers = await holder.any<{ table_name: string; count: number }>(
        `SELECT tgrelid::regclass::text AS table_name, count(*)::int FROM pg_trigger
         WHERE tgrelid IN ($1::regclass, $2::regclass) AND tgenabled = 'O' GROUP BY tgrelid`,
        [blockedTable, freeTable],
      );
      assert.deepEqual(enabledTriggers, [{ table_name: blockedTable, count: 3 }]);
      /* The next writer must not upgrade its table lock to clean up the dead app. */
      await db.tx((writer) =>
        writer.none("SET LOCAL lock_timeout = '1s'; INSERT INTO $1~ VALUES (1)", [blockedTable]),
      );
    });
    const checkInterval = manager.appCheckFrequencyMS;
    manager.appCheckFrequencyMS = 100;
    t.after(() => {
      manager.appCheckFrequencyMS = checkInterval;
    });
    await waitFor(
      () =>
        db.one<boolean>(
          `SELECT NOT EXISTS (
            SELECT 1 FROM pg_trigger WHERE tgrelid = $1::regclass AND tgenabled <> 'D'
          ) AND NOT EXISTS (SELECT 1 FROM prostgles.apps WHERE id = $2) AS cleaned`,
          [blockedTable, server.appId],
          ({ cleaned }) => cleaned,
        ),
      "Orphaned triggers stayed enabled after the writer released its lock",
    );
    await db.none("SELECT 1 FROM prostgles.app_triggers WHERE app_id = $1", [server.appId]);
  });

  await test("shutdown handles concurrent subscriptions and renamed tables", async (t) => {
    const items = dbo.items!;
    await items.dboBuilder.getPubSubManager();
    await db.none("CREATE TABLE shutdown_items (id int PRIMARY KEY)");
    const server = new Prostgles({ dbConnection: db.$cn, onReady: () => {} });
    const instance = await server.init(() => {}, { type: "init" });
    t.after(async () => {
      await instance.destroy();
      await db.none("DROP TABLE IF EXISTS shutdown_items, renamed_shutdown_items");
    });
    await instance.db.items!.subscribe!({}, { skipFirst: true }, () => {});
    await instance.db.shutdown_items!.subscribe!({}, { skipFirst: true }, () => {});
    await db.none("ALTER TABLE shutdown_items RENAME TO renamed_shutdown_items");

    const filter = { name: "subscribed-during-shutdown" };
    let received = false;
    const { shutdown, subscription } = await db.tx(async (writer) => {
      /* Hold the last subscriber's DISABLE TRIGGER until a second app is registering. */
      await writer.none("LOCK TABLE items IN ROW EXCLUSIVE MODE");
      const shutdown = instance.destroy();
      await waitFor(
        () =>
          writer
            .oneOrNone("SELECT 1 FROM pg_locks WHERE relation = 'items'::regclass AND NOT granted")
            .then(Boolean),
        "Shutdown did not wait for the writer",
      );
      const subscription = items.subscribe(filter, { skipFirst: true }, ([item]) => {
        received = item?.name === filter.name;
      });
      await waitFor(
        () =>
          writer
            .oneOrNone("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")
            .then(Boolean),
        "Subscription did not wait for shutdown",
      );
      return { shutdown, subscription };
    });
    const [, handle] = await Promise.all([shutdown, subscription]);
    t.after(async () => {
      await handle.unsubscribe();
      await items.delete(filter);
    });
    await db.none("SELECT 1 FROM prostgles.apps WHERE id = $1", [server.appId]);
    await db.none("SELECT 1 FROM prostgles.app_triggers WHERE app_id = $1", [server.appId]);
    await db.none(
      "SELECT 1 FROM pg_trigger WHERE tgrelid = 'renamed_shutdown_items'::regclass AND tgenabled <> 'D'",
    );
    await items.insert(filter);
    await waitFor(() => received, "The surviving app missed the insert");
  });

  await test("registering a subscription does not deadlock orphan cleanup", async (t) => {
    const items = dbo.items!;
    const existing = await items.subscribe({}, { skipFirst: true }, () => {});
    const filter = { name: "register-during-orphan-cleanup" };
    t.after(async () => {
      await existing.unsubscribe();
      await items.delete(filter);
    });
    const orphan = await addOrphanSubscription(db, "items");
    t.after(orphan.cleanup);
    /* A writer and a new subscription must finish even while cleanup can't delete the orphan. */
    await db.tx(async (holder) => {
      await holder.one("SELECT 1 FROM prostgles.app_triggers WHERE app_id = $1 FOR UPDATE", [
        orphan.appId,
      ]);
      await db.tx((writer) =>
        writer.none("SET LOCAL lock_timeout = '1s'; INSERT INTO items (name) VALUES ($1)", [
          filter.name,
        ]),
      );
      const subscription = await items.subscribe(filter, { skipFirst: true }, () => {});
      t.after(subscription.unsubscribe);
    });
  });

  await test("duplicate view subscriptions reject during trigger registration", async (t) => {
    const view = dbo.v_items!;
    const manager = await view.dboBuilder.getPubSubManager();
    const onData = () => {};
    const subscribe = () => view.subscribe({}, {}, onData);
    t.mock.method(
      manager,
      "addTrigger",
      async () => {
        await assert.rejects(subscribe(), {
          message: "An identical subscription is still being registered",
        });
        throw new Error("Trigger registration failed");
      },
      { times: 1 },
    );
    await assert.rejects(subscribe(), { message: "Trigger registration failed" });
    assert(!manager.subs.some((sub) => sub.onData === onData));
  });

  await test("unsubscribing from two tables lets a writer lock them in reverse order", async () => {
    const items = await dbo.items!.subscribe({}, {}, () => {});
    const rec = await dbo.rec!.subscribe({}, {}, () => {});
    await db.tx(async (writer) => {
      await writer.none("LOCK TABLE rec IN ROW EXCLUSIVE MODE");
      await items.unsubscribe();
      await rec.unsubscribe();
      await waitFor(
        () =>
          writer.one<boolean>(
            `SELECT EXISTS (
              SELECT 1 FROM pg_locks WHERE relation = 'rec'::regclass
              AND mode = 'ShareRowExclusiveLock' AND NOT granted
            )`,
            [],
            ({ exists }) => exists,
          ),
        "Subscription cleanup did not wait for the writer on rec",
      );
      await writer.none("LOCK TABLE items IN ROW EXCLUSIVE MODE NOWAIT");
    });
    await waitFor(
      () =>
        db.one<boolean>(
          `SELECT NOT EXISTS (
            SELECT 1 FROM prostgles.app_triggers WHERE table_name IN ('items', 'rec')
            AND app_id = split_part(current_setting('application_name'), ' ', 2)
          ) AS cleaned`,
          [],
          ({ cleaned }) => cleaned,
        ),
      "Unsubscribed tables still have trigger registrations",
    );
  });

  await test(
    "subscription notifications survive upgrades, rollbacks and out-of-order commits across apps",
    { timeout: 15_000 },
    async (context) => {
      /* The full INSERT trigger name is exactly 63 bytes. */
      const schema = "subscription_notification_e2e";
      const tableName = `${schema}.records` as const;
      const retryPayload = `${NOTIF_TYPE.data_trigger_change}${DELIMITER}retry-test`;
      let notificationAttempts = 0;
      await db.none(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.records (id int PRIMARY KEY)`);
      const createInstance = () =>
        prostgles<{
          [tableName]: {
            columns: { id: number };
          };
        }>({
          dbConnection: getConnectionDetails(db) as unknown as ProstglesInitOptions["dbConnection"],
          schemaFilter: { [schema]: 1 },
          onReady: () => {},
          onLog: (event) => {
            if (
              event.type === "syncOrSub" &&
              event.command === "notifListener" &&
              event.dataArr.join(DELIMITER) === retryPayload &&
              ++notificationAttempts === 1
            ) {
              throw new Error("Transient notification failure");
            }
          },
        });
      const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
      const appIds: string[] = [];
      const notificationConnection = await db.connect({ direct: true });
      let notifyCount = 0;
      notificationConnection.client.on("notification", () => notifyCount++);
      const deliveries: string[][] = [[], []];
      const waitForBothApps = (expectedIds: string) =>
        waitFor(
          () => deliveries.every((received) => received.includes(expectedIds)),
          `Missing subscription state ${expectedIds}`,
        );
      try {
        for (const received of deliveries) {
          if (instances.length === 1) {
            await db.one("SELECT 1 FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2", [
              tableName,
              `prostgles_triggers_${tableName}_insert`,
            ]);
            /* Force the second server to upgrade the schema with the first still subscribed. */
            await db.none("UPDATE prostgles.versions SET schema_md5 = 'outdated'");
          }
          const instance = await createInstance();
          instances.push(instance);
          const app = await instance._db.one<{ id: string }>(
            "SELECT split_part(current_setting('application_name'), ' ', 2) AS id",
          );
          appIds.push(app.id);
          await notificationConnection.none("LISTEN $1~", [`prostgles_${app.id}`]);
          await instance.db[tableName].subscribe(
            {},
            { orderBy: { id: 1 }, limit: null },
            (rows) => {
              received.push(rows.map(({ id }) => id).join(","));
            },
          );
        }
        await waitForBothApps("");
        assert.equal(
          await db.one(
            "SELECT relpersistence FROM pg_class WHERE oid = 'prostgles.data_notifications'::regclass",
            [],
            ({ relpersistence }: { relpersistence: string }) => relpersistence,
          ),
          "u",
          "The notification queue must be unlogged",
        );
        await db.tx(async (slowTransaction) => {
          await slowTransaction.none(`INSERT INTO ${schema}.records VALUES (1)`);
          // This higher queue ID commits and is consumed before the lower one.
          await db.none(`INSERT INTO ${schema}.records VALUES (2)`);
          await waitForBothApps("2");
          assert(deliveries.every((received) => received.length === 2));
        });
        await waitForBothApps("1,2");

        const rollbackError = new Error("Roll back subscription write");
        await assert.rejects(
          db.tx(async (transaction) => {
            // A writer that could call pg_notify must not need queue table privileges.
            const writerRole = `subscription_notifications_writer_${process.pid}`;
            await transaction.none(`
              CREATE ROLE ${writerRole};
              GRANT USAGE ON SCHEMA ${schema}, prostgles TO ${writerRole};
              GRANT SELECT ON prostgles.v_triggers TO ${writerRole};
              GRANT INSERT ON ${tableName} TO ${writerRole};
              SET LOCAL ROLE ${writerRole};
            `);
            await transaction.none(`INSERT INTO ${schema}.records VALUES (3)`);
            throw rollbackError;
          }),
          rollbackError,
        );
        await delay(150);
        assert(deliveries.every((received) => received.length === 3));

        await context.test(
          "retries failed notifications and delivers the remaining batch",
          async () => {
            await db.tx((transaction) =>
              transaction.none(
                `
              INSERT INTO prostgles.data_notifications (app_id, payload) VALUES ($1, $2), ($1, $2);
              INSERT INTO ${tableName} VALUES (3);
            `,
                [appIds[0], retryPayload],
              ),
            );
            await waitForBothApps("1,2,3");
            await waitFor(() => notificationAttempts === 2, "Failed notification was not retried");
          },
        );

        await context.test("orphan cleanup does not abort concurrent writes", async () => {
          const orphan = await addOrphanSubscription(db, tableName);
          let concurrentWrite: Promise<unknown> | undefined;
          try {
            await db.tx(async (transaction) => {
              /* Hold the app deletion uncommitted while a writer tries to enqueue a change. */
              await transaction.none(`INSERT INTO ${tableName} VALUES (4)`);
              await transaction.none("DELETE FROM prostgles.apps WHERE id = $1", [orphan.appId]);
              concurrentWrite = db
                .none(`INSERT INTO ${tableName} VALUES (5) /* subscription orphan cleanup */`)
                .then(
                  () => undefined,
                  (error: unknown) => error,
                );
              await waitFor(
                () =>
                  db
                    .one<{ waiting: boolean }>(
                      `
                  SELECT EXISTS (
                    SELECT 1 FROM pg_stat_activity
                    WHERE datname = current_database()
                    AND query LIKE 'INSERT%subscription orphan cleanup%'
                    AND wait_event_type = 'Lock'
                  ) AS waiting
                `,
                    )
                    .then(({ waiting }) => waiting),
                "Concurrent write did not wait for orphan cleanup",
              );
            });
            assert.equal(await concurrentWrite, undefined);
            await waitForBothApps("1,2,3,4,5");
            assert.equal(
              await db.one(
                "SELECT count(*)::int AS count FROM prostgles.data_notifications WHERE app_id = $1",
                [orphan.appId],
                ({ count }: { count: number }) => count,
              ),
              0,
              "Deleted apps must not retain notifications",
            );
          } finally {
            await concurrentWrite;
            await orphan.cleanup();
          }
        });

        // More than one poll batch must drain completely, including after a rollback.
        await db.tx(async (transaction) => {
          for (let id = 6; id <= 1006; id++) {
            await transaction.none(`INSERT INTO ${schema}.records VALUES ($1)`, [id]);
          }
        });
        await waitForBothApps(Array.from({ length: 1006 }, (_, index) => index + 1).join(","));
        await waitFor(
          () =>
            db
              .one<{ count: number }>(
                "SELECT count(*)::int AS count FROM prostgles.data_notifications WHERE app_id = ANY($1)",
                [appIds],
              )
              .then(({ count }) => count === 0),
          "Subscription notification batches did not drain",
        );
        assert.equal(notifyCount, 0, "Subscriptions must not issue PostgreSQL NOTIFY");
      } finally {
        await notificationConnection.done();
        await Promise.all(instances.map((instance) => instance.destroy()));
        await db.none(
          `
          DELETE FROM prostgles.app_triggers WHERE app_id = ANY($1);
          DELETE FROM prostgles.apps WHERE id = ANY($1);
          DROP SCHEMA ${schema} CASCADE;
        `,
          [appIds],
        );
      }
    },
  );

  await test(
    "subscription notifications recover subscriptions and syncs after orphan cleanup and reconnection",
    { timeout: 20_000 },
    async (context) => {
      const schema = "subscription_reconnect_test";
      const tableName = "subscription_reconnect_test.records";
      const http = createServer();
      const io = new Server(http);
      let failRefresh = false;
      let failedRefreshes = 0;
      await db.none(`
        CREATE SCHEMA ${schema};
        CREATE TABLE ${tableName} (id int PRIMARY KEY, last_updated int NOT NULL);
        INSERT INTO ${tableName} VALUES (1, 1);
      `);
      const server = new Prostgles({
        dbConnection: getConnectionDetails(db) as unknown as ProstglesInitOptions["dbConnection"],
        schemaFilter: { [schema]: 1 },
        io,
        publish: "*",
        auth: {
          sidKeyName: "token",
          getUser: (sid) => {
            if (!sid) return;
            const user = { id: sid, type: "test" };
            return { user, clientUser: user };
          },
          findUser: () => undefined,
        },
        tableConfig: {
          [tableName]: {
            syncConfig: { id_fields: ["id"], synced_field: "last_updated" },
          },
        },
        onReady: () => {},
        onLog: (event) => {
          if (failRefresh && event.type === "syncOrSub" && event.command === "refreshTriggers") {
            failRefresh = false;
            failedRefreshes++;
            throw new Error("Transient reconnect refresh failure");
          }
        },
      });
      const instance = await server.init(() => {}, { type: "init" });
      const connectClient = createRequire(path.resolve("../client/package.json"))(
        "prostgles-client",
      ).default as typeof prostglesClient;
      let client: Awaited<ReturnType<typeof connectClient>> | undefined;
      const received = { subscription: 0, sync: 0 };
      const lifecycle = new EventEmitter();
      let unsubscribeChannel: string | undefined;
      try {
        http.listen(0, "127.0.0.1");
        await once(http, "listening");
        const address = http.address();
        assert(address && typeof address === "object");
        client = await connectClient({
          endpoint: `http://127.0.0.1:${address.port}`,
          onDebug: (event) => {
            if (event.type === "subscriptions") {
              if (event.command === "reAttachAll.start") {
                const [subscription] = event.subscriptions.values();
                unsubscribeChannel = subscription?.unsubChannel;
              }
              lifecycle.emit(event.command);
            }
          },
          socketOptions: {
            path: "/socket.io",
            transports: ["websocket"],
            reconnection: false,
            query: { token: "reconnect-test" },
          },
        });
        /* Short subscription params stay readable; long params use a bounded channel name. */
        const manager = await server.dboBuilder.getPubSubManager();
        const channelPrefix = `${manager.socketChannelPrefix}.${tableName}.`;
        const shortSubscription = await client.db[tableName]!.subscribe!({}, {}, () => {});
        assert.equal(manager.subs.at(-1)?.channel_name, `${channelPrefix}{}.{}.m.sub`);
        await shortSubscription.unsubscribe();
        const connectedClient = client;
        const subscribe = connectedClient.db[tableName]!.subscribe!;
        await context.test(
          "subscription options have independent channels and cleanup",
          async (t) => {
            const errors = t.mock.method(console, "error");
            const options: SubscribeParams[] = [
              {},
              { throttle: 0 },
              { throttle: 20 },
              { skipFirst: true },
            ];
            const subscriptions = await Promise.all(
              options.map(async (params) => {
                const versions: number[] = [];
                const handle = await subscribe({}, params, ([row]) => {
                  versions.push(Number(row?.last_updated));
                });
                return { handle, versions, params };
              }),
            );
            assert.equal(manager.subs.length, options.length);
            assert.equal(
              new Set(manager.subs.map(({ channel_name }) => channel_name)).size,
              options.length,
            );
            await waitFor(
              () =>
                subscriptions.every(
                  ({ versions, params }) => params.skipFirst || versions.at(-1) === 1,
                ),
              "Initial data missing for independent subscriptions",
            );
            assert(
              subscriptions
                .filter(({ params }) => params.skipFirst)
                .every(({ versions }) => !versions.length),
            );
            const [removed, ...active] = subscriptions;
            assert(removed);
            await removed.handle.unsubscribe();
            await db.none(`UPDATE ${tableName} SET last_updated = 2`);
            await waitFor(
              () => active.every(({ versions }) => versions.at(-1) === 2),
              "Unsubscribing one option set stopped another subscription",
            );
            assert.deepEqual(removed.versions, [1]);
            await Promise.all(active.map(({ handle }) => handle.unsubscribe()));
            assert.equal(manager.subs.length, 0);
            assert.equal(errors.mock.callCount(), 0);
            await db.none(`UPDATE ${tableName} SET last_updated = 1`);
          },
        );

        await context.test(
          "schema refresh, cleanup and reconnect preserve one socket subscription",
          async (t) => {
            const errors = t.mock.method(console, "error");
            const registrations = t.mock.method(manager, "addSub");
            const removals = t.mock.method(manager, "removeSubscription");
            const originalListener = t.mock.fn();
            const original = await subscribe({}, {}, originalListener);
            await waitFor(
              () => originalListener.mock.callCount() > 0,
              "Initial subscription data missing",
            );
            const serverSocket = io.sockets.sockets.get(connectedClient.socket.id!);
            assert(serverSocket);
            let resumeUnsubscribe: (() => void) | undefined;
            const removalReceived = new Promise<void>((resolve) => {
              serverSocket.use(([channel], next) => {
                if (channel === unsubscribeChannel && !resumeUnsubscribe) {
                  resumeUnsubscribe = next;
                  resolve();
                } else {
                  next();
                }
              });
            });
            const refreshFinished = once(lifecycle, "reAttachAll.end");
            await server.pushSocketSchema(serverSocket);
            await removalReceived;
            let replacementVersion = 0;
            const replacementListener = t.mock.fn<Parameters<typeof subscribe>[2]>(([row]) => {
              replacementVersion = Number(row?.last_updated);
            });
            const replacement = original
              .unsubscribe()
              .then(() => subscribe({}, {}, replacementListener));
            assert(resumeUnsubscribe);
            resumeUnsubscribe();
            const [active] = await Promise.all([replacement, refreshFinished]);
            await waitFor(() => replacementVersion === 1, "Replacement subscription data missing");
            assert.equal(registrations.mock.callCount(), 2);
            assert.equal(removals.mock.callCount(), 1);
            assert.equal(manager.subs.length, 1);
            const originalDeliveries = originalListener.mock.callCount();

            const disconnected = once(serverSocket, "disconnect");
            connectedClient.socket.disconnect();
            await disconnected;
            replacementVersion = 0;
            const reconnectFinished = once(lifecycle, "reAttachAll.end");
            connectedClient.socket.connect();
            await reconnectFinished;
            await waitFor(() => replacementVersion === 1, "Reconnected subscription data missing");
            assert.equal(registrations.mock.callCount(), 3);
            assert.equal(removals.mock.callCount(), 1);
            const shared = await subscribe({}, {}, replacementListener);
            await shared.unsubscribe();
            await db.none(`UPDATE ${tableName} SET last_updated = 2`);
            await waitFor(
              () => replacementVersion === 2,
              "Shared callback was removed with another handle",
            );
            assert.equal(originalListener.mock.callCount(), originalDeliveries);
            assert.equal(manager.subs.length, 1);
            const [subscription] = manager.subs;
            assert(subscription);
            await active.unsubscribe();
            assert.equal(removals.mock.callCount(), 2);
            assert.equal(manager.subs.length, 0);
            assert.equal(connectedClient.socket.listeners(subscription.channel_name).length, 0);
            assert.equal(errors.mock.callCount(), 0);
            await db.none(`UPDATE ${tableName} SET last_updated = 1`);
          },
        );

        /* Let the poller finish earlier writes before registering the recovery listeners. */
        await waitFor(
          async () =>
            !(await db.oneOrNone(
              "SELECT 1 FROM prostgles.data_notifications WHERE app_id = $1 LIMIT 1",
              [server.appId],
            )),
          "Previous subscription notifications did not drain",
        );
        await client.db[tableName]!.subscribe!(
          { id: 1 },
          {
            select: ["id", "last_updated"],
            orderBy: { last_updated: 1 },
            limit: 1,
          },
          ([row]) => {
            received.subscription = Number(row?.last_updated);
          },
        );
        const hashedChannelName = manager.subs.at(-1)?.channel_name;
        assert(hashedChannelName);
        assert(hashedChannelName.startsWith(channelPrefix));
        assert.match(hashedChannelName.slice(channelPrefix.length), /^[a-f0-9]{64}\.m\.sub$/);
        await client.db[tableName]!.sync!({}, {}, (rows) => {
          received.sync = Number(rows[0]?.last_updated);
        });
        await waitFor(
          () => received.subscription === 1 && received.sync === 1,
          "Initial subscription and sync data missing",
        );
        const listener = manager.postgresNotifListenManager;
        assert(listener);
        await waitFor(() => !!listener.connection, "Notification listener did not connect");
        const { pid } = await listener.connection!.one<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        /* Simulate a peer removing this app while its connections are down. */
        const { xmin } = await db.one<{ xmin: string }>(
          "SELECT xmin FROM prostgles.apps WHERE id = $1",
          [server.appId],
        );
        await db.tx((transaction) =>
          transaction.none(
            `
          UPDATE ${tableName} SET last_updated = 2;
          DELETE FROM prostgles.data_notifications WHERE app_id = $1;
        `,
            [server.appId],
          ),
        );
        await delay(150);
        assert.deepEqual(received, { subscription: 1, sync: 1 });
        await deleteApp({ db, appId: server.appId, disconnectedVersion: xmin });
        await db.none("SELECT 1 FROM prostgles.apps WHERE id = $1", [server.appId]);
        await db.none("SELECT 1 FROM prostgles.app_triggers WHERE app_id = $1", [server.appId]);
        failRefresh = true;
        await db.one("SELECT pg_terminate_backend($1)", [pid]);
        await waitFor(
          () => received.subscription === 2 && received.sync === 2,
          "Lost notifications were not recovered after reconnection",
          10_000,
        );
        assert.equal(failedRefreshes, 1, "Recovery must retry a failed refresh");
        assert.equal(
          client.socket.connected,
          true,
          "Database recovery must preserve the client socket",
        );
        /* A second peer can still be processing the old registration after reconnect. */
        await deleteApp({ db, appId: server.appId, disconnectedVersion: xmin });
        await db.none(`UPDATE ${tableName} SET last_updated = 3`);
        await waitFor(
          () => received.subscription === 3 && received.sync === 3,
          "Notifications stopped after reconnection",
        );
      } finally {
        client?.socket.disconnect();
        await instance.destroy();
        await io.close();
        await db.none(
          `
          DELETE FROM prostgles.app_triggers WHERE app_id = $1;
          DELETE FROM prostgles.apps WHERE id = $1;
          DROP SCHEMA ${schema} CASCADE;
        `,
          [server.appId],
        );
      }
    },
  );
};

const addOrphanSubscription = async (db: DB, tableName: string) => {
  const appId = `subscription-notifications-orphan-${process.pid}`;
  await db.none(
    `INSERT INTO prostgles.apps (id, check_frequency_ms, application_name)
     VALUES ($1, 10000, $1);
     INSERT INTO prostgles.app_triggers (app_id, table_name, condition, condition_hash, columns_info)
     SELECT $1, table_name, condition, condition_hash, columns_info
     FROM prostgles.app_triggers WHERE table_name = $2 LIMIT 1`,
    [appId, tableName],
  );
  const cleanup = () =>
    db.none(
      `DELETE FROM prostgles.app_triggers WHERE app_id = $1;
       DELETE FROM prostgles.apps WHERE id = $1`,
      [appId],
    );
  return { appId, cleanup };
};

export const waitFor = async (
  condition: () => boolean | Promise<boolean>,
  message: string,
  timeout = 3000,
) => {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    assert(Date.now() < deadline, message);
    await delay(20);
  }
};
