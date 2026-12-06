import { strict as assert } from "node:assert";
import { test } from "node:test";
import prostgles, { type DB } from "prostgles-server";
import { pickKeys } from "prostgles-types";

export const testColumnSearch = (db: DB) =>
  test("column search suggestions round-trip through membership filters", async () => {
    await db.none(`
      CREATE SCHEMA column_search;
      CREATE VIEW column_search.samples AS SELECT sample.*
      FROM generate_series(1, 3) AS copies(i)
      LEFT JOIN LATERAL (SELECT
        '["2026 [system]", "it''s ready"]'::jsonb AS logs,
        '{ "text" : "ready", "nested" : [1, false] }'::json AS document,
        '"true"'::jsonb AS json_string,
        ARRAY['a,b', 'NULL', NULL, 'it''s ready'] AS labels,
        ARRAY['e2196dac-553a-4861-89a0-a06ae4c64163']::uuid[] AS uuids,
        ARRAY[1.250, 0.00000001, 12345678901234567.89] AS decimals,
        9007199254740993123456.125::numeric AS capacity, 9007199254740993::bigint AS counter,
        ARRAY[timestamp '2026-11-29 00:00:00.123456'] AS timestamps,
        false AS enabled, 0 AS number
        WHERE copies.i <= 2
      ) AS sample ON true;
    `);
    try {
      const instance = await prostgles({
        dbConnection: db.$cn,
        schemaFilter: { column_search: 1 },
        onReady: () => {},
      });
      try {
        const samples = instance.db["column_search.samples"]!;
        const [logSuggestion] = await samples.find!(
          { "logs.$ilike": "%[system]%" },
          {
            select: {
              logs: 1,
              highlight: { $term_highlight: [["logs"], "[system]", { returnType: "object" }] },
            },
            groupBy: true,
          },
        );
        assert.ok(logSuggestion?.highlight);
        assert.equal(await samples.count!({ "logs.$in": [logSuggestion.logs] }), 2);
        const present = { "logs.<>": null };
        const row = await samples.findOne!(present);
        assert.ok(row);
        assert.deepEqual(row.decimals, ["1.250", "0.00000001", "12345678901234567.89"]);
        /* A projected action row must round-trip through the same lookup filter as a direct select. */
        const lookupColumns = ["capacity", "counter", "number"];
        const projected = await samples.findOne!(present, {
          select: {
            lookup: { $jsonb_build_object: lookupColumns },
            arrays: { $jsonb_build_object: ["decimals"] },
          },
        });
        assert.deepEqual(projected?.lookup, pickKeys(row, lookupColumns));
        assert.deepEqual(projected.arrays, { decimals: row.decimals });
        assert.equal(await samples.count!(projected.lookup), 2);
        for (const [column, value] of Object.entries(row)) {
          const suggestions = await samples.find!(present, { select: [column], groupBy: true });
          assert.deepEqual(suggestions, [{ [column]: value }], column);
          const selected: unknown = JSON.parse(JSON.stringify(value));
          assert.equal(await samples.count!({ [`${column}.$in`]: [selected, null] }), 3, column);
          assert.equal(await samples.count!({ [column]: { $nin: [selected] } }), 0, column);
        }
        assert.equal(await samples.count!({ "logs.$in": [["2026 [system]"]] }), 0);
        assert.equal(await samples.count!({ "logs.$nin": [[], ["2026 [system]"], null] }), 2);
        assert.equal(await samples.count!({ "json_string.$in": [true] }), 0);
        assert.equal(await samples.count!({ "logs.$in": [] }), 0);
        assert.equal(await samples.count!({ "logs.$nin": [] }), 3);
        assert.equal(await samples.count!({ "logs.$in": [null] }), 1);
        assert.equal(await samples.count!({ "logs.$nin": [null] }), 2);
        assert.equal(await samples.count!({ "document->>text": { $in: ["ready"] } }), 2);
        assert.equal(await samples.count!({ "document->nested.$in": [[1, false]] }), 2);
        assert.equal(
          await samples.count!({ $filter: [{ $column: "logs" }, "$in", [row.logs]] }),
          2,
        );
      } finally {
        await instance.destroy();
      }
    } finally {
      await db.none("DROP SCHEMA column_search CASCADE");
    }
  });
