import { strict as assert } from "node:assert";
import { test } from "node:test";
import fs from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { once } from "node:events";
import express from "express";
import pgPromise from "pg-promise";
import type { DB, DBHandlerServerInternal } from "prostgles-server";
import type { LocalParams } from "prostgles-server/dist/DboBuilder/DboBuilderTypes";
import type { TableHandler } from "prostgles-server/dist/DboBuilder/TableHandler/TableHandler";
import { lockFileForUpdate } from "prostgles-server/dist/DboBuilder/TableHandler/updateFile";
import type { CloudStorageClient } from "prostgles-server/dist/StorageClient/StorageClientTypes";
import { setupFileServeHandler } from "prostgles-server/dist/StorageClient/setupFileServeHandler";
import { getFileStorageKey } from "prostgles-server/dist/StorageClient/getFileStorageKey";
import { deleteUnreferencedFile } from "prostgles-server/dist/StorageClient/deleteUnreferencedFile";
import type { PublishObject } from "prostgles-server/dist/PublishParser/PublishParser";
import { testFileDerivedTables } from "./fileDerivedTables.spec";

export const testFileStorage = async (dbo: DBHandlerServerInternal, db: DB) => {
  await testFileDerivedTables(db);
  await test("Managed storage permission and transaction safety", async (t) => {
    const files = dbo.files as TableHandler;
    const config = files.dboBuilder.prostgles.opts.fileTable!;
    const storage = config.storageClient;
    assert.equal(storage.type, "local");
    const folder = storage.localFolderPath;
    const upload = storage.upload;
    const remove = storage.delete;
    let failUpload = false;
    let failDelete = false;
    let uploads = 0;
    storage.upload = async (args) => {
      uploads++;
      const result = await upload(args);
      if (failUpload) throw new Error("simulated upload failure");
      return result;
    };
    storage.delete = async (key) => {
      if (failDelete) throw new Error("simulated delete failure");
      await remove(key);
    };
    const fileData = (value: string) => ({
      data: Buffer.from(value),
      original_name: `${value}.txt`,
    });
    const list = () => fs.readdirSync(folder).sort();
    const read = (row: { id: string; storage_key: string | null }) =>
      fs.readFileSync(join(folder, getFileStorageKey(row)), "utf8");
    const fileVersions = dbo.files_versions as TableHandler;
    const versions = (fileId: string) =>
      fileVersions.find(
        { file_id: fileId },
        {
          orderBy: "version",
          limit: null,
        },
      ) as Promise<
        (Record<string, unknown> & {
          version: number;
          storage_key: string;
          metadata: { description: string } | null;
        })[]
      >;
    const hooks = files.dboBuilder.prostgles.opts.tableHooks!.files!;
    const syncHooks = files.dboBuilder.prostgles.tableConfigurator!.sync;
    const originalHooks = hooks.afterEach;
    hooks.afterEach = [
      ...(originalHooks ?? []),
      {
        commands: { insert: 1, update: 1 },
        validate: ({ row }) => {
          if (row.original_name === "reject.txt") throw new Error("file hook rejected");
        },
      },
    ];
    await syncHooks();
    let original = await files.insert(fileData("original"), { returning: "*" });
    try {
      const getFileRules = async (publish: PublishObject) => {
        const rules = await files.dboBuilder.publishParser!.getTableRules({
          tableName: files.name,
          clientReq: undefined,
          clientInfo: undefined,
          scope: undefined,
          resolvedPublishObject: publish,
        });
        assert(rules);
        return rules;
      };
      await t.test("published and inferred file columns expose only supported writes", async () => {
        const writableColumns = [
          "data",
          "original_name",
          "original_last_modified",
          "description",
          "metadata",
        ];
        for (const publishedTableName of [files.name, "users_public_info"]) {
          const rules = await getFileRules({ [publishedTableName]: "*" });
          for (const column of await files.getColumns(undefined, undefined, undefined, rules)) {
            assert.equal(column.select, true, `${column.name}.select`);
            assert.equal(
              column.insert,
              column.name === "id" || writableColumns.includes(column.name),
              `${column.name}.insert`,
            );
            assert.equal(
              column.update,
              writableColumns.includes(column.name),
              `${column.name}.update`,
            );
          }
        }
      });

      await t.test(
        "file columns respect publish fields, forced data and dynamic rules",
        async () => {
          const rules = await getFileRules({
            files: {
              select: { fields: "*", filterFields: "*", orderByFields: "*" },
              insert: {
                fields: ["data", "original_name", "description", "metadata"],
                forcedData: { description: "Forced description" },
                returningFields: "*",
              },
              update: {
                fields: { data: 0, metadata: 0 },
                forcedData: { description: "Forced description" },
                filterFields: "*",
                returningFields: "*",
                dynamicFields: [
                  { filter: { id: original.id }, fields: ["metadata", "description"] },
                ],
              },
            },
          });
          const staticColumns = await files.getColumns(undefined, undefined, undefined, rules);
          for (const column of staticColumns) {
            assert.equal(
              column.insert,
              ["data", "original_name", "metadata"].includes(column.name),
              `${column.name}.insert`,
            );
            assert.equal(
              column.update,
              ["original_name", "original_last_modified"].includes(column.name),
              `${column.name}.update`,
            );
          }
          const dynamicColumns = await files.getColumns(
            undefined,
            { rule: "update", filter: { id: original.id } },
            undefined,
            rules,
          );
          for (const column of dynamicColumns) {
            assert.equal(column.update, column.name === "metadata", `${column.name}.update`);
          }
          const selectOnlyColumns = await files.getColumns(
            undefined,
            undefined,
            undefined,
            await getFileRules({ files: { select: rules.select } }),
          );
          for (const column of selectOnlyColumns) {
            assert.equal(column.select, true, `${column.name}.select`);
            assert.equal(column.insert, false, `${column.name}.insert`);
            assert.equal(column.update, false, `${column.name}.update`);
          }
        },
      );

      await t.test("select arrays protect referenced files and version fields", async () => {
        const ownFile = await files.insert(
          { ...fileData("own-array"), description: "own-private" },
          { returning: "*" },
        );
        const otherFile = await files.insert(
          { ...fileData("other-array"), description: "other-private" },
          { returning: "*" },
        );
        const users = dbo.users_public_info!;
        const ownUser = await users.insert(
          { name: "own-array", avatar: ownFile.id },
          { returning: "*" },
        );
        const otherUser = await users.insert(
          { name: "other-array", avatar: otherFile.id },
          { returning: "*" },
        );
        const parser = files.dboBuilder.publishParser!;
        try {
          for (const tableName of ["files", "files_versions"]) {
            const rules = await parser.getTableRules({
              tableName,
              clientReq: undefined,
              clientInfo: undefined,
              scope: undefined,
              resolvedPublishObject: {
                users_public_info: {
                  select: [
                    { fields: ["id", "name", "avatar"], forcedFilter: { id: ownUser.id } },
                    { fields: ["id", "name"] },
                  ],
                },
              },
            });
            assert(rules?.select);
            const table = dbo[tableName]!;
            const rows = await table.find({}, {}, undefined, rules);
            assert.equal(rows.length, 1);
            assert.equal(rows[0]![tableName === "files" ? "id" : "file_id"], ownFile.id);
          }
          const rules = await parser.getTableRules({
            tableName: "files_versions",
            clientReq: undefined,
            clientInfo: undefined,
            scope: undefined,
            resolvedPublishObject: {
              files: {
                select: [
                  { fields: "*", forcedFilter: { id: ownFile.id } },
                  { fields: ["id", "original_name"] },
                ],
              },
            },
          });
          assert(rules?.select);
          const rows = await fileVersions.find(
            { file_id: { $in: [ownFile.id, otherFile.id] } },
            {
              select: ["original_name", "description"],
              orderBy: "original_name",
            },
            undefined,
            rules,
          );
          assert.deepEqual(rows, [
            { original_name: "other-array.txt", description: null },
            { original_name: "own-array.txt", description: "own-private" },
          ]);
          for (const tableName of ["files", "files_versions"]) {
            for (const useArray of [false, true]) {
              const explicitSelect = { fields: "*", forcedFilter: { id: otherFile.id } } as const;
              const combinedRules = await parser.getTableRules({
                tableName,
                clientReq: undefined,
                clientInfo: undefined,
                scope: undefined,
                resolvedPublishObject: {
                  users_public_info: {
                    select: { fields: ["id", "avatar"], forcedFilter: { id: ownUser.id } },
                  },
                  files: { select: useArray ? [explicitSelect] : explicitSelect },
                },
              });
              assert(combinedRules?.select);
              const idColumn = tableName === "files" ? "id" : "file_id";
              const combinedRows = await dbo[tableName]!.find(
                {},
                { select: [idColumn] },
                undefined,
                combinedRules,
              );
              assert.deepEqual(
                combinedRows.map((row) => row[idColumn]).sort(),
                [ownFile.id, otherFile.id].sort(),
              );
            }
          }
          for (const description of ["other-private", null]) {
            const scopedRules = await parser.getTableRules({
              tableName: "files_versions",
              clientReq: undefined,
              clientInfo: undefined,
              scope: {
                tables: {
                  files: { select: { forcedFilter: { description } } },
                  files_versions: { select: true },
                },
              },
              resolvedPublishObject: {
                files: {
                  select: [
                    { fields: "*", forcedFilter: { id: ownFile.id } },
                    { fields: ["id", "original_name"], forcedFilter: { id: otherFile.id } },
                  ],
                },
              },
            });
            assert(scopedRules?.select);
            const rows = await fileVersions.find(
              {},
              { select: ["file_id"] },
              undefined,
              scopedRules,
            );
            assert.deepEqual(rows, description ? [] : [{ file_id: otherFile.id }]);
          }
          for (const name of ["other-array", null]) {
            const scopedRules = await parser.getTableRules({
              tableName: "files",
              clientReq: undefined,
              clientInfo: undefined,
              scope: {
                tables: {
                  users_public_info: { select: { forcedFilter: { name } } },
                  files: { select: true },
                },
              },
              resolvedPublishObject: {
                users_public_info: {
                  select: [
                    { fields: ["id", "name", "avatar"], forcedFilter: { id: ownUser.id } },
                    { fields: ["id", "avatar"], forcedFilter: { id: otherUser.id } },
                  ],
                },
              },
            });
            assert(scopedRules?.select);
            assert.deepEqual(
              await files.find({}, { select: ["id"] }, undefined, scopedRules),
              name ? [] : [{ id: otherFile.id }],
            );
          }
        } finally {
          await files.delete({ id: { $in: [ownFile.id, otherFile.id] } });
        }
      });
      await t.test("HTML, XHTML and SVG downloads use each revision's MIME type", async () => {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
          "base64",
        );
        const file = await files.insert(
          { data: png, original_name: "preview.png" },
          { returning: "*" },
        );
        const url = `http://127.0.0.1:3001${file.url}`;
        try {
          for (const [extension, markup] of [
            ["html", "<p>Report</p>"],
            ["xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"/>'],
            ["svg", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
          ] as const) {
            await files.update(
              { id: file.id },
              { data: Buffer.from(markup), original_name: `report.${extension}` },
            );
            const response = await fetchStoredFile(url);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("content-disposition"), "attachment");
            assert.equal(response.headers.get("x-content-type-options"), "nosniff");
            assert.equal(await response.text(), markup);
          }
          const preview = await fetchStoredFile(`${url}?version=1`);
          assert.equal(preview.headers.get("content-disposition"), null);
          assert.equal(preview.headers.get("content-type"), "image/png");
          assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
          const html = await fetchStoredFile(`${url}?version=2`);
          assert.equal(html.headers.get("content-disposition"), "attachment");
          assert.equal(await html.text(), "<p>Report</p>");
        } finally {
          await files.delete({ id: file.id });
        }
      });

      await t.test("ODT uploads preserve their MIME type and stored bytes", async () => {
        const data = fs.readFileSync(join(__dirname, "../../../fixtures/sample.odt"));
        const originalAvatarConfig = config.referencedTables!.users_public_info;
        config.referencedTables!.users_public_info = {
          type: "column",
          referenceColumns: {
            avatar: { acceptedContentType: ["application/vnd.oasis.opendocument.text"] },
          },
        };
        try {
          const user = await dbo.users_public_info!.insert(
            { name: "ODT upload", avatar: { data, original_name: "sample.odt" } },
            { returning: "*" },
          );
          const file = await files.findOne({ id: user.avatar.id });
          assert.equal(file.content_type, "application/vnd.oasis.opendocument.text");
          assert.equal(file.extension, "odt");
          assert.equal(file.local_file_path, join(folder, file.storage_key));
          assert.deepEqual(fs.readFileSync(join(folder, file.storage_key)), data);
          const response = await fetchStoredFile(`http://127.0.0.1:3001${file.url}`);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("content-type"), file.content_type);
          assert.equal(response.headers.get("content-disposition"), "attachment");
          assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
          await assert.rejects(() =>
            dbo.users_public_info!.insert({
              name: "Disallowed file",
              avatar: fileData("not-an-odt"),
            }),
          );
          await dbo.users_public_info!.delete({ id: user.id });
          await files.delete({ id: file.id });
        } finally {
          config.referencedTables!.users_public_info = originalAvatarConfig!;
        }
      });

      await t.test(
        "descriptions support insert, metadata updates and replacement permissions",
        async () => {
          const file = await files.insert(
            { ...fileData("description"), description: "Initial description" },
            { returning: "*" },
          );
          try {
            assert.equal(file.description, "Initial description");
            const count = uploads;
            await files.update({ id: file.id }, { description: "Updated description" });
            assert.equal(uploads, count);
            assert.equal(
              (await files.findOne({ id: file.id })).local_file_path,
              file.local_file_path,
            );
            await files.update({ id: file.id }, fileData("replacement"));
            assert.equal((await files.findOne({ id: file.id })).description, "Updated description");
            await files.update(
              { id: file.id },
              { ...fileData("replacement"), description: "Replacement description" },
            );
            assert.deepEqual(
              (await versions(file.id)).map(({ description }) => description),
              ["Initial description", "Updated description", "Replacement description"],
            );
            for (const description of ["", null]) {
              await files.update({ id: file.id }, { description });
              assert.equal((await files.findOne({ id: file.id })).description, description);
            }
            const before = list();
            const updateRules = {
              fields: { description: 0 },
              filterFields: "*",
              returningFields: "*",
            } as const;
            for (const data of [
              { description: "Forbidden" },
              { ...fileData("forbidden"), description: "Forbidden" },
            ]) {
              await assert.rejects(() =>
                files.update({ id: file.id }, data, undefined, { update: updateRules }),
              );
            }
            await assert.rejects(() =>
              files.insert(
                { ...fileData("forbidden"), description: "Forbidden" },
                undefined,
                undefined,
                { insert: { fields: { description: 0 }, returningFields: "*" } },
              ),
            );
            assert.equal((await files.findOne({ id: file.id })).description, null);
            assert.deepEqual(list(), before);
          } finally {
            await files.delete({ id: file.id });
          }
        },
      );

      await t.test("legacy ID-based files remain readable and replaceable", async () => {
        assert.equal(original.local_file_path, join(folder, original.storage_key));
        assert.equal((await versions(original.id))[0]!.local_file_path, original.local_file_path);
        fs.renameSync(join(folder, original.storage_key), join(folder, original.id));
        await db.none("UPDATE files SET storage_key = NULL, local_file_path = NULL WHERE id = $1", [
          original.id,
        ]);
        await fileVersions.update(
          { file_id: original.id },
          { storage_key: original.id, local_file_path: null },
        );
        const response = await fetch(`http://127.0.0.1:3001/files/${original.id}`, {
          headers: { Authorization: `Bearer ${Buffer.from("main").toString("base64")}` },
        });
        assert.equal(response.status, 200);
        assert.equal(await response.text(), "original");
        await files.update({ id: original.id }, fileData("updated"));
        original = await files.findOne({ id: original.id });
        assert.equal(read(original), "updated");
        assert.equal(original.local_file_path, join(folder, original.storage_key));
        assert.deepEqual(
          (await versions(original.id)).map(({ local_file_path }) => local_file_path),
          [null, original.local_file_path],
        );
        assert.equal(fs.existsSync(join(folder, original.id)), true);
        assert.deepEqual(
          (await versions(original.id)).map(({ version }) => version),
          [1, 2],
        );
        const previous = await fetch(`http://127.0.0.1:3001/files/${original.id}?version=1`, {
          headers: { Authorization: `Bearer ${Buffer.from("main").toString("base64")}` },
        });
        assert.equal(previous.status, 200);
        assert.equal(await previous.text(), "original");
        const updated = await fetch(`http://127.0.0.1:3001/files/${original.id}`, {
          headers: { Authorization: `Bearer ${Buffer.from("main").toString("base64")}` },
        });
        assert.equal(updated.status, 200);
        assert.equal(await updated.text(), "updated");
      });

      await t.test("custom columns do not require or interfere with file data", async () => {
        const count = uploads;
        const versionsBeforeMetadataUpdate = await versions(original.id);
        const metadataUpdatePayload = { metadata: { description: "metadata-only update" } };
        await files.update({ id: original.id }, metadataUpdatePayload);
        original = await files.findOne({ id: original.id });
        assert.deepEqual(original.metadata, metadataUpdatePayload.metadata);
        assert.equal(read(original), "updated");
        assert.equal(uploads, count);
        const versionsAfterMetadataUpdate = await versions(original.id);
        assert.deepEqual(
          versionsAfterMetadataUpdate,
          versionsBeforeMetadataUpdate.map((fileVersion) => {
            if (fileVersion.version !== original.version) return fileVersion;
            return { ...fileVersion, metadata: metadataUpdatePayload.metadata };
          }),
        );

        const metadataReplacementPayload = { metadata: { description: "replacement update" } };
        await files.update(
          { id: original.id },
          {
            ...fileData("updated"),
            ...metadataReplacementPayload,
          },
        );
        original = await files.findOne({ id: original.id });
        assert.deepEqual(original.metadata, metadataReplacementPayload.metadata);
        assert.equal(read(original), "updated");
        assert.equal(uploads, count + 1);
        const versionsAfterReplacement = await versions(original.id);
        assert.deepEqual(versionsAfterReplacement.slice(0, -1), versionsAfterMetadataUpdate);
        assert.deepEqual(
          versionsAfterReplacement.at(-1)?.metadata,
          metadataReplacementPayload.metadata,
        );
      });

      await t.test("filtered updates and failed validation preserve storage", async () => {
        const count = uploads;
        const rules = {
          update: {
            fields: "*",
            filterFields: "*",
            returningFields: "*",
            forcedFilter: { id: { $ne: original.id } },
          },
        } as const;
        assert.deepEqual(
          await files.update({ id: original.id }, fileData("forbidden"), { returning: "*" }, rules),
          [],
        );
        assert.equal(uploads, count);
        const before = list();
        await assert.rejects(() =>
          files.update({ id: original.id }, fileData("forbidden"), undefined, {
            update: {
              fields: ["original_name"],
              filterFields: "*",
              returningFields: "*",
            },
          }),
        );
        assert.equal(uploads, count + 1);
        assert.deepEqual(list(), before);
        assert.deepEqual(await files.findOne({ id: original.id }), original);
        assert.equal(read(original), "updated");
      });

      await t.test(
        "failed uploads and application hooks leave no replacement objects",
        async () => {
          const before = list();
          failUpload = true;
          await assert.rejects(() => files.update({ id: original.id }, fileData("failed")));
          failUpload = false;
          await assert.rejects(() => files.update({ id: original.id }, fileData("reject")));
          await assert.rejects(() => files.insert(fileData("reject")));
          await assert.rejects(() =>
            files.update({ id: original.id }, fileData("check-filter"), undefined, {
              update: {
                fields: "*",
                filterFields: "*",
                returningFields: "*",
                checkFilter: { original_name: "allowed.txt" },
              },
            }),
          );
          assert.deepEqual(await files.findOne({ id: original.id }), original);
          assert.equal(read(original), "updated");
          assert.deepEqual(list(), before);
        },
      );

      await t.test(
        "duplicate IDs, conflict updates and SQL-only requests cannot overwrite",
        async () => {
          const before = list();
          await assert.rejects(() => files.insert({ ...fileData("duplicate"), id: original.id }));
          const count = uploads;
          await assert.rejects(() =>
            files.insert({ ...fileData("conflict"), id: original.id }, { onConflict: "DoUpdate" }),
          );
          await assert.rejects(() =>
            files.insert(fileData("statement"), { returnType: "statement" }),
          );
          await assert.rejects(() =>
            files.update({ id: original.id }, fileData("statement"), {
              returnType: "statement",
            }),
          );
          assert.equal(uploads, count);
          await files.insert(
            { ...fileData("ignored"), id: original.id },
            { onConflict: "DoNothing" },
          );
          assert.deepEqual(list(), before);
          assert.equal(read(original), "updated");
        },
      );

      await t.test(
        "Internal file locks preserve request RLS and enforce update policies",
        async () => {
          await db.none(`
          CREATE ROLE storage_rls_test;
          GRANT USAGE ON SCHEMA public TO storage_rls_test;
          GRANT SELECT, UPDATE ON files TO storage_rls_test;
          ALTER TABLE files ENABLE ROW LEVEL SECURITY;
          CREATE POLICY storage_select ON files FOR SELECT TO storage_rls_test USING (true);
          CREATE POLICY storage_update ON files FOR UPDATE TO storage_rls_test
            USING (
              NULLIF(current_setting('prostgles.user', true), '')::jsonb ->> 'allow_file_update' = 'true'
            );
        `);
          try {
            const count = uploads;
            const rows = await files.dboBuilder.getTX(async (tx, pgTx) => {
              await pgTx.none("SET LOCAL ROLE storage_rls_test");
              const filter = { id: original.id };
              const permittedWhere = pgPromise.as.format("WHERE id = $1", [original.id]);
              for (const allowed of [true, false, undefined]) {
                const params: LocalParams = {
                  isRemoteRequest: {
                    clientInfo: undefined,
                    user:
                      allowed === undefined ? undefined : (
                        {
                          id: "00000000-0000-0000-0000-000000000002",
                          type: "test",
                          allow_file_update: allowed,
                        }
                      ),
                  },
                };
                assert.equal(
                  await lockFileForUpdate(tx.files as TableHandler, filter, permittedWhere, params),
                  allowed === true,
                );
              }
              return tx.files!.update({ id: original.id }, fileData("forbidden"), {
                returning: "*",
              });
            });
            assert.deepEqual(rows, []);
            assert.equal(uploads, count);
            assert.equal(read(original), "updated");
          } finally {
            await db.none(`
            DROP POLICY storage_select ON files;
            DROP POLICY storage_update ON files;
            ALTER TABLE files DISABLE ROW LEVEL SECURITY;
            REVOKE SELECT, UPDATE ON files FROM storage_rls_test;
            REVOKE USAGE ON SCHEMA public FROM storage_rls_test;
            DROP ROLE storage_rls_test;
          `);
          }
        },
      );

      await t.test("RLS-hidden references fail closed during storage cleanup", async () => {
        const role = "storage_cleanup_rls_test";
        await db.none(`
          CREATE ROLE ${role};
          GRANT USAGE ON SCHEMA public TO ${role};
          GRANT SELECT ON files, files_versions TO ${role};
          ALTER TABLE files ENABLE ROW LEVEL SECURITY;
          ALTER TABLE files_versions ENABLE ROW LEVEL SECURITY;
          CREATE POLICY storage_cleanup_files ON files TO ${role} USING (false);
          CREATE POLICY storage_cleanup_versions ON files_versions TO ${role} USING (false);
        `);
        const rlsDb = {
          tx: (callback: (tx: DB) => unknown) =>
            db.tx(async (tx) => {
              await tx.none(`SET LOCAL ROLE ${role}`);
              return callback(tx as unknown as DB);
            }),
        } as unknown as DB;
        try {
          await assert.rejects(
            deleteUnreferencedFile(rlsDb, config, original.storage_key),
            /row-level security policy/,
          );
          assert.equal(fs.existsSync(join(folder, original.storage_key)), true);
        } finally {
          await db.none(`
            DROP POLICY storage_cleanup_files ON files;
            DROP POLICY storage_cleanup_versions ON files_versions;
            ALTER TABLE files DISABLE ROW LEVEL SECURITY;
            ALTER TABLE files_versions DISABLE ROW LEVEL SECURITY;
            REVOKE SELECT ON files, files_versions FROM ${role};
            REVOKE USAGE ON SCHEMA public FROM ${role};
            DROP ROLE ${role};
          `);
        }
      });

      await t.test("beforeEach lifecycle callbacks follow the outer transaction", async () => {
        const beforeHooks = hooks.beforeEach;
        const events: string[] = [];
        hooks.beforeEach = [
          ...(beforeHooks ?? []),
          {
            commands: { insert: 1 },
            validate: ({ data, onCommit, onRollback }) => {
              onCommit(async ({ db: committedDb }) => {
                assert.equal(committedDb, db);
                assert.ok(
                  await committedDb.oneOrNone("SELECT id FROM files WHERE id = $1", [data.id]),
                );
                events.push("commit");
              });
              onRollback(async ({ db: rolledBackDb }) => {
                assert.equal(rolledBackDb, db);
                assert.equal(
                  await rolledBackDb.oneOrNone("SELECT id FROM files WHERE id = $1", [data.id]),
                  null,
                );
                events.push("rollback");
              });
              if (data.original_name === "callback-failure.txt")
                throw new Error("beforeEach failed");
            },
          },
        ];
        try {
          await syncHooks();
          for (const outcome of ["commit", "rollback", "failure"]) {
            events.length = 0;
            let id: string | undefined;
            const mutation = files.dboBuilder.getTX(async (tx) => {
              const row = await tx.files!.insert(fileData(`callback-${outcome}`), {
                returning: "*",
              });
              id = row.id;
              assert.deepEqual(events, []);
              if (outcome === "rollback") throw new Error("outer transaction failed");
            });
            if (outcome === "commit") {
              await mutation;
              assert.deepEqual(events, ["commit"]);
              await files.delete({ id });
            } else {
              await assert.rejects(mutation);
              assert.deepEqual(events, ["rollback"]);
            }
          }
        } finally {
          hooks.beforeEach = beforeHooks;
          await syncHooks();
        }
      });

      await t.test("outer rollback preserves replaced and deleted objects", async () => {
        const before = list();
        for (const operation of ["update", "delete", "insert"] as const) {
          await assert.rejects(() =>
            files.dboBuilder.getTX(async (tx) => {
              if (operation === "update")
                await tx.files!.update({ id: original.id }, fileData("rollback"));
              if (operation === "delete") await tx.files!.delete({ id: original.id });
              if (operation === "insert") await tx.files!.insert(fileData("rollback"));
              assert.equal(read(original), "updated");
              throw new Error("rollback outer transaction");
            }),
          );
          assert.deepEqual(await files.findOne({ id: original.id }), original);
          assert.deepEqual(list(), before);
        }
      });

      await t.test("a failed multi-insert waits for other uploads before cleanup", async () => {
        const before = list();
        await assert.rejects(() =>
          files.insert([
            fileData("batch"),
            { data: Buffer.from("invalid"), original_name: "no-extension" },
          ]),
        );
        assert.deepEqual(list(), before);
      });

      await t.test("concurrent replacements leave one complete referenced object", async () => {
        const before = list();
        const beforeVersions = await versions(original.id);
        await Promise.all([
          files.update({ id: original.id }, fileData("first")),
          files.update({ id: original.id }, fileData("second")),
        ]);
        original = await files.findOne({ id: original.id });
        assert.equal(`${read(original)}.txt`, original.original_name);
        assert.equal(list().length, before.length + 2);
        assert.deepEqual(
          (await versions(original.id)).map(({ version }) => version),
          [...beforeVersions.map(({ version }) => version), original.version - 1, original.version],
        );
      });

      await t.test("version retention removes only unreferenced objects", async () => {
        config.versioning!.maxVersions = 2;
        let retained = await files.insert(fileData("retained-1"), {
          returning: "*",
        });
        const firstKey = retained.storage_key;
        try {
          await files.update({ id: retained.id }, fileData("retained-2"));
          await files.update({ id: retained.id }, fileData("retained-3"));
          retained = await files.findOne({ id: retained.id });
          assert.deepEqual(
            (await versions(retained.id)).map(({ version }) => version),
            [2, 3],
          );
          assert.equal(fs.existsSync(join(folder, firstKey)), false);
        } finally {
          await files.delete({ id: retained.id });
          config.versioning!.maxVersions = undefined;
        }
      });

      await t.test(
        "foreign-key failure preserves bytes and deletion waits for commit",
        async () => {
          await db.none(
            "CREATE TABLE storage_file_ref (file_id uuid REFERENCES files(id)); INSERT INTO storage_file_ref VALUES($1)",
            [original.id],
          );
          await assert.rejects(() => files.delete({ id: original.id }));
          assert.equal(fs.existsSync(join(folder, original.storage_key)), true);
          await db.none("DROP TABLE storage_file_ref");
          const storedKeys = new Set(
            (await versions(original.id)).map(({ storage_key }) => storage_key),
          );
          failDelete = true;
          await files.delete({ id: original.id });
          assert.ok(!(await files.findOne({ id: original.id })));
          assert.equal(fs.existsSync(join(folder, original.storage_key)), true);
          failDelete = false;
          await Promise.all([...storedKeys].map((storageKey) => remove(storageKey)));
        },
      );
      await t.test("cloud downloads and cleanup use the committed storage key", async () => {
        const objects = new Map<string, Buffer>();
        const getObjectUrl = (key: string) => `https://storage.invalid/${key}`;
        const cloud: CloudStorageClient = {
          type: "cloud",
          upload: ({ file, fileName }) => {
            assert.ok(Buffer.isBuffer(file));
            objects.set(fileName, file);
            return {
              type: "cloud",
              url: getObjectUrl(fileName),
              contentHash: "cloud-etag",
              contentLength: file.length,
            };
          },
          delete: (key) => {
            objects.delete(key);
          },
          downloadAsStream: (key) => Readable.from([objects.get(key)!]),
          getSignedUrlForDownload: getObjectUrl,
        };
        config.storageClient = cloud;
        const app = express();
        const fileServePath = "/storage-cloud";
        app.delete(`${fileServePath}/:id`, (_req, res) => {
          res.sendStatus(204);
        });
        const { destroy } = setupFileServeHandler(
          db,
          { ...config, fileServePath },
          cloud,
          app,
          files.dboBuilder.prostgles,
        );
        const server = app.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const html = { data: Buffer.from("<p>Cloud report</p>"), original_name: "report.html" };
        let row = await files.insert(html, { returning: "*" });
        assert.equal(row.local_file_path, null);
        const url = `http://127.0.0.1:${address.port}${fileServePath}/${row.id}`;
        try {
          const firstKey = row.storage_key;
          /* Older rows can already have a signed URL that serves the file inline. */
          await db.none("UPDATE files SET signed_url = $1, signed_url_expires = $2 WHERE id = $3", [
            getObjectUrl(firstKey),
            Date.now() + 86_400_000,
            row.id,
          ]);
          const head = await fetchStoredFile(url, "HEAD");
          assert.equal(head.status, 200);
          assert.equal(head.headers.get("content-disposition"), "attachment");
          assert.equal(head.headers.get("x-content-type-options"), "nosniff");
          assert.equal(await head.text(), "");
          const response = await fetchStoredFile(url, "GET", { Range: "bytes=3-7" });
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("content-range"), null);
          assert.equal(response.headers.get("content-disposition"), "attachment");
          assert.equal(await response.text(), html.data.toString());
          await assert.rejects(() =>
            files.dboBuilder.getTX(async (tx) => {
              await tx.files!.update({ id: row.id }, fileData("cloud-rollback"));
              throw new Error("rollback cloud update");
            }),
          );
          assert.deepEqual([...objects.keys()], [firstKey]);
          await files.update({ id: row.id }, fileData("cloud-updated"));
          row = await files.findOne({ id: row.id });
          assert.equal(row.signed_url, null);
          assert.equal(row.local_file_path, null);
          assert.deepEqual(
            (await versions(row.id)).map(({ local_file_path }) => local_file_path),
            [null, null],
          );
          assert.deepEqual(new Set(objects.keys()), new Set([firstKey, row.storage_key]));
          assert.equal(objects.get(row.storage_key)!.toString(), "cloud-updated");
          assert.equal(
            (await fetchStoredFile(url)).headers.get("location"),
            getObjectUrl(row.storage_key),
          );
          const revision = await fetchStoredFile(`${url}?version=1`);
          assert.equal(revision.status, 200);
          assert.equal(revision.headers.get("content-disposition"), "attachment");
          assert.equal(await revision.text(), html.data.toString());
          assert.equal(
            (await fetchStoredFile(`${url}?version=2`)).headers.get("location"),
            getObjectUrl(row.storage_key),
          );
          /* Unmounting the download route preserves the caller's handler on the same path. */
          destroy();
          assert.equal((await fetchStoredFile(url)).status, 404);
          assert.equal((await fetch(url, { method: "DELETE" })).status, 204);
          await files.delete({ id: row.id });
          assert.equal(objects.size, 0);
        } finally {
          await files.delete({ id: row.id });
          destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          config.storageClient = storage;
        }
      });
    } finally {
      failUpload = false;
      failDelete = false;
      storage.upload = upload;
      storage.delete = remove;
      hooks.afterEach = originalHooks;
      await syncHooks();
      await db.none("DROP TABLE IF EXISTS storage_file_ref");
      await files.delete({ id: original.id });
    }
  });
};

const fetchStoredFile = (
  url: string,
  method: "GET" | "HEAD" = "GET",
  headers: Record<string, string> = {},
) =>
  fetch(url, {
    method,
    headers: { Authorization: `Bearer ${Buffer.from("main").toString("base64")}`, ...headers },
    redirect: "manual",
  });
