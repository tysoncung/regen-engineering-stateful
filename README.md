# regen-engineering-stateful

A subscription billing ledger, and the reference system for
[REP-0005](https://github.com/tysoncung/regen.engineering/blob/main/reps/REP-0005-stateful-systems.md):
what Regen Engineering has to say about systems that own data.

Everything else in this methodology runs in memory. That was not an oversight of
the examples, it was an unexamined assumption in the method, and it hid the first
question any experienced engineer asks: *you regenerated my service, what
happened to my database?*

## Run it

No dependencies. Node 22.5 or later, for `node:sqlite`.

```bash
node contracts/run.mjs        # 18 scenarios against a service it starts itself
node contracts/vacuity.mjs    # the same suite against a deliberately wrong one
```

The second matters more than it sounds. A suite that passes first time is the
moment to distrust it, and this one found three vacuous scenarios out of
eighteen on its first run: two asserted a flag the service had just echoed back,
and one asserted a version number any service could claim. All three passed
against a straw implementation that stored nothing at all.

## The result this system exists to produce

`fixtures/wrong/server.mjs` is the real implementation with **one change**:
instead of running the migration chain, it creates the current schema at startup,
dropping whatever was there. That is not a strawman. "Create the schema on
startup" is among the most natural things a regenerating agent writes, especially
from a data schema that describes version 5 as a finished shape.

| | |
|---|---|
| `node contracts/run.mjs` | **18/18 pass** |
| `node contracts/stateful.mjs` | **1/9 pass** |

Same code. The ordinary suite cannot see the defect, and not through any
weakness in its scenarios: every one of them starts from an empty database,
where having just wiped it is indistinguishable from having just created it. The
service is otherwise flawless. It serves every endpoint correctly and enforces
every rule, on the wreckage.

The one stateful assertion it passes is the schema version, because it writes a
plausible row into the migration table. Even that is a claim a service can make
about itself.

```bash
node contracts/stateful.mjs                                # populate, restart, read
node contracts/stateful.mjs --impl fixtures/wrong/server.mjs   # exits 1
```

Both halves of that comparison run in CI, so the demonstration cannot quietly
stop being true.

## The better answer, which this system cannot show

A reader pointed out that the strongest fix is not a test at all: give the
running service DML rights only, keep DDL on a separate migrator identity, and
run migrations as an explicit deployment step. The destructive implementation
then fails on its first statement, in production as well as in CI, rather than
being caught afterwards by a suite somebody has to remember to run.

They are right, and SQLite cannot demonstrate it: no roles, no GRANT, one file
and whoever opens it can do anything. [ADR-003](billing/knowledge/decisions/ADR-003.md)
records the reasoning and why it stays `draft` here, because promoting it would
claim a property this system does not have.

## What has not been done

**The Regeneration Test has never been run on this system.** The harness works
and has been exercised with the same implementation on both sides, which proves
the plumbing and proves nothing about the knowledge. The
[Trigger says so every week](https://github.com/tysoncung/regen-engineering-stateful/issues/1)
and it is right.

[REGENERATION-TEST.md](REGENERATION-TEST.md) is the protocol, and it is runnable
in about an hour by anyone who did not write this code. The reason it is a
protocol rather than a result is that the person who built this cannot run it
honestly: any regeneration produced by someone who knows what the code says is
contaminated, which is exactly the failure the isolation rule exists to prevent.

## What it is built to make awkward

Four migrations, chosen because each is a case that only exists once there are
rows:

| | |
|---|---|
| [MIG-001](billing/knowledge/migrations/MIG-001.md) | A field that must **split**. `name` becomes `given_name` and `family_name`, and the split is wrong for some people no matter what rule is chosen. |
| [MIG-002](billing/knowledge/migrations/MIG-002.md) | A **required column needing a backfill**, and unusually one where the backfilled value is recovered rather than guessed. |
| [MIG-003](billing/knowledge/migrations/MIG-003.md) | A relationship going **one-to-one to one-to-many**. The only one that changes a shape rather than a field, and the only one where the old implementation stops working outright. |
| [MIG-004](billing/knowledge/migrations/MIG-004.md) | A **destructive** migration that loses information permanently, and with it the question of what regenerability means once the old code cannot run against current data. |

## The decision worth arguing with

A fresh database is built by running the migration chain from version 1, not by
a script that creates version 5 directly ([ADR-001](billing/knowledge/decisions/ADR-001.md)).
That costs milliseconds and removes the class of bug where the shape a new
install gets is produced by different code from the shape an old install has.

The other is [ADR-002](billing/knowledge/decisions/ADR-002.md): migrations
destroy the old shape rather than leaving it alongside. Two of these four
therefore lose information that cannot be recovered. That cost was accepted
rather than argued away, on the grounds that a column nothing writes is a column
someone eventually reads, and the system already had two screens showing
different prices for the same subscription because of exactly that.

## Deliberately not a good billing system

No payment provider, no dunning, no tax, no proration, no invoices. Each would
add code without adding a data question. The one omission that is arguably a
real gap is invoices, and [ASM-001](billing/knowledge/assumptions/ASM-001.md)
says why it is recorded as an assumption with a review date rather than quietly
left out.
