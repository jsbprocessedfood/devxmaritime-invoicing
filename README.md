# Devx Maritime Invoicing

Run the app and its authoritative shared invoice database with Node.js 18 or newer:

```sh
npm start
```

Open `http://localhost:8080` (or the configured `PORT`). The server stores invoices in `invoices_database.json` by default; set `INVOICE_DB_FILE` to a persistent mounted path in hosted deployments. All invoice writes go through the server, concurrent stale writes are rejected, and connected browsers receive update notifications. Run a single server process against the database file; the JSON store is not a multi-instance database.

The app is not a static-only deployment: GitHub Pages cannot accept authoritative invoice writes. Deploy the Node server behind an authenticated company access layer before exposing real invoice data publicly.
