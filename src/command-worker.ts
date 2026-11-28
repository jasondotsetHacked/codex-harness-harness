import { createServer, request, type IncomingMessage } from "node:http";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { field, object, RequestError } from "./command-input.js";

export async function jsonBody(message: IncomingMessage, limit = 65_536): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message.iterator({ destroyOnReturn: false })) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > limit) {
      message.resume();
      throw new RequestError(413, "Request exceeds the size limit");
    }
    chunks.push(data);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RequestError(400, "Invalid JSON"); }
}

export function searchText(body: string, query: string) {
  const needle = query.toLowerCase();
  return body.split(/\r?\n/).flatMap((line, index) => {
    const position = line.toLowerCase().indexOf(needle);
    return position < 0 ? [] : [{ line: index + 1, excerpt: line.slice(Math.max(0, position - 80), position + 180) }];
  }).slice(0, 8);
}

export function workerSearch(path: string, body: string, query: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: path, path: "/search", method: "POST", signal,
      headers: { "content-type": "application/json" } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("Worker rejected the request"));
        return;
      }
      void jsonBody(res, 16_384).then(resolve, reject);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ body, query }));
  });
}

export function startWorker(path: string) {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old) {
    if (!old.isSocket()) throw new Error("Worker socket path is occupied");
    unlinkSync(path);
  }
  const server = createServer({ requestTimeout: 5_000 }, async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/search") throw new RequestError(404, "Unknown worker operation");
      const input = object(await jsonBody(req, 150_000));
      const body = field(input.body, "source text", 20_000);
      const query = field(input.query, "query", 120);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(searchText(body, query)));
    } catch (error) {
      res.writeHead(error instanceof RequestError ? error.status : 500).end();
    }
  });
  server.listen(path, () => chmodSync(path, 0o600));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.env.CHH_WORKER_SOCKET;
  if (!path) throw new Error("CHH_WORKER_SOCKET is required");
  startWorker(path);
}
