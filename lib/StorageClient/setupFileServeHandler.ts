import type e from "express";
import * as fs from "fs";
import { pipeline } from "node:stream/promises";
import { join } from "path";
import { pickKeys, type ALLOWED_CONTENT_TYPE } from "prostgles-types";
import { HTTP_FAIL_CODES } from "../Auth/AuthHandler";
import { registerExpressRoutes } from "../Auth/utils/removeExpressRoute";
import type { DB } from "../initProstgles";
import type { Prostgles } from "../Prostgles";
import type { FileTableConfig } from "../ProstglesTypes";
import { runClientRequest } from "../runClientRequest";
import { FILE_CONTENT_SELECT, FILE_LOOKUP_FIELDS } from "./fileTableDefinitions";
import { getFileVersionTableName } from "./fileVersionUtils";
import { getFileStorageKey } from "./getFileStorageKey";
import type { FileTableRow } from "./getFileTableConfig";
import type { StorageClient } from "./StorageClientTypes";

export const getFileServeRoute = (config: FileTableConfig) => {
  const fileTableName = config.tableName;
  const fileServeRoute = config.fileServePath ?? `/${fileTableName}`;
  if (fileServeRoute.endsWith("/")) {
    throw `fileServeRoute must not end with a '/'`;
  }
  return fileServeRoute;
};

export const setupFileServeHandler = (
  db: DB,
  config: FileTableConfig,
  storageClient: StorageClient,
  app: e.Express,
  prg: Prostgles,
) => {
  const fileTableName = config.tableName;
  const fileServeRoute = getFileServeRoute(config);
  const fileRouteExpress = fileServeRoute + "/:id";

  const serveFile: e.RequestHandler = async (req, res) => {
    try {
      const { id } = req.params;
      if (typeof id !== "string" || !id) {
        throw "Invalid media name";
      }
      const versionParam = req.query.version;
      const version = typeof versionParam === "string" ? Number(versionParam) : undefined;
      if (
        versionParam !== undefined &&
        (typeof versionParam !== "string" ||
          version === undefined ||
          !Number.isInteger(version) ||
          version < 1 ||
          String(version) !== versionParam)
      ) {
        throw "Invalid file version";
      }

      if (version && !config.versioning) {
        throw "File version requested but versioning is not enabled";
      }

      const file = (await runClientRequest.bind(prg)(
        {
          command: "findOne",
          tableName: version === undefined ? fileTableName : getFileVersionTableName(config),
          param1: pickKeys(
            { id, file_id: id, version },
            version === undefined ? FILE_LOOKUP_FIELDS.file : FILE_LOOKUP_FIELDS.revision,
          ),
          param2: {
            select: FILE_CONTENT_SELECT,
          },
          param3: undefined,
        },
        {
          res,
          httpReq: req,
        },
        undefined,
      )) as Pick<FileTableRow, keyof typeof FILE_CONTENT_SELECT> | undefined;

      if (!file) {
        res
          .status(HTTP_FAIL_CODES.NOT_FOUND)
          .send(version === undefined ? "File not found or not allowed" : "File version not found");
        return;
      }

      const storageKey = getFileStorageKey(file);
      const serveInline = INLINE_CONTENT_TYPES.has(file.content_type);
      if (storageClient.type === "cloud" && serveInline) {
        let url = version === undefined ? file.signed_url : undefined;
        const expires = version === undefined ? +(file.signed_url_expires || 0) : 0;

        const EXPIRES = Date.now() + SIGNED_URL_SECONDS * 1000;
        if (!url || expires < EXPIRES) {
          url = await storageClient.getSignedUrlForDownload(storageKey, SIGNED_URL_SECONDS);

          // Match the storage key to avoid caching a stale URL after replacement; NULL matches legacy files.
          if (version === undefined) {
            await db.any(
              "UPDATE ${fileTableName:name} \
              SET signed_url = ${signed_url}, \
              signed_url_expires = ${signed_url_expires} \
            WHERE id = ${id} \
            AND storage_key IS NOT DISTINCT FROM ${storage_key}::uuid",
              {
                fileTableName,
                id: file.id,
                storage_key: file.storage_key,
                signed_url: url,
                signed_url_expires: EXPIRES,
              },
            );
          }
        }

        res.redirect(url);
        return;
      }

      const headers = {
        "X-Content-Type-Options": "nosniff",
        ...(!serveInline && { "Content-Disposition": "attachment" }),
      };
      if (storageClient.type === "local") {
        const localFilePath = join(storageClient.localFolderPath, storageKey);
        if (!fs.existsSync(localFilePath)) {
          throw new Error("File not found");
        }
        res.contentType(file.content_type);
        res.sendFile(localFilePath, { dotfiles: "allow", headers });
      } else {
        /* Serve the attachment here so its headers also apply with existing cloud adapters. */
        const stream = await storageClient.downloadAsStream(storageKey);
        res.set(headers).contentType(file.content_type);
        if (req.method === "HEAD") {
          stream.destroy();
          res.end();
          return;
        }
        await pipeline(stream, res);
      }
    } catch (e) {
      if (res.destroyed || res.headersSent) return;
      console.log(e);
      res.status(HTTP_FAIL_CODES.BAD_REQUEST).send("Invalid/disallowed file");
    }
  };

  const destroy = registerExpressRoutes(app, () => {
    app.get(fileRouteExpress, serveFile);
  });
  return { destroy };
};

const SIGNED_URL_SECONDS = 60 * 60;

const INLINE_CONTENT_TYPES = new Set<string>([
  "application/json",
  "application/pdf",
  "text/plain",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/tiff",
  "image/webp",
  "audio/aac",
  "audio/flac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "video/mp4",
  "video/mpeg",
  "video/ogg",
  "video/quicktime",
  "video/webm",
] satisfies ALLOWED_CONTENT_TYPE[]);
