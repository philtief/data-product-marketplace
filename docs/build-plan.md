# Build plan

The reference implementation includes the browser workflows and a working identity/state server. Production integrations follow the sequence below. Each phase ends with checks of allowed and denied behavior in the target environment.

| Phase | Deliverable | Exit checks |
| --- | --- | --- |
| Registry | Regional product, port, contract, lineage, quality and BU views, refreshed by the release job | BU B receives none of BU A's local rows; global entries are visible to permitted users; the writer can merge into unfiltered base tables; masked graph nodes reveal no private names. |
| Read path | User-authorized registry and Unity Catalog queries behind the prototype views | Test with two BUs and named restricted groups. Confirm catalog bindings, workspace access and response time with representative product counts. |
| Graph and questions | Declared/observed lineage and a Genie Agent over authorized registry views | Flag undeclared dependencies; preserve masked endpoints; answers cite visible products only. |
| Requests | Request for access routed to the configured access system | Purpose and principal reach the destination; a failed submission creates no successful log row or grant; external and disabled modes behave as configured. |
| Changes | Git branches, code owners, schema validation, contract checks and release automation | A reviewed merge applies the specification and refreshes the registry. The browser cannot write grants directly. |
| State and operations | Lakebase state, user lifecycle cleanup, audit, monitoring and accessibility | Verify isolation, OAuth refresh, pool concurrency, recovery after suspension, user deletion, keyboard access and small-screen layouts. |
| Sharing | Selected regional and partner ports | Verify recipient policy, regional eligibility, masked data and contract versions before enabling a route. |

Use the vendored schemas for offline validation, and run the Python suites and browser smoke after each change. The generated captures support visual review of labels, clipping and small-screen behavior. Review permissions and legal requirements before publishing or deploying a production integration.
