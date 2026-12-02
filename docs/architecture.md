# Architecture

This reference implementation combines a static marketplace prototype with a FastAPI identity and state server. The product registry, access routing, Git editor, quality runs and Genie responses use invented fixtures. The sections below describe the production integration boundaries.

![Architecture](img/architecture.png)

## Records and deployment

| Record | Owner | Marketplace use |
| --- | --- | --- |
| ODPS product specifications and ODCS contracts | Git, with code owners | Render product identity, input and output ports, contracts and version history. Changes become reviewed pull requests. |
| Data, metadata, privileges and certification | Unity Catalog | Read objects and permitted metadata as the signed-in user. Release jobs apply reviewed specifications. |
| Product registry | Regional `group_registry` tables and views | Join product metadata, contract properties, lineage, quality, releases and group-level usage. |
| Access decisions | The configured access management system | Route Request for access to the owner; link each request to its external status. |
| User interface state | Lakebase, or local memory for server tests | Store watches, stars, drafts, saved views and the user's request log. |

Deploy one app per regional metastore in a workspace with the required catalog bindings. A scope switcher provides the group view and each business unit's marketplace. Test account-user access, workspace bindings and networking in the intended environment before inviting users.

The shipped server serves static files and identity/state endpoints. The production integration can add a generated client and richer backend while keeping these record boundaries. [Databricks Apps](https://docs.databricks.com/en/dev-tools/databricks-apps/) supplies the hosting and proxy identity.

## Products and visibility

Local products belong to a business unit (BU). Global BU products stay in that unit's catalog and appear as registry entries. Global domain products belong to a domain owner and live in a domain catalog such as `global_claims`. They can combine contracted BU parts or use products as inputs. The sample preserves the distinction in ODPS specifications and registry metadata.

The registry stores the groups that may browse each product. Production views evaluate the current user's group membership; the app queries those views with user authorization. Restricted products require explicit named groups. Governance details follow the same BU boundaries, and inaccessible graph nodes show a masked label. The prototype demonstrates these rules with fixtures; server-side enforcement must be implemented and tested with the live registry.

Unity Catalog privileges remain authoritative. The app service principal needs access to its own state store and the resources required by its configured integrations. It should not gain authority to change product grants through the interface.

## Product and contract model

The public sample uses ODPS 1.1.0 and ODCS 3.2.0. Every output port has a contract, including metric views as KPI ports. Tables, views, volumes, functions, models, AI Search indexes, MCP services and shares are separate port kinds. ODCS 3.2.0 measures and dimensions describe metric semantics.

`spec` contains the standard ODPS document; `registry` holds presentation and operational metadata. Contracts use `doc` and `registry` for the same separation. Standard `customProperties` carry extensions. Vendored schemas validate every product and contract offline.

| Registry table | One row per | Main fields |
| --- | --- | --- |
| `products` | Product version | Identity, BU or domain owner, region, publication, browse groups, certification, health and Git version |
| `product_parts` | BU contribution | Domain product, BU, part schema, contract/version, delivery status and SLA |
| `ports` | Output port version | Kind, securable, contract, request mode, terms, share regions and sunset |
| `contract_properties` | Contract property | Type, classification, semantic role, glossary links and quality rules |
| `lineage_edges` | Dependency edge | Source/target, product or port level, declared/observed flags and group-level reads |
| `quality_results`, `releases` | Check run or release | Rule, dimension, result, version, notice and time |
| `use_cases`, `bus`, `domains` | Reference entry | Versioned definitions from Git |
| `policies`, `policy_results`, `budgets` | Policy result or budget snapshot | CI results, compliance and resource use |

Refresh the registry on release and on a schedule for quality, usage and lineage. Show the refresh time. Usage is aggregated by group and BU.

## Graph, requests and changes

The graph compares declared ODPS inputs with observed asset lineage, rolled up to ports and products. It distinguishes observed reads without a declared contract from declared inputs with no recent use. An edge can retain a masked endpoint so that missing permission does not hide a dependency.

A request shows the port's terms and classification, then collects a purpose and principal. A production integration raises Request for access as the user and routes it to the external access system. The app stores the request reference and purpose in the user's log; approval and recertification stay in that system. External, disabled and hidden request modes come from port metadata.

The contract editor proposes ODPS/ODCS files on a Git branch. CI validates schemas, naming, business-term links, quality checks and breaking changes. Code owners approve changes; the release job applies the merged specification to Unity Catalog and refreshes the registry. The optional CLI choice is documented in [capabilities](capabilities.md).

## Identity and application state

`GET /api/me` uses the forwarded user token with `WorkspaceClient.current_user.me()` when available. Otherwise it returns proxy header identity. `X-Forwarded-User` is the primary stable ID and `X-Forwarded-Email` is the fallback. In Databricks Apps, missing identity fails closed with `401`. Local runs use an example identity.

The state API restricts keys to `mkt.*`, caps key and value sizes, and scopes every operation to the signed-in user. Lakebase connections use a pool with `min_size=0` and `max_size=4`, refreshed OAuth credentials, explicit user predicates and forced Postgres row-level security. The bundle configures the endpoint to suspend after 300 idle seconds.

Browser sync treats the server as authoritative, clears state on a user switch, handles timeouts and reports failed writes. Users can delete their own state. A production lifecycle job should also remove state when an account user is removed.

## Regional sharing

OpenSharing is an optional integration for regional registries, product ports, KPI ports and partners. The prototype leaves the switch off. Validate recipient identity, permitted regions and row/column policy behavior before enabling each path. Receiving regions must enforce their own access policy; sharing does not replace that enforcement.
