# A subscription billing ledger

The smallest system that cannot avoid the hard questions about data.

## Why this exists

The reference demo for Regen Engineering runs in memory. So does the brownfield
pilot's knowledge, in the sense that neither has ever had to answer the first
question an experienced engineer asks:

> Fine. You regenerated my service. What happened to my database?

[REP-0005](https://github.com/tysoncung/regen.engineering/blob/main/reps/REP-0005-stateful-systems.md)
answers that in prose. This system exists to find out whether the answer
survives contact with a real schema, and it was built rather than borrowed so
the awkward cases could be chosen deliberately instead of hoped for.

## Why billing

Because data loss is obviously unacceptable here, and obviousness is useful when
the point is to make an argument. Nobody needs persuading that a subscriber's
payment history matters, so the discussion stays on whether the method protects
it rather than on whether it is worth protecting.

It is also a domain where schema pressure is ordinary rather than contrived. A
name that has to become two fields, a currency that was implicit until it was
not, a card that was one per customer until it was several: none of these are
invented for the demonstration. They are what happens to a billing system in its
second year.

## Deliberately small

Four entities, four migrations, one module. Readable in a sitting, because a
reference system nobody finishes reading demonstrates nothing.

Deliberately **not** a good billing system. There is no payment provider, no
dunning, no tax, no proration, and the money handling would not survive an
auditor. Those omissions are not oversights; each one would add code without
adding a data question, and the data questions are the entire point.
