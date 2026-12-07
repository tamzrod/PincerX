# ICC format

Three layers: manifest.json (routing and per-node state), context/<id>.md (compact semantic knowledge), INDEX.md (concise routing mirror). Tree primary, connectors secondary. Each node declares id, file, parent, children, connectors (target/relation), sources (repository-relative material dependencies), and state (baseline full commit SHA or null, overlay unknown/clean/audited, validity unverified/partial/stale/current, fingerprints for audited overlay). Snapshot provenance never certifies every node.

Knowledge includes scope, ownership/non-ownership, established facts/contracts, unresolved questions and source evidence. Distinguish planned, mocked, implemented and verified. Parent is independently useful at broader resolution. No task history or bulk source copies.

Current requires verified facts, complete material dependency coverage, comparable baseline and audited overlay. Unknown overlay is not clean. Migrated nodes begin unverified until individually checked. Structural validation must check unique IDs, reciprocal tree, cycles, connectors, file paths, source syntax, state plausibility and index parity; it cannot prove semantic truth.
