import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import express from "express";
import { Server } from "socket.io";
import pgPromise from "pg-promise";
import prostgles, { type DB, type PublishObject } from "prostgles-server";
import {
  getSyncChannelName,
  isEmpty,
  isObject,
  ReplicationProtocol,
  type TableHandler,
} from "prostgles-types";
import { post } from "../clientRestApi.spec";
import { waitFor } from "./subscriptionNotifications.spec";
import { connectClient } from "./syncSchema.spec";

const protoKey = "__proto__";
const readOnlyTable: string = "constructor";
const quotedTable = '"toString"';
const existingRow = {
  [protoKey]: "__proto__",
  constructor: "constructor",
  prototype: { ["__proto__"]: { nested: true }, constructor: "json" },
  toString: "existing",
  valueOf: "value",
  hasOwnProperty: "own",
  isPrototypeOf: "prototype",
  propertyIsEnumerable: "enumerable",
  synced: "1",
};

export const testPrototypeNames = async (parentDb: DB) => {
  await test("JavaScript prototype names in PostgreSQL", { timeout: 30000 }, async (t) => {
    const app = express();
    app.use(express.json());
    const http = createServer(app);
    const io = new Server(http);
    const database = `prototype_names_${randomUUID().replaceAll("-", "")}`;
    assert(typeof parentDb.$cn !== "string");
    const dbConnection = { ...parentDb.$cn, database };
    const writer = { id: "writer", type: "writer" };
    const reader = { id: "reader", type: "reader" };
    const syncConfig = { synced_field: "synced", throttle: 10 };
    const replicationErrors: unknown[] = [];
    let unmounts = 0;
    await parentDb.none(`CREATE DATABASE ${database}`);
    const db = pgPromise()(dbConnection);
    let instance: Awaited<ReturnType<typeof prostgles>> | undefined;
    const sockets = new Set<Awaited<ReturnType<typeof connectClient>>["socket"]>();
    try {
      /* Seed PostgreSQL before Prostgles discovers the tables and their foreign key. */
      await db.none(
        `
        CREATE TABLE __proto__ (
          __proto__ text PRIMARY KEY, constructor text, prototype jsonb,
          "toString" text, "valueOf" text, "hasOwnProperty" text,
          "isPrototypeOf" text, "propertyIsEnumerable" text, synced bigint NOT NULL
        );
        CREATE TABLE prototype (
          id integer PRIMARY KEY, constructor text REFERENCES __proto__(__proto__)
        );
        CREATE TABLE children (id integer PRIMARY KEY, __proto__ integer REFERENCES prototype(id));
        CREATE TABLE composite (
          __proto__ text, constructor text, synced bigint NOT NULL, PRIMARY KEY (__proto__, constructor)
        );
        CREATE TABLE constructor (id text PRIMARY KEY, __proto__ jsonb, synced bigint NOT NULL);
        CREATE TABLE "toString" ("hasOwnProperty" text PRIMARY KEY, __proto__ bigint NOT NULL, data jsonb);
        INSERT INTO __proto__ SELECT * FROM jsonb_populate_record(NULL::__proto__, $1:json);
        INSERT INTO prototype VALUES (1, '__proto__');
        INSERT INTO constructor VALUES ('toString', '{"__proto__": "nested"}', 1);
        INSERT INTO "toString" VALUES ('constructor', 1, '{"existing":true}');
      `,
        [existingRow],
      );
      instance = await prostgles({
        io,
        dbConnection,
        restApi: { expressApp: app, path: "/api" },
        transactions: true,
        joins: "inferred",
        audit: { tableName: "audit_log", tables: { [protoKey]: 1 } },
        tableConfig: {
          composite: { syncConfig: { ...syncConfig, id_fields: [protoKey, "constructor"] } },
          [protoKey]: {
            syncConfig: { ...syncConfig, id_fields: [protoKey] },
            onMount: () => ({
              onUnmount: () => {
                unmounts++;
              },
            }),
          },
          [readOnlyTable]: { syncConfig: { ...syncConfig, id_fields: ["id"] } },
          [quotedTable]: {
            syncConfig: { id_fields: ["hasOwnProperty"], synced_field: protoKey, throttle: 10 },
          },
        },
        auth: {
          sidKeyName: "token",
          getUser: (sid) => {
            const clientUser = sid === writer.id ? writer : reader;
            const user: typeof clientUser = new SessionUser(clientUser);
            return { user, clientUser };
          },
          findUser: () => writer,
        },
        publish: ({ user }): PublishObject =>
          user?.id === writer.id ?
            {
              [protoKey]: "*",
              [readOnlyTable]: { select: "*" },
              composite: "*",
              prototype: "*",
              [quotedTable]: "*",
            }
          : { prototype: { select: { fields: ["id"] } } },
        onLog: (event) => {
          if (event.type === "sync" && event.command === "replicationError") {
            replicationErrors.push(event);
          }
        },
        onReady: () => {},
      });
      const server = instance.db;
      const key = { [protoKey]: existingRow[protoKey] };
      await t.test("schema, generated types and transactions preserve existing names", async () => {
        assert(Object.hasOwn(server, protoKey));
        assert(Object.hasOwn(server, readOnlyTable));
        assert.equal(Object.hasOwn(Object.prototype, "prototype"), false);
        assert.deepEqual(await server[protoKey]!.findOne!(key), existingRow);
        await server.tx(async (tx) => {
          assert(Object.hasOwn(tx, protoKey));
          assert.deepEqual(await tx[protoKey]!.findOne!(key), existingRow);
        });
        const { tsSchema } = await instance!.getTSSchema();
        for (const name of Object.keys(existingRow)) {
          assert(tsSchema.includes(`${name}:`) || tsSchema.includes(`${name}?:`), name);
        }
      });

      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      const address = http.address();
      assert(address && typeof address === "object");
      const endpoint = `http://127.0.0.1:${address.port}`;
      const connect = async (token: string) => {
        const client = await connectClient({
          endpoint,
          socketOptions: { path: "/socket.io", transports: ["websocket"], query: { token } },
        });
        sockets.add(client.socket);
        return client;
      };
      const client = await connect(writer.id);
      const table = client.db[protoKey]!;
      const rest = (
        token: string,
        name: string,
        command: keyof TableHandler,
        ...params: unknown[]
      ) => post({ endpoint, token, path: `db/${name}/${command}` }, ...params);

      await t.test(
        "socket schema, filters, projections, ordering and joins retain own keys",
        async () => {
          assert(Object.hasOwn(client.db, protoKey));
          assert(Object.hasOwn(client.db, readOnlyTable));
          const columns = await table.getColumns!();
          assert.deepEqual(columns.map(({ name }) => name).sort(), Object.keys(existingRow).sort());
          assert.deepEqual(await table.findOne!(key), existingRow);
          const filter = { hasOwnProperty: "constructor" };
          assert.deepEqual(
            await client.db[quotedTable]!.find!(filter, { select: ["hasOwnProperty"] }),
            [filter],
          );
          assert.deepEqual(
            await client.db.prototype!.find!(
              {},
              {
                select: { id: 1, matches: { $leftJoin: [protoKey], select: "*" } },
              },
            ),
            [{ id: 1, matches: [{ ...existingRow, synced: 1 }] }],
          );
          for (const [name, value] of Object.entries(existingRow)) {
            if (typeof value === "string") {
              assert.deepEqual(
                await table.find!(
                  { [name]: value },
                  { select: { [name]: 1 }, orderBy: { [name]: true } },
                ),
                [{ [name]: value }],
              );
            }
          }
        },
      );

      await t.test(
        "select-only sync keeps local edits private and rejects direct writes",
        async () => {
          const readOnly = client.db[readOnlyTable]!;
          assert.equal(readOnly.insert, undefined);
          await assert.rejects(rest(writer.id, readOnlyTable, "insert", { id: protoKey }), {
            error: { message: `Invalid or disallowed command: ${readOnlyTable}.insert` },
          });
          const rows: unknown[] = [];
          const sync = await readOnly.sync!({}, { handlesOnData: false }, (data) => {
            rows.push(...data);
          });
          await waitFor(() => rows.length > 0, "Select-only sync did not receive existing data");
          assert.deepEqual(rows[0], {
            id: "toString",
            [protoKey]: { [protoKey]: "nested" },
            synced: "1",
          });
          const channel = getSyncChannelName({ tableName: readOnlyTable, filter: {}, select: "*" });
          type Row = { id: string; [protoKey]: Record<string, unknown> | null; synced: string };
          const single = await readOnly.syncOne!<Row, { handlesOnData: false }>(
            { id: "toString" },
            { handlesOnData: false },
            () => {},
          );
          await waitFor(() => !!single.$get(), "Missing read-only row");
          const writes: unknown[] = [];
          const captureWrites = (_channel: string, message: unknown) => {
            if (
              isObject(message) &&
              message.type === ReplicationProtocol.ClientSyncRequest.name &&
              isObject(message.request) &&
              message.request.state === "syncing-data"
            ) {
              writes.push(message.request);
            }
          };
          client.socket.onAnyOutgoing(captureWrites);
          const local = { [protoKey]: { draft: true } };
          await single.$update(local);
          await sync.$upsert([
            { id: "toString", ...local },
            { id: "draft", ...local },
          ]);
          assert.deepEqual(single.$get()?.[protoKey], local[protoKey]);
          assert.equal(sync.getItems().length, 2);
          assert(client.socket.id);
          const serverSocket = io.sockets.sockets.get(client.socket.id);
          assert(serverSocket);
          const pulled: unknown = await serverSocket.timeout(2000).emitWithAck(channel, {
            type: ReplicationProtocol.PullRequest.name,
            request: {
              from_synced: undefined,
              to_synced: undefined,
              offset: 0,
              limit: 10,
            } satisfies Parameters<
              ReplicationProtocol.OutgoingHandlers<"server">["PullRequest"]
            >[0],
          });
          assert.deepEqual(pulled, { success: true, data: [{ id: "toString", synced: "1" }] });
          await server[readOnlyTable]!.insert!({ id: "other", synced: "2" });
          await waitFor(() => sync.getItems().length === 3, "Missing unrelated server row");
          assert.deepEqual(
            sync.getItems().find((row) => row.id === "toString")?.[protoKey],
            local[protoKey],
          );
          single.$delete();
          assert.equal(single.$get(), undefined);
          await server[readOnlyTable]!.update!(
            { id: "toString" },
            { synced: "3", [protoKey]: null },
          );
          await waitFor(
            () =>
              single.$get()?.[protoKey] === null &&
              sync.getItems().some((row) => row.synced === "3"),
            "Local edits blocked the next server update",
          );
          client.socket.offAnyOutgoing(captureWrites);
          assert.deepEqual(writes, []);
          assert.equal(await server[readOnlyTable]!.findOne!({ id: "draft" }), undefined);
          single.$unsync();

          const request = {
            state: "syncing-data",
            c_fr: {},
            c_lr: {},
            c_count: 0,
            data: [{ id: protoKey, synced: 9999999999999, [protoKey]: { client: true } }],
          } satisfies Parameters<
            ReplicationProtocol.OutgoingHandlers<"client">["ClientSyncRequest"]
          >[0];
          const response: unknown = await client.socket.emitWithAck(channel, {
            type: ReplicationProtocol.ClientSyncRequest.name,
            request,
          });
          assert.deepEqual(response, {
            success: false,
            err: "Sync writes are not allowed for this table",
          });
          assert.deepEqual(await server[readOnlyTable]!.find!({ id: protoKey }), []);
          assertCleanPrototype();
          sync.$unsync();
        },
      );

      await t.test("sync keeps dotted composite IDs distinct in the cache and WAL", async () => {
        const composite = client.db.composite!;
        const sync = await composite.sync!({}, { handlesOnData: false }, () => {});
        const keys = [
          { [protoKey]: "a.b", constructor: "c" },
          { [protoKey]: "a", constructor: "b.c" },
        ];
        await sync.$upsert(keys);
        assert.equal(sync.getItems().length, 2);
        await waitFor(async () => (await composite.find!({})).length === 2, "Missing composite row");
        for (const key of keys) {
          assert(await composite.findOne!(key));
        }
        sync.$unsync();
      });

      await t.test(
        "syncOne preserves a __proto__ timestamp and deep merges own JSON keys",
        async () => {
          const table = client.db[quotedTable]!;
          const filter = { hasOwnProperty: "constructor" };
          type Row = typeof filter & { [protoKey]: string; data: Record<string, unknown> };
          const single = await table.syncOne!<Row, { handlesOnData: false }>(
            filter,
            { handlesOnData: false },
            () => {},
          );
          await waitFor(() => single.$get()?.[protoKey] === "1", "Missing timestamp");
          const data = { [protoKey]: { child: 1 }, constructor: "data" };
          await single.$update({ ...filter, data }, { deepMerge: true });
          await waitFor(
            async () => Number((await table.findOne!(filter))?.[protoKey]) > 1,
            "Missing syncOne update",
          );
          const stored = await table.findOne!(filter);
          assert.deepEqual(stored?.data, { existing: true, ...data });
          single.$unsync();
          const inserted = await table.insert!({ hasOwnProperty: "auto" }, { returning: "*" });
          assert(Number(inserted[protoKey]) > 1);
        },
      );

      await t.test("two clients sync existing, new and updated prototype-named ids", async () => {
        const other = await connect(writer.id);
        const received = new Map<string, unknown>();
        const observer = await other.db[protoKey]!.sync!({}, { handlesOnData: false }, (rows) => {
          for (const row of rows) {
            received.set(String(row[protoKey]), row);
          }
        });
        const sync = await table.sync!({}, { handlesOnData: false }, () => {});
        await waitFor(
          () => received.has(protoKey) && sync.getItems().length === 1,
          "Initial sync failed",
        );
        assert.deepEqual(received.get(protoKey), existingRow);
        const ids = [...Object.getOwnPropertyNames(Object.prototype), "prototype", "ordinary"];
        const updates = ids.map((id) => ({
          ...existingRow,
          [protoKey]: id,
          toString: "updated " + id,
        }));
        await sync.$upsert(updates);
        await waitFor(() => received.size === ids.length, "Second client missed synced rows");
        for (const row of updates) {
          const id = row[protoKey];
          const stored = await server[protoKey]!.findOne!({ [protoKey]: id });
          assert(stored);
          const synced: unknown = stored.synced;
          assert(Number(synced) > 1);
          assert.deepEqual(stored, { ...row, synced });
          assert.deepEqual(received.get(id), stored);
        }
        await observer.$upsert([{ [protoKey]: "later", toString: "still sending" }]);
        await waitFor(
          () => sync.getItems().some((row) => row[protoKey] === "later"),
          "Follow-up sync failed",
        );
        sync.$unsync();
        observer.$unsync();
        assertCleanPrototype();
      });

      await t.test(
        "REST and socket mutations return the same rows and notify subscriptions",
        async () => {
          const filter = { [protoKey]: "subscribed" };
          const notifications: unknown[] = [];
          const subscription = await table.subscribe!(
            filter,
            { select: { [protoKey]: 1, toString: 1 } },
            (rows) => {
              notifications.push(rows);
            },
          );
          await waitFor(() => notifications.length > 0, "Initial subscription failed");
          assert.deepEqual(notifications[0], []);
          const row = { ...existingRow, ...filter, synced: "100" };
          assert.deepEqual(await rest(writer.id, protoKey, "insert", row, { returning: "*" }), row);
          assert.deepEqual(
            await db.one(
              "SELECT actor, new_id FROM audit_log WHERE table_name = $1 AND new_id = $2:json",
              [protoKey, filter],
            ),
            { actor: writer, new_id: filter },
          );
          await waitFor(() => notifications.length === 2, "Insert notification missing");
          assert.deepEqual(notifications.at(-1), [{ ...filter, toString: row.toString }]);
          const changed = { ...row, toString: "socket" };
          assert.deepEqual(
            await table.update!(
              filter,
              { toString: changed.toString, synced: changed.synced },
              { returning: "*" },
            ),
            [changed],
          );
          await waitFor(() => notifications.length === 3, "Update notification missing");
          assert.deepEqual(notifications.at(-1), [{ ...filter, toString: changed.toString }]);
          assert.deepEqual(await rest(writer.id, protoKey, "findOne", filter), changed);
          assert.deepEqual(await rest(writer.id, protoKey, "delete", filter, { returning: "*" }), [
            changed,
          ]);
          await waitFor(() => notifications.length === 4, "Delete notification missing");
          assert.deepEqual(notifications.at(-1), []);
          await subscription.unsubscribe();
        },
      );

      await t.test(
        "unpublished tables and columns stay unavailable to socket and REST clients",
        async () => {
          const restricted = await connect(reader.id);
          for (const name of [protoKey, readOnlyTable]) {
            assert.equal(Object.hasOwn(restricted.db, name), false);
            await assert.rejects(rest(reader.id, name, "find", {}), {
              error: { message: `Invalid or disallowed table: ${name}` },
            });
          }
          assert.deepEqual(await restricted.db.prototype!.find!({}), [{ id: 1 }]);
          for (const name of [protoKey, readOnlyTable, "toString", "hasOwnProperty"]) {
            await assert.rejects(restricted.db.prototype!.find!({ [name]: "denied" }), {
              message: `prototype.${name} is invalid/disallowed for filtering. Allowed columns: "id"`,
            });
            await assert.rejects(
              rest(reader.id, "prototype", "find", {}, { select: { [name]: 1 } }),
            );
          }
          assertCleanPrototype();
        },
      );
      await t.test("nested inserts preserve __proto__ references in both directions", async () => {
        const children = server.children!;
        const child = { id: 1, [protoKey]: { id: 2, constructor: null } };
        assert.deepEqual(await children.insert!(child, { returning: "*" }), child);
        assert.deepEqual(await children.findOne!({ id: 1 }), { id: 1, [protoKey]: 2 });
        const parent = await server.prototype!.insert!(
          { id: 3, children: [{ id: 2 }] },
          { returning: "*" },
        );
        assert.deepEqual(parent.children, { id: 2, [protoKey]: 3 });
        assert.deepEqual(await children.findOne!({ id: 2 }), parent.children);
        assert.deepEqual(
          await children.update!({ id: 1 }, { [protoKey]: { id: 4 } }, { returning: "*" }),
          [{ id: 1, [protoKey]: { id: 4, constructor: null } }],
        );
        assert.equal((await children.findOne!({ id: 1 }))?.[protoKey], 4);
      });
      assert.deepEqual(replicationErrors, []);
    } finally {
      sockets.forEach((socket) => socket.close());
      await instance?.destroy();
      await io.close();
      await db.$pool.end();
      await parentDb.none(`DROP DATABASE ${database} WITH (FORCE)`);
    }
    assert.equal(unmounts, 1, "The __proto__ table cleanup should run on destroy");
  });
};

class SessionUser {
  constructor(private readonly user: { id: string; type: string }) {}
  get id() {
    return this.user.id;
  }
  get type() {
    return this.user.type;
  }
}

const assertCleanPrototype = () => {
  assert.equal(isEmpty({}), true);
  for (const target of [Object.prototype, Object]) {
    assert.equal(Object.hasOwn(target, "current"), false);
    assert.equal(Object.hasOwn(target, "delta"), false);
  }
};
