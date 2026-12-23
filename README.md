# prostgles-server

Isomorphic PostgreSQL client for [node](http://nodejs.org)

[![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/prostgles/prostgles-server-js/blob/master/LICENSE)
[![npm version](https://img.shields.io/npm/v/prostgles-server.svg?style=flat)](https://www.npmjs.com/package/prostgles-server)
![Tests](https://github.com/prostgles/prostgles-server-js/actions/workflows/main.yml/badge.svg)

## Features

- CRUD operations with end-to-end type safety
- Auto-Generated TypeScript Definition for Database schema
- Subscriptions to data and schema changes
- Fine grained access control
- Optimistic data replication

## Installation

```bash
npm install prostgles-server
```

## Quick start

```typescript
import prostgles from "prostgles-server";
/* Generated after any schema changes */
import type { DBGeneratedSchema } from "./DBGeneratedSchema";

prostgles<DBGeneratedSchema>({
  dbConnection: {
    host: "localhost",
    port: 5432,
    user: process.env.PG_USER,
    password: process.env.PG_PASS,
  },
  tsGeneratedTypesDir: __dirname,
  onReady: async ({ dbo }) => {
    const posts = await dbo.posts.find(
      { title: { $ilike: "%car%" } },
      { orderBy: { created: -1 }, limit: 10 },
    );
    console.log(posts);
  },
});
```

## Connecting a browser client

### Server

Install the additional dependencies in your server project and compile `server.ts` to CommonJS.

```bash
npm install express socket.io
npm install -D @types/express
```

`server.ts`

```typescript
import express from "express";
import { createServer } from "node:http";
import { join } from "node:path";
import prostgles from "prostgles-server";
import { Server } from "socket.io";

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { path: "/ws-api" });
app.use(express.static(join(__dirname, "public")));

prostgles({
  dbConnection: {
    host: "localhost",
    port: 5432,
    user: process.env.PG_USER,
    password: process.env.PG_PASS,
  },
  io,
  /* All clients can read every table and view. */
  publish: ["*", { select: true }],
  onReady: () => {
    if (!httpServer.listening) {
      httpServer.listen(3000);
    }
  },
});
```

### Browser

Install the client dependencies in your browser project.

```bash
npm install prostgles-client socket.io-client
```

Bundle either example for the browser. Place the built site in `public` next to the compiled `server.js`.

`App.tsx` (React)

```tsx
import { useProstglesClient } from "prostgles-client";

export const App = () => {
  const client = useProstglesClient();
  if (client.isLoading) {
    return null;
  }
  if (client.hasError) {
    return <>{String(client.error)}</>;
  }
  return <>Database tables: {Object.keys(client.db).join(", ")}</>;
};
```

`index.ts` (plain TypeScript)

```typescript
import prostgles from "prostgles-client";

const { db } = await prostgles({});
document.body.append(Object.keys(db).join(", "));
```

## Application context

Use `createProstgles` with `createContext` to initialize typed, instance-scoped dependencies after
the database object is ready. The returned context is available to `onReady`, server functions, and
table hooks. Registered cleanups run in reverse order before the context is recreated or destroyed.

```typescript
import { createProstgles } from "prostgles-server";
import type { DBGeneratedSchema } from "./DBGeneratedSchema";
import { ServiceManager } from "./ServiceManager";

const prostgles = createProstgles<DBGeneratedSchema>();

prostgles({
  dbConnection: process.env.DATABASE_URL!,
  createContext: async ({ dbo, onCleanup }) => {
    const serviceManager = await ServiceManager.create(dbo);
    onCleanup(() => serviceManager.destroy());
    return { serviceManager };
  },
  onReady: ({ context }) => {
    context.serviceManager;
  },
});
```

## License

[MIT](LICENSE)
