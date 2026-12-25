# Jewellery marketplace API

Node 22.18 or later, Fastify, PostgreSQL 16. TypeScript runs directly, so there is no build step.

## Start

    createdb jewellery          # or: docker compose up -d db
    npm install
    export DATABASE_URL=postgres://postgres:postgres@localhost:5432/jewellery
    npm run migrate
    npm run seed                # sample data; prints the staff password
    npm run dev                 # http://localhost:4000, docs at /docs

`docs/openapi.json` is the same contract as a file. Set `CORS_ORIGINS` to the admin panel's address; the default is http://localhost:5173.

Tests wipe their database, so its name must end in `_test`:

    createdb jewellery_test
    TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/jewellery_test npm test

## Try it

1. `POST /auth/customer/code` with `{"phone":"9812345670"}`. In development the reply includes `devCode`.
2. `POST /auth/customer/verify` with the phone and code. Send the token as `Authorization: Bearer ...`.
3. `PUT /cart/{sku}`, `POST /checkouts`, `POST /checkouts/{id}/pay`, then `POST /sandbox/pay` to act as the gateway.

Sample vendor: phone 9000000110. Staff: aditi@example.com (super admin), nitin@ (finance), sana@ (support), kiran@ (catalogue).

## Layout

| Path | What it holds |
|---|---|
| `sql/` | Database, applied in order by `npm run migrate`. Add new files, never edit applied ones |
| `src/orders.ts` | Stock holds, pricing, checkout, order steps, refunds |
| `src/rules.ts` | Money rules. A copy of the admin panel's file; a test fails if they differ |
| `src/jobs.ts` | Every 15 seconds: expire checkouts and orders, release payouts, send refunds and messages, delete old photos |
| `src/providers.ts` | Payment gateway, SMS and push, try-on, file storage (disk or database) |
| `src/routes/` | Endpoints by user |

## Deploy a test server on Vercel

1. Create a PostgreSQL 16 database near your Vercel region (Neon or Supabase work) and copy its **pooled** address.
2. In Vercel, open Settings, Environment Variables and add:

| Name | Value |
|---|---|
| `DATABASE_URL` | The database address, with `?sslmode=require` at the end if it is not there |
| `DATA_KEY` | Output of `openssl rand -base64 32`. Keep a copy; without it stored PANs and codes cannot be read |
| `PAYMENT_WEBHOOK_SECRET` | Any long random text |
| `CRON_SECRET` | Another long random text |
| `CORS_ORIGINS` | The admin panel's address, such as `https://your-admin.vercel.app`, with no `/` at the end |
| `ADMIN_URL` | The same address |
| `SANDBOX` | `true` |
| `SHOW_CODES` | `true`. Shows sign-in codes on screen, because no SMS service is connected |

3. Deploy. The build creates the tables. Open `/health`; it should start with `{"ok":true,"sandbox":true` . `databaseMs` is the time to reach the database; over about 10 means the API and database are in different regions.
4. To load the sample shops and staff, run once on your computer, with the same two values as in Vercel:

       DATABASE_URL="..." DATA_KEY="..." npm run seed

   It prints the staff password. It refuses to touch a database that already has shops.

**With `SHOW_CODES=true` anyone who has the address can sign in as any customer or shop.** Use sample data only, and remove it before real people use the server.

How Vercel differs from a normal server:

- Timed work (order timers, refunds, messages) runs whenever someone uses an app, at most every 15 seconds, and once a day from `vercel.json`. If nobody has an app open, a late order waits until someone does. On the Pro plan change the schedule to `* * * * *` to run it every minute.
- Uploads are kept in the database, up to 4 MB each. Move them to object storage before you have many photos.
- Rate limits are counted per running copy.
- Vercel starts the server from `src/app.ts`. Keep that name.

## Rules the server enforces

- Prices come only from the server: weight x rate + making + stones + 3% GST. Checkout freezes them for 10 minutes.
- Stock is held at checkout and deducted on payment. The database refuses negative stock, repeated hallmark IDs and repeated certificates.
- An order exists only after the gateway's signed message. Late or double payments are refunded.
- Commission is 2% of the whole bill. A shop's own rate wins over a category rate. Rules are stored with each order.
- A payout batch must be approved by a second person.
- Activity log, order history and metal rates can be added to but never changed.

## Before going live

- Write the real gateway, SMS, push and try-on code in `providers.ts`, then change the check at the end of `config.ts`. The server refuses to start in production without `SANDBOX=true` until then.
- Use object storage instead of local disk if you run more than one server.
- Rate limits are kept in memory per server. Use Redis for several servers.
- Add two-step sign-in for staff, malware scanning for uploads, and tested database backups.
