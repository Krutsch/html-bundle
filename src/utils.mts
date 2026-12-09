import type { Config } from "./bundle.mjs";
import type { Router } from "express-serve-static-core";
import { access, copyFile, mkdir, readFile } from "fs/promises";
import path from "path";
import http from "http";
import { Http2ServerRequest, Http2ServerResponse } from "node:http2";
import type { Server } from "node:net";
import { pathToFileURL } from "url";
import { createServer as createPolyglotServer } from "@httptoolkit/httpolyglot";
import express from "express";
import postcssrc from "postcss-load-config";
import cssnano from "cssnano";
import { createSSEAdapter } from "./hmr-sse.mjs";
import { type HMRMessage } from "./hmr-protocol.mjs";
import {
  addHMRCode as transformHMRCode,
  type ParsedHTML,
} from "./html-transformation.mjs";
export const bundleConfig = await getBundleConfig();

export function addHMRCode(
  html: string,
  file: string,
  ast?: ParsedHTML,
): string {
  return transformHMRCode(html, file, ast, bundleConfig.src);
}

export function fileCopy(file: string) {
  return copyFile(file, getBuildPath(file));
}

export function createDir(file: string) {
  const buildPath = getBuildPath(file);
  const dir = buildPath.split("/").slice(0, -1).join("/");
  return mkdir(dir, { recursive: true });
}

export function getBuildPath(file: string) {
  return file.replace(`${bundleConfig.src}/`, `${bundleConfig.build}/`);
}

// Every change the watcher detects is normalised into one of these events. The
// client dispatches on `type`, so the server never needs the old .ts->.js file
// renaming: module edits are delivered as "html" updates for the owning page(s).
export type HMREvent = HMRMessage;

export let serverSentEvents: undefined | ((event: HMREvent) => void);
export async function createDefaultServer(
  isSecure: boolean,
): Promise<[Router, Server]> {
  const router = express.Router();
  const routes = express.Router();

  if (isSecure) {
    routes.use((req, res, next) => {
      const socket = req.socket as typeof req.socket & { encrypted?: boolean };
      if (socket.encrypted) {
        next();
        return;
      }

      const host = req.headers.host || getDefaultHost();
      res.redirect(307, `https://${host}${req.originalUrl || req.url}`);
    });
  }

  routes.use(router);
  routes.use(express.static(path.join(process.cwd(), bundleConfig.build)));

  const sse = createSSEAdapter({ keepAlive: !isSecure });
  serverSentEvents = sse.publish;

  router.get("/hmr", (req, reply) => {
    sse.connect(req, reply);
  });

  routes.use(async (_req, res) => {
    res.setHeader("Content-Type", "text/html");
    const file = await readFile(
      path.join(process.cwd(), bundleConfig.build, "index.html"),
      {
        encoding: "utf-8",
      },
    );
    res.send(file);
  });

  const app = express().use(routes);
  if (!isSecure) return [router, http.createServer(app)];

  const http2App = express().use(routes);
  Object.setPrototypeOf(
    http2App.request,
    Object.create(
      Http2ServerRequest.prototype,
      Object.getOwnPropertyDescriptors(express.request),
    ),
  );
  Object.setPrototypeOf(
    http2App.response,
    Object.create(
      Http2ServerResponse.prototype,
      Object.getOwnPropertyDescriptors(express.response),
    ),
  );

  const server = createPolyglotServer(
    {
      tls: {
        key: bundleConfig.key || (await readFile("localhost-key.pem")),
        cert: bundleConfig.cert || (await readFile("localhost.pem")),
        ALPNProtocols: ["h2", "http/1.1"],
      },
    },
    (req, res) => {
      if (req instanceof Http2ServerRequest) {
        req.headers.host ??= req.authority;
        http2App(req, res);
      } else {
        app(req, res);
      }
    },
  );

  return [router, server];
}

export function listenOnAvailablePort(
  server: Server,
  port: number,
  host?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let candidatePort = port;

    const listen = () => {
      const onListening = () => {
        server.removeListener("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Server did not expose a listening port"));
          return;
        }
        resolve(address.port);
      };
      const onError = (error: NodeJS.ErrnoException) => {
        server.removeListener("listening", onListening);
        if (error.code !== "EADDRINUSE") {
          reject(error);
          return;
        }
        if (candidatePort >= 65535) {
          reject(error);
          return;
        }
        candidatePort += 1;
        listen();
      };

      server.once("listening", onListening);
      server.once("error", onError);
      server.listen({ port: candidatePort, host });
    };

    listen();
  });
}

function getDefaultHost() {
  const host = bundleConfig.host === "::" ? "localhost" : bundleConfig.host;
  return `${host}:${bundleConfig.port}`;
}

export async function getPostCSSConfig() {
  try {
    return await postcssrc({});
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // postcssrc throws "No PostCSS Config found" when the project is zero-config;
    // that is expected, so stay silent. Any other failure (e.g. a broken config
    // or a TypeScript config that cannot be loaded) would otherwise silently
    // degrade the build to cssnano-only, so surface it.
    if (!/No PostCSS Config found/i.test(message)) {
      console.error(
        `\u26A0\uFE0F  Could not load your PostCSS config \u2013 falling back to cssnano only. ${message}`,
      );
    }
    return { plugins: [cssnano], options: {}, file: "" };
  }
}

async function getBundleConfig(): Promise<Config> {
  const base = {
    build: "build",
    src: "src",
    port: 5000,
    esbuild: {},
    "html-minifier-terser": {},
    terser: false,
    deletePrev: true,
    critical: {},
    isCritical: false,
    hmr: false,
    licenseNotices: false,
    secure: false,
    handler: "",
    host: "::",
  };

  const cfgPath = path.resolve(process.cwd(), "bundle.config.js");
  try {
    await access(cfgPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return base;
    throw error;
  }
  const config = await import(pathToFileURL(cfgPath).href);
  return { ...base, ...config.default };
}
