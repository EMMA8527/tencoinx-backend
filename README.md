# Tencoinx Backend API

## Folder Structure
- `Common`: The common folder is used to store components that are shared across multiple modules and are fundamental to the application's structure, e.g (Decorators, Filters, Guards, Interceptors, Pipes, .. )
- `Modules`: The modules folder is the core of your application, containing feature-specific modules. (controller, services, ....)
- `Config`:  The config folder is used for storing configuration files that manage different environments and settings, e.g Environment Configurations, App Configuration ..
- `Shared`: The shared folder includes modules or services that are used across multiple features of the application. This ensures reusability and avoids duplication of common functionalities.
- `Utils`: The utils folder is used for utility functions and helper methods that can be utilized throughout the application. These functions typically include common operations like data formatting, calculations, or other reusable logic.

## Project setup

```bash
$ npm install
```

## Environment

Copy `.env.example` to `.env` and fill in the blanks.

## Database

Postgres, through Prisma. The schema and migrations live in `prisma/`, and the admin dashboard uses the same database with a copy of the schema.

```bash
# create the tables, or apply new migrations (also on every deploy)
$ npm run db:migrate:deploy

# after editing prisma/schema.prisma, against a local database only
$ npm run db:migrate:dev -- --name what_changed
```

After a schema change, run `npm run prisma:sync` in the admin repo.

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Webhook Payload 

```json
// deposit
{
  "event": "charge.completed",
  "data": {
    "id": 285959875,
    "tx_ref": "VA-DEP-TEST-001",
    "flw_ref": "FLW-MOCK/ABC123",
    "amount": 5000,
    "charged_amount": 5000,
    "currency": "NGN",
    "status": "successful",
    "payment_type": "bank_transfer",
    "created_at": "2026-07-14T21:00:00.000Z",
    "account_number": "REPLACE_WITH_REAL_VIRTUAL_ACCOUNT_NUMBER",
    "customer": {
      "id": "USER_ID",
      "name": "Full name",
      "phone_number": null,
      "email": "EMAIL"
    },
    "meta": {
      "account_number": "REPLACE_WITH_REAL_VIRTUAL_ACCOUNT_NUMBER"
    }
  }
}
// Transfer

{
  "event": "transfer.completed",
  "event.type": "Transfer",
  "data": {
    "id": 33286,
    "account_number": "0690000033",
    "bank_name": "ACCESS BANK NIGERIA",
    "bank_code": "044",
    "fullname": "James Momoh",
    "created_at": "2026-07-14T21:00:00.000Z",
    "currency": "NGN",
    "debit_currency": "NGN",
    "amount": 3000,
    "fee": 26.875,
    "status": "SUCCESSFUL",
    "reference": "REPLACE_WITH_EXISTING_WDR_REFERENCE",
    "narration": "Payout test",
    "complete_message": "Successful",
    "requires_approval": 0,
    "is_approved": 1
  }
}
```