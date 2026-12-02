# Capabilities

The reference views use invented data. This table describes their production source and which integration work remains.

| Capability | Databricks or external source | Reference implementation |
| --- | --- | --- |
| Product discovery and filters | Unity Catalog discovery and authorized registry views | Hall plan, search, filters, saved views and directory |
| Local and global marketplaces | Product publication, BU groups and domain ownership | Scope switcher, BU views and group matrix |
| Product specifications | ODPS files in Git | Schema-valid identity, team, support, input and output ports |
| Per-port contracts | ODCS files in Git | Form and YAML views; vendored schema validation |
| KPIs | Unity Catalog metric views and ODCS 3.2.0 | Measures, dimensions, definitions and invented previews |
| Certification and classification | Unity Catalog tags and release checks | Tiers, classification labels and publish checklist |
| Visibility | User-authorized registry queries and Unity Catalog groups | Simulated local, restricted and global visibility |
| Domain products | Domain catalogs and contracted BU parts | Parts, delivery states, owner groups and input contracts |
| Lineage and impact | Declared inputs and lineage system tables | Product/port graph, node filters, blast radius and masked nodes |
| Access requests | Request for access and configured destinations | Terms, purpose, requester, modes and simulated outcomes |
| Approvals and recertification | The external access management system | Status links; decisions remain external |
| Product changes | Git branches, code owners and release jobs | Editor, publish checks and simulated pull requests |
| Quality and SLA | Contract tests, pipeline expectations and monitoring results | Column results, dimensions, history and breach views |
| Governance and demand | Registry aggregates and system tables | Policies, coverage, duplicate findings and zero-result searches |
| Product questions | Genie Agent on authorized registry views | Invented answers with product citations |
| Stars, watches and drafts | Application state | Browser persistence and optional server sync |
| Signed-in identity | Databricks Apps headers and SDK | `/api/me`, forwarded user identity and fail-closed behavior |
| State isolation | Lakebase Postgres | Pooled OAuth connections, explicit user predicates and forced row-level security |
| User deletion | State API and a production lifecycle job | Delete-my-data action and API |
| Regional and partner sharing | OpenSharing | Port metadata and disabled reference switch |

The [Data Contract CLI](https://github.com/datacontract/datacontract-cli) is an optional open-source CI dependency under the MIT licence. It can import contracts, lint them, run tests and check breaking changes. It is not bundled or required by the offline prototype tests.

Production availability and authorization requirements depend on the target workspace. See the [Databricks Apps documentation](https://docs.databricks.com/en/dev-tools/databricks-apps/) and the [Unity Catalog documentation](https://docs.databricks.com/en/data-governance/unity-catalog/).
