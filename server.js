"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const DB_FILE = process.env.INVOICE_DB_FILE || path.join(ROOT, "invoices_database.json");
const MAX_BODY_BYTES = 50 * 1024 * 1024;
const clients = new Set();
let revision = 0;
let invoices = loadDatabase();

function loadDatabase() {
  if (!fs.existsSync(DB_FILE)) return {};
  const parsed = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid invoice database format in ${DB_FILE}`);
  }
  return parsed;
}

function snapshot() {
  return { revision, invoices };
}

function writeDatabase(nextInvoices) {
  const directory = path.dirname(DB_FILE);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryFile = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(nextInvoices, null, 2), "utf8");
  fs.renameSync(temporaryFile, DB_FILE);
}

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(data));
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => {
      body += chunk;
      if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds the 50 MB limit."));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Request body must be valid JSON."));
      }
    });
    request.on("error", reject);
  });
}

function publishState() {
  const event = `event: state\ndata: ${JSON.stringify({ revision })}\n\n`;
  for (const response of clients) response.write(event);
}

function commit(nextInvoices) {
  writeDatabase(nextInvoices);
  invoices = nextInvoices;
  revision += 1;
  publishState();
  return snapshot();
}

function isValidInvoice(record) {
  return record && typeof record === "object" && !Array.isArray(record) &&
    typeof record.invNo === "string" && record.invNo.trim().length > 0;
}

function serveStatic(request, response, pathname) {
  const requestedPath = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
  const filePath = path.resolve(ROOT, `.${requestedPath}`);
  if (!filePath.startsWith(`${ROOT}${path.sep}`) || filePath === path.resolve(DB_FILE)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  let content;
  try {
    content = fs.readFileSync(filePath);
  } catch {
    response.writeHead(404);
    response.end("Not found");
    return;
  }

  const types = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml"
  };
  response.writeHead(200, {
    "Content-Type": types[path.extname(filePath)] || "application/octet-stream",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(request.method === "HEAD" ? undefined : content);
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  try {
    if (url.pathname === "/api/health" && request.method === "GET") {
      sendJson(response, 200, { status: "ok", revision, invoiceCount: Object.keys(invoices).length });
      return;
    }

    if (url.pathname === "/api/state" && request.method === "GET") {
      sendJson(response, 200, snapshot());
      return;
    }

    if (url.pathname === "/api/events" && request.method === "GET") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      response.write(`event: state\ndata: ${JSON.stringify({ revision })}\n\n`);
      clients.add(response);
      request.on("close", () => clients.delete(response));
      return;
    }

    if (url.pathname === "/api/invoices" && request.method === "PUT") {
      const body = await readJson(request);
      if (!Number.isInteger(body.expectedRevision) || !Array.isArray(body.records) ||
          body.records.some(record => !isValidInvoice(record))) {
        sendJson(response, 400, { error: "expectedRevision and valid invoice records are required." });
        return;
      }
      if (body.expectedRevision !== revision) {
        sendJson(response, 409, { error: "Database revision conflict.", state: snapshot() });
        return;
      }

      const nextInvoices = { ...invoices };
      for (const record of body.records) {
        const invNo = record.invNo.trim();
        nextInvoices[invNo] = { ...record, invNo, savedAt: new Date().toISOString() };
      }
      sendJson(response, 200, { state: commit(nextInvoices) });
      return;
    }

    if (url.pathname === "/api/invoices" && request.method === "DELETE") {
      const body = await readJson(request);
      if (!Number.isInteger(body.expectedRevision) || !Array.isArray(body.invNos) ||
          body.invNos.some(invNo => typeof invNo !== "string" || !invNo.trim())) {
        sendJson(response, 400, { error: "expectedRevision and invoice numbers are required." });
        return;
      }
      if (body.expectedRevision !== revision) {
        sendJson(response, 409, { error: "Database revision conflict.", state: snapshot() });
        return;
      }
      const nextInvoices = { ...invoices };
      for (const invNo of body.invNos) delete nextInvoices[invNo];
      sendJson(response, 200, { state: commit(nextInvoices) });
      return;
    }

    if ((request.method === "GET" || request.method === "HEAD") && !url.pathname.startsWith("/api/")) {
      serveStatic(request, response, url.pathname);
      return;
    }

    sendJson(response, 404, { error: "Not found." });
  } catch (error) {
    console.error("Request failed:", error);
    if (!response.headersSent) sendJson(response, 500, { error: "The server could not complete the request." });
    else response.end();
  }
});

const heartbeat = setInterval(() => {
  for (const response of clients) response.write(": heartbeat\n\n");
}, 30000);

server.listen(PORT, HOST, () => {
  console.log(`Devx Maritime invoices listening on http://${HOST}:${PORT}`);
  console.log(`Authoritative invoice database: ${DB_FILE} (${Object.keys(invoices).length} records)`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const response of clients) response.end();
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
