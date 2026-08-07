# billing

Subscribers, plans, subscriptions, and payment methods. One module, one SQLite
file, no dependencies.

## What it stores

Four entities, described in [data.schema.yaml](data.schema.yaml) at version 5.
The shape reached that version through four migrations, and three of the fields
that look odd are odd because of something that happened to real rows. Read
[the migrations](migrations/) in order before concluding anything is a mistake.

## Interface

| Method | Path | |
|---|---|---|
| POST | `/subscribers` | Create a subscriber |
| GET | `/subscribers/{id}` | Read one, with their subscription and payment methods |
| POST | `/subscribers/{id}/cancel` | Cancel, ending any active subscription |
| POST | `/subscribers/{id}/payment-methods` | Add a payment method |
| DELETE | `/payment-methods/{id}` | Remove one, promoting a new default if needed |
| POST | `/plans` | Create a plan |
| GET | `/plans` | List plans |
| POST | `/subscriptions` | Start a subscription |
| POST | `/subscriptions/{id}/end` | End one |
| GET | `/health` | Liveness |

The authoritative version is [api.openapi.yaml](api.openapi.yaml). Where this
table and that file disagree, the file is right and this table is a bug.

## What it deliberately is not

There is no payment provider, no dunning, no tax, no proration, and no invoice
entity. Each of those would add code without adding a data question, and the
data questions are the point. The one omission that is arguably a real gap is
invoices, and [ASM-001](assumptions/ASM-001.md) says why.
