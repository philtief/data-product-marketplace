/* Static prototype: app-owned state stays in this browser's localStorage. */
(() => {
  "use strict";
  const data = window.MKT_DATA;
  // Keep this pure projection in step with build_context_pack in app/app.py.
  function buildContextPack(data, productId, portId) {
    const copy = value => JSON.parse(JSON.stringify(value));
    const product = data.products.find(p => p.spec.id === productId);
    if (!product) throw Error("Unknown product");
    const {spec, registry} = product;
    const port = (spec.outputPorts || []).find(p => p.id === portId);
    if (!port) throw Error("Unknown output port");
    const contract = data.contracts[port.contractId];
    if (!contract) throw Error("Unknown port contract");
    const doc = contract.doc, results = contract.registry || {};
    const extensions = record => Object.fromEntries((record.customProperties || []).filter(p => p.vendor === "data-marketplace").map(p => [p.property, p.value]));
    const props = extensions(port), server = (doc.servers || [])[0] || {};
    const kind = props.portKind || {tables: "table", views: "view", metricViews: "metric_view", files: "volume", models: "model", functions: "function", vectorIndexes: "vector_index", mcpServices: "mcp_service", shares: "share", topics: "topic"}[port.type] || port.type || null;
    const platform = props.platform || registry.platform || server.type || "databricks";
    const firstSchema = (doc.schema || [])[0] || {};
    const location = props.location || props.securable || server.location || [server.catalog || server.database || server.project, server.schema || server.dataset, firstSchema.physicalName || firstSchema.name].filter(Boolean).join(".");
    const mode = props.requestMode || results.request_mode || "request";
    const replacements = {"catalog.schema.object": location, location, dataProductId: productId, product: productId, outputPortId: portId, port: portId, platform, dataContractId: doc.id ?? port.contractId};
    const destination = (props.requestUrl || "").replace(/\{([^{}]+)\}/g, (match, key) => key in replacements ? encodeURIComponent(String(replacements[key])) : match);
    const access = {
      request_mode: mode,
      destination: ["hidden", "disabled"].includes(mode) ? null : destination || (mode === "request" ? "Access management system" : null),
      ask_for: {product_id: productId, port_id: portId, contract_id: doc.id ?? null, contract_version: doc.version ?? null, location, provide: ["requesting principal", "intended purpose"]},
      note: props.requestNote || ""
    };
    const fields = ["name", "businessName", "logicalType", "semanticType", "description", "classification", "required", "primaryKey", "synonyms"];
    const column = prop => ({...Object.fromEntries(fields.filter(key => key in prop).map(key => [key, copy(prop[key])])), ...("properties" in prop ? {properties: prop.properties.map(column)} : {})});
    const schema = (doc.schema || []).map(s => ({...Object.fromEntries(["name", "businessName", "description"].filter(key => key in s).map(key => [key, copy(s[key])])), properties: (s.properties || []).map(column)}));
    const relationships = [], definitions = [], rules = [], entityContext = [];
    function collect(record, path, field = null) {
      relationships.push(...(record.relationships || []).map(r => ({path, ...copy(r)})));
      definitions.push(...(record.authoritativeDefinitions || []).map(d => ({path, ...copy(d)})));
      if ("context" in record && !["product", "port", "contract"].includes(path)) entityContext.push({path, context: copy(record.context)});
      for (const rule of record.quality || []) {
        let result = (results.quality_results || {})[rule.id] ?? (results.quality_results || {})[rule.dimension] ?? "unknown";
        if (field) result = {pass: "passed", fail: "failed"}[(results.property_results || {})[field]] || "unknown";
        rules.push({path, rule: copy(rule), result: copy(result)});
      }
      (record.properties || []).forEach((child, index) => collect(child, `${path}/properties/${index}`, child.name));
    }
    collect(spec, "product"); collect(port, "port"); collect(doc, "contract");
    (doc.schema || []).forEach((item, index) => collect(item, `schema/${index}`));
    const context = Object.fromEntries([["product", spec], ["port", port], ["contract", doc]].filter(([, record]) => "context" in record).map(([key, record]) => [key, copy(record.context)]));
    if (entityContext.length) context.entities = entityContext;
    const description = spec.description || {}, team = spec.team || {};
    const source = row => Object.fromEntries(["repository", "path", "commit"].map(key => [key, row[key] ?? null]));
    const pack = {
      product: {id: productId, name: spec.name ?? null, stand_code: `${spec.domain ?? null}·${String(registry.aisle || 0).padStart(2, "0")}·${String(registry.stand || 0).padStart(2, "0")}`, domain: spec.domain ?? null, business_unit: spec.tenant ?? null, owner: team.name ?? null, steward: (team.members || []).filter(m => m.role === "steward").map(m => m.username || m.name || null), certification: registry.certification ?? "none", status: spec.status ?? null},
      port: {id: portId, name: port.name ?? null, kind, platform, location},
      purpose: description.purpose ?? "", usage: description.usage ?? "", limitations: description.limitations ?? "", schema,
      relationships, authoritativeDefinitions: definitions,
      quality: {rules, latest: copy(results.ci || {}), dimensions: copy(results.quality_results || {}), columns: copy(results.property_results || {})},
      sla: {properties: copy(doc.slaProperties || []), state: registry.health?.sla ?? "unknown"},
      terms_of_use: copy(doc.description || {}), ...(Object.keys(context).length ? {context} : {}), access, sample_query: null,
      sources: {spec: source(registry.source || {}), contract: source(results.source || {})}
    };
    let documentedQuery = doc.sampleQuery || (doc.customProperties || []).find(p => p.property === "sampleQuery")?.value;
    if (!documentedQuery && doc.context && typeof doc.context === "object") documentedQuery = (doc.context.verifiedStatements || []).flatMap(s => s.customProperties || []).find(p => ["sql", "sampleQuery"].includes(p.property))?.value;
    function query() {
      if (documentedQuery) return documentedQuery;
      const columns = schema[0]?.properties || [];
      if (kind === "model" && location) {
        const inputs = columns.map(p => "'" + p.name.replaceAll("'", "''") + "', `" + p.name.replaceAll("`", "``") + "`").join(", ");
        return "SELECT ai_query('" + location.replaceAll("'", "''") + "', " + (columns.length ? `named_struct(${inputs})` : "input_data") + ") AS prediction";
      }
      if (!["table", "view", "metric_view"].includes(kind) || !location) return null;
      if (!columns.length) return null;
      const mark = ["snowflake", "postgres"].includes(platform) ? '"' : "`";
      const identifier = value => platform === "sqlserver" ? "[" + value.replaceAll("]", "]]") + "]" : mark + value.split(mark).join(mark + mark) + mark;
      const target = platform === "bigquery" ? identifier(location) : location.split(".").map(identifier).join(".");
      const names = columns.map(p => kind === "metric_view" && p.semanticType === "measure" ? `MEASURE(${identifier(p.name)}) AS ${identifier(p.name)}` : identifier(p.name));
      return (platform === "sqlserver" ? "SELECT TOP 10 " : "SELECT ") + names.join(", ") + " FROM " + target + (kind === "metric_view" && columns.some(p => p.semanticType === "measure") ? " GROUP BY ALL" : "") + (platform === "sqlserver" ? "" : " LIMIT 10");
    }
    pack.sample_query = query();
    const fits = () => new TextEncoder().encode(JSON.stringify(pack)).length <= 16 * 1024;
    if (fits()) return pack;
    pack.truncated = {column_descriptions: 0, optional_columns: 0};
    function columnsIn(items) { return items.flatMap(item => [item, ...columnsIn(item.properties || [])]); }
    const columns = schema.flatMap(s => columnsIn(s.properties)), shortened = new Set();
    for (const length of [160, 0]) {
      columns.forEach((prop, index) => {
        const text = Array.from(prop.description || "");
        if (text.length > length) { prop.description = length ? text.slice(0, length).join("") + "…" : ""; shortened.add(index); }
      });
      pack.truncated.column_descriptions = shortened.size;
      if (fits()) return pack;
    }
    function dropOptional(items) {
      for (let index = items.length - 1; index >= 0; index--) {
        const prop = items[index];
        if (!columnsIn([prop]).some(p => p.required || p.primaryKey)) {
          items.splice(index, 1); pack.truncated.optional_columns++; pack.sample_query = query();
          if (fits()) return true;
        } else if (dropOptional(prop.properties || [])) return true;
      }
      return false;
    }
    for (const item of [...schema].reverse()) if (dropOptional(item.properties)) return pack;
    throw Error("Context pack exceeds 16 KiB; protected metadata cannot be shortened");
  }
  window.MKT_CONTEXT_PACK = buildContextPack;
  document.querySelector("#registry-refresh").textContent = `Registry refreshed ${data.meta.refreshed_at} · ${data.repositories.length} repositories`;
  const main = document.querySelector("#main");
  const search = document.querySelector("#global-search");
  const panel = document.querySelector("#side-panel");
  const tooltip = document.querySelector("#stand-tooltip");
  const scopeTrigger = document.querySelector("#scope-trigger");
  const scopePopover = document.querySelector("#scope-popover");
  const personaTrigger = document.querySelector("#persona-trigger");
  const personaPopover = document.querySelector("#persona-popover");
  const tourCard = document.querySelector("#tour-card");
  const extensions = doc => Object.fromEntries((doc.customProperties || []).filter(item => item.vendor === "data-marketplace").map(item => [item.property, item.value]));
  // Project registry entries for the templates; keep the original spec for ODPS export.
  const products = data.products.map(({spec, registry}) => ({
    ...spec, ...registry, spec,
    runAs: extensions(spec).runAs || `sp_${spec.id}`,
    platform: registry.platform || "databricks",
    registration: registry.registration || "native",
    inputPorts: spec.inputPorts || [], open_prs: registry.open_prs || [],
    outputPorts: spec.outputPorts.map(port => {
      const app = extensions(port);
      const portPlatform = app.platform || registry.platform || "databricks";
      const portLocation = app.location || app.securable || "";
      return {...port, kind: app.portKind, platform: portPlatform, location: portLocation, securable: app.securable, suffix: app.suffix,
        share_regions: app.shareRegions || [], request_mode: app.requestMode,
        request_url: app.requestUrl, request_note: app.requestNote, outbound_allowed: app.outboundAllowed !== undefined ? Boolean(app.outboundAllowed) : false, inputContracts: port.inputContracts || []};
    })
  }));
  const byId = Object.fromEntries(products.map(p => [p.id, p]));
  const domains = Object.fromEntries(data.domains.map(d => [d.hall, d]));
  const bus = Object.fromEntries(data.bus.map(bu => [bu.id, bu]));
  const domainOwners = Object.fromEntries(data.global_domain_owners.map(owner => [owner.hall, owner]));
  const consumers = data.consumers || [];
  const consumerById = Object.fromEntries(consumers.map(c => [c.id, c]));
  const SNAPSHOT_DATE = "2026-11-30";
  const consumerKinds = ["application", "API", "agent", "report", "partner feed", "stream"];
  const outputToLabels = {internal: "Internal", other_region: "Other region", outside_group: "Outside group"};
  const outputToLabel = value => outputToLabels[value] || value;
  const consumersForProduct = p => consumers.filter(c => c.reads.some(r => r.product === p.id));
  const userConsumers = () => consumers.filter(c => data.meta.user.groups.includes(c.owner_group));
  const daysUntil = iso => Math.round((new Date(`${iso}T00:00:00Z`) - new Date(`${SNAPSHOT_DATE}T00:00:00Z`)) / 86400000);
  const isReviewDueSoon = iso => { const d = daysUntil(iso); return Number.isFinite(d) && d <= 30; };
  const nodes = Object.fromEntries(data.lineage_nodes.map(n => [n.id, n]));
  const partNodeId = (product, part) => `part:${product.id}:${part.bu}`;
  products.forEach(p => (p.parts || []).forEach(part => {
    const id = partNodeId(p, part);
    nodes[id] = {id, name: `${bus[part.bu].name} part`, kind: "part", bu: part.bu, status: part.status, domain: p.domain};
  }));
  const sorted = [...products].sort((a, b) => a.domain.localeCompare(b.domain) || a.aisle - b.aisle || (b.owner_kind === "domain") - (a.owner_kind === "domain") || a.stand - b.stand);
  const kinds = {
    table: {label: "Table", group: "tables", icon: "table"},
    view: {label: "View", group: "views", icon: "view"},
    metric_view: {label: "KPI port", group: "KPIs", icon: "kpi"},
    volume: {label: "Files", group: "files", icon: "file"},
    vector_index: {label: "Retrieval", group: "retrieval", icon: "retrieval"},
    function: {label: "Function", group: "functions", icon: "function"},
    model: {label: "Model or agent", group: "models and agents", icon: "model"},
    mcp_service: {label: "MCP service", group: "MCP", icon: "mcp"},
    share: {label: "Share", group: "shares", icon: "share"},
    topic: {label: "Topic", group: "topics", icon: "topic"}
  };
  const platformOrder = ["databricks", "snowflake", "bigquery", "postgres", "sqlserver", "kafka"];
  const platformLabels = {
    databricks: "Databricks",
    snowflake: "Snowflake",
    bigquery: "BigQuery",
    postgres: "PostgreSQL",
    sqlserver: "SQL Server",
    kafka: "Kafka"
  };
  const platformLabel = key => platformLabels[key] || key;
  const isExternal = p => p?.registration === "external";
  const usePortRules = {
    "databricks": {
      "label": "Databricks",
      "links": [
        {"label": "Open in SQL editor", "path": "sql/editor"},
        {"label": "Open in notebook", "path": "notebooks"},
        {"label": "Open in Genie", "path": "genie"},
        {"label": "Publish to Power BI", "path": "publish/power-bi"}
      ],
      "snippetLabel": "SQL",
      "copyLabel": "Copy SQL snippet",
      "snippet": "SELECT * FROM {location} LIMIT 10"
    },
    "snowflake": {
      "label": "Snowflake",
      "openLabel": "Open in Snowflake",
      "openUrl": "https://app.snowflake.example/{account}/#/data/databases/{database}/schemas/{schema}",
      "snippetLabel": "Snowflake SQL",
      "copyLabel": "Copy SQL snippet",
      "snippet": "SELECT * FROM {location} LIMIT 10;",
      "testCommand": "datacontract test --server prod {contractId}.yaml"
    },
    "bigquery": {
      "label": "BigQuery",
      "openLabel": "Open in BigQuery",
      "openUrl": "https://console.cloud.google.example/bigquery?project={project}&d={dataset}",
      "snippetLabel": "BigQuery SQL",
      "copyLabel": "Copy SQL snippet",
      "snippet": "SELECT * FROM `{location}` LIMIT 10;",
      "testCommand": "datacontract test --server prod {contractId}.yaml"
    },
    "postgres": {
      "label": "PostgreSQL",
      "openLabel": "Open in PostgreSQL",
      "openUrl": "https://pgadmin.example/browser?host={host}&database={database}&schema={schema}",
      "snippetLabel": "PostgreSQL SQL",
      "copyLabel": "Copy SQL snippet",
      "snippet": "SELECT * FROM {location} LIMIT 10;",
      "testCommand": "datacontract test --server prod {contractId}.yaml"
    },
    "sqlserver": {
      "label": "SQL Server",
      "openLabel": "Open in SQL Server",
      "openUrl": "https://sql-portal.example/databases?host={host}&database={database}&schema={schema}",
      "snippetLabel": "SQL Server SQL",
      "copyLabel": "Copy SQL snippet",
      "snippet": "SELECT TOP 10 * FROM {location};",
      "testCommand": "datacontract test --server prod {contractId}.yaml"
    },
    "kafka": {
      "label": "Kafka",
      "openLabel": "Open in Kafka",
      "openUrl": "https://kafka-ui.example/clusters/prod/topics/{location}",
      "snippetLabel": "Kafka consumer settings",
      "copyLabel": "Copy consumer settings",
      "snippet": "bootstrap.servers={host}\ngroup.id=consumer-group\ntopic={location}\nvalue.deserializer=io.confluent.kafka.serializers.KafkaAvroDeserializer",
      "testCommand": "datacontract test --server prod {contractId}.yaml"
    }
  };
  function buildUsePort(port, contract, workspaceUrl) {
    const server = (contract.servers || [])[0] || {};
    const platform = port.platform || server.type || "databricks";
    const rule = usePortRules[platform] || usePortRules.databricks;
    const loc = port.location || port.securable || "";
    const fill = (template, encode) => template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
      const val = key === "location" ? loc : key === "contractId" ? contract.id : (server[key] ?? "");
      return encode && key !== "account" ? encodeURIComponent(String(val)) : String(val);
    });
    if (platform === "databricks") {
      return {
        platform,
        links: rule.links.map(item => ({label: item.label, href: `${workspaceUrl}/${item.path}?port=${encodeURIComponent(loc)}`})),
        snippetLabel: rule.snippetLabel,
        copyLabel: rule.copyLabel,
        snippet: fill(rule.snippet, false),
        testCommand: ""
      };
    }
    return {
      platform,
      links: [{label: rule.openLabel, href: fill(rule.openUrl, true)}],
      snippetLabel: rule.snippetLabel,
      copyLabel: rule.copyLabel,
      snippet: fill(rule.snippet, false),
      testCommand: fill(rule.testCommand, false)
    };
  }
  window.MKT_USE_PORT = buildUsePort;
  const contractImportSources = [
    {
      id: "unity",
      label: "Unity Catalog (unity)",
      command: "datacontract import --format unity --source bu_a_global.motor_claims_notification.notifications",
      server: {server: "prod", type: "databricks", catalog: "bu_a_global", schema: "motor_claims_notification", environment: "prod"},
      table: "notifications",
      properties: [
        {name: "notification_id", logicalType: "string", description: "Unique notification identifier imported from Unity Catalog.", classification: "internal", required: true},
        {name: "notification_date", logicalType: "date", description: "Claim notification date.", classification: "internal", required: true},
        {name: "channel", logicalType: "string", description: "Intake channel.", classification: "internal"}
      ]
    },
    {
      id: "snowflake",
      label: "Snowflake (snowflake)",
      command: "datacontract import --format snowflake --source bu-d-eu-west.snowflake.example --database CLAIMS_DB --schema PAYMENTS",
      server: {server: "prod", type: "snowflake", account: "bu-d-eu-west.snowflake.example", database: "CLAIMS_DB", schema: "PAYMENTS", warehouse: "CLAIMS_RO_WH", environment: "prod"},
      table: "LEDGER",
      properties: [
        {name: "payment_id", logicalType: "string", description: "Settlement payment identifier imported from Snowflake.", classification: "internal", required: true},
        {name: "claim_id", logicalType: "string", description: "Linked claim notification identifier.", classification: "internal", required: true},
        {name: "amount_eur", logicalType: "number", description: "Net settlement payout amount in euros.", classification: "confidential", required: true}
      ]
    },
    {
      id: "sql",
      label: "SQL DDL (sql)",
      command: "datacontract import --format sql --source schema.sql",
      server: {server: "prod", type: "postgres", host: "policy-pg.bu-b.example", port: 5432, database: "policy_core", schema: "servicing", environment: "prod"},
      table: "policy_ledger",
      properties: [
        {name: "endorsement_id", logicalType: "string", description: "Endorsement identifier parsed from SQL DDL.", classification: "internal", required: true},
        {name: "policy_id", logicalType: "string", description: "Insurance policy identifier.", classification: "internal", required: true},
        {name: "effective_date", logicalType: "date", description: "Effective date of the servicing change.", classification: "internal"}
      ]
    },
    {
      id: "bigquery",
      label: "BigQuery (bigquery)",
      command: "datacontract import --format bigquery --source bu-e-marketing-prod.attribution.campaign_touchpoints",
      server: {server: "prod", type: "bigquery", project: "bu-e-marketing-prod", dataset: "attribution", environment: "prod"},
      table: "campaign_touchpoints",
      properties: [
        {name: "campaign_id", logicalType: "string", description: "Campaign identifier imported from BigQuery.", classification: "internal", required: true},
        {name: "channel", logicalType: "string", description: "Digital acquisition channel.", classification: "internal", required: true},
        {name: "attributed_quotes", logicalType: "integer", description: "Attributed insurance quote starts.", classification: "internal"}
      ]
    },
    {
      id: "avro",
      label: "Apache Avro / Kafka (avro)",
      command: "datacontract import --format avro --source claim_intake_events.avsc",
      server: {server: "prod", type: "kafka", host: "kafka-claims.bu-c.example:9092", format: "avro", environment: "prod"},
      table: "bu-c.claims.intake.events.v1",
      properties: [
        {name: "event_id", logicalType: "string", description: "Unique Kafka event identifier imported from Avro schema.", classification: "internal", required: true},
        {name: "claim_id", logicalType: "string", description: "Claim notification identifier.", classification: "internal", required: true},
        {name: "event_timestamp", logicalType: "timestamp", description: "UTC timestamp when the event was emitted.", classification: "internal", required: true}
      ]
    },
    {
      id: "jsonschema",
      label: "JSON Schema (jsonschema)",
      command: "datacontract import --format jsonschema --source schema.json",
      server: {server: "prod", type: "sqlserver", host: "finance-sql.bu-f.example", port: 1433, database: "FINANCE_LEDGER", schema: "subledger", environment: "prod"},
      table: "journal_entries",
      properties: [
        {name: "journal_id", logicalType: "string", description: "Journal entry identifier imported from JSON Schema.", classification: "internal", required: true},
        {name: "account_code", logicalType: "string", description: "Chart-of-accounts code.", classification: "internal", required: true},
        {name: "posting_amount_eur", logicalType: "number", description: "Signed posting amount in euros.", classification: "restricted", required: true}
      ]
    },
    {
      id: "excel",
      label: "Excel workbook (excel)",
      command: "datacontract import --format excel --source contract_template.xlsx",
      server: null,
      table: "imported_sheet",
      properties: [
        {name: "record_id", logicalType: "string", description: "Record identifier imported from Excel workbook.", classification: "internal", required: true},
        {name: "reporting_date", logicalType: "date", description: "Reporting date.", classification: "internal", required: true},
        {name: "imported_batch_ref", logicalType: "string", description: "Batch reference imported from contract_template.xlsx.", classification: "internal"}
      ]
    }
  ];
  const typeNames = {sourceAligned: "Source-aligned", aggregate: "Aggregate", consumerAligned: "Consumer-aligned"};
  const tabs = ["Overview", "Ports and contracts", "KPIs", "Graph", "Quality", "Use", "Versions"];
  const watchEvents = ["New version", "Deprecation", "SLA breach", "Change proposed"];
  const taskKindNames = {pr_review: "Pull request review", bu_part: "BU part delivery", sla_breach: "SLA breach", contract_check: "Contract check", deprecation: "Deprecation sunset"};

  function readStore(table, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem("mkt." + table));
      return value && typeof value === "object" && Array.isArray(value) === Array.isArray(fallback) ? value : fallback;
    } catch { return fallback; }
  }

  function writeStore(table, value) {
    try { localStorage.setItem("mkt." + table, JSON.stringify(value)); return true; }
    catch { toast("Browser storage is unavailable. Changes last only until this page is closed."); return false; }
  }

  function readStars() {
    const starred = new Set();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith("mkt.star.") && localStorage.getItem(key) === "1") starred.add(key.slice("mkt.star.".length));
      }
    } catch { /* ignore storage restrictions */ }
    return starred;
  }

  function readDefaultView() {
    try { return localStorage.getItem("mkt.view.default") || ""; }
    catch { return ""; }
  }

  function readViewRole() {
    try { return localStorage.getItem("mkt.view_role") === "gdo" ? "gdo" : "owner"; }
    catch { return "owner"; }
  }

  function readGuideDismissed() {
    try { return localStorage.getItem("mkt.guide_dismissed") === "1"; }
    catch { return false; }
  }

  const personas = [
    {
      "id": "owner",
      "label": "Product owner, BU A",
      "sub": "BU A · BU C",
      "monogram": "P",
      "home": "mine"
    },
    {
      "id": "gdo",
      "label": "Data Office",
      "sub": "Every BU",
      "monogram": "D",
      "home": "kpis"
    }
  ];

  const guidePersonas = [
    {
      "id": "owner",
      "title": "Product owner, BU A",
      "items": [
        {"lead": "Your products.", "text": "My products shows every product your groups own, what needs you first, and how each product is used."},
        {"lead": "Find.", "text": "The Find page is a hall plan: halls are domains, aisles are capabilities, stands are products. Search by product, port, term or owner, filter by platform, or ask in plain language."},
        {"lead": "Check.", "text": "A product page shows the owner, certification and visibility, each port's contract and server, quality, KPIs, the graph and versions."},
        {"lead": "Use and request.", "text": "Use this port gives the link or snippet for the port's platform. Request sends your purpose to the access management system; For my product asks for your product's service principal and adds the input port."},
        {"lead": "Consumers.", "text": "Services that read a product are registered as consumer entries in Git, with their owner, purpose and where their output goes. The Use tab lists them."},
        {"lead": "Change.", "text": "Propose a change opens a draft for review. A merged pull request changes the product after CI and the release job. Contracts use ODCS 3.2.0."},
        {"lead": "Add an output port:", "text": "choose the kind, point it at the data, start its contract, open the pull request."}
      ]
    },
    {
      "id": "gdo",
      "title": "Data Office",
      "items": [
        {"lead": "KPIs.", "text": "Marketplace KPIs shows eight KPIs with their definition, source and the last 12 weeks, and splits each by BU. They come from the metric view of the product Marketplace KPIs."},
        {"lead": "Group view.", "text": "One row per domain, one column per BU, with global domain products and the BU products listed for the group."},
        {"lead": "Governance.", "text": "Coverage and demand compares working catalogs with products, lists business terms without a product, searches with no result, unmanaged tables and the products per platform. Analyses and the group policies show where products break the rules."}
      ]
    }
  ];

  const guideTours = [
    {
      "id": "s1",
      "code": "S1",
      "persona": "owner",
      "title": "Start the day with my products",
      "role": "Product owner, BU A",
      "story": "As the owner of Motor claims notification, I want to see the health, readers and open work of all my products on one page, so that I deal first with what needs me.",
      "see": "My products, the failed contract test, the readers and the weekly queries.",
      "steps": [
        {"id": "owned", "target": "#owned-products", "text": "My products lists the products your groups own, with their health."},
        {"id": "needs", "target": "#needs-you", "text": "Needs you puts last night's failed contract test first."},
        {"id": "quality", "target": "#quality-failing-rules", "text": "Quality on Motor claims notification shows the failed run and the column it failed on."},
        {"id": "use", "target": "#use-weekly-queries", "text": "Use shows the reader groups by BU and the queries of the last 12 weeks."},
        {"id": "versions", "target": "#open-prs", "text": "Versions shows the pull request that waits for your review."}
      ]
    },
    {
      "id": "s2",
      "code": "S2",
      "persona": "owner",
      "title": "Find payment data and use it in my product",
      "role": "Product owner, BU A",
      "story": "As the owner of Motor claims notification, I want to find trusted claims payment data and get access for my product, so that it can show which notified claims are already paid.",
      "see": "a product from Snowflake, its contract and server, and a request for your product.",
      "steps": [
        {"id": "search", "target": "[data-aisle=\"C1·02\"]", "text": "Search for \"claims payments\". The plan lights the matching stands."},
        {"id": "open", "target": ".product-heading", "text": "Open Claims payments ledger. It runs on Snowflake and is owned by BU D."},
        {"id": "contracts", "target": "[data-contract-port=\"payments\"] [data-contract-server=\"snowflake\"]", "text": "Ports and contracts: the Payments port has its own contract and names its Snowflake server."},
        {"id": "quality", "target": "#expectation-results", "text": "Quality: the Data Contract CLI tests the contract against Snowflake in CI."},
        {"id": "request", "target": "#request-input-port-note", "text": "Request this port for my product: the purpose is filled in, and the request goes to the access management system directly."}
      ]
    },
    {
      "id": "s3",
      "code": "S3",
      "persona": "owner",
      "title": "Change my product",
      "role": "Product owner, BU A",
      "story": "As the owner of Motor claims notification, I want to update its limitations after the daily refresh moved from 06:00 to 05:00 UTC, so that consumers plan with the right time.",
      "see": "the contract editor in Form and YAML mode, the proposal checks and the pull request review.",
      "steps": [
        {"id": "open", "target": ".product-heading", "text": "Open Motor claims notification."},
        {"id": "draft", "target": "#side-panel .contract-editor-bar", "text": "Propose a change opens a draft of the port's ODCS 3.2.0 contract in Form or YAML mode."},
        {"id": "edit", "target": "#change-yaml", "text": "Edit the limitations in the YAML draft: the refresh time becomes 05:00 UTC."},
        {"id": "check", "target": "#side-panel .lint-result", "text": "Check runs the proposal checks before opening a pull request."},
        {"id": "pr", "target": "#side-panel [data-action=\"open-pr\"]", "text": "Open pull request: the owner reviews it, and Versions shows the open change."}
      ]
    },
    {
      "id": "s4",
      "code": "S4",
      "persona": "gdo",
      "title": "Report the marketplace KPIs",
      "role": "Data Office",
      "story": "As the Data Office, I want to report how the marketplace grows and how good its products are, over time and by BU, so that the board sees where the group stands.",
      "see": "the eight KPIs, the split by BU and the KPI product behind them.",
      "steps": [
        {"id": "home", "target": ".page-heading", "text": "View as Data Office. Marketplace KPIs is your home."},
        {"id": "table", "target": "#kpi-table", "text": "Each KPI has its definition, its source and the last 12 weeks."},
        {"id": "reuse", "target": "#kpi-by-bu", "text": "Reuse by BU: which BUs build products that other BUs read."},
        {"id": "access-time", "target": "[data-kpi-row=\"time_to_access\"]", "text": "Time to access needs data from the access management system; the sample values show what the row will show."},
        {"id": "product", "target": "#product-content .contract-section", "text": "The KPIs are a data product too: Marketplace KPIs has a metric view port with measures and dimensions."}
      ]
    },
    {
      "id": "s5",
      "code": "S5",
      "persona": "gdo",
      "title": "Find where to invest",
      "role": "Data Office",
      "story": "As the Data Office, I want to see where the group lacks products and where rules break, so that I can decide where to invest.",
      "see": "Group view, coverage and demand, products per platform, analyses and registry figures.",
      "steps": [
        {"id": "role", "target": "#view-role", "text": "View as Data Office. You now see every BU."},
        {"id": "group", "target": "#group-matrix", "text": "Group view: each domain with its global domain products and the BU entries per BU."},
        {"id": "coverage", "target": "#governance-coverage", "text": "Governance, coverage and demand: working catalogs against products, and business terms without a product."},
        {"id": "demand", "target": "#governance-coverage .unmanaged-block", "text": "Searches with no result and unmanaged tables show demand that no product meets."},
        {"id": "analyses", "target": "#governance-analyses", "text": "Analyses and group policies show where products break the rules."},
        {"id": "platforms", "target": "#governance-platforms", "text": "Platforms: products, contracts and contract tests per platform."},
        {"id": "kpis", "target": "#registry-figures", "text": "Registry figures are the marketplace's KPIs."}
      ]
    }
  ];

  const state = {
    scope: "Group", scopeOpen: false, scopeQuery: "", personaOpen: false, query: "", exhibitor: "All", selected: null, tab: "Overview", firstLoad: true,
    filters: {type: new Set(), kind: new Set(), platform: new Set(), certification: new Set(), status: new Set()},
    hall: null, aisle: null, markedAisle: null, directoryLimit: 50, directorySort: "hall", directoryMode: "products", policy: null,
    pendingColumn: null, highlightedColumn: null, termLookupQuery: "", expandedTerm: "",
    graphDirection: "both", graphDepth: 1, graphPorts: false, graphBlast: "", graphHideUnrelated: false, graphSelectedNode: "",
    graphView: "visual", graphWindow: 90,
    graphClassification: new Set(), graphCertification: new Set(),
    panel: null, sortKey: "name", sortDirection: 1,
    kpiRegion: "All", selectedKpi: "", kpiSortKey: "current", kpiSortDirection: -1,
    towerRegion: "All", towerFamilies: new Set(), towerSearch: "", towerHideEmpty: false, towerHideEmptyTouched: false, towerSelection: null,
    watches: readStore("watches", {}), drafts: readStore("drafts", {}),
    requests: readStore("request_log", []), views: readStore("saved_views", []),
    productRequests: readStore("product_requests", []),
    incidents: readStore("incidents", []),
    dismissedAnnouncements: new Set(readStore("dismissed_announcements", [])),
    stars: readStars(), defaultView: readDefaultView(), guideDismissed: readGuideDismissed(),
    watchingOnly: false, starsOnly: false, namingView: false, viewName: "", viewDefault: false, activeView: "",
    taskKind: "all", expandedAnalyses: new Set(), confirmingDelete: false, viewRole: readViewRole(), tour: null
  };
  // Agent state comes only from the signed-in app API, never localStorage or the sample persona.
  const agentUi = {available: /^https?:$/.test(location.protocol) && !!document.querySelector('meta[name="marketplace-app"][content="true"]'),
    loading: false, loaded: false, busy: false, error: "", writes: []};
  const auditUi = {loading: false, loaded: false, pendingReload: false, error: "", entries: [], store: "", scope: "mine", action: "", outcome: ""};
  const incidentsUi = {loading: false, loaded: false, busy: false, error: "", items: []};
  const semanticUi = {loading: false, query: "", mode: "local", error: "", items: []};
  let directoryTimer, toastTimer, draftTimer, semanticTimer, lastPanelTrigger, graphObserver, lastProduct;
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
  const formatCheckTime = value => {
    const text = String(value ?? "").trim();
    const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|\+00:00)?$/i);
    return match ? `${match[1]} ${match[2]} UTC` : text;
  };
  const sanitizeCsvCell = value => {
    const text = String(value ?? "").replace(/\r\n?/g, "\n");
    return /^[ \t]*[=+\-@\t\r]/.test(text) ? "'" + text : text;
  };
  const toSafeCsv = (headers, rows) => {
    const encode = cell => {
      const safe = sanitizeCsvCell(cell);
      return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
    };
    return [headers, ...rows].map(row => row.map(encode).join(",")).join("\r\n") + "\r\n";
  };
  const downloadCsv = (filename, headers, rows) => {
    const csv = toSafeCsv(headers, rows);
    const blob = new Blob([csv], {type: "text/csv;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`Exported ${fmt(rows.length)} row${rows.length === 1 ? "" : "s"} to ${filename}`);
    return csv;
  };
  window.MKT_CSV = {sanitizeCell: sanitizeCsvCell, toCsv: toSafeCsv};
  const activeAnnouncements = (list, now = new Date()) => (list || []).filter(item => {
    if (!item || !item.id || state.dismissedAnnouncements.has(item.id)) return false;
    const start = item.startsAt ? new Date(item.startsAt) : null;
    const end = item.endsAt ? new Date(item.endsAt) : null;
    if (start && !Number.isNaN(start.getTime()) && now < start) return false;
    if (end && !Number.isNaN(end.getTime()) && now > end) return false;
    return true;
  });
  const renderAnnouncementBanners = (list, scope) => {
    const active = activeAnnouncements(list);
    if (!active.length) return "";
    const labels = {notice: ["check", "Notice"], warning: ["alert", "Warning"], deprecation: ["clock", "Deprecation"], critical: ["close", "Critical"]};
    return `<div class="announcement-stack" data-announcements="${esc(scope)}" role="region" aria-label="Announcements">${active.map(item => {
      const sev = labels[item.severity] ? item.severity : "notice";
      const [ic, word] = labels[sev];
      return `<div class="announcement-banner sev-${sev}" data-announcement-id="${esc(item.id)}"><span class="announcement-badge">${icon(ic, true)}${word}</span><div class="announcement-body"><strong>${esc(item.title)}</strong><span>${esc(item.message)}</span></div><button type="button" class="text-button announcement-dismiss" data-dismiss-announcement="${esc(item.id)}" aria-label="Dismiss announcement ${esc(item.title)}">Dismiss</button></div>`;
    }).join("")}</div>`;
  };
  window.MKT_ANNOUNCEMENTS = {activeAnnouncements};
  const icon = (name, small = false) => `<svg class="icon${small ? " icon-small" : ""}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const workspace = id => "https://" + bus[id === "GROUP" ? data.meta.user.tenant : id].workbench;
  const fmt = number => new Intl.NumberFormat("en-GB").format(number);
  const code = p => `${p.domain}·${String(p.aisle).padStart(2, "0")}·${String(p.stand).padStart(2, "0")}`;
  const chip = (p, size = "small", suffix = "") => `<span class="stand-code ${size} family-${p.domain[0]}" role="img" aria-label="${code(p)}${suffix ? "/" + esc(suffix) : ""}" title="${code(p)}${suffix ? "/" + esc(suffix) : ""}"><span class="hall-code" aria-hidden="true">${p.domain}</span><span class="code-rest" aria-hidden="true">${code(p).slice(p.domain.length + 1)}${suffix ? "/" + esc(suffix) : ""}</span></span>`;
  const hallChip = hall => `<span class="stand-code small hall-only family-${hall[0]}" role="img" aria-label="${hall}"><span class="hall-code" aria-hidden="true">${hall}</span></span>`;
  const memberName = (p, role) => { const member = p.team.members.find(item => item.role === role); return member?.username || member?.name || ""; };
  const qualityRules = doc => doc.schema.flatMap(schema => schema.quality || []);
  const hasQualityRules = p => p.outputPorts.some(port => { const doc = data.contracts[port.contractId].doc; return qualityRules(doc).length || doc.schema.some(schema => schema.properties.some(prop => prop.quality?.length)); });
  const classification = doc => doc.schema.flatMap(schema => schema.properties).reduce((highest, prop) => ["public", "internal", "confidential", "restricted"].indexOf(prop.classification) > ["public", "internal", "confidential", "restricted"].indexOf(highest) ? prop.classification : highest, "public");
  const termsOfUse = doc => [doc.description.usage, doc.description.limitations].filter(Boolean).join(" ");
  const identifier = value => esc(value).replace(/\./g, ".<wbr>");
  const termId = definition => definition.url.split("/term/")[1]?.split("/")[0] || definition.url;
  const termName = definition => data.glossary_terms[termId(definition)] || definition.description || termId(definition);
  const governanceBu = bu => state.viewRole === "gdo" || data.meta.user.bus.includes(bu);
  const portCode = (p, port) => chip(p, "small", port.suffix);
  const sla = value => `<span class="status ${value}">${{met: "SLA met", at_risk: "SLA at risk", breached: "SLA breached"}[value]}</span>`;
  const cert = value => `<span class="certification certification--${value}">${value !== "none" ? icon("shield", true) : ""}${value === "none" ? "Uncertified" : esc(value)}</span>`;
  const productLink = p => `<a href="#/product/${p.id}">${esc(p.name)}</a>`;
  const personaById = id => personas.find(p => p.id === id) || personas[0];
  const domainOwnerLabel = p => p.team.name === "data_office" ? "Data Office" : domainOwners[p.domain].name;
  const ownerName = p => p.team.name === "data_office" ? "Data Office" : p.owner_kind === "domain" ? "Global domain owner" : bus[p.tenant].name;
  const isOwner = p => Boolean(p && data.meta.user.groups.includes(p.team.name));
  const ownedProducts = () => sorted.filter(isOwner).sort((a, b) => (a.status === "draft") - (b.status === "draft") || a.domain.localeCompare(b.domain) || a.aisle - b.aisle || a.stand - b.stand);
  const shortWeek = iso => {
    if (!iso) return "";
    const [, m, d] = iso.split("-");
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${Number(d)} ${months[Number(m) - 1] || ""}`;
  };
  const formatKpiVal = (value, unit, compact = false) => {
    if (unit === "pct") return `${Number(value).toFixed(1)}%`;
    if (unit === "days") return `${Number(value).toFixed(1)} ${compact ? "d" : "days"}`;
    return fmt(Math.round(Number(value)));
  };
  const formatKpiDelta = (delta, unit) => {
    const rounded = unit === "count" ? Math.round(delta) : Number(delta.toFixed(1));
    if (rounded === 0) return unit === "pct" ? "0.0 pp" : unit === "days" ? "0.0 d" : "0";
    const sign = rounded > 0 ? "+" : "−";
    const abs = Math.abs(rounded);
    if (unit === "pct") return `${sign}${abs.toFixed(1)} pp`;
    if (unit === "days") return `${sign}${abs.toFixed(1)} d`;
    return `${sign}${fmt(abs)}`;
  };
  function renderWeeklyChart(values, opts = {}) {
    if (!Array.isArray(values) || !values.length) return "";
    const unit = opts.unit || "count";
    const wide = Boolean(opts.wide);
    const width = wide ? 300 : 176;
    const height = wide ? 42 : 38;
    const weeks = opts.weeks || data.kpis?.weeks || [];
    const firstWeek = shortWeek(weeks[0] || "2026-09-14");
    const lastWeek = shortWeek(weeks[weeks.length - 1] || "2026-11-30");
    const latest = values[values.length - 1];
    const min = Math.min(...values);
    const max = Math.max(...values);
    const pad = max === min ? 1 : (max - min) * 0.14;
    const lo = Math.max(0, min - pad);
    const hi = max + pad;
    const axisY = height - 4;
    const plotH = height - 14;
    const pts = values.map((v, i) => {
      const x = values.length === 1 ? width / 2 : 4 + (i / (values.length - 1)) * (width - 8);
      const y = max === min ? height / 2 - 2 : 6 + (1 - (v - lo) / (hi - lo)) * plotH;
      return [Number(x.toFixed(1)), Number(y.toFixed(1))];
    });
    const poly = pts.map(([x, y]) => `${x},${y}`).join(" ");
    const [fx, fy] = pts[0];
    const [lx, ly] = pts[pts.length - 1];
    const latestText = formatKpiVal(latest, unit, Boolean(opts.compact));
    const aria = opts.ariaLabel || `12-week series from ${firstWeek} (${formatKpiVal(values[0], unit)}) to ${lastWeek} (${latestText})`;
    return `<div class="weekly-chart${wide ? " is-wide" : ""}" data-weekly-chart><div class="weekly-chart-head">${opts.label ? `<span class="weekly-chart-label">${esc(opts.label)}</span>` : "<span></span>"}<strong class="weekly-chart-latest">${esc(latestText)}</strong></div><svg class="weekly-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(aria)}"><line class="weekly-chart-axis" x1="2" y1="${axisY}" x2="${width - 2}" y2="${axisY}"/><polyline class="weekly-chart-line" points="${poly}"/><circle cx="${fx}" cy="${fy}" r="2" fill="var(--secondary)"/><circle class="weekly-chart-dot" cx="${lx}" cy="${ly}" r="3"/></svg><div class="weekly-chart-weeks"><span>${esc(firstWeek)}</span><span>${esc(lastWeek)}</span></div></div>`;
  }
  const aisleKey = p => `${p.domain}·${String(p.aisle).padStart(2, "0")}`;
  const capabilities = domain => [{aisle: 0, name: "Domain products"}, ...domain.capabilities];
  const productTabs = p => p.owner_kind === "domain" ? [tabs[0], tabs[1], p.build === "parts" ? "Parts" : "Inputs", ...tabs.slice(2)] : tabs;
  const canBrowse = p => {
    if (!p) return false;
    if (isExternal(p)) {
      const groups = p.listing_groups || [];
      if (groups.includes("all_account_users")) return true;
      return groups.some(g => data.meta.user.groups.includes(g)) || data.meta.user.groups.includes(p.team.name);
    }
    if (p.status === "draft") return data.meta.user.groups.includes(p.team.name);
    if (p.visibility === "group") return true;
    if (p.visibility === "restricted") return (p.restricted_groups || []).some(g => data.meta.user.groups.includes(g)) || data.meta.user.groups.includes(p.team.name);
    return data.meta.user.bus.includes(p.tenant);
  };
  const isReader = p => p.tenant === data.meta.user.tenant || Object.prototype.hasOwnProperty.call(p.use.reader_groups_by_bu, data.meta.user.tenant);
  const isWatched = p => Object.entries(state.watches).some(([target, watch]) => watch.enabled && (target === p.id || target.startsWith(p.id + "/")));
  const isStarred = id => state.stars.has(id);
  const starCount = p => (p.stars || 0) + (isStarred(p.id) ? 1 : 0);
  const pendingRequest = p => [...state.requests].reverse().find(r => r.product === p.id);
  const savedTime = timestamp => new Date(timestamp).toLocaleTimeString("en-GB", {hour: "2-digit", minute: "2-digit"});
  const scoped = () => sorted.filter(p => canBrowse(p) && (p.publication === "global" || (state.scope !== "Group" && p.tenant === state.scope)));
  const currentProduct = () => byId[location.hash.split("/")[2]];
  const announce = text => { document.querySelector("#live-status").textContent = text; };
  const toast = text => {
    const el = document.querySelector("#toast");
    el.textContent = text; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
  };

  function watchControl(p, port) {
    const target = p.id + (port ? "/" + port.id : "");
    const watch = state.watches[target];
    const events = watch?.events || watchEvents;
    return `<div class="watch-control" data-watch-target="${target}"><button class="watch-toggle" data-watch="${target}" aria-pressed="${Boolean(watch?.enabled)}">${icon("watch", true)}<span>${watch?.enabled ? "Watching" : "Watch"}</span></button><details class="watch-menu filter-menu"><summary aria-label="Events to follow for ${esc(port?.name || p.name)}">${icon("chevron", true)}</summary><div class="filter-options"><strong>Events to follow</strong>${watchEvents.map(event => `<label><input type="checkbox" data-watch-events="${target}" value="${event}" ${events.includes(event) ? "checked" : ""}>${event}</label>`).join("")}${!isReader(p) ? `<p class="watch-hint">Kept in the app's state store. You are not in this product's reader group, so release notices to readers do not reach you.</p>` : ""}</div></details></div>`;
  }

  function updateWatch(target, changes) {
    state.watches[target] = {...(state.watches[target] || {enabled: false, events: [...watchEvents]}), ...changes};
    writeStore("watches", state.watches);
    document.querySelectorAll("[data-watch]").forEach(button => {
      if (button.dataset.watch !== target) return;
      button.setAttribute("aria-pressed", String(state.watches[target].enabled));
      button.querySelector("span").textContent = state.watches[target].enabled ? "Watching" : "Watch";
    });
  }

  function starControl(p, compact = false) {
    const starred = isStarred(p.id);
    return `<button class="star-toggle${compact ? " star-compact" : ""}" data-star="${p.id}" aria-pressed="${starred}" aria-label="${starred ? "Unstar" : "Star"} ${esc(p.name)}" title="${starred ? "Remove star" : "Star this product"}">${icon("star", true)}<span class="star-count">${starCount(p)}</span></button>`;
  }

  function toggleStar(id) {
    const p = byId[id];
    if (!p) return;
    if (state.stars.has(id)) {
      state.stars.delete(id);
      try { localStorage.removeItem("mkt.star." + id); } catch { /* ignore */ }
    } else {
      state.stars.add(id);
      try { localStorage.setItem("mkt.star." + id, "1"); } catch { toast("Browser storage is unavailable. Changes last only until this page is closed."); }
    }
    const starred = state.stars.has(id);
    const count = starCount(p);
    document.querySelectorAll("[data-star]").forEach(button => {
      if (button.dataset.star !== id) return;
      button.setAttribute("aria-pressed", String(starred));
      button.setAttribute("aria-label", `${starred ? "Unstar" : "Star"} ${p.name}`);
      button.querySelector(".star-count").textContent = String(count);
    });
    if (location.hash === "#/find" && (state.starsOnly || state.directorySort === "stars")) renderFind(false);
    announce(`${p.name} ${starred ? "starred" : "unstarred"}. ${count} stars.`);
  }

  function savedViewControls() {
    if (state.namingView) {
      return `<form class="save-view-form" id="save-view-form"><label for="view-name">View name</label><input id="view-name" value="${esc(state.viewName)}" required maxlength="60" autocomplete="off"><label class="default-view-check"><input type="checkbox" id="view-default" ${state.viewDefault ? "checked" : ""}>Use as default</label><button type="submit">Save</button><button type="button" class="text-button" data-action="cancel-save-view">Cancel</button></form>`;
    }
    return `<button data-action="save-view">Save view</button>${state.activeView ? `<button class="filter-chip" data-action="toggle-default-view" aria-pressed="${state.defaultView === state.activeView}">Use as default</button>` : ""}`;
  }

  function syncSavedViews() {
    const select = document.querySelector("#saved-views");
    select.innerHTML = `<option value="">Choose a view</option>${state.views.map(view => `<option value="${esc(view.name)}">${esc(view.name)}${state.defaultView === view.name ? " (default)" : ""}</option>`).join("")}`;
    select.disabled = !state.views.length;
    select.value = state.activeView;
  }

  function saveView() {
    const input = document.querySelector("#view-name");
    const name = input.value.trim();
    if (!name) { input.setCustomValidity("Enter a view name."); input.reportValidity(); return; }
    const makeDefault = Boolean(document.querySelector("#view-default")?.checked);
    const view = {name, scope: state.scope, query: state.query, exhibitor: state.exhibitor, hall: state.hall, aisle: state.aisle, policy: state.policy, watchingOnly: state.watchingOnly, starsOnly: state.starsOnly, directorySort: state.directorySort, filters: Object.fromEntries(Object.entries(state.filters).map(([key, values]) => [key, [...values]]))};
    state.views = [...state.views.filter(item => item.name !== name), view];
    writeStore("saved_views", state.views);
    if (makeDefault) {
      state.defaultView = name;
      try { localStorage.setItem("mkt.view.default", name); } catch { /* ignore */ }
    } else if (state.defaultView === name) {
      state.defaultView = "";
      try { localStorage.removeItem("mkt.view.default"); } catch { /* ignore */ }
    }
    state.activeView = name; state.namingView = false; state.viewName = ""; state.viewDefault = false;
    syncSavedViews(); renderFind();
    document.querySelector('[data-action="save-view"]')?.focus();
  }

  function applySavedViewState(view) {
    state.scope = view.scope; state.query = view.query; state.exhibitor = view.exhibitor;
    state.hall = view.hall; state.aisle = view.aisle || null; state.markedAisle = state.aisle; state.policy = view.policy;
    state.watchingOnly = Boolean(view.watchingOnly); state.starsOnly = Boolean(view.starsOnly);
    state.directorySort = view.directorySort || "hall";
    Object.keys(state.filters).forEach(key => { state.filters[key] = new Set(view.filters?.[key] || []); });
    state.selected = null; state.namingView = false;
    search.value = state.query; syncScope();
  }

  function restoreView(name) {
    state.activeView = name;
    const view = state.views.find(item => item.name === name);
    if (!view) { if (location.hash === "#/find") renderFind(); return; }
    applySavedViewState(view);
    if (location.hash !== "#/find") location.hash = "/find"; else renderFind();
  }

  function toggleDefaultView() {
    if (!state.activeView) return;
    if (state.defaultView === state.activeView) {
      state.defaultView = "";
      try { localStorage.removeItem("mkt.view.default"); } catch { /* ignore */ }
      toast("Default view cleared.");
    } else {
      state.defaultView = state.activeView;
      try { localStorage.setItem("mkt.view.default", state.activeView); } catch { /* ignore */ }
      toast(`"${state.activeView}" set as the default view for Find.`);
    }
    syncSavedViews(); renderFind(false);
  }

  function clearSavedViewSelection() {
    state.activeView = "";
    document.querySelector("#saved-views").value = "";
  }

  function filterMenu(key, title, options) {
    const selected = state.filters[key];
    return `<details class="filter-menu${selected.size ? " active" : ""}"><summary>${title}<span>${selected.size ? selected.size : "All"}</span>${icon("chevron")}</summary><div class="filter-options">${options.map(([value, label]) => `<label><input type="checkbox" data-filter="${key}" value="${esc(value)}" ${selected.has(value) ? "checked" : ""}>${esc(label)}</label>`).join("")}</div></details>`;
  }

  function matchesFiltersOnly(p) {
    if (state.watchingOnly && !isWatched(p)) return false;
    if (state.starsOnly && !isStarred(p.id)) return false;
    if (state.exhibitor === "domain" ? p.owner_kind !== "domain" : state.exhibitor !== "All" && p.tenant !== state.exhibitor) return false;
    if (state.hall && p.domain !== state.hall) return false;
    if (state.aisle && aisleKey(p) !== state.aisle) return false;
    if (state.policy && !data.policies.find(policy => policy.id === state.policy)?.failing_product_ids.includes(p.id)) return false;
    if (state.filters.type.size && !state.filters.type.has(p.type)) return false;
    if (state.filters.certification.size && !state.filters.certification.has(p.certification)) return false;
    if (state.filters.status.size && !state.filters.status.has(p.status)) return false;
    if (state.filters.kind.size && !p.outputPorts.some(port => state.filters.kind.has(kinds[port.kind].group))) return false;
    if (state.filters.platform.size && !state.filters.platform.has(p.platform)) return false;
    return true;
  }

  function matches(p) {
    if (!matchesFiltersOnly(p)) return false;
    const query = state.query.trim().toLowerCase();
    if (!query) return true;
    const terms = p.outputPorts.flatMap(port => data.contracts[port.contractId].doc.schema.flatMap(s => s.properties.flatMap(prop => [
      prop.name, prop.businessName || "", ...(Array.isArray(prop.synonyms) ? prop.synonyms : prop.synonyms ? [prop.synonyms] : []),
      prop.description, prop.transformLogic || "",
      ...(prop.authoritativeDefinitions || []).flatMap(d => [d.url, termId(d), termName(d)])
    ])));
    return [p.name, p.id, code(p), ownerName(p), p.platform, platformLabel(p.platform), p.owner_kind === "domain" ? domainOwners[p.domain].name : "", domains[p.domain].name, p.team.name, ...p.team.members.flatMap(member => [member.username || member.name, member.role]), ...p.outputPorts.flatMap(port => [port.name, port.location || port.securable || ""]), ...terms].join(" ").toLowerCase().includes(query);
  }

  function matchingColumns(filteredProducts) {
    const query = state.query.trim().toLowerCase();
    const out = [];
    for (const p of filteredProducts) {
      const standCode = code(p);
      for (const port of p.outputPorts) {
        const contract = data.contracts[port.contractId];
        if (!contract) continue;
        const propResults = contract.registry?.property_results || {};
        for (const schema of contract.doc.schema || []) {
          for (const prop of schema.properties || []) {
            const defs = (prop.authoritativeDefinitions || []).map(d => ({id: termId(d), name: termName(d), url: d.url}));
            let rank = 3;
            if (query) {
              const nameL = (prop.name || "").toLowerCase();
              const bnameL = (prop.businessName || "").toLowerCase();
              const synText = (Array.isArray(prop.synonyms) ? prop.synonyms.join(" ") : (prop.synonyms || "")).toLowerCase();
              const termText = defs.map(t => `${t.id} ${t.name} ${t.url}`).join(" ").toLowerCase();
              const descText = `${prop.description || ""} ${prop.transformLogic || ""} ${p.name} ${port.name}`.toLowerCase();
              if (nameL === query) rank = 0;
              else if (nameL.startsWith(query)) rank = 1;
              else if (nameL.includes(query) || bnameL.includes(query) || synText.includes(query) || termText.includes(query)) rank = 2;
              else if (descText.includes(query)) rank = 3;
              else continue;
            }
            out.push({p, port, prop, defs, quality: propResults[prop.name] || "no_rule", standCode, rank});
          }
        }
      }
    }
    out.sort((a, b) => a.rank - b.rank || a.standCode.localeCompare(b.standCode) || a.port.id.localeCompare(b.port.id) || a.prop.name.localeCompare(b.prop.name));
    return out;
  }

  const SEMANTIC_GROUPS = [
    ["car", "auto", "vehicle", "motor", "accident", "crash", "collision", "fnol", "claim", "claims", "notification", "notifications", "loss"],
    ["solvency", "capital", "reserve", "reserving", "actuarial", "ibnr", "triangle", "triangles", "scr", "risk", "regulatory"],
    ["policy", "policies", "policyholder", "coverage", "endorsement", "underwriting", "quote", "quotes", "renewal", "premium", "premiums", "tariff", "pricing"],
    ["fraud", "suspicious", "investigation", "siu", "anomaly", "abuse"],
    ["customer", "client", "party", "household", "person", "identity", "consent", "gdpr", "kyc", "crm"],
    ["invoice", "billing", "payment", "payments", "payout", "settlement", "ledger", "accounting", "ifrs", "finance", "reconciliation", "cash"],
    ["reinsurance", "treaty", "cedant", "catastrophe", "cat", "natcat", "exposure", "accumulation"],
    ["broker", "agent", "distribution", "commission", "channel", "sales", "partner"],
    ["investment", "portfolio", "asset", "assets", "bond", "equity", "yield", "treasury", "alm"],
    ["health", "life", "annuity", "pension", "mortality", "benefit", "medical"],
  ];
  const SEMANTIC_SYNONYMS = (() => {
    const map = new Map();
    SEMANTIC_GROUPS.forEach(group => {
      const set = new Set(group);
      group.forEach(w => {
        const existing = map.get(w) || new Set();
        set.forEach(s => existing.add(s));
        map.set(w, existing);
      });
    });
    return map;
  })();

  function semanticTokens(text) {
    return (String(text || "").toLowerCase().match(/[a-z0-9]{2,}/g) || []);
  }

  function localSemanticSearch(candidates, query) {
    const rawTokens = [...new Set(semanticTokens(query))];
    if (!rawTokens.length) return [];
    const expanded = new Set(rawTokens);
    rawTokens.forEach(t => {
      const syns = SEMANTIC_SYNONYMS.get(t);
      if (syns) syns.forEach(s => expanded.add(s));
    });
    const scored = [];
    for (const p of candidates) {
      const domainName = domains[p.domain]?.name || p.domain;
      const capName = capabilities(domains[p.domain])?.find(c => c.aisle === p.aisle)?.name || "";
      const portText = p.outputPorts.map(port => {
        const c = data.contracts[port.contractId]?.doc;
        const cols = (c?.schema || []).flatMap(s => s.properties || []).map(pr => `${pr.name} ${pr.description || ""}`).join(" ");
        return `${port.name} ${cols}`;
      }).join(" ");
      const hay = `${p.id} ${p.name} ${typeof p.description === "string" ? p.description : [p.description?.purpose, p.description?.usage].filter(Boolean).join(" ")} ${domainName} ${capName} ${portText}`.toLowerCase();
      const hayTokens = new Set(semanticTokens(hay));
      let score = 0;
      const matched = [];
      rawTokens.forEach(t => {
        if (hayTokens.has(t) || hay.includes(t)) { score += 1.0; matched.push(t); }
      });
      expanded.forEach(t => {
        if (!rawTokens.includes(t) && hayTokens.has(t)) { score += 0.45; if (matched.length < 5) matched.push(t); }
      });
      if (score > 0) {
        scored.push({
          p,
          score: Number(Math.min(0.99, score / Math.max(1.2, rawTokens.length + 0.5)).toFixed(2)),
          matchedOn: [...new Set(matched)].slice(0, 5),
        });
      }
    }
    return scored.sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name));
  }

  function semanticCacheKey(query) {
    return `${query.trim().toLowerCase()}|${state.hall || ""}|${state.scope}`;
  }

  function scheduleSemanticSearch(query) {
    const trimmed = query.trim();
    const key = semanticCacheKey(trimmed);
    if (!agentUi.available || !trimmed) return;
    if (semanticUi.query === key && !semanticUi.error) return;
    clearTimeout(semanticTimer);
    semanticUi.loading = true;
    semanticUi.error = "";
    semanticTimer = setTimeout(async () => {
      const params = new URLSearchParams({q: trimmed, limit: "25"});
      if (state.hall) params.set("domain", state.hall);
      if (state.scope !== "Group") params.set("business_unit", state.scope);
      try {
        const res = await fetch(`api/semantic-search?${params.toString()}`, {credentials: "same-origin", headers: {Accept: "application/json"}});
        if (!res.ok) throw new Error(`Semantic search failed (${res.status}).`);
        const body = await res.json();
        if (semanticCacheKey(state.query) !== key) return;
        semanticUi.query = key;
        semanticUi.mode = body.mode || "local_semantic";
        semanticUi.items = Array.isArray(body.results) ? body.results : [];
        semanticUi.error = "";
      } catch (err) {
        if (semanticCacheKey(state.query) !== key) return;
        semanticUi.error = err.message || "Semantic search unavailable.";
      } finally {
        semanticUi.loading = false;
        if (location.hash.startsWith("#/find") && state.directoryMode === "semantic") renderFind(false);
      }
    }, 180);
  }

  function semanticRows(items, modeLabel) {
    if (!state.query.trim()) {
      return `<div class="empty-state"><h3>Search by business concept</h3><p>Describe what you need in plain language — for example <code>car accident reporting</code>, <code>solvency capital reserve</code>, or <code>fraud investigation</code>. Matching products rank by conceptual relevance.</p></div>`;
    }
    const badgeLabel = modeLabel === "vector_search" ? "Vector Search" : modeLabel === "conceptual_fallback" ? "Conceptual search" : "Conceptual match";
    const banner = `<div class="semantic-banner" data-semantic-mode="${esc(modeLabel)}"><span class="semantic-badge">${esc(badgeLabel)}</span><span>${semanticUi.loading ? "Refining ranking from server…" : semanticUi.error ? `Showing local conceptual match (${esc(semanticUi.error)})` : `Conceptual matches for '${esc(state.query.trim())}'`}</span></div>`;
    if (!items.length) {
      return `${banner}<div class="empty-state"><h3>No conceptual match</h3><p>No product matched '${esc(state.query.trim())}' within the active filters.</p><button class="text-button" data-action="clear-filters">Clear the search and filters</button></div>`;
    }
    return banner + items.map(({p, score, matchedOn}) => {
      const descText = typeof p.description === "string" ? p.description : (p.description?.purpose || "");
      const scoreLabel = score <= 1 ? `${Math.round(score * 100)}% match` : `Score ${score.toFixed(1)}`;
      return `<article class="directory-row semantic-row" data-semantic-row="${esc(p.id)}" data-row="${esc(p.id)}" tabindex="0"><div class="directory-top">${chip(p)}<span class="directory-name">${productLink(p)}</span><span class="semantic-score" title="Relevance score">${esc(scoreLabel)}</span></div><div class="directory-meta"><span>${esc(ownerName(p))}</span><span>${esc(typeNames[p.type] || p.type)}</span><span>${esc(platformLabel(p.platform))}</span>${cert(p.certification)}</div>${descText ? `<p class="column-desc">${esc(descText)}</p>` : ""}${matchedOn.length ? `<div class="semantic-tags">${matchedOn.map(term => `<span class="column-term-pill">${esc(term)}</span>`).join("")}</div>` : ""}</article>`;
    }).join("");
  }

  function columnRows(items) {
    if (!items.length) return `<div class="empty-state"><h3>No matching column</h3><p>No documented contract column matches '${esc(state.query || "these filters")}'.</p><button class="text-button" data-action="clear-filters">Clear the search and filters</button></div>`;
    return items.map(({p, port, prop, defs, quality}) => `<article class="directory-row column-row" data-column-row="${esc(p.id)}/${esc(port.id)}/${esc(prop.name)}" data-jump-product="${esc(p.id)}" data-jump-port="${esc(port.id)}" data-jump-column="${esc(prop.name)}" tabindex="0" aria-label="Open column ${esc(prop.name)} on ${esc(p.name)}"><div class="directory-top column-top"><a class="column-name-link" href="#/product/${esc(p.id)}" data-jump-product="${esc(p.id)}" data-jump-port="${esc(port.id)}" data-jump-column="${esc(prop.name)}"><code>${esc(prop.name)}</code></a><span class="column-type">${esc(prop.logicalType || "string")}${prop.semanticType ? ` · ${esc(prop.semanticType)}` : ""}</span><span class="column-quality">${propertyQualityCell(quality)}</span></div><div class="directory-meta column-meta">${chip(p, "small")}<span class="column-product-label">${esc(p.name)}</span><span class="quiet">· ${esc(port.name)}</span>${defs.slice(0, 2).map(t => `<span class="column-term-pill" title="${esc(t.id)}">${esc(t.name)}</span>`).join("")}</div>${prop.description ? `<p class="column-desc">${esc(prop.description)}</p>` : ""}</article>`).join("");
  }

  function sortDirectory(products) {
    if (state.directorySort === "stars") return [...products].sort((a, b) => starCount(b) - starCount(a) || a.domain.localeCompare(b.domain) || a.aisle - b.aisle || a.stand - b.stand);
    if (state.directorySort === "recent") return [...products].sort((a, b) => (b.releases[0]?.date || "").localeCompare(a.releases[0]?.date || "") || a.domain.localeCompare(b.domain) || a.aisle - b.aisle || a.stand - b.stand);
    return products;
  }

  function renderFind(resetPage = true) {
    if (resetPage) state.directoryLimit = 50;
    const existingPlan = main.querySelector(".plan-scroll");
    const oldScroll = resetPage ? 0 : main.querySelector("#directory-list")?.scrollTop || 0;
    const base = scoped();
    const isColumns = state.directoryMode === "columns";
    const isSemantic = state.directoryMode === "semantic";
    const filterEligible = base.filter(matchesFiltersOnly);
    const eligibleSet = new Set(filterEligible.map(p => p.id));
    let semanticMatches = [];
    let semanticModeLabel = "local";
    if (isSemantic) {
      const q = state.query.trim();
      const key = semanticCacheKey(q);
      if (q) {
        if (agentUi.available && semanticUi.query === key && !semanticUi.error && semanticUi.items.length) {
          semanticModeLabel = semanticUi.mode || "local_semantic";
          semanticMatches = semanticUi.items
            .map(item => ({
              p: byId[item.product_id || item.id],
              score: Number(item.score ?? 0.5),
              matchedOn: Array.isArray(item.matched_on) ? item.matched_on : [],
            }))
            .filter(item => item.p && eligibleSet.has(item.p.id));
        } else {
          semanticMatches = localSemanticSearch(filterEligible, q);
          if (agentUi.available) scheduleSemanticSearch(q);
        }
      }
    }
    const foundCols = isColumns ? matchingColumns(filterEligible) : [];
    const found = isColumns
      ? sortDirectory([...new Map(foundCols.map(item => [item.p.id, item.p])).values()])
      : isSemantic
        ? (state.query.trim() ? semanticMatches.map(item => item.p) : filterEligible)
        : sortDirectory(base.filter(matches));
    const totalItems = isColumns ? foundCols.length : isSemantic ? semanticMatches.length : found.length;
    if (state.selected && !found.some(p => p.id === state.selected)) {
      state.selected = null;
      if (!state.aisle) state.markedAisle = null;
    }
    const filtered = Boolean(state.query.trim() || state.exhibitor !== "All" || state.hall || state.aisle || state.policy || state.watchingOnly || state.starsOnly || Object.values(state.filters).some(s => s.size));
    const global = products.filter(p => p.publication === "global" && canBrowse(p));
    const domainCount = global.filter(p => p.owner_kind === "domain").length;
    const registryCount = global.length - domainCount;
    const certified = Math.round(global.filter(p => p.certification !== "none").length / global.length * 100);
    const selection = state.aisle ? (() => {
      const [hall, number] = state.aisle.split("·");
      const name = capabilities(domains[hall]).find(c => c.aisle === Number(number)).name;
      return `<div class="directory-selection">${hall} · ${number} ${esc(name)} · ${isColumns ? `${fmt(foundCols.length)} columns across ${found.length} products` : `${found.length} products`} · <button class="text-button" data-action="clear-aisle">Clear</button></div>`;
    })() : "";
    const nonMemberNotice = state.scope !== "Group" && !data.meta.user.bus.includes(state.scope)
      ? `<p class="scope-notice">You are not a member of ${esc(bus[state.scope].name)}. You see only what ${esc(bus[state.scope].name)} shares with you.</p>` : "";
    const firstRunNotice = !state.guideDismissed
      ? `<div class="guide-note" role="note"><span>New here?<span class="sr-only"> Five short tours show how to run products, find data, change contracts and steer the marketplace.</span></span><a href="#/guide">Open the guide</a><button type="button" class="text-button" data-action="dismiss-guide-note" aria-label="Dismiss guide note">Dismiss</button></div>` : "";
    const platformKeys = [...new Set([...platformOrder, ...base.map(p => p.platform)])].filter(key => base.some(p => p.platform === key));
    const platformOptions = platformKeys.map(key => [key, `${platformLabel(key)} (${base.filter(p => p.platform === key).length})`]);
    const modeSwitch = `<div class="directory-mode-switch" role="group" aria-label="Directory view"><button type="button" data-directory-mode="products" aria-pressed="${!isColumns && !isSemantic}">Products</button><button type="button" data-directory-mode="columns" aria-pressed="${isColumns}">Columns</button><button type="button" data-directory-mode="semantic" aria-pressed="${isSemantic}">Semantic</button></div>`;
    const sortControl = (isColumns || isSemantic) ? "" : `<label class="directory-sort">Sort <select id="directory-sort" aria-label="Sort directory"><option value="hall" ${state.directorySort === "hall" ? "selected" : ""}>Hall order</option><option value="stars" ${state.directorySort === "stars" ? "selected" : ""}>Most starred</option><option value="recent" ${state.directorySort === "recent" ? "selected" : ""}>Recently changed</option></select></label>`;
    const countLabel = isColumns
      ? `${fmt(foundCols.length)} ${foundCols.length === 1 ? "column" : "columns"}`
      : isSemantic
        ? `${fmt(semanticMatches.length)} ${semanticMatches.length === 1 ? "match" : "matches"}`
        : `${fmt(found.length)} ${found.length === 1 ? "product" : "products"}`;
    const renderRows = () => isColumns
      ? columnRows(foundCols.slice(0, state.directoryLimit))
      : isSemantic
        ? semanticRows(semanticMatches.slice(0, state.directoryLimit), semanticModeLabel)
        : directoryRows(found.slice(0, state.directoryLimit));
    const markup = `<div class="page-heading find-heading"><h1>Find a data product</h1>${firstRunNotice}<span class="quiet">${data.domains.length} halls · ${data.domains.reduce((n, d) => n + d.capabilities.length, 0)} capability aisles</span></div>
      <div class="find-notices">${renderAnnouncementBanners(data.announcements, "global")}${nonMemberNotice}</div>
      <div class="find-controls${state.filtersOpen ? " show-all" : ""}"><button class="filters-toggle" data-action="toggle-filters" aria-expanded="${Boolean(state.filtersOpen)}" aria-controls="find-filter-controls">${icon("filter", true)}Filters</button><div class="find-filter-controls" id="find-filter-controls"><div class="find-lede"><p>Browse the halls. Explore a stand. Put the data to use.</p><p class="summary-line"><strong>${domainCount} global domain products</strong> · <strong>${registryCount} BU products listed for the registry</strong> · ${certified}% certified · ${global.filter(p => p.health.sla === "breached").length} SLA breaches today${state.scope !== "Group" ? ` · <strong>${base.length - global.length} local products in ${bus[state.scope].name}</strong>` : ""}${data.meta.sample_data === false ? `<span class="live-mark">Live registry</span>` : `<span class="sample-mark" title="Invented figures for the prototype">Sample data</span>`}</p></div>
      <div class="find-filters"><label class="exhibitor-filter">Highlight owner <select id="exhibitor-select"><option value="All">All exhibitors · ${base.length} stands</option>${data.bus.map(bu => `<option value="${bu.id}" ${state.exhibitor === bu.id ? "selected" : ""}>${bu.name} · ${base.filter(p => p.tenant === bu.id).length} stands</option>`).join("")}<option value="domain" ${state.exhibitor === "domain" ? "selected" : ""}>Global domain owners · ${domainCount} stands</option></select></label>
      <div class="filter-chips">${filterMenu("type", "Type", Object.entries(typeNames))}${filterMenu("kind", "Port kind", [...new Set(Object.values(kinds).map(k => k.group))].map(k => [k, k.charAt(0).toUpperCase() + k.slice(1)]))}${filterMenu("platform", "Platform", platformOptions)}${filterMenu("certification", "Certification", ["gold", "silver", "bronze", "none"].map(v => [v, v === "none" ? "None" : v.charAt(0).toUpperCase() + v.slice(1)]))}${filterMenu("status", "Status", ["active", "deprecated", "draft", "proposed", "retired"].map(v => [v, v.charAt(0).toUpperCase() + v.slice(1)]))}<button class="filter-chip" data-action="watching-filter" aria-pressed="${state.watchingOnly}">${icon("watch", true)}Watching</button><button class="filter-chip" data-action="stars-filter" aria-pressed="${state.starsOnly}">${icon("star", true)}My stars</button>${filtered ? `<button class="text-button" data-action="clear-filters">Clear filters${state.hall ? ` · ${state.hall}` : ""}${state.policy ? ` · ${state.policy}` : ""}</button>` : ""}</div><div class="save-view-tools">${savedViewControls()}</div></div></div></div>
      <div class="find-workspace${filtered && found.length <= 10 ? " is-focused-search" : ""}"><section aria-labelledby="plan-title"><div class="workspace-title"><h2 id="plan-title">The hall plan</h2><div class="plan-key"><span><i class="key-stand"></i>Aisle</span><span><i class="key-stand lit"></i>Lit stands · matching share</span></div></div>
      <div class="plan-scroll" tabindex="0" aria-label="Hall plan; arrow keys move between aisles"><div class="hall-plan">${Object.entries(data.meta.families).map(([family, name], index) => `<div class="hall-row family-${family}"><div class="family-label"><strong>${family}</strong><span>${name}</span><span class="family-total" data-family-total="${family}"></span></div><div class="hall-grid">${data.domains.filter(d => d.family === family).map(d => `<section class="hall" aria-label="Hall ${d.hall}: ${esc(d.name)}"><div class="hall-sign">${hallChip(d.hall)}<span class="hall-name">${esc(d.name.replace(/ Management$/, ""))}</span><span class="hall-total" data-hall-total="${d.hall}"></span></div>${capabilities(d).map(capability => `<button class="aisle${capability.aisle === 0 ? " aisle-domain" : ""}" data-aisle="${d.hall}·${String(capability.aisle).padStart(2, "0")}" data-hall="${d.hall}" data-aisle-number="${capability.aisle}" style="--delay:${index * 24}ms" aria-pressed="false" tabindex="-1" aria-describedby="stand-tooltip"><span class="aisle-number">${String(capability.aisle).padStart(2, "0")}</span><span class="aisle-name">${esc(capability.name)}</span><span class="aisle-count"></span><span class="aisle-track"><span class="aisle-strip"><span class="aisle-fill"></span></span></span></button>`).join("")}</section>`).join("")}</div></div>`).join("")}</div></div><p class="plan-help">Strip lengths use a square-root scale within each hall. Select an aisle to filter the directory. Arrow keys move; Enter selects; Esc clears.</p></section>
      <section aria-labelledby="directory-title"><div class="workspace-title"><h2 id="directory-title">Directory</h2><span class="quiet" id="result-count">${countLabel}</span></div><div class="directory-toolbar">${modeSwitch}${sortControl}</div>${selection}<div class="directory"><div class="directory-guide" id="directory-guide"></div><div class="directory-list" id="directory-list" aria-label="${isColumns ? "Column directory" : isSemantic ? "Semantic search results" : "Product directory"}" aria-busy="${state.firstLoad}">${state.firstLoad ? Array.from({length: 8}, () => `<div class="skeleton" aria-hidden="true"><span></span><span></span></div>`).join("") : renderRows()}</div><div class="directory-pagination"><span id="page-count">${totalItems ? `Showing 1 to ${Math.min(totalItems, state.directoryLimit)} of ${fmt(totalItems)}` : "Showing 0 of 0"}</span><div class="pagination-actions">${totalItems > state.directoryLimit ? `<button data-action="show-more">Show 50 more</button>` : ""}<button type="button" class="export-csv-btn" data-action="request-new-product">Request a new product</button><button type="button" class="export-csv-btn" data-action="export-directory-csv" ${totalItems ? "" : "disabled"}>Export CSV</button></div></div></div></section></div>`;
    if (existingPlan) {
      const next = document.createElement("div"); next.innerHTML = markup;
      [".page-heading", ".find-notices", ".find-controls"].forEach(selector => main.querySelector(selector).replaceWith(next.querySelector(selector)));
      main.querySelector(".find-workspace > section:last-child").replaceWith(next.querySelector(".find-workspace > section:last-child"));
    } else main.innerHTML = markup;
    main.querySelector(".find-workspace").classList.toggle("is-focused-search", filtered && found.length <= 10);
    updateAisles(base, found, filtered);
    const list = document.querySelector("#directory-list"); list.scrollTop = oldScroll;
    if (state.firstLoad) {
      state.firstLoad = false; clearTimeout(directoryTimer);
      directoryTimer = setTimeout(() => {
        if (!list.isConnected) return;
        list.innerHTML = renderRows(); list.setAttribute("aria-busy", "false"); updateGuide(foundCols.length, found.length);
      }, 300);
    } else updateGuide(foundCols.length, found.length);
    announce(isColumns ? `${foundCols.length} columns found across ${found.length} products.` : isSemantic ? `${semanticMatches.length} semantic matches found.` : `${found.length} products found.`);
  }

  function updateAisles(base, found, filtered) {
    const totalByAisle = {}, matchesByAisle = {}, hallMax = {};
    base.forEach(p => { const key = aisleKey(p); (totalByAisle[key] ||= []).push(p); });
    found.forEach(p => { const key = aisleKey(p); matchesByAisle[key] = (matchesByAisle[key] || 0) + 1; });
    Object.entries(totalByAisle).forEach(([key, products]) => { const hall = key.split("·")[0]; hallMax[hall] = Math.max(hallMax[hall] || 0, products.length); });
    const selected = state.aisle || state.markedAisle;
    const aisles = [...document.querySelectorAll("[data-aisle]")];
    aisles.forEach(row => {
      const products = totalByAisle[row.dataset.aisle] || [];
      const total = products.length, count = matchesByAisle[row.dataset.aisle] || 0;
      const strip = row.querySelector(".aisle-strip");
      strip.style.width = total ? `${Math.sqrt(total / hallMax[row.dataset.hall]) * 100}%` : "100%";
      strip.querySelector(".aisle-fill").style.width = filtered && total ? `${count / total * 100}%` : "0%";
      strip.classList.toggle("is-lit", filtered && count > 0);
      strip.classList.toggle("is-dim", filtered && count === 0);
      strip.classList.toggle("is-filtered", filtered);
      row.classList.toggle("is-empty", total === 0);
      row.querySelector(".aisle-count").textContent = filtered ? `${count} of ${total}` : String(total);
      row.dataset.total = total; row.dataset.matching = count;
      row.setAttribute("aria-pressed", String(row.dataset.aisle === selected));
      row.tabIndex = -1;
      const local = products.filter(p => p.publication === "local").length;
      const domain = products.filter(p => p.owner_kind === "domain").length;
      const label = `${row.dataset.aisle} ${row.querySelector(".aisle-name").textContent} · ${count} of ${total} products · ${local} local · ${total - local - domain} global from a BU · ${domain} global domain`;
      row.setAttribute("aria-label", label); row.dataset.tooltip = label;
    });
    document.querySelectorAll("[data-hall-total]").forEach(el => {
      const count = found.filter(p => p.domain === el.dataset.hallTotal).length;
      el.textContent = filtered ? count : base.filter(p => p.domain === el.dataset.hallTotal).length;
      el.closest(".hall").classList.toggle("is-collapsed", filtered && count === 0);
    });
    const visibleAisles = aisles.filter(row => !row.closest(".hall").classList.contains("is-collapsed"));
    const focusAisle = visibleAisles.find(row => row.dataset.aisle === selected) || visibleAisles[0];
    if (focusAisle) focusAisle.tabIndex = 0;
    document.querySelectorAll("[data-family-total]").forEach(el => { el.textContent = `${base.filter(p => p.domain[0] === el.dataset.familyTotal).length} stands`; });
  }

  function directoryRows(products) {
    if (!products.length) return `<div class="empty-state"><h3>No matching product</h3><p>No product matches '${esc(state.query || (state.exhibitor === "domain" ? "Global domain owners" : bus[state.exhibitor]?.name) || "these filters")}'. Clear the search, ask the marketplace or request a new data product.</p><div class="panel-actions"><button class="primary" data-action="request-new-product">Request a new product</button><button data-action="ask">${icon("ask")}Ask the marketplace</button><button class="text-button" data-action="clear-filters">Clear the search and filters</button></div></div>`;
    return products.map(p => {
      const portKinds = Object.entries(p.outputPorts.reduce((acc, port) => { const kind = kinds[port.kind].group; acc[kind] = (acc[kind] || 0) + 1; return acc; }, {}));
      return `<article class="directory-row${state.selected === p.id ? " is-selected" : ""}" data-row="${p.id}" data-platform="${esc(p.platform)}" tabindex="0" aria-label="Select ${esc(p.name)}"><div class="directory-top">${chip(p, "")}${productLink(p)}${starControl(p, true)}</div><div class="directory-meta"><span class="owner-bu">${ownerName(p)}</span>${isExternal(p) ? `<span class="platform-mark">${esc(platformLabel(p.platform))}</span>` : ""}${p.registry_entry ? `<span class="registry-mark" title="Listed so the group knows it exists; access through the BU">Registry</span>` : ""}${p.status === "draft" ? `<span class="registry-mark">Draft</span>` : ""}<span>${typeNames[p.type]}</span><span class="port-counts">${portKinds.map(([kind, count]) => `<span class="port-count" title="${count} ${kind}" aria-label="${count} ${kind}">${icon(Object.values(kinds).find(k => k.group === kind).icon, true)}${count}</span>`).join("")}</span>${cert(p.certification)}${sla(p.health.sla)}</div></article>`;
    }).join("");
  }

  function updateGuide(colCount = 0, productCount = 0) {
    const guide = document.querySelector("#directory-guide");
    if (!guide) return;
    if (state.directoryMode === "columns") {
      if (!colCount) { guide.innerHTML = "No matching columns"; return; }
      guide.innerHTML = `<strong>${fmt(colCount)}</strong> ${colCount === 1 ? "column" : "columns"} across <strong>${fmt(productCount)}</strong> ${productCount === 1 ? "product" : "products"} · click a column to open its contract`;
      return;
    }
    const rows = [...document.querySelectorAll("#directory-list [data-row]")];
    if (!rows.length) { guide.innerHTML = "No matching stands"; return; }
    const first = byId[rows[0].dataset.row], last = byId[rows[rows.length - 1].dataset.row];
    if (state.directorySort === "stars") guide.innerHTML = `Most starred · <strong>${starCount(first)}</strong> to <strong>${starCount(last)}</strong> stars`;
    else if (state.directorySort === "recent") guide.innerHTML = `Recently changed · <strong>${esc(first.releases[0]?.date || "")}</strong> to <strong>${esc(last.releases[0]?.date || "")}</strong>`;
    else guide.innerHTML = `Showing <strong>${code(first)}</strong> to <strong>${code(last)}</strong>`;
  }

  function selectAisle(key) {
    clearSavedViewSelection(); state.aisle = key; state.markedAisle = key; state.selected = null;
    renderFind(); document.querySelector(`[data-aisle="${key}"]`)?.focus();
  }

  function selectProduct(id) {
    state.selected = id; state.markedAisle = aisleKey(byId[id]);
    document.querySelectorAll("[data-aisle]").forEach(el => { const selected = el.dataset.aisle === state.markedAisle; el.setAttribute("aria-pressed", String(selected)); el.tabIndex = selected ? 0 : -1; });
    document.querySelectorAll("[data-row]").forEach(el => el.classList.toggle("is-selected", el.dataset.row === id));
    announce(`${byId[id].name}, stand ${code(byId[id])}, selected.`);
  }

  function budgets() {
    return `<div class="budget-strip">${Object.entries(data.budgets).map(([key, budget]) => `<div class="budget-item"><div class="budget-label"><span>${key === "domains" ? "Domains and subdomains" : "Governed tags"}</span><span>${fmt(budget.used)} of ${fmt(budget.limit)}</span></div><div class="budget-track" role="meter" aria-label="${key === "domains" ? "Domains and subdomains" : "Governed tags"}" aria-valuenow="${budget.used}" aria-valuemin="0" aria-valuemax="${budget.limit}"><span class="budget-fill" style="width:${budget.used / budget.limit * 100}%"></span></div></div>`).join("")}<div class="budget-key"><span>80% warning mark</span><span>Platform limit</span></div></div>`;
  }

  function regionNote(withStateStore = false) {
    return `<div class="region-note${withStateStore ? " with-state-store" : ""}"><p>Regions: EU West live. APAC appears through OpenSharing when configured.</p><div class="platform-switches"><button class="disabled-switch" disabled aria-label="OpenSharing: off in this reference">OpenSharing: off in this reference</button>${withStateStore ? `<div class="state-store-note"><button class="disabled-switch" disabled>State store: browser storage (optional Lakebase)</button><p class="panel-note">Watches, drafts, saved views and your request log. Optional server sync keeps this state in Lakebase.</p></div>` : ""}</div></div>`;
  }

  let towerCache = null;

  function groupStats(list) {
    const runs = list.flatMap(item => (item.quality_history || []).slice(-7));
    return {
      count: list.length,
      certifiedShare: list.length ? Math.round(list.filter(item => item.certification !== "none").length / list.length * 100) : 0,
      slaPassed: runs.filter(r => r.passed).length,
      slaTotal: runs.length,
      crossBuReaders: list.reduce((sum, item) => sum + Object.entries(item.use?.reader_groups_by_bu || {}).filter(([id]) => id !== item.tenant).reduce((n, [, c]) => n + c, 0), 0)
    };
  }

  function towerData() {
    if (towerCache) return towerCache;
    const global = sorted.filter(p => p.publication === "global");
    const families = Object.entries(data.meta.families).map(([code, name]) => ({
      code,
      name,
      halls: data.domains.filter(d => d.family === code)
    })).filter(f => f.halls.length);
    const halls = families.flatMap((f, fi) => f.halls.map((d, hi) => ({...d, isFamilyStart: fi > 0 && hi === 0})));
    const regionOrder = [];
    const regionMap = new Map();
    data.bus.forEach(bu => {
      const region = bu.region || "Other";
      if (!regionMap.has(region)) { regionMap.set(region, []); regionOrder.push(region); }
      regionMap.get(region).push(bu);
    });
    const regions = regionOrder.map(name => ({name, bus: regionMap.get(name)}));
    const byCell = new Map();
    const byBu = new Map([["domain", []], ...data.bus.map(bu => [bu.id, []])]);
    const byHall = new Map(halls.map(d => [d.hall, []]));
    const pushMap = (map, key, item) => { if (!map.has(key)) map.set(key, []); map.get(key).push(item); };
    global.forEach(p => {
      const buKey = p.owner_kind === "domain" ? "domain" : p.tenant;
      pushMap(byCell, `${buKey}|${p.domain}`, p);
      pushMap(byBu, buKey, p);
      pushMap(byHall, p.domain, p);
    });
    const domainList = byBu.get("domain") || [];
    const buList = global.filter(p => p.owner_kind !== "domain");
    towerCache = {
      global, families, halls, regions, byCell, byBu, byHall,
      domainList, buList,
      globalStats: groupStats(global)
    };
    return towerCache;
  }

  function towerTileStep(count) {
    return count >= 4 ? 3 : count >= 2 ? 2 : 1;
  }

  function towerShortHall(d) {
    return d.name.replace(/ Management$/, "");
  }

  function towerSelectionValid(sel, td) {
    if (!sel) return false;
    if (sel.type === "bu") return sel.bu === "domain" || Boolean(bus[sel.bu]);
    if (sel.type === "hall") return Boolean(domains[sel.hall]);
    if (sel.type === "tile") return Boolean(domains[sel.hall] && (sel.bu === "domain" || bus[sel.bu]) && (td.byCell.get(`${sel.bu}|${sel.hall}`) || []).length);
    return false;
  }

  function towerFamilyBreakdown(list, td, splitDomain = false) {
    const counts = td.families.map(f => {
      const famProducts = list.filter(p => p.domain[0] === f.code);
      return {
        ...f,
        total: famProducts.length,
        domainCount: famProducts.filter(p => p.owner_kind === "domain").length,
        buCount: famProducts.filter(p => p.owner_kind !== "domain").length
      };
    });
    const max = Math.max(1, ...counts.map(c => c.total));
    return `<ul class="tower-family-bars">${counts.map(c => `<li class="family-${c.code}"><div class="tower-fbar-top"><span class="tower-fbar-label"><span class="tower-swatch" aria-hidden="true"></span><span>${c.code} · ${esc(c.name)}</span></span><span class="tower-fbar-num">${c.total}</span></div><div class="tower-fbar-track"><span class="tower-fbar-fill" style="width:${c.total ? Math.max(3, Math.round(c.total / max * 100)) : 0}%"></span></div>${splitDomain ? `<div class="tower-fbar-meta">${c.domainCount} domain · ${c.buCount} BU</div>` : ""}</li>`).join("")}</ul>`;
  }

  function towerProductMeta(p) {
    const slaLabel = {met: "SLA met", at_risk: "SLA at risk", breached: "SLA breached"}[p.health.sla] || p.health.sla;
    return `${cert(p.certification)} · ${esc(slaLabel)}`;
  }

  function renderTowerDetailHtml(td) {
    const sel = towerSelectionValid(state.towerSelection, td) ? state.towerSelection : null;
    if (!sel) {
      return `<div class="tower-detail-head"><h2>Group overview</h2></div>
        <p class="tower-detail-sub"><strong>${fmt(td.global.length)}</strong> global products across ${td.halls.length} halls: ${fmt(td.domainList.length)} from global domain owners and ${fmt(td.buList.length)} listed by ${fmt(data.bus.length)} BUs.</p>
        <h3>Global products by family</h3>
        ${towerFamilyBreakdown(td.global, td, true)}
        <p class="tower-detail-hint">Select a BU row head or hall column head to inspect here. Click any tile to open its directory, or press Space / Alt+click on a tile to inspect its products here.</p>`;
    }
    if (sel.type === "bu") {
      const isDomain = sel.bu === "domain";
      const bu = isDomain ? null : bus[sel.bu];
      const list = td.byBu.get(sel.bu) || [];
      const stats = groupStats(list);
      const activeHalls = td.halls
        .map(d => ({d, count: (td.byCell.get(`${sel.bu}|${d.hall}`) || []).length}))
        .filter(item => item.count > 0);
      return `<div class="tower-detail-head"><h2>${esc(isDomain ? "Global domain owners" : bu.name)}</h2><button type="button" class="tower-clear-btn" data-action="tower-clear-selection">Clear</button></div>
        <p class="tower-detail-sub">${isDomain ? `Group-owned offering across ${activeHalls.length} halls` : `${esc(bu.region)} · <code>${esc(bu.data_office_group)}</code>`}</p>
        <dl class="tower-stat-list">
          <div><dt>Global products</dt><dd>${fmt(stats.count)}</dd></div>
          <div><dt>Certified share</dt><dd>${stats.count ? `${stats.certifiedShare}%` : "—"}</dd></div>
          <div><dt>SLA runs met this week</dt><dd>${fmt(stats.slaPassed)} / ${fmt(stats.slaTotal)}</dd></div>
          <div><dt>Cross-BU reader groups</dt><dd>${fmt(stats.crossBuReaders)}</dd></div>
        </dl>
        <h3>Global products by family</h3>
        ${towerFamilyBreakdown(list, td, false)}
        <h3>Active halls (${activeHalls.length})</h3>
        ${activeHalls.length
          ? `<ul class="tower-item-list">${activeHalls.map(({d, count}) => `<li><button type="button" class="tower-inspect-btn" data-tower-select-tile="${d.hall}|${sel.bu}"><span class="tower-inspect-label">${hallChip(d.hall)}<span>${esc(towerShortHall(d))}</span></span><span class="tower-inspect-count">${count}</span></button></li>`).join("")}</ul>`
          : `<p class="tower-detail-sub">No global products listed yet.</p>`}
        ${stats.count ? `<button type="button" class="tower-action-btn" data-action="tower-open-directory" data-dir-bu="${esc(sel.bu)}">Open in the directory</button>` : ""}`;
    }
    if (sel.type === "hall") {
      const d = domains[sel.hall];
      const owner = domainOwners[d.hall];
      const domProds = td.byCell.get(`domain|${d.hall}`) || [];
      const contributors = data.bus
        .map(bu => ({bu, count: (td.byCell.get(`${bu.id}|${d.hall}`) || []).length}))
        .filter(item => item.count > 0)
        .sort((a, b) => b.count - a.count || a.bu.name.localeCompare(b.bu.name));
      const total = (td.byHall.get(d.hall) || []).length;
      return `<div class="tower-detail-head"><h2>${hallChip(d.hall)}<span>${esc(d.name)}</span></h2><button type="button" class="tower-clear-btn" data-action="tower-clear-selection">Clear</button></div>
        <p class="tower-detail-sub">Family ${d.family} · ${esc(data.meta.families[d.family])} · <strong>${total}</strong> global ${total === 1 ? "product" : "products"}</p>
        <h3>Global domain owner</h3>
        <p class="tower-detail-sub"><strong>${esc(owner?.name || "Global domain owner")}</strong>${owner?.group ? `<br><code>${esc(owner.group)}</code>` : ""}</p>
        <h3>Domain products (${domProds.length})</h3>
        ${domProds.length
          ? `<ul class="tower-item-list">${domProds.map(p => `<li class="tower-product-item"><div class="tower-product-top">${chip(p)}${productLink(p)}</div><span class="tower-product-meta">${towerProductMeta(p)}</span></li>`).join("")}</ul>`
          : `<p class="tower-detail-sub">No global domain products in this hall.</p>`}
        <h3>Contributing BUs (${contributors.length})</h3>
        ${contributors.length
          ? `<ul class="tower-item-list">${contributors.map(({bu, count}) => `<li><button type="button" class="tower-inspect-btn" data-tower-select-tile="${d.hall}|${bu.id}"><span class="tower-inspect-label"><span>${esc(bu.name)}</span><span class="tower-product-meta">${esc(bu.region)}</span></span><span class="tower-inspect-count">${count}</span></button></li>`).join("")}</ul>`
          : `<p class="tower-detail-sub">No BU products listed in this hall.</p>`}
        <button type="button" class="tower-action-btn" data-action="tower-open-directory" data-dir-hall="${d.hall}">Open in the directory</button>`;
    }
    const d = domains[sel.hall];
    const isDomain = sel.bu === "domain";
    const buLabel = isDomain ? "Global domain owners" : bus[sel.bu].name;
    const list = td.byCell.get(`${sel.bu}|${sel.hall}`) || [];
    return `<div class="tower-detail-head"><h2>${hallChip(d.hall)}<span>${esc(towerShortHall(d))} · ${esc(buLabel)}</span></h2><button type="button" class="tower-clear-btn" data-action="tower-clear-selection">Clear</button></div>
      <p class="tower-detail-sub"><strong>${list.length}</strong> global ${list.length === 1 ? "product" : "products"} · <button type="button" class="tower-inline-link" data-tower-hall="${d.hall}">Inspect hall</button> · <button type="button" class="tower-inline-link" data-tower-bu="${esc(sel.bu)}">Inspect ${isDomain ? "domain owners" : esc(buLabel)}</button></p>
      <h3>Products</h3>
      <ul class="tower-item-list">${list.map(p => `<li class="tower-product-item"><div class="tower-product-top">${chip(p)}${productLink(p)}</div><span class="tower-product-meta">${towerProductMeta(p)}</span></li>`).join("")}</ul>
      <button type="button" class="tower-action-btn" data-action="tower-open-directory" data-dir-hall="${d.hall}" data-dir-bu="${esc(sel.bu)}">Open in the directory</button>`;
  }

  function updateTowerSelection() {
    const grid = document.querySelector("#group-matrix");
    const detail = document.querySelector("#tower-detail");
    if (!grid || !detail) return;
    const td = towerData();
    if (state.towerSelection && !towerSelectionValid(state.towerSelection, td)) state.towerSelection = null;
    const sel = state.towerSelection;
    grid.querySelectorAll(".is-row-selected").forEach(el => el.classList.remove("is-row-selected"));
    grid.querySelectorAll(".is-col-selected").forEach(el => el.classList.remove("is-col-selected"));
    grid.querySelectorAll(".is-selected").forEach(el => el.classList.remove("is-selected"));
    grid.querySelectorAll("[data-tower-bu], [data-tower-hall]").forEach(btn => btn.setAttribute("aria-pressed", "false"));
    if (sel?.type === "bu") {
      const row = grid.querySelector(`tr[data-tower-row="${CSS.escape(sel.bu)}"]`);
      row?.classList.add("is-row-selected");
      row?.querySelector("[data-tower-bu]")?.setAttribute("aria-pressed", "true");
    } else if (sel?.type === "hall") {
      const colBtn = grid.querySelector(`[data-tower-hall="${CSS.escape(sel.hall)}"]`);
      colBtn?.classList.add("is-selected");
      colBtn?.setAttribute("aria-pressed", "true");
      grid.querySelectorAll(`[data-col-hall="${CSS.escape(sel.hall)}"]`).forEach(el => el.classList.add("is-col-selected"));
    } else if (sel?.type === "tile") {
      const tile = grid.querySelector(`.tower-tile[data-matrix-hall="${CSS.escape(sel.hall)}"][data-matrix-bu="${CSS.escape(sel.bu)}"]`);
      tile?.classList.add("is-selected");
    }
    detail.innerHTML = renderTowerDetailHtml(td);
  }

  function updateTowerFilters() {
    const grid = document.querySelector("#group-matrix");
    if (!grid) return;
    const td = towerData();
    const activeFamilies = state.towerFamilies;
    const hasFamilyFilter = activeFamilies.size > 0;
    const query = state.towerSearch.trim().toLowerCase();
    const activeHalls = new Set(td.halls.filter(d => !hasFamilyFilter || activeFamilies.has(d.family)).map(d => d.hall));

    document.querySelectorAll("[data-tower-region]").forEach(btn => {
      btn.setAttribute("aria-pressed", String(btn.dataset.towerRegion === state.towerRegion));
    });
    document.querySelectorAll("[data-tower-family]").forEach(btn => {
      btn.setAttribute("aria-pressed", String(activeFamilies.has(btn.dataset.towerFamily)));
    });
    const hideCheck = document.querySelector("#tower-hide-empty");
    if (hideCheck) hideCheck.checked = state.towerHideEmpty;

    grid.querySelectorAll("[data-family-col]").forEach(el => {
      const dim = hasFamilyFilter && !activeFamilies.has(el.dataset.familyCol);
      el.classList.toggle("is-dimmed", dim);
    });

    const visibleOes = new Set();
    const rowCounts = new Map();
    const domainActiveTotal = td.halls.reduce((sum, d) => sum + (activeHalls.has(d.hall) ? (td.byCell.get(`domain|${d.hall}`) || []).length : 0), 0);
    rowCounts.set("domain", domainActiveTotal);

    let maxBuTotal = 1;
    data.bus.forEach(bu => {
      const buRegion = bu.region || "Other";
      const matchRegion = state.towerRegion === "All" || buRegion === state.towerRegion;
      const matchSearch = !query || bu.name.toLowerCase().includes(query) || bu.id.toLowerCase().includes(query);
      const activeTotal = td.halls.reduce((sum, d) => sum + (activeHalls.has(d.hall) ? (td.byCell.get(`${bu.id}|${d.hall}`) || []).length : 0), 0);
      rowCounts.set(bu.id, activeTotal);
      const matchEmpty = !state.towerHideEmpty || activeTotal > 0;
      const show = matchRegion && matchSearch && matchEmpty;
      if (show) {
        visibleOes.add(bu.id);
        if (activeTotal > maxBuTotal) maxBuTotal = activeTotal;
      }
      const tr = grid.querySelector(`tr[data-tower-bu-row="${CSS.escape(bu.id)}"]`);
      if (tr) tr.hidden = !show;
    });

    td.regions.forEach(region => {
      const shownCount = region.bus.filter(bu => visibleOes.has(bu.id)).length;
      const header = grid.querySelector(`tr[data-tower-region-row="${CSS.escape(region.name)}"]`);
      if (header) {
        header.hidden = shownCount === 0;
        const countEl = header.querySelector(".tower-region-count");
        if (countEl) countEl.textContent = `${shownCount} ${shownCount === 1 ? "BU" : "BUs"}`;
      }
    });

    const emptyRow = grid.querySelector("#tower-no-matches");
    if (emptyRow) emptyRow.hidden = visibleOes.size > 0;

    // Update right marginal bars
    const maxDomainTotal = Math.max(1, td.domainList.length);
    const domainFill = grid.querySelector('tr[data-tower-row="domain"] .tower-hbar-fill');
    const domainNum = grid.querySelector('tr[data-tower-row="domain"] .tower-hbar-num');
    if (domainFill) domainFill.style.width = `${domainActiveTotal ? Math.max(8, Math.round(domainActiveTotal / maxDomainTotal * 100)) : 0}%`;
    if (domainNum) { domainNum.textContent = fmt(domainActiveTotal); domainNum.classList.toggle("is-zero", domainActiveTotal === 0); }

    data.bus.forEach(bu => {
      const total = rowCounts.get(bu.id) || 0;
      const tr = grid.querySelector(`tr[data-tower-bu-row="${CSS.escape(bu.id)}"]`);
      if (!tr) return;
      const fill = tr.querySelector(".tower-hbar-fill");
      const num = tr.querySelector(".tower-hbar-num");
      if (fill) fill.style.width = `${total ? Math.max(8, Math.round(total / maxBuTotal * 100)) : 0}%`;
      if (num) { num.textContent = fmt(total); num.classList.toggle("is-zero", total === 0); }
    });

    // Update bottom marginal column histograms
    const colTotals = td.halls.map(d => {
      let sum = (td.byCell.get(`domain|${d.hall}`) || []).length;
      visibleOes.forEach(buId => { sum += (td.byCell.get(`${buId}|${d.hall}`) || []).length; });
      return {hall: d.hall, family: d.family, total: sum};
    });
    const maxCol = Math.max(1, ...colTotals.map(c => c.total));
    let grandTotal = 0;
    colTotals.forEach(({hall, family, total}) => {
      const active = !hasFamilyFilter || activeFamilies.has(family);
      if (active) grandTotal += total;
      const cell = grid.querySelector(`.tower-vbar-cell[data-col-hall="${CSS.escape(hall)}"]`);
      if (!cell) return;
      const fill = cell.querySelector(".tower-vbar-fill");
      const num = cell.querySelector(".tower-vbar-num");
      if (fill) fill.style.height = `${total ? Math.max(3, Math.round(total / maxCol * 26)) : 2}px`;
      if (num) num.textContent = fmt(total);
    });
    const grandEl = grid.querySelector("#tower-grand-total");
    if (grandEl) grandEl.textContent = fmt(grandTotal);

    const meta = document.querySelector("#tower-filter-meta");
    if (meta) {
      const hasAnyFilter = state.towerRegion !== "All" || hasFamilyFilter || Boolean(query) || state.towerHideEmpty;
      meta.innerHTML = `<span>${fmt(visibleOes.size)} of ${fmt(data.bus.length)} BUs</span>${hasAnyFilter ? `<button type="button" class="tower-reset-btn" data-action="tower-reset-filters">Reset filters</button>` : ""}`;
    }
  }

  function setTowerCrosshair(buKey, hall) {
    const grid = document.querySelector("#group-matrix");
    if (!grid) return;
    grid.querySelectorAll(".is-crosshair").forEach(el => el.classList.remove("is-crosshair"));
    if (buKey) grid.querySelector(`.tower-row-head[data-crosshair-bu="${CSS.escape(buKey)}"]`)?.classList.add("is-crosshair");
    if (hall) grid.querySelector(`.tower-col-head[data-crosshair-hall="${CSS.escape(hall)}"]`)?.classList.add("is-crosshair");
  }

  function renderGroup() {
    const td = towerData();
    if (!state.towerHideEmptyTouched) {
      const activeBus = data.bus.filter(bu => (td.byBu.get(bu.id) || []).length > 0).length;
      const emptyBus = data.bus.length - activeBus;
      if (activeBus > 0 && emptyBus >= Math.ceil(data.bus.length * 0.75)) state.towerHideEmpty = true;
    }
    const gs = td.globalStats;
    const regionButtons = ["All", ...td.regions.map(r => r.name)];
    const renderTileCell = (buKey, buName, d, isDomain) => {
      const list = td.byCell.get(`${buKey}|${d.hall}`) || [];
      const count = list.length;
      const shortName = towerShortHall(d);
      const startCls = d.isFamilyStart ? " is-family-start" : "";
      if (!count) {
        return `<td class="tower-cell${startCls}" data-col-hall="${d.hall}" data-row-bu="${esc(buKey)}"><span class="tower-dot" aria-hidden="true"></span></td>`;
      }
      const ariaLabel = isDomain
        ? `${count} global domain ${count === 1 ? "product" : "products"} in ${d.name}`
        : `${count} global ${count === 1 ? "product" : "products"} in ${shortName}, ${buName}`;
      const titleText = `${d.hall} · ${d.name} · ${buName} (${count} global ${count === 1 ? "product" : "products"})`;
      const tileCls = isDomain
        ? `tower-tile tower-tile-domain family-${d.family}`
        : `tower-tile family-${d.family} step-${towerTileStep(count)}`;
      return `<td class="tower-cell${startCls}" data-col-hall="${d.hall}" data-row-bu="${esc(buKey)}"><button type="button" class="${tileCls}" data-matrix-hall="${d.hall}" data-matrix-bu="${esc(buKey)}" data-family-col="${d.family}" title="${esc(titleText)}" aria-label="${esc(ariaLabel)}">${count}</button></td>`;
    };

    const domainRowHtml = `<tr class="tower-domain-row" data-tower-row="domain">
      <th scope="row" class="tower-row-head" data-crosshair-bu="domain"><button type="button" class="tower-row-btn" data-tower-bu="domain" aria-pressed="false" title="Inspect Global domain owners">Global domain owners</button></th>
      ${td.halls.map(d => renderTileCell("domain", "Global domain owners", d, true)).join("")}
      <td class="tower-row-total"><div class="tower-hbar"><span class="tower-hbar-track"><span class="tower-hbar-fill" style="width:100%"></span></span><span class="tower-hbar-num">${fmt(td.domainList.length)}</span></div></td>
    </tr>`;

    const buRowsHtml = td.regions.map(region => {
      const header = `<tr class="tower-region-row" data-tower-region-row="${esc(region.name)}"><th scope="row" class="tower-region-cell">${esc(region.name)}<span class="tower-region-count">${region.bus.length} ${region.bus.length === 1 ? "BU" : "BUs"}</span></th><td colspan="${td.halls.length + 1}"></td></tr>`;
      const rows = region.bus.map(bu => {
        const total = (td.byBu.get(bu.id) || []).length;
        return `<tr data-tower-row="${esc(bu.id)}" data-tower-bu-row="${esc(bu.id)}">
          <th scope="row" class="tower-row-head" data-crosshair-bu="${esc(bu.id)}"><button type="button" class="tower-row-btn" data-tower-bu="${esc(bu.id)}" aria-pressed="false" title="${esc(bu.name)} (${esc(bu.id)}) · ${esc(bu.region)}">${esc(bu.name)}</button></th>
          ${td.halls.map(d => renderTileCell(bu.id, bu.name, d, false)).join("")}
          <td class="tower-row-total"><div class="tower-hbar"><span class="tower-hbar-track"><span class="tower-hbar-fill" style="width:0%"></span></span><span class="tower-hbar-num${total ? "" : " is-zero"}">${fmt(total)}</span></div></td>
        </tr>`;
      }).join("");
      return header + rows;
    }).join("");

    main.innerHTML = `<div class="page-heading"><div><h1>The group, hall by hall</h1><p>Global domain products and the BU products listed for the group, by BU and hall. Select a tile to open its directory.</p></div><span class="quiet">Data Office</span></div>
    <section class="tower-board" aria-label="Group registry summary">
      <div class="tower-board-item"><span class="tower-board-label">Global products</span><span class="tower-board-value">${fmt(td.global.length)}</span></div>
      <div class="tower-board-item"><span class="tower-board-label">Global domain products</span><span class="tower-board-value">${fmt(td.domainList.length)}</span></div>
      <div class="tower-board-item"><span class="tower-board-label">BU products listed</span><span class="tower-board-value">${fmt(td.buList.length)}</span></div>
      <div class="tower-board-item"><span class="tower-board-label">Certified share</span><span class="tower-board-value">${gs.certifiedShare}%</span></div>
      <div class="tower-board-item"><span class="tower-board-label">SLA runs met this week</span><span class="tower-board-value">${fmt(gs.slaPassed)} / ${fmt(gs.slaTotal)}</span></div>
      <div class="tower-board-item"><span class="tower-board-label">Cross-BU reader groups</span><span class="tower-board-value">${fmt(gs.crossBuReaders)}</span></div>
    </section>
    <div class="tower-controls" aria-label="Filter control tower">
      <div class="tower-region-filter" role="group" aria-label="Region filter">${regionButtons.map(region => `<button type="button" data-tower-region="${esc(region)}" aria-pressed="${region === state.towerRegion}">${esc(region === "All" ? "All regions" : region)}</button>`).join("")}</div>
      <div class="tower-family-chips" role="group" aria-label="Highlight hall families">${td.families.map(f => `<button type="button" class="tower-family-chip family-${f.code}" data-tower-family="${f.code}" aria-pressed="${state.towerFamilies.has(f.code)}" title="${f.code}: ${esc(f.name)}" aria-label="Highlight family ${f.code}: ${esc(f.name)}"><span class="tower-swatch" aria-hidden="true"></span><span>${f.code}</span></button>`).join("")}</div>
      <label class="tower-search-wrap">${icon("search", true)}<input type="search" id="tower-bu-search" value="${esc(state.towerSearch)}" placeholder="Filter BU by name or id" aria-label="Filter BUs by name or id"></label>
      <label class="tower-toggle"><input type="checkbox" id="tower-hide-empty"${state.towerHideEmpty ? " checked" : ""}><span>Hide BUs without global products</span></label>
      <span class="tower-controls-meta" id="tower-filter-meta"></span>
    </div>
    <div class="tower-workspace">
      <div class="tower-grid-scroll" id="group-matrix" tabindex="0" aria-label="Global products control tower by BU and hall">
        <table class="tower-table">
          <caption class="sr-only">Number of global products by BU and hall</caption>
          <colgroup><col class="tower-col-name">${td.halls.map(() => `<col class="tower-col-hall">`).join("")}<col class="tower-col-total"></colgroup>
          <thead>
            <tr>
              <th scope="col" rowspan="2" class="tower-corner">BU / owner</th>
              ${td.families.map((f, idx) => `<th scope="colgroup" colspan="${f.halls.length}" class="tower-family-head family-${f.code}${idx === 0 ? " is-family-first" : ""}" data-family-col="${f.code}"><span class="tower-family-letter">${f.code}</span><span class="tower-family-name">${esc(f.name)}</span></th>`).join("")}
              <th scope="col" rowspan="2" class="tower-total-head">Total</th>
            </tr>
            <tr>
              ${td.halls.map(d => `<th scope="col" class="tower-col-head${d.isFamilyStart ? " is-family-start" : ""}" data-crosshair-hall="${d.hall}"><button type="button" class="tower-col-btn family-${d.family}" data-tower-hall="${d.hall}" data-family-col="${d.family}" aria-pressed="false" title="${d.hall} · ${esc(d.name)}" aria-label="Inspect hall ${d.hall}: ${esc(d.name)}">${hallChip(d.hall)}</button></th>`).join("")}
            </tr>
          </thead>
          <tbody>
            ${domainRowHtml}
            ${buRowsHtml}
            <tr id="tower-no-matches" class="tower-empty-row" hidden><td colspan="${td.halls.length + 2}">No BUs match the current filter.</td></tr>
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" class="tower-foot-label">Hall totals</th>
              ${td.halls.map(d => `<td class="tower-vbar-cell family-${d.family}${d.isFamilyStart ? " is-family-start" : ""}" data-col-hall="${d.hall}" data-family-col="${d.family}"><div class="tower-vbar"><span class="tower-vbar-fill" style="height:2px"></span><span class="tower-vbar-num">0</span></div></td>`).join("")}
              <td class="tower-grand-total" id="tower-grand-total">${fmt(td.global.length)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <aside class="tower-detail" id="tower-detail" aria-label="Selection details"></aside>
    </div>
    <div class="registry-lower"><section id="registry-figures"><h2>Registry figures</h2><div class="table-scroll"><table><thead><tr><th>BU</th><th class="number">Products</th><th class="number">Certified</th><th class="number">SLA met this week</th><th class="number">Cross-BU reader groups</th></tr></thead><tbody>${data.bus.map(bu => {
      const list = td.byBu.get(bu.id) || [];
      const stats = groupStats(list);
      return `<tr><th scope="row">${esc(bu.name)}</th><td class="number">${fmt(stats.count)}</td><td class="number">${stats.count ? `${stats.certifiedShare}%` : "0%"}</td><td class="number">${fmt(stats.slaPassed)} / ${fmt(stats.slaTotal)}</td><td class="number">${fmt(stats.crossBuReaders)}</td></tr>`;
    }).join("")}</tbody></table></div></section><section><h2>Platform budget</h2>${budgets()}<p class="panel-note">Registry snapshot · refreshed ${esc(data.meta.refreshed_at || "10:42")}. Limits apply across the regional metastore.</p></section></div>${regionNote()}`;

    updateTowerFilters();
    updateTowerSelection();
  }

  function renderBu(id = "BU-A") {
    if (!data.meta.user.bus.includes(id)) { renderUnavailable("This BU's local storefront is not visible to you."); return; }
    const bu = bus[id];
    const products = sorted.filter(p => p.tenant === id && canBrowse(p));
    const contributions = sorted.flatMap(p => (p.parts || []).filter(part => part.bu === id).map(part => ({product: p, part})));
    main.innerHTML = `<div class="page-heading"><div><h1>${bu.name}</h1><p>${esc(bu.data_office_group)} · ${bu.region} · ${products.filter(p => p.publication === "local").length} local and ${products.filter(p => p.publication === "global").length} global products</p></div><button data-bu-find="${id}">${icon("plan")}Browse this BU</button></div>
    <section class="section"><h2>Parts your BU contributes</h2><div class="table-scroll"><table class="contributions"><thead><tr><th>Domain product</th><th>Your part and conformance</th><th>Contact owner group</th></tr></thead><tbody>${contributions.map(({product, part}) => `<tr><td>${chip(product)} ${productLink(product)}</td><td>${partStatus(part.status)}${partConformance(part)}${data.contracts[part.contract_id].registry.conformance.status !== "conforms" ? `<p><a href="#/product/${product.id}" data-task-tab="Parts">${data.contracts[part.contract_id].registry.conformance.status === "due" ? `Update part to ${esc(data.contracts[part.group_contract_id].doc.version)}` : "Fix part contract and rerun CI"} ${icon("arrow", true)}</a></p>` : ""}</td><td><code>${esc(product.team.name)}</code></td></tr>`).join("")}</tbody></table></div></section><section class="section"><h2>Promotion pipeline</h2><p class="quiet">Producers nominate local products; the Data Office reviews publication.</p><div class="pipeline">${["Local", "Nominated", "In group review", "Global"].map(stage => {
      const stageProducts = products.filter(p => p.promotion_stage === stage);
      return `<div class="pipeline-column"><h3>${stage}<span>${stageProducts.length}</span></h3>${stageProducts.length ? stageProducts.map(p => `<a class="pipeline-product" href="#/product/${p.id}">${chip(p)}<span>${esc(p.name)}</span></a>`).join("") : `<p class="pipeline-empty">No products at this stage.</p>`}</div>`;
    }).join("")}</div></section><section class="section"><h2>Product health</h2><div class="table-scroll"><table><thead><tr><th>Stand</th><th>Product</th><th>Certification</th><th>SLA</th><th class="number">Reader BUs</th><th class="number">Quality index</th></tr></thead><tbody>${products.map(p => `<tr><td>${chip(p)}</td><td>${productLink(p)}</td><td>${cert(p.certification)}</td><td>${sla(p.health.sla)}</td><td class="number">${Object.keys(p.use.reader_groups_by_bu).length}</td><td class="number">${p.status !== "draft" || hasQualityRules(p) ? `${p.health.dq_score} / 100` : "No quality rules"}</td></tr>`).join("")}</tbody></table></div></section>`;
  }

  function resolveRequestUrl(p, port) {
    return (port.request_url || "")
      .replace(/\{catalog\.schema\.object\}/g, encodeURIComponent(port.securable || port.location || ""))
      .replace(/\{location\}/g, encodeURIComponent(port.location || port.securable || ""))
      .replace(/\{dataProductId\}/g, encodeURIComponent(p.id))
      .replace(/\{product\}/g, encodeURIComponent(p.id))
      .replace(/\{outputPortId\}/g, encodeURIComponent(port.id))
      .replace(/\{port\}/g, encodeURIComponent(port.id))
      .replace(/\{platform\}/g, encodeURIComponent(port.platform || p.platform || "databricks"))
      .replace(/\{dataContractId\}/g, encodeURIComponent(port.contractId));
  }

  function requestHost(url) {
    try { return new URL(url).host; } catch { return "access.example"; }
  }

  function platformOpenUrl(p, port) {
    const {doc} = data.contracts[port.contractId];
    return buildUsePort(port, doc, workspace(p.tenant)).links[0]?.href || "";
  }

  function portRequestControl(p, port, compact = false) {
    const mode = port.request_mode || "request";
    if (mode === "hidden") return "";
    if (mode === "external" && isExternal(p)) {
      return `<button class="${compact ? "" : "text-button"}" data-action="request" data-product="${p.id}" data-port="${port.id}" data-request-mode="external">Request access</button>`;
    }
    if (mode === "external") {
      const url = resolveRequestUrl(p, port);
      return `<a class="${compact ? "button-link" : ""}" data-request-mode="external" href="${esc(url)}" target="_blank" rel="noopener">Request in ${esc(requestHost(url))} ${icon("external", true)}</a>`;
    }
    if (mode === "disabled") {
      return `<span class="port-request-disabled" data-request-mode="disabled"><button type="button" disabled>Request this port</button><span class="request-note">${esc(port.request_note || "Requests are disabled for this port.")}</span></span>`;
    }
    return `<button class="${compact ? "" : "text-button"}" data-action="request" data-product="${p.id}" data-port="${port.id}" data-request-mode="request">Request this port</button>`;
  }

  function visibilityLine(p) {
    if (p.visibility === "group") return `<div class="product-visibility"><span>Visibility <strong>Everyone in the group</strong></span></div>`;
    if (p.visibility === "restricted") {
      if (isExternal(p)) {
        return `<div class="product-visibility"><span>Visibility <strong>Restricted: ${esc((p.listing_groups || []).join(", "))}</strong></span><span class="visibility-note">Listed from Git only to the named groups; hidden from other business units.</span></div>`;
      }
      return `<div class="product-visibility"><span>Visibility <strong>Restricted: ${esc((p.restricted_groups || []).join(", "))}</strong></span><span class="visibility-note">Restricted products carry no BROWSE grant, so Discover does not list them. The registry shows them only to the named groups, who see them in Discover once the access management system makes them readers.</span></div>`;
    }
    const buName = bus[p.tenant].name;
    return `<div class="product-visibility"><span>Visibility <strong>${esc(buName)} users</strong>${p.status === "draft" ? ` · draft visible only to ${esc(p.team.name)}` : ""}</span></div>`;
  }

  function buyBox(p) {
    if (p.status === "deprecated" && canBrowse(byId[p.replacement_product])) return `<a class="button-link primary buy-box" data-buy-box="replacement" href="#/product/${p.replacement_product}">Go to replacement ${icon("arrow", true)}</a>`;
    if (isExternal(p)) {
      if (isReader(p)) {
        return `<a class="button-link primary buy-box" data-buy-box="external-platform" href="${esc(platformOpenUrl(p, p.outputPorts[0]))}" target="_blank" rel="noopener">Open in ${esc(platformLabel(p.platform))} ${icon("external", true)}</a>`;
      }
      const pending = pendingRequest(p);
      if (pending) {
        return `<a class="button-link buy-box buy-box-pending" data-buy-box="pending" href="https://access.example/requests/${encodeURIComponent(pending.reference)}" target="_blank" rel="noopener">${icon("clock", true)}Request pending · sent ${savedTime(pending.sentAt)}</a>`;
      }
      return `<button class="primary buy-box" data-buy-box="request" data-action="request" data-product="${p.id}">Request access${icon("arrow", true)}</button>`;
    }
    if (isReader(p)) {
      return `<a class="button-link primary buy-box" data-buy-box="reader" href="${workspace(p.tenant)}/explore/data/${p.outputPorts[0].securable.replace(/\./g, "/")}" target="_blank" rel="noopener">Open in Catalog Explorer ${icon("external", true)}</a>`;
    }
    const pending = pendingRequest(p);
    if (pending) {
      return `<a class="button-link buy-box buy-box-pending" data-buy-box="pending" href="https://access.example/requests/${encodeURIComponent(pending.reference)}" target="_blank" rel="noopener">${icon("clock", true)}Request pending · sent ${savedTime(pending.sentAt)}</a>`;
    }
    if (p.outputPorts.some(port => (port.request_mode || "request") === "request")) {
      return `<button class="primary buy-box" data-buy-box="request" data-action="request" data-product="${p.id}">Request access${icon("arrow", true)}</button>`;
    }
    const firstExternal = p.outputPorts.find(port => port.request_mode === "external" && port.request_url);
    if (firstExternal) {
      const url = resolveRequestUrl(p, firstExternal);
      return `<a class="button-link primary buy-box" data-buy-box="external" href="${esc(url)}" target="_blank" rel="noopener">Request in ${esc(requestHost(url))} ${icon("external", true)}</a>`;
    }
    const firstDisabled = p.outputPorts.find(port => port.request_mode === "disabled");
    if (firstDisabled) {
      return `<button class="buy-box" data-buy-box="disabled" disabled title="${esc(firstDisabled.request_note || "Request unavailable")}">Request access unavailable</button>`;
    }
    return "";
  }

  function renderProduct(id) {
    const p = byId[id];
    if (!canBrowse(p)) { renderUnavailable(p ? "This product is not visible to you." : "This product does not exist in the sample registry."); return; }
    if (lastProduct !== id) {
      state.tab = state.pendingTab || "Overview"; state.pendingTab = "";
      state.highlightedColumn = state.pendingColumn && state.pendingColumn.productId === id ? state.pendingColumn : null;
      state.pendingColumn = null;
      state.graphPorts = false; state.graphBlast = ""; state.graphHideUnrelated = false; state.graphSelectedNode = ""; state.graphView = "visual"; state.graphWindow = 90;
      state.graphClassification.clear(); state.graphCertification.clear();
      lastProduct = id;
    } else if (state.pendingTab || (state.pendingColumn && state.pendingColumn.productId === id)) {
      if (state.pendingTab) { state.tab = state.pendingTab; state.pendingTab = ""; }
      if (state.pendingColumn && state.pendingColumn.productId === id) {
        state.highlightedColumn = state.pendingColumn; state.pendingColumn = null;
      }
    }
    state.selected = id; state.markedAisle = aisleKey(p);
    if (state.aisle && state.aisle !== state.markedAisle) state.aisle = null;
    const domain = domains[p.domain];
    const capability = capabilities(domain).find(c => c.aisle === p.aisle);
    const sectionTabs = productTabs(p);
    if (!sectionTabs.includes(state.tab)) state.tab = "Overview";
    const externalAction = isExternal(p)
      ? (!isReader(p) ? `<a class="catalog-link" href="${esc(platformOpenUrl(p, p.outputPorts[0]))}" target="_blank" rel="noopener">Open in ${esc(platformLabel(p.platform))} ${icon("external", true)}</a>` : "")
      : (!isReader(p) ? `<a class="catalog-link" href="${workspace(p.tenant)}/explore/data/${p.outputPorts[0].securable.replace(/\./g, "/")}" target="_blank" rel="noopener">Open in Catalog Explorer ${icon("external", true)}</a>` : "");
    main.innerHTML = `<a class="back-link" href="#/find">${icon("back", true)}Back to the hall plan</a>${renderAnnouncementBanners(p.spec?.announcements || p.announcements, `product:${p.id}`)}<div class="product-heading acrylic-header family-${domain.family}">${chip(p, "large")}<div><h1>${esc(p.name)}</h1><div class="product-subtitle"><strong>${p.owner_kind === "domain" ? "Group · global domain product" : bus[p.tenant].name}</strong><span>${esc(domain.name)} › ${esc(capability.name)}</span></div><div class="product-subtitle"><span>${typeNames[p.type]}</span><span>·</span><span>${esc(p.status)}</span><span>·</span><span>${p.publication}</span><span>·</span>${cert(p.certification)}<span>·</span><span>v${p.version}</span></div>${p.status === "deprecated" ? `<p class="deprecation-notice">${icon("alert", true)}Deprecated · Sunset date: ${esc(p.sunset_date)} · Replacement: ${canBrowse(byId[p.replacement_product]) ? productLink(byId[p.replacement_product]) : "Contact the owner"}</p>` : ""}${p.registry_entry ? `<p class="registry-notice">Listed for the registry. Access through ${bus[p.tenant].name}.</p>` : ""}</div><div class="product-watch">${starControl(p)}${watchControl(p)}</div></div>
    <div class="product-meta"><span>Owner <strong>${esc(p.team.name)}</strong>${p.owner_kind === "domain" ? ` · ${esc(domainOwnerLabel(p))}` : ""}</span><span>Steward <strong>${esc(memberName(p, "steward") || "Not set")}</strong></span><span>Platform <strong>${esc(memberName(p, "platformOwner"))}</strong></span><span>Support <strong>${esc(p.support[0]?.channel || "Not set")}</strong></span></div>${isExternal(p) ? `<p class="external-platform-notice">Runs on <strong>${esc(platformLabel(p.platform))}</strong>. Listed from its contract in Git; Unity Catalog does not hold this data.</p>` : ""}${visibilityLine(p)}
    <div class="product-actions">${buyBox(p)}<button data-action="product-yaml" aria-expanded="false" aria-controls="product-yaml">${icon("code", true)}Show ODPS YAML</button><button data-copy="${code(p)}" data-copy-label="Stand code">${icon("copy", true)}Copy stand code</button><button data-action="change" data-product="${p.id}">${icon("branch", true)}${isOwner(p) ? "Propose a change" : "Propose a change as a consumer"}</button>${externalAction}</div>
    <div id="product-yaml" hidden><pre>${esc(yaml(p.spec))}</pre></div>
    <div class="tabs" role="tablist" aria-label="Product sections">${sectionTabs.map((tab, i) => `<button role="tab" id="tab-${i}" aria-controls="product-content" aria-selected="${tab === state.tab}" tabindex="${tab === state.tab ? 0 : -1}" data-tab="${tab}">${tab}</button>`).join("")}</div>
    <section id="product-content" role="tabpanel" aria-labelledby="tab-${sectionTabs.indexOf(state.tab)}" tabindex="0">${productTab(p)}</section>`;
    if (state.tab === "Graph") setupGraph(p);
  }

  const partStatus = status => `<span class="part-status ${status}">${icon(status === "delivered" ? "check" : "alert", true)}${status}</span>`;

  function partConformance(part) {
    const contract = data.contracts[part.contract_id];
    const result = contract.registry.conformance;
    const current = data.contracts[part.group_contract_id].doc.version;
    const labels = {conforms: "Conforms", due: "Due", fails: "Fails"};
    const states = {conforms: "delivered", due: "late", fails: "missing"};
    return `<div class="part-conformance" data-conformance="${result.status}"><span class="part-status ${states[result.status]}">${icon(result.status === "conforms" ? "check" : "alert", true)}${labels[result.status]}</span>${result.status === "due" ? `<span>Current group version ${esc(current)}</span>` : result.status === "fails" ? `<span>${esc(result.reason)}</span>` : ""}</div>`;
  }

  function renderParts(p) {
    if (p.build === "domain_team") return `<h2 class="section-heading neutral-header">Built by the global domain team</h2><p class="quiet">Contracted inputs to ${esc(p.name)}.</p><div class="table-scroll"><table class="domain-inputs"><thead><tr><th>Owner</th><th>Source product</th><th>Contract</th><th>Version</th></tr></thead><tbody>${p.inputPorts.map(port => { const source = byId[port.source_product || port.name]; return `<tr><td>${esc(bus[source.tenant]?.name || "Group")}</td><td>${canBrowse(source) ? `${chip(source)} ${productLink(source)}` : "Not visible to you"}</td><td><code>${identifier(port.contractId)}</code></td><td>${esc(port.version)}</td></tr>`; }).join("")}</tbody></table></div>`;
    const counts = status => p.parts.filter(part => part.status === status).length;
    return `<h2 class="section-heading parts-summary neutral-header">Built from ${p.parts.length} BU parts · ${counts("delivered")} delivered · ${counts("late")} late · ${counts("missing")} missing</h2><div class="table-scroll"><table class="parts-table"><thead><tr><th>BU</th><th>Part schema</th><th>Part contract and version</th><th>Status</th><th>Last delivery</th><th>SLA</th><th>Source product</th></tr></thead><tbody>${p.parts.map(part => {
      const source = byId[part.source_product];
      const contract = data.contracts[part.contract_id];
      const reference = contract.doc.customProperties.find(cp => cp.property === "implementsContract").value;
      const group = data.contracts[part.group_contract_id];
      const version = reference.split("@").pop();
      const implemented = version === group.doc.version ? group.doc : group.registry.previous_versions.find(previous => previous.doc.version === version).doc;
      return `<tr data-part="${part.bu}"><th scope="row">${bus[part.bu].name}</th><td><code>${identifier(part.part_schema)}</code></td><td><details class="part-contract"><summary>${icon("chevron", true)}<span><code>${identifier(part.contract_id)}</code> · v${part.version}</span></summary><pre>${esc(yaml(contract.doc))}</pre></details><details class="part-contract group-part-contract"><summary>${icon("chevron", true)}<span>Implements <code>${identifier(reference)}</code></span></summary><pre>${esc(yaml(implemented))}</pre></details>${version !== group.doc.version ? `<details class="part-contract current-group-contract"><summary>${icon("chevron", true)}<span>Current group contract · v${esc(group.doc.version)}</span></summary><pre>${esc(yaml(group.doc))}</pre></details>` : ""}${partConformance(part)}</td><td>${partStatus(part.status)}</td><td>${esc(part.last_delivery || "No delivery")}</td><td>${esc(part.sla)}</td><td>${canBrowse(source) ? `${chip(source)} ${productLink(source)}` : "Not visible to you"}</td></tr>`;
    }).join("")}</tbody></table></div><p class="panel-note">Contact ${esc(p.team.name)} for the domain product. Each BU owns its part's delivery. Conformance is checked in CI against the group part contract.</p>`;
  }

  function productTab(p) {
    switch (state.tab) {
      case "Ports and contracts": return renderContracts(p);
      case "Parts":
      case "Inputs": return renderParts(p);
      case "KPIs": return renderKpis(p);
      case "Graph": return renderGraphBody(p);
      case "Quality": return renderQuality(p);
      case "Use": return renderUse(p);
      case "Versions": return renderVersions(p);
      default: return renderOverview(p);
    }
  }

  function healthLine(p) {
    return `<div class="health-line"><span>Freshness<strong>${p.health.freshness_hours} hours ago</strong></span><span>Completeness<strong>${p.health.completeness_pct}%</strong></span><span>SLA<strong>${p.health.sla.replace("_", " ")}</strong></span>${p.status !== "draft" || hasQualityRules(p) ? `<span>Quality index<strong>${p.health.dq_score} / 100</strong></span>` : ""}<span>Maturity score<strong>${p.health.maturity_score} / 100</strong></span></div>`;
  }

  function renderOverview(p) {
    const grouped = p.outputPorts.reduce((acc, port) => { const k = kinds[port.kind].group; if (!acc[k]) acc[k] = []; acc[k].push(port); return acc; }, {});
    return `<div class="product-columns"><div class="prose"><h2>Purpose</h2><p>${esc(p.description.purpose)}</p><h2>Usage</h2><p>${esc(p.description.usage)}</p><h2>Limitations</h2><p>${esc(p.description.limitations)}</p><h2>Health</h2>${healthLine(p)}<p class="panel-note">Registry snapshot · ${esc(data.meta.refreshed_at || "10:42")} · latest published version</p><h2>Use cases</h2>${p.use.use_cases.map(name => `<span class="use-case">${esc(name)}</span>`).join("")}</div><div><h2 class="section-heading" style="font-size:var(--lead)">Output ports</h2><div class="port-summary">${Object.entries(grouped).map(([group, ports]) => ports.map(port => {
      const reqCtrl = portRequestControl(p, port, true);
      return `<div class="port-summary-item" data-overview-port="${port.id}">${icon(kinds[port.kind].icon)}<div class="port-summary-main"><strong>${esc(port.name)}</strong><small>${group} · ${portCode(p, port)}</small></div>${watchControl(p, port)}<button class="port-jump" data-tab="Ports and contracts" title="View ${esc(port.name)} contract">${icon("arrow", true)}</button>${reqCtrl ? `<div class="port-request-row">${reqCtrl}</div>` : ""}</div>`;
    }).join("")).join("")}</div><section class="section"><h2>Input ports</h2><ul class="input-list">${p.inputPorts.length ? p.inputPorts.map(port => { const upstream = byId[port.name]; return `<li>${canBrowse(upstream) ? `${chip(upstream)} ${productLink(upstream)}` : "Not visible to you"}<small class="quiet"> · v${esc(port.version)}</small><br><code>${identifier(port.contractId)}</code></li>`; }).join("") : `<li class="quiet">${p.type === "sourceAligned" ? "No input product declared. Source-aligned ports begin at the source system." : "No input product declared."}</li>`}</ul></section></div></div>${renderAgentFeedback(p)}`;
  }

  function yaml(value, indent = 0) {
    const pad = " ".repeat(indent);
    if (Array.isArray(value)) return value.map(item => typeof item === "object" && item !== null ? `${pad}-\n${yaml(item, indent + 2)}` : `${pad}- ${JSON.stringify(item)}`).join("\n");
    if (value && typeof value === "object") return Object.entries(value).map(([key, item]) => typeof item === "object" && item !== null ? `${pad}${key}:\n${yaml(item, indent + 2)}` : `${pad}${key}: ${typeof item === "string" ? JSON.stringify(item) : item}`).join("\n");
    return pad + JSON.stringify(value);
  }

  function propertyQualityCell(result) {
    if (result === "pass") return `<span class="prop-quality pass">${icon("check", true)}Pass</span>`;
    if (result === "fail") return `<span class="prop-quality fail">${icon("close", true)}Fail</span>`;
    return `<span class="prop-quality none">no rule</span>`;
  }

  function renderServerBlock(contract) {
    const server = (contract.servers || [])[0];
    if (!server) return "";
    const fields = ["catalog", "schema", "account", "database", "warehouse", "project", "dataset", "host", "port", "format"]
      .filter(key => server[key] !== undefined && server[key] !== null && server[key] !== "");
    return `<div class="contract-server" data-contract-server="${esc(server.type)}"><strong>Server</strong><span>name <code>${esc(server.server)}</code></span><span>type <strong>${esc(server.type)}</strong></span>${server.environment ? `<span>environment <strong>${esc(server.environment)}</strong></span>` : ""}${fields.map(key => `<span>${esc(key)} <code>${identifier(String(server[key]))}</code></span>`).join("")}</div>`;
  }

  function renderUsePort(p, port, contract, reqCtrl) {
    const info = buildUsePort(port, contract, workspace(state.scope === "Group" ? "BU-A" : state.scope));
    if (info.platform === "databricks") {
      return `<div class="use-port" data-use-platform="databricks"><strong>Use this port</strong><div class="use-links">${info.links.map(link => `<a href="${esc(link.href)}" target="_blank" rel="noopener">${esc(link.label)} ${icon("external", true)}</a>`).join("")}<button class="text-button" data-copy="${esc(info.snippet)}" data-copy-label="${esc(info.snippetLabel)}">${icon("copy", true)}${esc(info.copyLabel)}</button>${reqCtrl}</div>${port.share_regions.length ? `<p class="panel-note">Available in APAC through OpenSharing (off in this reference)${port.kind === "metric_view" ? ". KPI sharing requires sources without row filters, masks or ABAC policies." : ""}</p>` : ""}</div>`;
    }
    return `<div class="use-port" data-use-platform="${esc(info.platform)}"><strong>Use this port</strong><div class="use-links">${info.links.map(link => `<a href="${esc(link.href)}" target="_blank" rel="noopener">${esc(link.label)} ${icon("external", true)}</a>`).join("")}${reqCtrl}</div><div class="use-snippets"><div class="use-snippet-card"><div class="use-snippet-head"><strong>${esc(info.snippetLabel)}</strong><button class="text-button" data-copy="${esc(info.snippet)}" data-copy-label="${esc(info.snippetLabel)}">${icon("copy", true)}${esc(info.copyLabel)}</button></div><pre>${esc(info.snippet)}</pre></div><div class="use-snippet-card"><div class="use-snippet-head"><strong>Contract test (Data Contract CLI)</strong><button class="text-button" data-copy="${esc(info.testCommand)}" data-copy-label="Contract test command">${icon("copy", true)}Copy command</button></div><pre>${esc(info.testCommand)}</pre></div></div></div>`;
  }

  function renderAgentContext(p, port) {
    const tools = ["search_products", "search_columns", "get_product", "get_port_contract", "get_context_pack", "get_graph", "get_quality", "get_access_path", "list_domains", "list_terms", "get_term_context", "root_cause_analysis"];
    const connection = `<p class="panel-note" data-agent-endpoint>Read-only MCP endpoint <code>/mcp</code> when served by the app.</p><ul class="agent-tools" aria-label="Read-only MCP tools">${tools.map(name => `<li><code>${name}</code></li>`).join("")}</ul>`;
    const heading = `<h3 id="agent-title-${esc(port.id)}">For agents</h3>`;
    let pack;
    try { pack = buildContextPack(data, p.id, port.id); }
    catch (error) {
      return `<section class="agent-context" data-agent-port="${esc(port.id)}" aria-labelledby="agent-title-${esc(port.id)}">${heading}<p class="warning" role="status">${esc(error.message)}. Review the full contract above and reduce its optional metadata.</p>${connection}</section>`;
    }
    const columns = pack.schema.flatMap(s => s.properties);
    const failed = Object.entries(pack.quality.columns).filter(([, result]) => result === "fail").map(([name]) => name);
    const status = pack.quality.latest.status || "unknown";
    const statusClass = status === "passed" ? "success" : status === "failed" ? "critical" : "warning";
    const bytes = new TextEncoder().encode(JSON.stringify(pack)).length;
    return `<section class="agent-context" data-agent-port="${esc(port.id)}" aria-labelledby="agent-title-${esc(port.id)}">${heading}
      <p class="prose">${esc(pack.purpose)}</p>
      <dl class="agent-facts"><dt>Product</dt><dd>${esc(pack.product.stand_code)} · ${esc(pack.product.name)}</dd><dt>Schema</dt><dd>${columns.length} documented fields · ${esc(pack.port.kind)} on ${esc(pack.port.platform)}</dd><dt>Latest check</dt><dd><span class="${statusClass}">${icon(status === "passed" ? "check" : "alert", true)}${esc(status)}</span> · ${esc(formatCheckTime(pack.quality.latest.checked_at) || "No run recorded")}${failed.length ? `<br>Failing columns: ${failed.map(name => `<code>${esc(name)}</code>`).join(", ")}` : ""}</dd><dt>SLA</dt><dd>${esc(pack.sla.state)}</dd><dt>Access</dt><dd>${esc(pack.access.request_mode)}${pack.access.destination ? ` · ${esc(pack.access.destination)}` : ""}<br>Ask for <code>${esc(pack.access.ask_for.location)}</code> at contract v${esc(pack.access.ask_for.contract_version)}, with the requesting principal and intended purpose.${pack.access.note ? `<br>${esc(pack.access.note)}` : ""}</dd></dl>
      <p class="prose"><strong>Usage:</strong> ${esc(pack.usage)}</p><p class="prose"><strong>Limitations:</strong> ${esc(pack.limitations)}</p>
      <p class="prose"><strong>Terms of use:</strong> ${esc([pack.terms_of_use.usage, pack.terms_of_use.limitations].filter(Boolean).join(" ") || "No terms documented. Check with the owner before use.")}</p>
      ${pack.context ? `<p><strong>Owner guidance</strong></p><pre>${esc(JSON.stringify(pack.context, null, 2))}</pre>` : ""}
      ${pack.sample_query ? `<p><strong>Sample query</strong></p><pre class="agent-query">${esc(pack.sample_query)}</pre>` : `<p class="panel-note">No SQL sample is documented for this port. Its contract identifies the platform and location.</p>`}
      <p class="panel-note agent-sources">${Object.entries(pack.sources).map(([name, source]) => `${esc(name)}: <code>${esc(source.repository || "Unknown repository")}/${esc(source.path || "Unknown path")}</code> @ <code>${esc(source.commit || "Unknown commit")}</code>`).join("<br>")}</p>
      ${pack.truncated ? `<p class="warning">${pack.truncated.column_descriptions} column descriptions shortened; ${pack.truncated.optional_columns} optional columns omitted to fit 16 KiB. Read the full contract above for the complete schema.</p>` : ""}
      <details class="agent-json"><summary aria-label="Context pack JSON for ${esc(port.name)}">${icon("chevron", true)}Context pack JSON<span class="quiet">${(bytes / 1024).toFixed(1)} KiB</span></summary><pre tabindex="0" data-agent-json>${esc(JSON.stringify(pack, null, 2))}</pre></details>
      ${connection}</section>`;
  }

  function renderContracts(p) {
    const ownerAction = isOwner(p) ? `<div class="port-owner-actions"><button data-action="change" data-product="${p.id}" data-change="add-port">${icon("plus", true)}Add an output port</button></div>` : "";
    return ownerAction + renderProductIncidents(p) + p.outputPorts.map(port => {
      const {doc: contract, registry} = data.contracts[port.contractId];
      const properties = contract.schema.flatMap(schema => schema.properties);
      const results = registry.property_results;
      const failingCols = properties.filter(prop => results[prop.name] === "fail").length;
      const rules = qualityRules(contract);
      const reqCtrl = portRequestControl(p, port, false);
      const ciStatus = registry.ci.status || "unknown";
      const ciClass = ciStatus === "passed" ? "success" : ciStatus === "warning" ? "warning" : "critical";
      const ciIcon = ciStatus === "passed" ? "check" : ciStatus === "warning" ? "alert" : "close";
      return `<section class="contract-section" id="port-${port.id}" data-contract-port="${port.id}">
      <div class="contract-header">${portCode(p, port)}<div><h2>${icon(kinds[port.kind].icon)} ${esc(port.name)}</h2><p class="quiet">${kinds[port.kind].label} · port v${port.version} · ODCS ${contract.apiVersion.replace(/^v/, "")}</p><p class="port-quality-summary ${failingCols ? "critical" : "success"}">${icon(failingCols ? "close" : "check", true)}${failingCols} of ${properties.length} columns failing</p></div>${watchControl(p, port)}<button class="contract-code yaml-toggle" data-yaml="${port.id}" aria-expanded="false">${icon("code", true)}YAML</button></div>
      <p class="contract-id"><code>${identifier(port.location || port.securable || "")}</code></p><div class="contract-facts"><span>Contract <code>${identifier(contract.id)}</code> · v${contract.version}</span><span class="${ciClass}">${icon(ciIcon, true)}CI ${esc(ciStatus)} · ${esc(formatCheckTime(registry.ci.checked_at))}</span><span>Classification: ${classification(contract)}</span></div>
      ${renderServerBlock(contract)}
      <div id="yaml-${port.id}" hidden><pre>${esc(yaml(contract))}</pre></div>
      <div class="table-scroll"><table class="contract-table"><thead><tr><th>Property</th><th>Logical type</th><th>Description</th><th>Classification</th><th>Business terms · business glossary</th><th>Quality</th></tr></thead><tbody>${properties.map(prop => { const isHi = state.highlightedColumn && state.highlightedColumn.productId === p.id && state.highlightedColumn.portId === port.id && state.highlightedColumn.column === prop.name; return `<tr data-contract-column="${esc(prop.name)}"${isHi ? ' class="is-highlighted-column"' : ""}><td><code>${esc(prop.name)}</code>${prop.semanticType ? `<br><small>${prop.semanticType}</small>` : ""}</td><td>${esc(prop.logicalType)}</td><td>${esc(prop.description)}</td><td>${esc(prop.classification)}</td><td>${(prop.authoritativeDefinitions || []).map(def => `<a class="term-link" href="${esc(def.url)}" title="${esc(termId(def))} · Open in business glossary">${esc(termName(def))}</a>`).join("") || `<span class="warning">Group term missing</span>`}</td><td>${propertyQualityCell(results[prop.name])}</td></tr>`; }).join("")}</tbody></table></div>
      <h3>Quality rules by ODCS dimension</h3><div class="quality-rules">${rules.length ? rules.map(rule => { const result = registry.quality_results[rule.dimension]; return `<div class="rule-row" data-quality-dimension="${rule.dimension}" data-result="${result}"><strong>${esc(rule.dimension)}</strong><span>${esc(rule.description)} <span class="${result === "passed" ? "success" : "critical"}">${icon(result === "passed" ? "check" : "close", true)}${result}</span></span></div>`; }).join("") : `<p class="warning">No quality rules defined.</p>`}</div>
      ${renderAgentIssues(p, port)}
      <h3>Service level agreement</h3>${contract.slaProperties?.length ? `<div class="contract-facts">${contract.slaProperties.map(property => `<span>${esc(property.property)}: <strong>${esc(property.value)} ${esc(property.unit || "")}</strong></span>`).join("")}</div>` : `<p class="warning">No SLA declared. The product fails Group policy GP-04.</p>`}
      <h3>Terms of use</h3><p class="prose">${esc(termsOfUse(contract))}</p>${renderUsePort(p, port, contract, reqCtrl)}${renderAgentContext(p, port)}</section>`;
    }).join("");
  }

  function renderKpis(p) {
    const ports = p.outputPorts.filter(port => port.kind === "metric_view");
    if (!ports.length) return `<div class="empty-state"><h3>No KPI port is published</h3><p>This product exposes ${p.outputPorts.map(port => kinds[port.kind].label.toLowerCase()).join(", ")}. Its contracts are in Ports and contracts.</p><button data-tab="Ports and contracts">View the contracts</button></div>`;
    return ports.map(port => {
      const {doc: contract, registry} = data.contracts[port.contractId];
      const properties = contract.schema.flatMap(s => s.properties);
      const preview = registry.preview || [];
      const firstRow = preview[0] || {};
      const keys = Object.keys(firstRow);
      const dimKey = keys.find(k => typeof firstRow[k] === "string") || properties.find(prop => prop.semanticType === "dimension")?.name || "channel";
      const valKey = keys.find(k => typeof firstRow[k] === "number") || properties.find(prop => prop.semanticType === "measure")?.name || "notification_count";
      const maxVal = Math.max(1, ...preview.map(item => Number(item[valKey] || 0)));
      const axisMax = valKey === "notification_count" ? 2000 : Math.ceil(maxVal / 100) * 100 || Math.ceil(maxVal);
      const ticks = [0, Math.round(axisMax / 2), axisMax];
      const chartTitle = valKey === "notification_count" ? "Notifications by channel" : `${valKey.replace(/_/g, " ").replace(/^./, c => c.toUpperCase())} by ${dimKey.replace(/_/g, " ")}`;
      const svgHeight = Math.max(180, 60 + preview.length * 44);
      const axisBottom = svgHeight - 45;
      const sql = `SELECT ${dimKey}, MEASURE(${valKey})\nFROM ${port.securable}\nGROUP BY ALL`;
      const ariaSummary = preview.map(item => `${item[dimKey]} ${item[valKey]}`).join(", ");
      return `<section class="contract-section"><div class="contract-header">${portCode(p, port)}<div><h2>${esc(port.name)}</h2><p class="quiet">Metric view · ODCS ${contract.apiVersion.replace(/^v/, "")} · v${contract.version}</p></div>${watchControl(p, port)}</div>${["measure", "dimension"].map(semantic => `<h3>${semantic === "measure" ? "Measures" : "Dimensions"}</h3><div class="table-scroll"><table><thead><tr><th>Name</th><th>Expression</th><th>Description</th></tr></thead><tbody>${properties.filter(prop => prop.semanticType === semantic).map(prop => `<tr><td><code>${esc(prop.name)}</code></td><td><code>${esc(prop.transformLogic || extensions(prop).expression || "")}</code></td><td>${esc(prop.description)}</td></tr>`).join("")}</tbody></table></div>`).join("")}
      <div class="chart-layout"><section><div class="chart-heading"><h3>${esc(chartTitle)}</h3><small>Sample data</small></div><svg class="sample-chart" viewBox="0 0 500 ${svgHeight}" role="img" aria-label="Invented ${esc(chartTitle.toLowerCase())}: ${esc(ariaSummary)}. Zero-based scale, 0 to ${axisMax}.">${ticks.map((tick, i) => `<path d="M${135 + i * 165} 20v${axisBottom - 20}" stroke="var(--rule)"/><text x="${135 + i * 165}" y="${axisBottom + 25}" text-anchor="middle">${fmt(tick)}</text>`).join("")}${preview.map((item, i) => `<text x="122" y="${47 + i * 44}" text-anchor="end">${esc(item[dimKey])}</text><rect x="135" y="${30 + i * 44}" width="${Number(item[valKey] || 0) / axisMax * 330}" height="25" fill="var(--petrol)"/><text x="${145 + Number(item[valKey] || 0) / axisMax * 330}" y="${47 + i * 44}">${fmt(item[valKey])}</text>`).join("")}</svg><p class="panel-note">Invented values · latest snapshot · ${esc(port.id)}</p></section><section><h3>SQL behind this preview</h3><pre>${esc(sql)}</pre><button data-copy="${esc(sql)}">${icon("copy", true)}Copy SQL</button></section></div></section>`;
    }).join("");
  }

  function renderQuality(p) {
    const failedRules = p.outputPorts.flatMap(port => {
      const {doc, registry} = data.contracts[port.contractId];
      return qualityRules(doc).filter(rule => registry.quality_results[rule.dimension] === "failed").map(rule => ({...rule, port}));
    });
    const failedColumns = p.outputPorts.flatMap(port => {
      const {registry} = data.contracts[port.contractId];
      const cols = Object.entries(registry.property_results || {}).filter(([, res]) => res === "fail").map(([name]) => name);
      return cols.length ? [{port, cols}] : [];
    });
    const ucMonitorRows = p.outputPorts.map(port => {
      const {registry} = data.contracts[port.contractId];
      const uc = registry.uc_monitor;
      const ciPassed = registry.ci?.status === "passed";
      return {port, ciPassed, ciAt: formatCheckTime(registry.ci?.checked_at || data.meta.refreshed_at), uc};
    });
    const qualitySource = isExternal(p)
      ? `<section class="section" id="expectation-results"><h2>Contract tests in CI <span class="dq-source-badge dq-source-odcs">ODCS CI</span></h2><p class="quiet" style="margin:-10px 0 12px">Checks run in CI through the Data Contract CLI against the <code>prod</code> server (${esc(platformLabel(p.platform))}).</p><div class="table-scroll"><table><thead><tr><th>Port</th><th>Server</th><th>Source</th><th>Latest result</th><th>Checked</th><th>Command</th></tr></thead><tbody>${p.outputPorts.map(port => { const {doc, registry} = data.contracts[port.contractId]; const srv = (doc.servers || [])[0] || {}; const passed = registry.ci.status === "passed"; return `<tr><td>${portCode(p, port)} ${esc(port.name)}</td><td><code>${esc(srv.server || "prod")}</code> · ${esc(srv.type || p.platform)}</td><td><span class="dq-source-badge dq-source-odcs">ODCS CI</span></td><td><span class="prop-quality ${passed ? "pass" : "fail"}">${icon(passed ? "check" : "close", true)}${passed ? "Pass" : "Fail"}</span></td><td>${esc(formatCheckTime(registry.ci.checked_at))}</td><td><code>datacontract test --server prod ${esc(doc.id)}.yaml</code></td></tr>`; }).join("")}</tbody></table></div><p class="panel-note">Latest CI run results reported to the registry. Snapshot · ${data.meta.refreshed_at}.</p></section>`
      : `<section class="section" id="anomaly-detection"><h2>Anomaly detection</h2><p class="quiet" style="margin:-10px 0 12px">${ucMonitorRows.some(r => r.uc) ? "Live checks from Unity Catalog Data Quality Monitoring alongside ODCS contract tests." : "Sample health comes from expectations and contract tests."}</p></section>
    <section class="section" id="expectation-results"><h2>Expectations and contract tests</h2><div class="health-line"><span>Freshness expectation<strong>${p.health.freshness_hours} hours since refresh</strong></span><span>Completeness expectation<strong>${p.health.completeness_pct}%</strong></span></div><ul class="dq-source-list" data-dq-sources>${ucMonitorRows.flatMap(({port, ciPassed, ciAt, uc}) => {
        const items = [`<li class="dq-source-row">${portCode(p, port)}<strong>${esc(port.name)}</strong><span class="dq-source-badge dq-source-odcs">ODCS CI</span><span class="prop-quality ${ciPassed ? "pass" : "fail"}">${icon(ciPassed ? "check" : "close", true)}${ciPassed ? "Pass" : "Fail"}</span><span class="quiet">${esc(ciAt)}</span></li>`];
        if (uc) {
          const ok = uc.status === "passed";
          items.push(`<li class="dq-source-row" data-uc-monitor-port="${esc(port.id)}">${portCode(p, port)}<strong>${esc(port.name)}</strong><span class="dq-source-badge dq-source-uc">UC Monitor</span><span class="prop-quality ${ok ? "pass" : "fail"}">${icon(ok ? "check" : "close", true)}${ok ? "Pass" : "Fail"}</span><span class="quiet">Freshness: ${esc(uc.freshness_status)} · Completeness: ${esc(uc.completeness_status)} · ${esc(formatCheckTime(uc.checked_at))}</span></li>`);
        }
        return items;
      }).join("")}</ul><p class="panel-note">Latest expectation measurements, UC Data Quality Monitoring checks and contract-test results. Registry snapshot · ${data.meta.refreshed_at}.</p></section>`;
    return `<h2 style="font-size:var(--lead)">The last ${p.quality_history.length} quality runs</h2><p class="quiet">One daily run per published port. Hover a run for its date and result.</p><p class="run-result-key"><span class="run-key-item pass">${icon("check", true)}Pass</span> · <span class="run-key-item fail">${icon("close", true)}Fail</span></p>
    ${p.outputPorts.map(port => {
      const {registry} = data.contracts[port.contractId];
      return `<div class="quality-port" data-quality-port="${port.id}"><div>${portCode(p, port)}<h3 style="font-size:var(--body);margin-top:5px">${esc(port.name)}</h3></div><div><div class="run-strip">${p.quality_history.map((run, i) => {
        const passed = i === p.quality_history.length - 1 ? registry.ci.status === "passed" : run.passed;
        return `<span class="run ${passed ? "pass" : "fail"}" tabindex="0" title="${run.date}: ${passed ? "passed" : "failed"}" aria-label="${run.date}: ${passed ? "passed" : "failed"}">${icon(passed ? "check" : "close", true)}${passed ? "Pass" : "Fail"}</span>`;
      }).join("")}</div><div class="run-strip-key"><span>${p.quality_history[0].date.slice(-2)} Nov</span><span>${p.quality_history[p.quality_history.length - 1].date.slice(-2)} Nov</span></div></div></div>`;
    }).join("")}<section class="section" id="quality-failing-rules"><h2>Rules failing on the latest run</h2>${failedRules.length ? failedRules.map(rule => `<p class="critical">${icon("close", true)}Fail · ${portCode(p, rule.port)} ${esc(rule.dimension)}: ${esc(rule.description)}</p>`).join("") : `<p>${icon("check", true)} No rules failing on the latest published run.</p>`}${failedColumns.length ? failedColumns.map(item => `<p class="quality-failing-cols">Failing columns on <strong>${esc(item.port.name)}</strong>: ${item.cols.map(c => `<code>${esc(c)}</code>`).join(", ")}</p>`).join("") : ""}</section>
    ${qualitySource}
    <section class="section"><h2>SLA history</h2><div class="table-scroll"><table><thead><tr><th>Period</th><th class="number">Runs met</th><th>Latest state</th><th>Freshness commitment</th></tr></thead><tbody><tr><td>Last ${p.quality_history.length} days</td><td class="number">${p.quality_history.filter(run => run.passed).length} / ${p.quality_history.length}</td><td>${sla(p.health.sla)}</td><td>Within 24 hours</td></tr><tr><td>Previous 14 days</td><td class="number">14 / 14</td><td>${sla("met")}</td><td>Within 24 hours</td></tr></tbody></table></div></section>`;
  }

  function renderUse(p) {
    const readers = Object.entries(p.use.reader_groups_by_bu);
    const useNote = isExternal(p)
      ? `${esc(p.use_source || `${platformLabel(p.platform)} query history, reported by the platform owner`)} · registry snapshot · refreshed ${data.meta.refreshed_at} · invented figures`
      : `Registry snapshot · refreshed ${data.meta.refreshed_at} · invented figures`;
    const weeklyHtml = p.use.weekly_queries?.length ? `<div class="use-weekly-box" id="use-weekly-queries"><h3>Weekly queries · last 12 weeks</h3>${renderWeeklyChart(p.use.weekly_queries, {unit: "count", wide: true, label: "Queries per week", ariaLabel: `Weekly queries for ${p.name}`})}</div>` : "";
    const prodConsumers = consumersForProduct(p);
    const agentConsumers = approvedAgentWrites(p.id, "consumer_registration");
    const consumerCount = prodConsumers.length + agentConsumers.length;
    const consumerRows = prodConsumers.map(c => {
      const readsHere = c.reads.filter(r => r.product === p.id);
      const portsCell = readsHere.map(r => {
        const portObj = p.outputPorts.find(pt => pt.id === r.port);
        return `${esc(portObj ? portObj.name : r.port)} <small class="quiet">v${esc(r.contract_version)}</small>`;
      }).join("<br>");
      const disallowedOutbound = c.output_to === "outside_group" && readsHere.some(r => {
        const portObj = p.outputPorts.find(pt => pt.id === r.port);
        return portObj && !portObj.outbound_allowed;
      });
      const outputCell = disallowedOutbound
        ? `<span class="critical">${icon("alert", true)}${esc(outputToLabel(c.output_to))} · not allowed</span>`
        : c.output_to === "outside_group"
          ? `<span>${esc(outputToLabel(c.output_to))} · allowed</span>`
          : esc(outputToLabel(c.output_to));
      const dueSoon = isReviewDueSoon(c.review_date);
      return `<tr data-consumer-row="${esc(c.id)}"><th scope="row">${esc(c.name)}<br><small class="quiet"><code>${esc(c.service_principal)}</code> · ${esc(platformLabel(c.platform))}</small></th><td>${esc(c.kind)}</td><td><code>${esc(c.owner_group)}</code><br><small class="quiet">${esc(bus[c.bu]?.name || c.bu)}</small></td><td>${portsCell}</td><td>${outputCell}</td><td><time>${esc(c.review_date)}</time>${dueSoon ? `<br><small class="warning">Due within 30 days</small>` : ""}</td><td><span class="${c.status === "active" ? "success" : "warning"}">${esc(c.status)}</span></td></tr>`;
    }).join("") + agentConsumers.map(write => {
      const port = p.outputPorts.find(pt => pt.id === write.port_id), consumer = write.payload;
      return `<tr data-agent-consumer="${esc(write.id)}"><th scope="row">${esc(consumer.consumer_name)}<p class="quiet">${esc(consumer.purpose)}</p></th><td>Agent</td><td>${consumer.service_principal ? `<code>${esc(consumer.service_principal)}</code>` : "Service principal not given"}<br><small>${agentSource(write)}</small></td><td>${esc(port?.name || write.port_id)}</td><td>${esc(write.payload.output_description || "Not specified")}</td><td>Not scheduled</td><td>Approved</td></tr>`;
    }).join("");
    const consumersSection = `<section class="section" id="use-consumers" aria-labelledby="use-consumers-title"><h2 id="use-consumers-title">Consumers${consumerCount ? ` (${consumerCount})` : ""}</h2>${agentActionMessage()}${agentLoadNote() || ""}${consumerCount ? `<div class="table-scroll"><table class="consumers-table"><thead><tr><th>Name</th><th>Kind</th><th>Owner</th><th>Ports read</th><th>Output</th><th>Review date</th><th>Status</th></tr></thead><tbody>${consumerRows}</tbody></table></div>` : `<p class="quiet">No registered services read this product yet.</p>`}${isOwner(p) ? `<div class="panel-actions"><button type="button" data-action="register-service" data-product="${esc(p.id)}">Register a service</button></div>` : ""}<p class="panel-note">Consumers are recorded as YAML entries in Git next to the products. Access requests still go through the access management system.</p><p class="panel-note">Agent registrations appear after the named person approves them in My tasks. Registration grants no data access.</p></section>`;
    const costDisplay = p.use.cost_eur_month === null || p.use.cost_eur_month === undefined
      ? `<span class="quiet">Untagged</span>`
      : `EUR ${Number(p.use.cost_eur_month).toFixed(2)}`;
    const unusedBadge = p.use.unused_90d ? ` <span class="kpi-target-badge is-below" data-unused-90d>Unused 90d</span>` : "";
    return `<div class="product-columns"><section><h2 style="font-size:var(--lead);margin-bottom:14px">Reader groups by BU</h2><table><thead><tr><th>BU</th><th class="number">Reader groups</th><th>Relationship</th></tr></thead><tbody>${readers.map(([id, count]) => `<tr><th scope="row">${bus[id]?.name || esc(id)}</th><td class="number">${count}</td><td>${id === p.tenant ? "Producing BU" : "Cross-BU consumer"}</td></tr>`).join("")}</tbody></table><p class="panel-note">Counts by group and BU. No person is shown.</p></section><section><h2 style="font-size:var(--lead);margin-bottom:14px">Use and cost</h2><table><tbody><tr><th>Cross-BU reads · last 30 days</th><td class="number">${fmt(p.use.cross_bu_reads_30d)}</td></tr><tr><th>Queries · last 30 days</th><td class="number">${fmt(p.use.queries_30d)}${unusedBadge}</td></tr>${p.status !== "draft" && p.use.requests_30d !== undefined ? `<tr><th>Access requests · last 30 days</th><td class="number">${fmt(p.use.requests_30d)} <span class="quiet">(from the access management system)</span></td></tr>` : ""}<tr><th>Cost · November 2026</th><td class="number">${costDisplay}</td></tr><tr><th>Reader BUs</th><td class="number">${readers.length}</td></tr></tbody></table>${weeklyHtml}<p class="panel-note">${useNote}</p><section class="section"><h2>Use cases</h2>${p.use.use_cases.map(name => `<span class="use-case">${esc(name)}</span>`).join("")}</section></section></div>${consumersSection}`;
  }

  function renderVersions(p) {
    const contractIds = new Set([...p.outputPorts, ...p.inputPorts].map(port => port.contractId));
    (p.parts || []).forEach(part => { contractIds.add(part.contract_id); contractIds.add(part.group_contract_id); });
    const sources = [{label: "ODPS spec", ...p.source}, ...[...contractIds].map(id => ({label: `ODCS · ${data.contracts[id].doc.name}`, ...data.contracts[id].registry.source}))];
    const sourceBlock = `<section class="section" id="product-source"><h2>Source</h2><div class="table-scroll"><table class="source-table"><thead><tr><th>Document</th><th>Repository</th><th>Path</th><th>Commit</th></tr></thead><tbody>${sources.map(source => `<tr><th scope="row">${esc(source.label)}</th><td><code>${esc(source.repository)}</code></td><td><code>${esc(source.path)}</code></td><td><code>${esc(source.commit)}</code></td></tr>`).join("")}</tbody></table></div></section>`;
    return `${sourceBlock}<div class="product-columns section"><section><h2 style="font-size:var(--lead);margin-bottom:14px">Release timeline</h2>${p.releases.map(release => `<article class="release"><time>${esc(release.date)}</time><div><h3>v${esc(release.version)} · ${esc(release.class)} change</h3><p>${esc(release.notice)}</p></div></article>`).join("")}${p.sunset_date ? `<div class="state-message"><h3 class="warning">Deprecated</h3><p>Sunset date: ${p.sunset_date}. Contact ${esc(p.team.name)} for the replacement path.</p></div>` : `<p class="panel-note">No deprecation notice. Major versions must run alongside the old port until its sunset date.</p>`}</section><section id="open-prs"><h2 style="font-size:var(--lead);margin-bottom:14px">Open pull requests</h2>${p.open_prs.length ? p.open_prs.map(pr => `<article class="release"><a href="https://git.example/products/pull/${pr.number}" target="_blank" rel="noopener">#${pr.number} ${icon("external", true)}</a><div><h3>${esc(pr.title)}</h3><p>CI: ${esc(pr.ci)}</p><code>${esc(pr.branch)}</code></div></article>`).join("") : `<p class="quiet">No pull requests are open for this product.</p>`}</section></div>`;
  }

  const baseId = id => id.split("/")[0];

  function graphData(p) {
    const root = p.id;
    const partEdges = p.build === "parts" ? data.lineage_edges.flatMap(edge => {
      if (baseId(edge.to) !== p.id) return [edge];
      const part = p.parts.find(part => part.source_product === baseId(edge.from));
      return part ? [{...edge, to: partNodeId(p, part)}, {...edge, from: partNodeId(p, part), to: p.id}] : [edge];
    }) : data.lineage_edges;
    const availableEdges = [...new Map(partEdges.map(edge => [edge.from + "→" + edge.to, edge])).values()].filter(edge => {
      const source = nodes[baseId(edge.from)];
      return source?.kind !== "working" || (data.meta.user.role === "Producer" && data.meta.user.groups.includes(p.team.name));
    });
    const collect = direction => {
      const result = new Map();
      let frontier = new Set([root]);
      for (let depth = 1; depth <= state.graphDepth; depth++) {
        const next = new Set();
        availableEdges.forEach(edge => {
          const anchor = baseId(direction === "up" ? edge.to : edge.from);
          const target = baseId(direction === "up" ? edge.from : edge.to);
          if (frontier.has(anchor) && target !== root && !result.has(target)) {
            result.set(target, {id: target, depth, edge}); next.add(target);
          }
        });
        frontier = next;
      }
      return [...result.values()];
    };
    let upstream = collect("up");
    let downstream = collect("down");
    const upIds = new Set(upstream.map(n => n.id));
    const downIds = new Set(downstream.map(n => n.id));
    const rawEdges = availableEdges.filter(edge => {
      const from = baseId(edge.from), to = baseId(edge.to);
      return (upIds.has(from) && (to === root || upIds.has(to))) || ((from === root || downIds.has(from)) && downIds.has(to));
    });
    const blastFromPort = portId => {
      const set = new Set();
      const start = portId ? `${root}/${portId}` : "";
      if (!start) return set;
      let frontier = new Set([start]);
      for (let depth = 0; depth < 8 && frontier.size; depth++) {
        const next = new Set();
        availableEdges.forEach(edge => {
          if ((frontier.has(edge.from) || (depth > 0 && frontier.has(baseId(edge.from)))) && !set.has(baseId(edge.to))) {
            set.add(baseId(edge.to)); next.add(baseId(edge.to));
          }
        });
        frontier = next;
      }
      return set;
    };
    const blastStart = state.graphBlast ? `${root}/${state.graphBlast}` : "";
    const blast = blastFromPort(state.graphBlast);
    if (state.graphHideUnrelated) {
      const keep = new Set([root]);
      if (state.graphBlast || (!state.graphSelectedNode && p.outputPorts.length)) {
        const anchorPortId = state.graphBlast || p.outputPorts[0].id;
        const portBlast = state.graphBlast ? blast : blastFromPort(anchorPortId);
        portBlast.forEach(id => keep.add(id));
        const portObj = p.outputPorts.find(item => item.id === anchorPortId);
        const inputSet = new Set((portObj?.inputContracts || []).map(ref => ref.id));
        const directUp = upstream.filter(item => {
          const prod = byId[item.id];
          if (!inputSet.size) return item.depth === 1;
          return prod && prod.outputPorts.some(pt => inputSet.has(pt.contractId));
        });
        directUp.forEach(item => keep.add(item.id));
        // Keep upstream ancestors of kept upstream nodes too.
        let changed = true;
        while (changed) {
          changed = false;
          rawEdges.forEach(edge => {
            const f = baseId(edge.from), t = baseId(edge.to);
            if (keep.has(t) && upIds.has(f) && !keep.has(f)) { keep.add(f); changed = true; }
          });
        }
      } else if (state.graphSelectedNode) {
        const anchor = state.graphSelectedNode;
        keep.add(anchor);
        const walk = (start, dir) => {
          let frontier = new Set([start]);
          for (let i = 0; i < 6 && frontier.size; i++) {
            const next = new Set();
            rawEdges.forEach(edge => {
              const a = baseId(dir === "up" ? edge.to : edge.from);
              const b = baseId(dir === "up" ? edge.from : edge.to);
              if (frontier.has(a) && !keep.has(b)) { keep.add(b); next.add(b); }
            });
            frontier = next;
          }
        };
        walk(anchor, "up");
        walk(anchor, "down");
      }
      upstream = upstream.filter(item => keep.has(item.id));
      downstream = downstream.filter(item => keep.has(item.id));
    }
    if (state.graphClassification.size || state.graphCertification.size) {
      const keepByAttrs = item => {
        const prod = byId[item.id] || (nodes[item.id]?.kind === "part" ? byId[(p.parts || []).find(part => partNodeId(p, part) === item.id)?.source_product] : null);
        if (!prod || !canBrowse(prod)) return false;
        if (state.graphClassification.size && !prod.outputPorts.some(pt => state.graphClassification.has(classification(data.contracts[pt.contractId].doc)))) return false;
        if (state.graphCertification.size && !state.graphCertification.has(prod.certification)) return false;
        return true;
      };
      upstream = upstream.filter(keepByAttrs);
      downstream = downstream.filter(keepByAttrs);
    }
    const visibleIds = new Set([root, ...upstream.map(n => n.id), ...downstream.map(n => n.id)]);
    const grouped = new Map();
    rawEdges.forEach(edge => {
      const f = baseId(edge.from), t = baseId(edge.to);
      if (!visibleIds.has(f) || !visibleIds.has(t)) return;
      const key = `${f}→${t}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(edge);
    });
    const edges = [...grouped.values()].map(group => {
      const fromBase = baseId(group[0].from), toBase = baseId(group[0].to);
      const fromPorts = [...new Set(group.map(e => e.from).filter(id => id.includes("/")))];
      const toPorts = [...new Set(group.map(e => e.to).filter(id => id.includes("/")))];
      const outsideGroup = group.some(e => e.output_to === "outside_group") || nodes[toBase]?.output_to === "outside_group";
      const outboundDisallowed = group.some(e => e.output_to === "outside_group" && e.outbound_allowed === false);
      return {
        from: fromPorts.length === 1 ? fromPorts[0] : fromBase,
        to: toPorts.length === 1 ? toPorts[0] : toBase,
        declared: group.some(e => e.declared),
        observed: group.some(e => e.observed),
        external: group.some(e => e.external),
        outsideGroup,
        outboundDisallowed,
        inBlast: Boolean(blastStart) && group.some(e => (e.from === blastStart || blast.has(baseId(e.from))) && blast.has(baseId(e.to)))
      };
    });
    return {upstream, downstream, edges, blast};
  }

  function graphNode(item, direction, graph) {
    const p = byId[item.id];
    const node = nodes[item.id];
    const hidden = p && !canBrowse(p) || node?.kind === "masked";
    const edge = item.edge;
    const isOutside = node?.output_to === "outside_group" || edge.output_to === "outside_group";
    const flag = node?.kind === "part"
      ? ""
      : edge.observed && !edge.declared
        ? `<span class="edge-flag">${icon("alert", true)}no contract</span>`
        : edge.declared && !edge.observed
          ? `<span class="edge-stale">declared, not seen in 90 days</span>`
          : isOutside
            ? (edge.outbound_allowed === false
              ? `<span class="edge-flag" data-outbound-flag="outside_group">${icon("alert", true)}outside group · not allowed</span>`
              : `<span class="edge-stale edge-external" data-outbound-flag="outside_group">${icon("external", true)}outside group</span>`)
            : edge.external
              ? `<span class="edge-stale edge-external" data-external-lineage="true">external lineage</span>`
              : "";
    const nodeIcons = {service: "service", dashboard: "kpi", genie: "ask", power_bi: "external", share: "share", use_case: "store", notebook: "code", job: "clock", model: "model", source: "table", working: "table", masked: "lock"};
    const anchor = state.graphSelectedNode === item.id;
    const nodeKindText = node?.kind === "service"
      ? `service · ${node.consumer_kind || "service"}${node.platform && node.platform !== "databricks" ? ` · ${platformLabel(node.platform)}` : ""}`
      : `${(node?.kind || "asset").replace("_", " ")}${node?.external ? " · external lineage" : ""}`;
    return `<${p && !hidden ? "a" : "button"} ${p && !hidden ? `href="#/product/${p.id}"` : `type="button" data-graph-select="${item.id}" aria-pressed="${anchor}"`} class="graph-node${p && !hidden ? ` family-${p.domain[0]}` : ""}${hidden ? " masked" : ""}${graph.blast.has(item.id) ? " is-highlight" : ""}${anchor ? " is-anchor" : ""}" data-node="${item.id}" data-node-kind="${esc(node?.kind || (p ? "product" : "asset"))}" data-direction="${direction}" title="${hidden ? "Browse permission is required to see this node" : "Highlight the path to this product"}">${hidden ? `<span class="node-kind">${icon("lock")}Restricted node</span><strong>Not visible to you</strong>` : p ? `${chip(p)}<span class="node-name">${esc(p.name)}</span><span class="node-kind">${ownerName(p)}${isExternal(p) ? ` · ${esc(platformLabel(p.platform))}` : ""}${item.depth > 1 ? " · depth 2" : ""}</span>` : `<span class="node-kind">${icon(nodeIcons[node?.kind] || "graph")}${esc(nodeKindText)}</span><span class="node-name">${esc(node?.name || item.id)}</span>${node?.kind === "part" ? partStatus(node.status) : ""}`}${flag}</${p && !hidden ? "a" : "button"}>`;
  }

  function extractPortColumnsAndTerms(prod, portFilter = "") {
    const colNames = new Set();
    const termIds = new Set();
    (prod.outputPorts || []).forEach(port => {
      if (portFilter && port.id !== portFilter) return;
      const doc = data.contracts[port.contractId]?.doc;
      (doc?.schema || []).forEach(sch => {
        (sch.properties || []).forEach(prop => {
          if (prop.name) colNames.add(prop.name);
          (prop.authoritativeDefinitions || []).forEach(def => {
            const parts = String(def.url || "").replace(/\/+$/, "").split("/").filter(Boolean);
            const id = parts.length >= 2 && /^v\d+/i.test(parts.at(-1)) ? parts.at(-2) : parts.at(-1);
            if (id) termIds.add(id);
          });
        });
      });
    });
    return {colNames, termIds};
  }

  function buildImpactAnalysis(p, graph) {
    const sourceMeta = extractPortColumnsAndTerms(p, state.graphBlast);
    const items = state.graphBlast
      ? graph.downstream.filter(item => graph.blast.has(item.id))
      : graph.downstream;
    const rows = [];
    let maskedCount = 0;
    items.forEach(item => {
      const edge = item.edge || {};
      let lastSeenDays = typeof edge.last_seen_days === "number" ? edge.last_seen_days : null;
      if (lastSeenDays === null && edge.last_seen_at) {
        const parsed = Date.parse(edge.last_seen_at);
        if (!Number.isNaN(parsed)) lastSeenDays = Math.max(0, Math.round((Date.now() - parsed) / 86400000));
      }
      if (lastSeenDays === null) {
        lastSeenDays = edge.observed ? (edge.external ? 14 : 7) : 120;
      }
      // Never drop declared dependencies due to observation window — declared contracts are always part of blast radius.
      if (!(edge.declared && !edge.observed) && lastSeenDays > state.graphWindow) return;
      const targetProd = byId[item.id];
      const node = nodes[item.id];
      const hidden = (targetProd && !canBrowse(targetProd)) || node?.kind === "masked";
      if (hidden) { maskedCount += 1; return; }
      const isOutside = node?.output_to === "outside_group" || edge.output_to === "outside_group";
      const status = edge.observed && !edge.declared
        ? "Observed only · no contract"
        : edge.declared && !edge.observed
          ? "Declared · not seen in 90d"
          : isOutside
            ? (edge.outbound_allowed === false ? "Outside group · not allowed" : "Outside group")
            : edge.external
              ? "External lineage"
              : "Declared & observed";
      const severity = (edge.observed && !edge.declared) || (isOutside && edge.outbound_allowed === false)
        ? "critical"
        : (edge.declared && !edge.observed) ? "warning" : "ok";
      let affectedColumns = [];
      let columnSource = "port";
      if (Array.isArray(edge.columns) && edge.columns.length) {
        affectedColumns = [...new Set(edge.columns.map(String))];
        columnSource = "observed";
      } else if (targetProd) {
        const targetMeta = extractPortColumnsAndTerms(targetProd);
        const sharedCols = [...targetMeta.colNames].filter(col => sourceMeta.colNames.has(col));
        if (sharedCols.length) {
          affectedColumns = sharedCols.sort();
          columnSource = "contract";
        } else {
          const sharedTerms = [...targetMeta.termIds].filter(t => sourceMeta.termIds.has(t));
          if (sharedTerms.length) {
            affectedColumns = sharedTerms.sort();
            columnSource = "terms";
          }
        }
      }
      const kindLabel = targetProd
        ? "Data product"
        : node?.kind === "service"
          ? `Service (${node.consumer_kind || "consumer"})`
          : (node?.kind || "asset").replace("_", " ");
      const owner = targetProd
        ? `${ownerName(targetProd)} · ${targetProd.team?.name || ""}`.replace(/ · $/, "")
        : (node?.owner || (node?.bu && bus[node.bu]?.name) || "Consumer owner");
      const activity = lastSeenDays <= 30 ? `Active (${lastSeenDays}d ago)` : lastSeenDays <= 90 ? `Seen ${lastSeenDays}d ago` : "Not seen in 90d";
      rows.push({
        id: item.id,
        product: targetProd || null,
        name: targetProd ? targetProd.name : (node?.name || item.id),
        standCode: targetProd ? code(targetProd) : "",
        kind: kindLabel,
        depth: item.depth,
        affectedColumns,
        columnSource,
        owner,
        status,
        severity,
        activity,
        lastSeenDays
      });
    });
    rows.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
    return {rows, maskedCount};
  }

  function renderImpactTable(p, graph) {
    const impact = buildImpactAnalysis(p, graph);
    const blastPort = state.graphBlast ? p.outputPorts.find(pt => pt.id === state.graphBlast) : null;
    const windowBtns = [30, 90, 395].map(days => `<button type="button" data-graph-window="${days}" aria-pressed="${state.graphWindow === days}">${days}d</button>`).join("");
    const bodyRows = impact.rows.length
      ? impact.rows.map(row => {
          const nameCell = row.product
            ? `${chip(row.product, "small")} <a href="#/product/${esc(row.product.id)}">${esc(row.name)}</a>`
            : `<strong>${esc(row.name)}</strong>`;
          const colsCell = row.affectedColumns.length
            ? `${row.affectedColumns.slice(0, 6).map(c => `<code>${esc(c)}</code>`).join(", ")}${row.affectedColumns.length > 6 ? ` <span class="quiet">+${row.affectedColumns.length - 6}</span>` : ""}<br><small class="quiet">${row.columnSource === "observed" ? "Column lineage" : row.columnSource === "terms" ? "Shared glossary terms" : "Shared contract columns"}</small>`
            : `<span class="quiet">Port-level dependency</span>`;
          const statusClass = row.severity === "critical" ? "critical" : row.severity === "warning" ? "warning" : "success";
          return `<tr data-impact-row="${esc(row.id)}"><th scope="row">${nameCell}</th><td>${esc(row.kind)}</td><td class="number">${row.depth}</td><td>${colsCell}</td><td>${esc(row.owner)}</td><td><span class="${statusClass}">${esc(row.status)}</span></td><td>${esc(row.activity)}</td></tr>`;
        }).join("")
      : `<tr><td colspan="7" class="quiet">No visible downstream dependents within the ${state.graphWindow}-day window${blastPort ? ` for ${esc(blastPort.name)}` : ""}.</td></tr>`;
    const maskedNote = impact.maskedCount
      ? `<p class="impact-masked-note" data-impact-masked="${impact.maskedCount}">${icon("lock", true)}<strong>${fmt(impact.maskedCount)} hidden local dependent${impact.maskedCount === 1 ? "" : "s"}</strong> outside your browse scope (names and owners masked).</p>`
      : "";
    return `<div class="impact-bar" id="impact-analysis">
      <div class="impact-controls">
        <div class="segmented" role="group" aria-label="Activity window">${windowBtns}</div>
        <span class="quiet">${fmt(impact.rows.length)} visible downstream dependent${impact.rows.length === 1 ? "" : "s"}${blastPort ? ` · blast radius of <strong>${esc(blastPort.name)}</strong>` : ""}${impact.maskedCount ? ` · +${fmt(impact.maskedCount)} masked` : ""}</span>
        <button type="button" class="export-csv-btn" data-action="export-impact-csv" ${impact.rows.length || impact.maskedCount ? "" : "disabled"}>Export CSV</button>
      </div>
      <div class="table-scroll"><table class="impact-table"><thead><tr><th>Dependent</th><th>Kind</th><th class="number">Hop</th><th>Affected columns</th><th>Owner</th><th>Lineage status</th><th>Activity</th></tr></thead><tbody>${bodyRows}</tbody></table></div>
      ${maskedNote}
      <p class="panel-note">Downstream impact respects your browse scope and selected blast-radius port. Column attribution uses observed column lineage when available and falls back to shared ODCS column names and glossary terms.</p>
    </div>`;
  }

  function renderGraphBody(p, fullScreen = false) {
    const graph = graphData(p);
    const up = state.graphDirection !== "downstream";
    const down = state.graphDirection !== "upstream";
    const hasGraphFilter = state.graphHideUnrelated || state.graphClassification.size || state.graphCertification.size || state.graphSelectedNode;
    const shownPorts = state.graphPorts ? (state.graphHideUnrelated && state.graphBlast ? p.outputPorts.filter(port => port.id === state.graphBlast) : p.outputPorts) : [];
    const viewSwitch = `<div class="segmented" role="group" aria-label="Graph display mode"><button type="button" data-graph-view="visual" aria-pressed="${state.graphView === "visual"}">Visual</button><button type="button" data-graph-view="impact" aria-pressed="${state.graphView === "impact"}">Impact table</button></div>`;
    const mainView = state.graphView === "impact"
      ? renderImpactTable(p, graph)
      : `<div class="graph-scroll"><div class="graph-canvas" id="graph-canvas"><svg class="graph-edges" aria-hidden="true"></svg><div class="graph-columns"><section class="graph-column"><h3>Upstream</h3>${up ? graph.upstream.length ? graph.upstream.map(item => graphNode(item, "up", graph)).join("") : `<p class="quiet">No upstream product matches the current filters.</p>` : `<p class="quiet">Hidden by the direction filter.</p>`}</section><section class="graph-column center-column"><h3>Product</h3><div class="graph-node family-${p.domain[0]}" data-node="${p.id}">${chip(p)}<strong class="node-name">${esc(p.name)}</strong><span class="node-kind">${ownerName(p)}${isExternal(p) ? ` · ${esc(platformLabel(p.platform))}` : ""} · ${p.publication}</span></div><button data-action="graph-ports" aria-expanded="${state.graphPorts}">${state.graphPorts ? "Hide ports" : "Show ports"}${icon("chevron", true)}</button>${shownPorts.map(port => `<div class="graph-node family-${p.domain[0]}${state.graphBlast === port.id ? " is-selected-port" : ""}" data-node="${p.id}/${port.id}">${portCode(p, port)}<span class="node-name">${esc(port.name)}</span><span class="node-kind">${icon(kinds[port.kind].icon)}${kinds[port.kind].label}</span></div>`).join("")}</section><section class="graph-column"><h3>Downstream</h3>${down ? graph.downstream.length ? graph.downstream.map(item => graphNode(item, "down", graph)).join("") : `<p class="quiet">No downstream node matches the current filters.</p>` : `<p class="quiet">Hidden by the direction filter.</p>`}</section></div></div></div>
      <div class="graph-legend"><span><i class="legend-node selected-port"></i>Selected port</span><span><i class="legend-node blast-node"></i>Blast radius node</span><span><i class="legend-edge blast"></i>Blast radius edge</span><span><i class="legend-edge"></i>Declared and observed</span><span><i class="legend-edge dashed"></i>Declared, not seen in 90 days</span><span><i class="legend-edge critical"></i>Observed only · no contract</span><span><i class="legend-edge external"></i>External lineage</span><span><i class="legend-edge dashed"></i>Outside group consumer</span></div><p class="panel-note">Hover a node to highlight its path. Working tables are shown only to the producing team. Hidden dependencies stay masked.</p>`;
    return `<div class="graph-toolbar">${viewSwitch}<div class="segmented" role="group" aria-label="Graph direction">${[["upstream", "Upstream only"], ["both", "Both"], ["downstream", "Downstream only"]].map(([value, name]) => `<button data-graph-direction="${value}" aria-pressed="${state.graphDirection === value}">${name}</button>`).join("")}</div><div class="segmented" role="group" aria-label="Graph depth">${[1, 2].map(depth => `<button data-graph-depth="${depth}" aria-pressed="${state.graphDepth === depth}">Depth ${depth}</button>`).join("")}</div><label>Highlight blast radius of port <select id="blast-select"><option value="">None</option>${p.outputPorts.map(port => `<option value="${port.id}" ${state.graphBlast === port.id ? "selected" : ""}>${esc(port.name)} · /${port.suffix}</option>`).join("")}</select></label><button class="filter-chip" data-action="graph-hide-unrelated" aria-pressed="${state.graphHideUnrelated}">Hide unrelated</button>${!fullScreen ? `<a class="graph-full-link" href="#/graph/${p.id}">${icon("expand", true)}Full screen</a>` : ""}</div>
      <div class="graph-filters" aria-label="Filter graph nodes"><span class="graph-filter-group"><span>Classification:</span>${["public", "internal", "confidential", "restricted"].map(v => `<button class="filter-chip" data-graph-classification="${v}" aria-pressed="${state.graphClassification.has(v)}">${v.charAt(0).toUpperCase() + v.slice(1)}</button>`).join("")}</span><span class="graph-filter-group"><span>Certification:</span>${["gold", "silver", "bronze", "none"].map(v => `<button class="filter-chip" data-graph-certification="${v}" aria-pressed="${state.graphCertification.has(v)}">${v === "none" ? "Uncertified" : v.charAt(0).toUpperCase() + v.slice(1)}</button>`).join("")}</span>${hasGraphFilter ? `<button class="text-button" data-action="graph-clear-filters">Reset graph filters</button>` : ""}</div>
      ${mainView}`;
  }

  function renderGraph(id) {
    const p = byId[id];
    if (!canBrowse(p)) { renderUnavailable("This product graph is not visible to you."); return; }
    main.innerHTML = `<a class="back-link" href="#/product/${p.id}">${icon("back", true)}Back to product</a><div class="page-heading acrylic-header family-${p.domain[0]}"><div><h1>The product in context</h1><p>${chip(p)} ${esc(p.name)}</p></div>${buyBox(p)}</div>${renderGraphBody(p, true)}`;
    setupGraph(p);
  }

  function setupGraph(p) {
    graphObserver?.disconnect();
    const canvas = document.querySelector("#graph-canvas");
    if (!canvas) return;
    const draw = () => {
      const svg = canvas.querySelector("svg.graph-edges");
      const bounds = canvas.getBoundingClientRect();
      svg.setAttribute("viewBox", `0 0 ${canvas.clientWidth} ${canvas.clientHeight}`);
      const graph = graphData(p);
      const find = id => canvas.querySelector(`[data-node="${id}"]`) || (baseId(id) === p.id ? canvas.querySelector(`[data-node="${p.id}"]`) : canvas.querySelector(`[data-node="${baseId(id)}"]`));
      const lines = graph.edges.map(edge => {
        const from = find(edge.from), to = find(edge.to);
        if (!from || !to || from === to) return "";
        const f = from.getBoundingClientRect(), t = to.getBoundingClientRect();
        const backwards = t.left <= f.left;
        const x1 = (backwards ? f.left : f.right) - bounds.left - canvas.clientLeft;
        const y1 = f.top + f.height / 2 - bounds.top - canvas.clientTop;
        const x2 = t.left - bounds.left - canvas.clientLeft, y2 = t.top + t.height / 2 - bounds.top - canvas.clientTop;
        const bend = backwards ? Math.max(1, Math.min(x1, x2) - 24) : (x1 + x2) / 2;
        const cls = [!edge.declared || edge.outboundDisallowed ? "observed-only" : !edge.observed ? "declared-only" : "", edge.external ? "external-lineage" : "", edge.inBlast ? "is-highlight" : ""].filter(Boolean).join(" ");
        const dashAttr = edge.outsideGroup && !edge.inBlast ? ` stroke-dasharray="4 3"` : "";
        return `<path d="M${x1} ${y1} C${bend} ${y1},${bend} ${y2},${x2} ${y2}"${cls ? ` class="${cls}"` : ""}${dashAttr} data-edge-from="${baseId(edge.from)}" data-edge-to="${baseId(edge.to)}"${edge.external ? ` data-edge-external="true"` : ""}${edge.outsideGroup ? ` data-edge-outbound="outside_group"` : ""}${edge.outboundDisallowed ? ` data-edge-outbound-disallowed="true"` : ""}/>`;
      });
      svg.innerHTML = lines.join("");
    };
    requestAnimationFrame(draw);
    graphObserver = new ResizeObserver(draw); graphObserver.observe(canvas);
  }

  function highlightPath(id, active) {
    const paths = [...document.querySelectorAll("[data-edge-from]")];
    document.querySelectorAll(".graph-node.is-path, .graph-edges .is-path").forEach(el => el.classList.remove("is-path"));
    if (!active) return;
    const root = currentProduct()?.id;
    const queue = [{node: id, path: []}];
    const visited = new Set();
    while (queue.length) {
      const {node, path} = queue.shift();
      if (visited.has(node)) continue;
      visited.add(node);
      if (node === root) {
        path.forEach(edge => { edge.classList.add("is-path"); [edge.dataset.edgeFrom, edge.dataset.edgeTo].forEach(value => document.querySelector(`[data-node="${value}"]`)?.classList.add("is-path")); });
        break;
      }
      paths.forEach(edge => {
        if (edge.dataset.edgeFrom === node) queue.push({node: edge.dataset.edgeTo, path: [...path, edge]});
        else if (edge.dataset.edgeTo === node) queue.push({node: edge.dataset.edgeFrom, path: [...path, edge]});
      });
    }
  }

  function indexVisibleTerms() {
    const map = new Map();
    for (const p of sorted) {
      if (!canBrowse(p)) continue;
      for (const port of p.outputPorts) {
        const contract = data.contracts[port.contractId];
        if (!contract) continue;
        const propResults = contract.registry?.property_results || {};
        for (const schema of contract.doc.schema || []) {
          for (const prop of schema.properties || []) {
            for (const def of prop.authoritativeDefinitions || []) {
              const id = termId(def);
              if (!id) continue;
              let entry = map.get(id);
              if (!entry) {
                entry = {id, name: termName(def), url: def.url, products: new Set(), bindings: []};
                map.set(id, entry);
              }
              entry.products.add(p.id);
              entry.bindings.push({p, port, prop, quality: propResults[prop.name] || "no_rule"});
            }
          }
        }
      }
    }
    return [...map.values()].sort((a, b) => b.bindings.length - a.bindings.length || a.id.localeCompare(b.id));
  }

  function renderTermBindingsRows(terms) {
    const query = state.termLookupQuery.trim().toLowerCase();
    const filtered = query
      ? terms.filter(t => `${t.id} ${t.name} ${t.url}`.toLowerCase().includes(query))
      : terms;
    const shown = filtered.slice(0, query ? 30 : 12);
    if (!shown.length) return `<tr><td colspan="4" class="quiet">No visible bound business terms match '${esc(state.termLookupQuery)}'.</td></tr>`;
    return shown.map(term => {
      const open = state.expandedTerm === term.id;
      const detail = open ? `<tr class="term-bindings-detail" data-term-panel="${esc(term.id)}"><td colspan="4"><ul class="term-binding-list">${term.bindings.slice(0, 25).map(({p, port, prop, quality}) => `<li>${chip(p, "small")}<a href="#/product/${esc(p.id)}" data-jump-product="${esc(p.id)}" data-jump-port="${esc(port.id)}" data-jump-column="${esc(prop.name)}">${esc(p.name)}</a><span class="quiet">· ${esc(port.name)}</span><code>${esc(prop.name)}</code>${prop.transformLogic ? `<span class="quiet">(${esc(prop.transformLogic)})</span>` : ""}${propertyQualityCell(quality)}</li>`).join("")}${term.bindings.length > 25 ? `<li class="quiet">Showing 25 of ${fmt(term.bindings.length)} bindings</li>` : ""}</ul></td></tr>` : "";
      return `<tr data-term-row="${esc(term.id)}"><th scope="row">${esc(term.name)}<br><small><code>${esc(term.id)}</code></small></th><td class="number">${fmt(term.products.size)}</td><td class="number">${fmt(term.bindings.length)}</td><td><button class="text-button" data-expand-term="${esc(term.id)}" aria-expanded="${open}">${open ? "Hide bindings" : `Show ${fmt(term.bindings.length)} bindings`}</button></td></tr>${detail}`;
    }).join("");
  }

  function updateTermLookup() {
    const tbody = document.querySelector("#governance-term-bindings-body");
    if (!tbody) return;
    const terms = indexVisibleTerms();
    tbody.innerHTML = renderTermBindingsRows(terms);
    const countEl = document.querySelector("#term-lookup-count");
    if (countEl) {
      const query = state.termLookupQuery.trim().toLowerCase();
      const matched = query ? terms.filter(t => `${t.id} ${t.name} ${t.url}`.toLowerCase().includes(query)).length : terms.length;
      countEl.textContent = `${fmt(matched)} of ${fmt(terms.length)} bound terms`;
    }
  }

  function renderGovernance() {
    const rows = data.bus.map(bu => {
      const owned = products.filter(p => p.tenant === bu.id && p.publication === "global");
      const mean = key => owned.length ? Math.round(owned.reduce((sum, p) => sum + p.health[key], 0) / owned.length) : 0;
      return {...bu, count: owned.length, maturity: mean("maturity_score"), dq: mean("dq_score")};
    }).sort((a, b) => state.sortDirection * (typeof a[state.sortKey] === "string" ? a[state.sortKey].localeCompare(b[state.sortKey]) : a[state.sortKey] - b[state.sortKey]));
    const sortHead = (key, name) => `<th scope="col" ${state.sortKey === key ? `aria-sort="${state.sortDirection === 1 ? "ascending" : "descending"}"` : ""}><button class="sort-button" data-sort="${key}">${name}${state.sortKey === key ? ` ${icon("chevron", true)}` : ""}</button></th>`;
    const cov = data.coverage;
    const groupWorking = cov.by_bu.reduce((sum, row) => sum + row.working_tables, 0);
    const groupProducts = cov.by_bu.reduce((sum, row) => sum + row.product_tables, 0);
    const unmanaged = cov.unmanaged_tables.filter(item => governanceBu(item.bu));
    const coverageRows = cov.by_bu.filter(row => governanceBu(row.bu)).map(row => {
      const total = row.working_tables + row.product_tables;
      const pct = total ? Math.round(row.product_tables / total * 100) : 0;
      return `<tr data-coverage-bu="${row.bu}"><th scope="row">${bus[row.bu].name}</th><td class="number">${fmt(row.working_tables)}</td><td class="number">${fmt(row.product_tables)}</td><td class="number"><span class="coverage-pct"><span class="coverage-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>${pct}%</span></td></tr>`;
    }).join("");
    const analysisRows = data.analyses.map(analysis => {
      const findings = analysis.findings.filter(item => governanceBu(item.bu));
      const open = state.expandedAnalyses.has(analysis.id) && findings.length > 0;
      return `<tr><th scope="row">${esc(analysis.name)}</th><td>${esc(analysis.scope)}</td><td><time>${esc(analysis.last_run)}</time></td><td class="number">${findings.length}</td><td class="number">${analysis.findings.length}</td><td><button class="text-button" data-analysis="${analysis.id}" aria-expanded="${Boolean(open)}" ${findings.length ? "" : "disabled"}>${open ? "Hide findings" : `View ${findings.length} findings`}</button></td></tr>${open ? `<tr class="analysis-findings-row" data-analysis-panel="${analysis.id}"><td colspan="6"><ul class="analysis-findings-list">${findings.map(item => { const p = byId[item.product]; return `<li><strong>${esc(bus[item.bu]?.name || "Group")}</strong>${p && canBrowse(p) ? `${chip(p)} ${productLink(p)}` : ""}<span>${esc(item.summary)}</span></li>`; }).join("")}</ul></td></tr>` : ""}`;
    }).join("");
    const platformKeys = [...new Set([...platformOrder, ...products.map(p => p.platform)])].filter(key => products.some(p => p.platform === key));
    const platformStats = platformKeys.map(key => {
      const items = products.filter(p => p.platform === key);
      const ports = items.flatMap(p => p.outputPorts);
      const withServer = ports.filter(port => (data.contracts[port.contractId]?.doc.servers || []).length > 0).length;
      const tested7d = ports.filter(port => (data.contracts[port.contractId]?.registry.ci.checked_at || "").slice(0, 10) >= "2026-11-23").length;
      const failing = ports.filter(port => data.contracts[port.contractId]?.registry.ci.status === "failed").length;
      return {key, label: platformLabel(key), products: items.length, ports: ports.length, withServer, tested7d, failing};
    });
    const platformTotals = platformStats.reduce((acc, row) => ({
      products: acc.products + row.products,
      ports: acc.ports + row.ports,
      withServer: acc.withServer + row.withServer,
      tested7d: acc.tested7d + row.tested7d,
      failing: acc.failing + row.failing
    }), {products: 0, ports: 0, withServer: 0, tested7d: 0, failing: 0});
    const platformRows = platformStats.map(row => `<tr data-platform-row="${esc(row.key)}"><th scope="row">${esc(row.label)}</th><td class="number">${fmt(row.products)}</td><td class="number">${fmt(row.ports)}</td><td class="number">${fmt(row.withServer)}</td><td class="number">${fmt(row.tested7d)}</td><td class="number${row.failing ? " critical" : ""}">${fmt(row.failing)}</td></tr>`).join("");
    const repositoryRows = data.repositories.map(repo => {
      const count = products.filter(p => p.source.repository === repo.id).length;
      return `<tr data-repository="${esc(repo.id)}"><th scope="row"><code>${esc(repo.id)}</code><br><small>${esc(repo.visibility)} · ${esc(repo.default_branch)}</small></th><td>${esc(bus[repo.bu]?.name || "Group")}</td><td class="number repository-products">${count}</td><td><code>${esc(repo.head_commit)}</code></td><td><time>${esc(repo.last_sync_at)}</time>${repo.failed_push_at ? `<br><small class="warning">Push failed <time>${esc(repo.failed_push_at)}</time></small>` : ""}</td><td>${repo.last_arrival === "push" ? "Release-job push" : "Nightly pull"}${repo.failed_push_at ? "<br><small>Repaired the missed release-job push</small>" : ""}</td></tr>`;
    }).join("");
    const visibleTerms = indexVisibleTerms();
    const termBindingsRows = renderTermBindingsRows(visibleTerms);
    const matchedTermCount = state.termLookupQuery.trim()
      ? visibleTerms.filter(t => `${t.id} ${t.name} ${t.url}`.toLowerCase().includes(state.termLookupQuery.trim().toLowerCase())).length
      : visibleTerms.length;
    main.innerHTML = `<div class="page-heading"><div><h1>Governance</h1><p>Published policies, product scores and the limits of the regional registry.</p></div><span class="quiet">Snapshot · ${esc(data.meta.refreshed_at || "10:42")}</span></div>
    <section class="section"><h2>Group publication policies</h2><div class="table-scroll"><table><thead><tr><th>Policy</th><th>Title</th><th>Kind</th><th class="number">Products checked</th><th class="number">Passing</th><th class="number">Failing</th></tr></thead><tbody>${data.policies.map(policy => `<tr><th scope="row"><code>${policy.id}</code><br><small>Group policy</small></th><td>${esc(policy.title)}</td><td>${policy.kind}</td><td class="number">${policy.checked}</td><td class="number success">${policy.passing}</td><td class="number">${policy.failing ? `<button class="text-button critical policy-link" data-policy="${policy.id}" aria-label="Show ${policy.failing} products failing ${policy.id}">${policy.failing} · View products</button>` : "0"}</td></tr>`).join("")}</tbody></table></div></section>
    <div class="registry-lower"><section><h2>Scores by BU</h2><table><thead><tr>${sortHead("name", "BU")}${sortHead("maturity", "Maturity score / 100")}${sortHead("dq", "Quality index / 100")}${sortHead("count", "Global products")}</tr></thead><tbody>${rows.map(bu => `<tr><th scope="row">${bu.name}</th><td class="number">${bu.maturity}</td><td class="number">${bu.dq}</td><td class="number">${bu.count}</td></tr>`).join("")}</tbody></table><p class="panel-note">Mean score across global products · registry snapshot, ${esc(data.meta.refreshed_at || "10:42")}.</p></section><section><h2>Platform budget</h2>${budgets()}${regionNote(true)}</section></div>
    <section class="section" id="governance-coverage"><div class="section-head-bar"><h2>Coverage and demand<span class="sample-mark" title="Invented figures for the prototype">Sample data</span></h2><button type="button" class="export-csv-btn" data-action="export-coverage-csv">Export CSV</button></div><p class="panel-note">${state.viewRole === "gdo" ? "" : "Details for your BUs: BU A and BU C. Group totals are counts only."} The Data Office sees every BU.</p><div class="registry-lower"><section><h3>Working catalogs vs products by BU</h3><div class="table-scroll"><table><thead><tr><th>BU</th><th class="number">Working</th><th class="number">In products</th><th class="number">Coverage</th></tr></thead><tbody>${coverageRows}</tbody><tfoot><tr><th scope="row">Group total</th><td class="number">${fmt(groupWorking)}</td><td class="number">${fmt(groupProducts)}</td><td class="number">${Math.round(groupProducts / (groupWorking + groupProducts) * 100)}%</td></tr></tfoot></table></div></section><div class="demand-stack"><section><h3>Business terms without a product (${cov.uncovered_terms.total})</h3><div class="table-scroll"><table><thead><tr><th>Term</th><th>Domain</th></tr></thead><tbody>${cov.uncovered_terms.top.map(item => `<tr><td>${esc(item.term)}<br><small><code>${esc(item.code)}</code></small></td><td>${hallChip(item.domain)} ${esc(domains[item.domain].name.replace(/ Management$/, ""))}</td></tr>`).join("")}</tbody></table></div></section><section><h3>Searches with no result (30 days)</h3><div class="table-scroll"><table><thead><tr><th>Query</th><th class="number">Searches</th></tr></thead><tbody>${cov.zero_result_searches.map(item => `<tr><td>${esc(item.query)}</td><td class="number">${fmt(item.count)}</td></tr>`).join("")}</tbody></table></div></section></div></div><section class="platforms-block" id="governance-term-bindings"><div class="term-lookup-head"><h3>Business term bindings (reverse lookup)</h3><div class="term-lookup-controls"><label class="sr-only" for="term-lookup-input">Filter business terms</label><input type="search" id="term-lookup-input" placeholder="Filter by term ID or name" value="${esc(state.termLookupQuery)}" autocomplete="off"><span class="quiet" id="term-lookup-count">${fmt(matchedTermCount)} of ${fmt(visibleTerms.length)} bound terms</span></div></div><div class="table-scroll"><table><thead><tr><th>Business term</th><th class="number">Products</th><th class="number">Columns</th><th>Bindings</th></tr></thead><tbody id="governance-term-bindings-body">${termBindingsRows}</tbody></table></div><p class="panel-note">Indexed from ODCS column <code>authoritativeDefinitions</code> across products visible to you. Select a binding to open and highlight that column in its contract.</p></section><section class="platforms-block" id="governance-repositories"><h3>Repositories</h3><div class="table-scroll"><table class="repository-table"><thead><tr><th>Repository</th><th>BU</th><th class="number">Products</th><th>Head commit</th><th>Last sync</th><th>How it arrived</th></tr></thead><tbody>${repositoryRows}</tbody></table></div><p class="panel-note">Release jobs push merged specs, contracts and CI results. Nightly reconciliation pulls missed changes from Git.</p></section><section class="platforms-block" id="governance-platforms"><h3>Platforms</h3><div class="table-scroll"><table><thead><tr><th>Platform</th><th class="number">Products</th><th class="number">Ports</th><th class="number">Contracts with a server</th><th class="number">Tested in last 7 days</th><th class="number">Failing tests</th></tr></thead><tbody>${platformRows}</tbody><tfoot><tr><th scope="row">Total</th><td class="number">${fmt(platformTotals.products)}</td><td class="number">${fmt(platformTotals.ports)}</td><td class="number">${fmt(platformTotals.withServer)}</td><td class="number">${fmt(platformTotals.tested7d)}</td><td class="number${platformTotals.failing ? " critical" : ""}">${fmt(platformTotals.failing)}</td></tr></tfoot></table></div><p class="panel-note">Group-wide counts across registered output ports. Tested in last 7 days counts ports checked since 2026-11-23 (snapshot 2026-11-30).</p></section><section class="unmanaged-block"><h3>Top unmanaged tables by reads (30 days)</h3><div class="table-scroll"><table><thead><tr><th>Table</th><th>BU</th><th>Hall</th><th class="number">Reads · 30d</th></tr></thead><tbody>${unmanaged.map(item => `<tr><td><code>${identifier(item.table)}</code></td><td>${bus[item.bu].name}</td><td>${hallChip(item.domain)}</td><td class="number">${fmt(item.reads_30d)}</td></tr>`).join("")}</tbody></table></div><p class="panel-note">Read counts only from system tables; no person is shown. Group total: ${cov.unmanaged_tables.length} top unmanaged tables · ${fmt(cov.unmanaged_tables.reduce((sum, item) => sum + item.reads_30d, 0))} reads in 30 days.</p></section><section class="platforms-block" id="governance-demand-requests"><div class="section-head-bar"><h3>Requested new data products (${state.productRequests.length})</h3><button type="button" class="export-csv-btn" data-action="request-new-product">Request a new product</button></div>${state.productRequests.length ? `<div class="table-scroll"><table><thead><tr><th>Requested product</th><th>Domain</th><th>Target BU</th><th>Freshness SLA</th><th>Status</th></tr></thead><tbody>${state.productRequests.map(req => `<tr data-product-request="${esc(req.id)}"><th scope="row">${esc(req.title)}<br><small class="quiet">${esc(req.business_use_case)}</small></th><td>${domains[req.target_domain] ? hallChip(req.target_domain) : esc(req.target_domain)}</td><td>${esc(bus[req.target_bu]?.name || req.target_bu)}</td><td>${esc(req.freshness_sla)}</td><td><span class="request-status-pill status-${esc(req.status)}">${esc(req.status)}</span></td></tr>`).join("")}</tbody></table></div>` : `<p class="quiet">No new data product requests submitted yet. Use "Request a new product" from Find or here to capture unmet demand.</p>`}</section></section>
    <section class="section" id="governance-analyses"><div class="section-head-bar"><h2>Analyses<span class="sample-mark" title="Invented figures for the prototype">Sample data</span></h2><button type="button" class="export-csv-btn" data-action="export-analyses-csv">Export CSV</button></div><div class="table-scroll"><table><thead><tr><th>Analysis</th><th>Scope</th><th>Last run</th><th class="number">${state.viewRole === "gdo" ? "Visible findings" : "Your BUs"}</th><th class="number">Group total</th><th>Details</th></tr></thead><tbody>${analysisRows}</tbody></table></div><p class="panel-note">Run as Lakeflow Jobs or Genie over <code>group_registry</code> and system tables.</p></section>
    <section class="section" id="governance-audit">${renderGovernanceAudit()}</section>
    <section class="dashboard-embed" aria-label="AI/BI dashboard placeholder"><h2>AI/BI dashboard: group registry</h2><p class="quiet">Embedded from Databricks in the app</p><div class="dashboard-schematic" aria-hidden="true"><div class="schematic-bars">${[35, 59, 45, 80, 68, 91, 73].map(height => `<span style="height:${height}%"></span>`).join("")}</div><div class="schematic-table"><span></span><span></span><span></span><span></span></div></div><p class="panel-note">Placeholder schematic. This offline prototype does not load an embedded dashboard.</p></section>`;
  }

  function renderMine() {
    const owned = ownedProducts();
    const ownedIds = new Set(owned.map(p => p.id));
    const ownerGroups = [...new Set(owned.map(p => p.team.name))];
    const urgencyRank = {contract_check: 1, sla_breach: 2, pr_review: 3, bu_part: 4, deprecation: 5};
    const urgentTasks = (data.tasks || [])
      .filter(task => ownerGroups.includes(task.group))
      .sort((a, b) => (urgencyRank[a.kind] || 9) - (urgencyRank[b.kind] || 9))
      .slice(0, 3);
    const taskNeedsMarkup = urgentTasks.map(task => {
      const p = byId[task.product];
      const isFail = task.kind === "contract_check" || task.kind === "sla_breach";
      let summary = task.summary;
      let targetTab = task.tab || "Overview";
      let linkLabel = task.link_label;
      if (task.kind === "contract_check" && p) {
        const failPort = p.outputPorts.find(port => data.contracts[port.contractId]?.registry.ci.status === "failed");
        if (failPort) {
          const reg = data.contracts[failPort.contractId].registry;
          const failCols = Object.entries(reg.property_results || {}).filter(([, v]) => v === "fail").map(([k]) => k);
          summary = `Last run on 30 November failed on ${failPort.name} (${failCols.join(", ")}).`;
        }
        targetTab = "Quality";
        linkLabel = "Check quality";
      } else if (task.kind === "pr_review" && p) {
        targetTab = "Versions";
        linkLabel = `Review PR #${task.pr_number}`;
      }
      const kindBadge = `<span class="needs-you-kind${isFail ? " is-fail" : " is-warn"}">${icon(isFail ? "close" : "alert", true)}${esc(taskKindNames[task.kind] || task.kind)}</span>`;
      const actionLink = p && canBrowse(p)
        ? `<a href="#/product/${p.id}" data-task-tab="${esc(targetTab)}">${esc(linkLabel)} ${icon("arrow", true)}</a>`
        : `<a href="${esc(task.url || "#/tasks")}"${task.external ? ' target="_blank" rel="noopener"' : ""}>${esc(linkLabel)} ${icon(task.external ? "external" : "arrow", true)}</a>`;
      return `<li class="needs-you-item" data-needs-item="${esc(task.id)}" data-needs-kind="${esc(task.kind)}"><div class="needs-you-main">${kindBadge}${p && canBrowse(p) ? `${chip(p)} ${productLink(p)}` : esc(task.product)}<span class="needs-you-summary">${esc(summary)}</span></div><div class="needs-you-side"><span class="task-due">${esc(task.due)}</span>${actionLink}</div></li>`;
    }).join("");
    const dueConsumerReviews = consumers
      .filter(c => isReviewDueSoon(c.review_date) && (ownerGroups.includes(c.owner_group) || c.reads.some(r => ownedIds.has(r.product))))
      .sort((a, b) => a.review_date.localeCompare(b.review_date));
    const reviewNeedsMarkup = dueConsumerReviews.map(c => {
      const targetProdId = c.reads.find(r => ownedIds.has(r.product))?.product || c.reads[0]?.product;
      const p = byId[targetProdId];
      const days = daysUntil(c.review_date);
      const dueText = days < 0 ? `${Math.abs(days)} days overdue` : days === 0 ? "Due today" : `Due in ${days} days`;
      const kindBadge = `<span class="needs-you-kind is-warn">${icon("clock", true)}Consumer review</span>`;
      const actionLink = p && canBrowse(p)
        ? `<a href="#/product/${p.id}" data-task-tab="Use">Review consumers ${icon("arrow", true)}</a>`
        : "";
      return `<li class="needs-you-item" data-needs-item="consumer-review-${esc(c.id)}" data-needs-kind="consumer_review"><div class="needs-you-main">${kindBadge}${p && canBrowse(p) ? `${chip(p)} ${productLink(p)}` : ""}<span class="needs-you-summary">Consumer review due on ${esc(c.review_date)} for ${esc(c.name)} (${esc(c.kind)} · ${esc(c.service_principal)}).</span></div><div class="needs-you-side"><span class="task-due">${esc(dueText)}</span>${actionLink}</div></li>`;
    }).join("");
    const needsMarkup = taskNeedsMarkup + reviewNeedsMarkup;

    const ownedMarkup = owned.map(p => {
      const scopeLabel = p.publication === "global" ? (p.registry_entry ? "Global · BU registry entry" : "Global") : "Local";
      const openPrText = p.open_prs.length
        ? `<a href="#/product/${p.id}" data-task-tab="Versions">${p.open_prs.length} open ${p.open_prs.length === 1 ? "PR" : "PRs"} (#${p.open_prs[0].number})</a>`
        : "0 open PRs";
      const sunsetText = p.sunset_date ? `Sunset <strong>${esc(p.sunset_date)}</strong>` : "No sunset scheduled";
      const prodConsumers = consumersForProduct(p);
      const proposedCount = prodConsumers.filter(c => c.status === "proposed").length;
      const consumersText = `<span data-owned-consumers="${esc(p.id)}"><a href="#/product/${p.id}" data-task-tab="Use"><strong>${prodConsumers.length}</strong> ${prodConsumers.length === 1 ? "consumer" : "consumers"}</a>${proposedCount ? ` <span class="quiet">(${proposedCount} proposed)</span>` : ""}</span>`;
      const portsMarkup = p.outputPorts.map(port => {
        const reg = data.contracts[port.contractId].registry;
        const passed = reg.ci.status === "passed";
        const fails = Object.entries(reg.property_results || {}).filter(([, v]) => v === "fail").map(([k]) => k);
        return `<li><span><a class="owned-port-name" href="#/product/${p.id}" data-task-tab="${passed ? "Ports and contracts" : "Quality"}">${esc(port.name)}</a> <span class="quiet">· ${esc(kinds[port.kind].label)}</span></span><span class="owned-port-status ${passed ? "pass" : "fail"}">${icon(passed ? "check" : "close", true)}${passed ? "Pass" : "Fail"}${fails.length ? ` · ${esc(fails.join(", "))}` : ""}</span></li>`;
      }).join("");

      let rightCol;
      if (p.status === "draft") {
        const checks = publishChecklist(p);
        const passedCount = checks.filter(c => c.ok).length;
        const failed = checks.filter(c => !c.ok);
        rightCol = `<div class="owned-draft-box" data-draft-checklist="${esc(p.id)}"><p><strong>Publish checklist:</strong> <span class="${failed.length ? "critical" : "success"}">${icon(failed.length ? "close" : "check", true)}${passedCount} of ${checks.length} checks pass</span></p>${failed.length ? `<ul class="owned-draft-list">${failed.slice(0, 3).map(c => `<li>${esc(c.label)}</li>`).join("")}${failed.length > 3 ? `<li>+${failed.length - 3} more</li>` : ""}</ul>` : `<p class="quiet">Ready to publish to ${esc(bus[p.tenant].name)} users.</p>`}<p style="margin-top:10px"><button type="button" data-action="change" data-product="${esc(p.id)}">${failed.length ? "Inspect checklist" : "Publish draft"}${icon("arrow", true)}</button></p></div>`;
      } else {
        const buEntries = Object.entries(p.use.reader_groups_by_bu || {});
        const totalGroups = buEntries.reduce((s, [, n]) => s + n, 0);
        rightCol = `<div class="owned-usage-lines"><span><strong>${fmt(totalGroups)}</strong> reader groups across <strong>${buEntries.length}</strong> ${buEntries.length === 1 ? "BU" : "BUs"}</span><span><strong>${fmt(p.use.requests_30d || 0)}</strong> access requests in 30 days <span class="quiet">from the access management system</span></span></div>${renderWeeklyChart(p.use.weekly_queries, {unit: "count", wide: true, label: "Weekly queries · 12 weeks", ariaLabel: `Weekly queries for ${p.name}`})}`;
      }
      return `<article class="owned-row" data-owned-product="${esc(p.id)}"><div><div class="owned-head">${chip(p)}<a class="owned-name" href="#/product/${p.id}">${esc(p.name)}</a><span class="quiet">${esc(p.status)}</span><span>·</span>${cert(p.certification)}<span>·</span><span class="quiet">${esc(scopeLabel)}</span></div><div class="owned-facts">${sla(p.health.sla)}<span>Freshness <strong>${p.health.freshness_hours}h ago</strong></span>${p.health.dq_score !== null && p.health.dq_score !== undefined ? `<span>Quality <strong>${p.health.dq_score} / 100</strong></span>` : `<span>Quality <strong>Not scored</strong></span>`}<span>Stage <strong>${esc(p.promotion_stage)}</strong></span>${consumersText}<span>${openPrText}</span><span>${sunsetText}</span></div><ul class="owned-ports">${portsMarkup}</ul><div class="owned-actions"><button data-action="change" data-product="${esc(p.id)}" data-change="product">${icon("branch", true)}Propose a change</button><button data-action="change" data-product="${esc(p.id)}" data-change="add-port">${icon("plus", true)}Add an output port</button></div></div><div class="owned-right">${rightCol}</div></article>`;
    }).join("");

    main.innerHTML = `<div class="page-heading"><div><h1>My products</h1><p>Products your groups own: ${esc(ownerGroups.join(", "))}.</p></div><span class="quiet">${owned.length} owned · Snapshot ${data.meta.refreshed_at} ${data.meta.sample_data === false ? `<span class="live-mark">Live registry</span>` : `<span class="sample-mark" title="Invented figures for the prototype">Sample data</span>`}</span></div>
    <section class="mine-section" id="needs-you" aria-labelledby="needs-you-title"><div class="mine-section-head"><h2 id="needs-you-title">Needs you</h2><a href="#/tasks">All open tasks ${icon("arrow", true)}</a></div><ul class="needs-you-list">${needsMarkup || `<li class="needs-you-item"><span>Nothing urgent right now.</span></li>`}</ul></section>
    <section class="mine-section" id="owned-products" aria-labelledby="owned-products-title"><div class="mine-section-head"><h2 id="owned-products-title">Owned products (${owned.length})</h2><span class="quiet">Health, contract tests per port, readers and 12-week queries</span></div><div class="owned-list">${ownedMarkup}</div></section>`;
  }

  function renderKpisHome() {
    const kpis = data.kpis;
    const regions = ["All", ...new Set(data.bus.map(bu => bu.region))];
    const lowerBetter = new Set(["searches_without_result", "time_to_access"]);
    const scopeNote = state.kpiRegion === "All"
      ? `All regions · ${data.bus.length} BUs`
      : `${state.kpiRegion} · ${data.bus.filter(bu => bu.region === state.kpiRegion).length} BUs`;

    const rowsHtml = kpis.items.map(item => {
      const series = state.kpiRegion === "All" ? item.group_series : (item.by_region?.[state.kpiRegion] || item.group_series);
      const current = series[series.length - 1];
      const delta4w = Number((current - series[Math.max(0, series.length - 5)]).toFixed(1));
      const good = lowerBetter.has(item.id) ? delta4w < 0 : delta4w > 0;
      const bad = lowerBetter.has(item.id) ? delta4w > 0 : delta4w < 0;
      const deltaClass = good ? "is-pos" : bad ? "is-neg" : "";
      const selected = state.selectedKpi === item.id;
      let targetHtml = "";
      if (item.target !== undefined && item.target !== null) {
        const op = item.target_operator || (lowerBetter.has(item.id) ? "<=" : ">=");
        const met = op === "<=" ? current <= item.target : current >= item.target;
        const label = item.target_label || `Target ${op === "<=" ? "≤" : "≥"} ${formatKpiVal(item.target, item.unit)}`;
        targetHtml = `<span class="kpi-target-badge ${met ? "is-met" : "is-below"}" data-kpi-target="${esc(item.id)}">${icon(met ? "check" : "alert", true)}${esc(label)}</span>`;
      }
      return `<tr data-kpi-row="${esc(item.id)}" class="${selected ? "is-selected" : ""}" aria-selected="${selected}"><th scope="row"><button type="button" class="kpi-row-btn" data-kpi-select="${esc(item.id)}" aria-pressed="${selected}">${esc(item.name)}</button>${item.note ? `<span class="kpi-note">${esc(item.note)}</span>` : ""}</th><td>${esc(item.definition)}</td><td class="kpi-num">${esc(formatKpiVal(current, item.unit))}${targetHtml}</td><td class="kpi-delta ${deltaClass}">${esc(formatKpiDelta(delta4w, item.unit))}</td><td>${renderWeeklyChart(series, {unit: item.unit, compact: true, weeks: kpis.weeks, ariaLabel: `${item.name}: 12-week trend`})}</td><td><span class="quiet">${esc(item.source)}</span></td></tr>`;
    }).join("");

    let buSplitHtml = `<section class="kpi-bu-section" id="kpi-by-bu"><p class="quiet">Select a KPI row above to inspect its split by BU, grouped by region.</p></section>`;
    const activeKpi = kpis.items.find(item => item.id === state.selectedKpi);
    if (activeKpi) {
      const visibleOes = data.bus.filter(bu => state.kpiRegion === "All" || bu.region === state.kpiRegion);
      const visibleRegions = [...new Set(visibleOes.map(bu => bu.region))];
      const sortBtn = (key, label) => `<th scope="col" class="number" ${state.kpiSortKey === key ? `aria-sort="${state.kpiSortDirection === 1 ? "ascending" : "descending"}"` : ""}><button type="button" class="sort-button" data-kpi-sort="${key}">${label}${state.kpiSortKey === key ? ` ${icon("chevron", true)}` : ""}</button></th>`;
      const groupedRows = visibleRegions.map(reg => {
        const regOes = visibleOes.filter(bu => bu.region === reg).map(bu => {
          const s = activeKpi.by_bu[bu.id] || [];
          const cur = s[s.length - 1] ?? 0;
          const chg = Number((cur - (s[0] ?? 0)).toFixed(1));
          return {bu, cur, chg};
        }).sort((a, b) => state.kpiSortDirection * (state.kpiSortKey === "change" ? a.chg - b.chg : a.cur - b.cur) || a.bu.name.localeCompare(b.bu.name));
        return `<tr class="kpi-region-row" data-kpi-region-group="${esc(reg)}"><th scope="colgroup" colspan="3">${esc(reg)} · ${regOes.length} ${regOes.length === 1 ? "BU" : "BUs"}</th></tr>${regOes.map(({bu, cur, chg}) => {
          const good = lowerBetter.has(activeKpi.id) ? chg < 0 : chg > 0;
          const bad = lowerBetter.has(activeKpi.id) ? chg > 0 : chg < 0;
          return `<tr data-kpi-bu="${esc(bu.id)}" data-kpi-bu-region="${esc(reg)}"><th scope="row">${esc(bu.name)}</th><td class="kpi-num">${esc(formatKpiVal(cur, activeKpi.unit))}</td><td class="kpi-delta ${good ? "is-pos" : bad ? "is-neg" : ""}">${esc(formatKpiDelta(chg, activeKpi.unit))}</td></tr>`;
        }).join("")}`;
      }).join("");
      buSplitHtml = `<section class="kpi-bu-section" id="kpi-by-bu" aria-labelledby="kpi-bu-heading"><div class="kpi-bu-head"><div><h2 id="kpi-bu-heading">${esc(activeKpi.name)} by BU</h2><p class="quiet">${esc(activeKpi.definition)} · Source: ${esc(activeKpi.source)}${activeKpi.note ? ` · ${esc(activeKpi.note)}` : ""}</p></div><span class="quiet">${esc(scopeNote)}</span></div><div class="kpi-bu-scroll" tabindex="0" aria-label="${esc(activeKpi.name)} by BU"><table class="kpi-bu-table"><colgroup><col style="width:48%"><col style="width:26%"><col style="width:26%"></colgroup><thead><tr><th scope="col">BU</th>${sortBtn("current", "Current value")}${sortBtn("change", "12-week change")}</tr></thead><tbody>${groupedRows}</tbody></table></div></section>`;
    }

    main.innerHTML = `<div class="page-heading"><div><h1>Marketplace KPIs</h1><p>Weekly governance indicators across BUs, regions and domains.</p></div><span class="quiet">12 weeks ending ${shortWeek(kpis.weeks[kpis.weeks.length - 1])} 2026</span></div>
    <p class="summary-line">From the metric view of the product <a id="kpi-source-link" href="#/product/${esc(kpis.product_id)}">Marketplace KPIs</a>. Definitions live in its contract.${kpis.is_live ? `<span class="live-mark" data-kpi-live>Live registry</span>` : `<span class="sample-mark" title="Invented figures for the prototype">Sample data</span>`}</p>
    <div class="kpi-toolbar"><div class="segmented" id="kpi-region-filter" role="group" aria-label="Filter KPIs by region">${regions.map(reg => `<button type="button" data-kpi-region="${esc(reg)}" aria-pressed="${state.kpiRegion === reg}">${reg === "All" ? "All regions" : esc(reg)}</button>`).join("")}</div><span class="quiet">${esc(scopeNote)}</span></div>
    <div class="table-scroll"><table class="kpi-table" id="kpi-table"><caption class="sr-only">Eight marketplace KPIs over the last 12 weeks</caption><thead><tr><th scope="col">KPI</th><th scope="col">Definition</th><th scope="col" class="number">Current</th><th scope="col" class="number">vs 4 weeks</th><th scope="col">Last 12 weeks</th><th scope="col">Source</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
    ${buSplitHtml}`;
  }

  function renderAbout() {
    const watchCount = Object.values(state.watches).filter(w => w.enabled).length;
    const starTotal = state.stars.size;
    const draftCount = Object.keys(state.drafts).length;
    const viewCount = state.views.length;
    const reqCount = state.requests.length;
    const productReqCount = state.productRequests.length;
    const dismissedAnnCount = state.dismissedAnnouncements.size;
    main.innerHTML = `<div class="page-heading"><div><h1>About this prototype</h1><p>A working sketch of a regional Data Marketplace.</p></div></div><div class="prose"><label class="field view-role">View as:<select id="view-role">${personas.map(p => `<option value="${esc(p.id)}" ${state.viewRole === p.id ? "selected" : ""}>${esc(p.label)}</option>`).join("")}</select></label><p class="panel-note">Prototype persona switch (synced with View as at the bottom of the sidebar). Product owners see governance details for their own BUs (BU A and BU C); the Data Office sees every BU.</p><h2>What you can explore</h2><p>Find a product in a hall, read its ports and contracts, inspect KPIs and lineage, and try an access request or a proposed change. Group view brings domains and BUs together; My BU shows the path from local to global publication.</p><h2>What is invented</h2><p>All ${products.length} products, the 12 BU labels, contracts, usage figures, scores, groups and request outcomes are sample data. The domain structure is an invented general taxonomy. No real products, figures or people are shown.</p><h2>Three kinds of product</h2><p>Local products belong to one BU. Global products from BUs are few: they are listed so the group knows they exist, with access through the BU. Global domain products are the group's harmonized offering, owned by global domain owners and built from BU parts or by the global domain team in a domain catalog.</p><h2>Products from other platforms</h2><p>Products that run on Snowflake, BigQuery, PostgreSQL, SQL Server or Kafka are listed from their ODPS specifications and ODCS 3.2.0 contracts in Git. CI tests each contract against its <code>prod</code> server with the Data Contract CLI. Consumers request access through the access management system directly, and the platform's own owners grant it; there is no Databricks copy and no Unity Catalog object.</p><h2>Where the real app gets its data</h2><p>The app reads <code>group_registry</code> as the signed-in user, with a row filter on browse groups (ABAC where enabled). Unity Catalog supplies live global product metadata; Git holds ODPS specs and ODCS 3.2.0 contracts. The access management system handles access decisions through Request for access. Changes open a reviewed pull request; CI and the release job apply the spec.</p><p>One Databricks App runs in the Data Office's workbench workspace per region. Working data stays with producers. OpenSharing stays off when configured.</p>${regionNote(true)}
    <section class="section" id="your-data"><h2>Your data in this app</h2><p>This prototype stores only your personal preferences and history in browser localStorage under keys prefixed with <code>mkt.</code>.</p><table class="app-data-table"><thead><tr><th>Stored item</th><th class="number">Count</th></tr></thead><tbody><tr><th scope="row">Watches</th><td class="number" data-app-count="watches">${watchCount}</td></tr><tr><th scope="row">Stars</th><td class="number" data-app-count="stars">${starTotal}</td></tr><tr><th scope="row">Drafts</th><td class="number" data-app-count="drafts">${draftCount}</td></tr><tr><th scope="row">Saved views${state.defaultView ? ` (default: ${esc(state.defaultView)})` : ""}</th><td class="number" data-app-count="views">${viewCount}</td></tr><tr><th scope="row">Request log</th><td class="number" data-app-count="requests">${reqCount}</td></tr><tr><th scope="row">Product requests</th><td class="number" data-app-count="product-requests">${productReqCount}</td></tr><tr><th scope="row">Dismissed announcements</th><td class="number" data-app-count="dismissed-announcements">${dismissedAnnCount}</td></tr></tbody></table>${state.confirmingDelete ? `<div class="inline-confirm" role="region" aria-label="Confirm deletion of your app data"><p>Remove all watches, stars, drafts, saved views, request logs, product requests and dismissed announcements stored in this browser?</p><div class="panel-actions"><button class="danger" data-action="delete-data-confirm">Confirm deletion</button><button data-action="delete-data-cancel">Cancel</button></div></div>` : `<button data-action="delete-data-ask">Delete my app data</button>`}<p class="panel-note">In the app the same deletion runs when your account is removed from the identity provider.</p></section>
    <h2>What needs real material</h2><ul><li>The BU and product registry, its browse groups and regional boundaries.</li><li>Versioned ODPS specs, ODCS 3.2.0 contracts and business glossary links.</li><li>Quality runs, SLA history, group counts, costs and observed lineage.</li><li>Workbench links, the Genie Agent, product repositories and access management destinations.</li><li>Entra ID sign-in, user authorisation and an embedded AI/BI dashboard.</li></ul><h2>Trying the error state</h2><p>The sample product <a href="#/product/legal_matter_aggregates">Legal matter aggregates</a> has no request destination. Open its request panel to see the simulated access management routing error.</p><div class="about-links"><a class="button-link" href="architecture.html" target="_blank" rel="noopener">View the architecture ${icon("external", true)}</a><a class="button-link" href="#/product/motor_claims_notification">Open the flagship product ${icon("arrow", true)}</a></div><h2>Keyboard</h2><p>Press / to search, use arrow keys to move between aisles, Enter to filter the directory, and Esc to clear the aisle or close a panel. Open a product from the directory. Product tabs support Left, Right, Home and End.</p></div>`;
  }

  function agentLoadNote() {
    if (!agentUi.available) return `<p class="panel-note" data-agent-offline>Agent approvals are available when served by the app. Open the app to review writes.</p>`;
    if (agentUi.loading || !agentUi.loaded) return agentUi.error
      ? `<p class="agent-api-note" role="alert">${esc(agentUi.error)} <button type="button" data-agent-retry>Try again</button></p>`
      : `<p class="panel-note" data-agent-loading role="status">Loading agent approvals…</p>`;
    return "";
  }

  const agentActionMessage = () => `<p class="agent-api-note" data-agent-message role="alert" tabindex="-1" hidden></p>`;
  const agentSource = write => `via ${esc(write.source_client || "MCP client")}`;
  const agentAttribution = write => `${agentSource(write)} for ${esc(write.on_behalf_of_label || write.on_behalf_of)}`;
  const agentWriteKind = write => ({feedback: {feedback: "Feedback", usage_note: "Usage note", question: "Question"}[write.payload.kind] || "Feedback", data_issue: "Data issue", consumer_registration: "Consumer registration", contract_pr: "Contract PR proposal"}[write.kind]);
  const approvedAgentWrites = (productId, kind) => agentUi.writes.filter(w => w.status === "approved" && w.product_id === productId && w.kind === kind);
  function agentTarget(write) {
    const p = byId[write.product_id], port = p?.outputPorts.find(pt => pt.id === write.port_id);
    return `<a href="#/product/${encodeURIComponent(write.product_id)}" data-task-tab="${write.kind === "feedback" ? "Overview" : write.kind === "data_issue" || write.kind === "contract_pr" ? "Ports and contracts" : "Use"}">${esc(p?.name || write.product_id)}${write.port_id ? ` / ${esc(port?.name || write.port_id)}` : ""}</a>`;
  }

  function agentPayload(write) {
    const p = write.payload;
    if (write.kind === "consumer_registration") return `<p class="agent-write-text"><strong>${esc(p.consumer_name)}</strong>: ${esc(p.purpose)}</p>${p.service_principal ? `<p class="quiet">Service principal <code>${esc(p.service_principal)}</code></p>` : ""}${p.output_description ? `<p class="quiet">Output: ${esc(p.output_description)}</p>` : ""}`;
    if (write.kind === "contract_pr") return `<p class="agent-write-text"><strong>${esc(p.change_kind)}</strong>: ${esc(p.rationale)}</p><pre tabindex="0" aria-label="Proposed contract patch">${esc(JSON.stringify(p.patch, null, 2))}</pre>`;
    return `<p class="agent-write-text">${esc(p.message || p.summary)}</p>${p.rule_id ? `<p class="quiet">Rule <code>${esc(p.rule_id)}</code></p>` : ""}${p.sample_evidence ? `<pre tabindex="0" aria-label="Sample evidence">${esc(p.sample_evidence)}</pre>` : ""}${p.output_description ? `<p class="quiet">Output: ${esc(p.output_description)}</p>` : ""}`;
  }

  function renderAgentApprovals() {
    const note = agentLoadNote(), pending = agentUi.writes.filter(w => w.status === "pending");
    const triage = agentUi.writes.filter(w => w.status === "approved" && w.kind === "data_issue" && w.owner_triage);
    return `<section class="section agent-approvals" aria-labelledby="agent-approvals-title"><h2 id="agent-approvals-title" tabindex="-1">Agent approvals</h2>${agentActionMessage()}${note || `<p class="panel-note">MCP clients propose these writes on your behalf. Only you can approve or reject them. Approval grants no data access.</p>${pending.length ? `<ul class="agent-write-list">${pending.map(write => `<li data-agent-approval="${esc(write.id)}"><div><h3>${esc(agentWriteKind(write))}</h3><p class="quiet">${agentAttribution(write)}</p><p>${agentTarget(write)}</p>${agentPayload(write)}</div><div class="agent-decision"><label class="field">Decision note (optional)<input name="decision_note" maxlength="2000"></label><div class="panel-actions"><button type="button" class="primary" data-agent-decision="approve" data-write-id="${esc(write.id)}">${write.kind === "contract_pr" ? "Approve & open PR" : "Approve"}</button><button type="button" data-agent-decision="reject" data-write-id="${esc(write.id)}">Reject</button></div></div></li>`).join("")}</ul>` : `<p class="quiet">No agent writes are waiting for your approval.</p>`}`}</section>${!note && triage.length ? `<section class="section" aria-labelledby="agent-triage-title"><h2 id="agent-triage-title">Data issues for owner triage</h2><ul class="agent-write-list">${triage.map(write => `<li data-agent-triage="${esc(write.id)}"><div><h3>${agentTarget(write)}</h3><p class="quiet">${agentAttribution(write)}</p>${agentPayload(write)}</div><span class="agent-status">Approved · needs triage</span></li>`).join("")}</ul></section>` : ""}`;
  }

  function renderAgentFeedback(p) {
    const note = agentLoadNote(), writes = approvedAgentWrites(p.id, "feedback");
    return `<section class="section" aria-labelledby="agent-notes-title"><h2 id="agent-notes-title" tabindex="-1">Notes and feedback</h2>${agentActionMessage()}${note || (writes.length ? `<ul class="agent-write-list">${writes.map(write => `<li data-agent-feedback="${esc(write.id)}"><div><h3>${esc(agentWriteKind(write))}</h3><p class="quiet">${agentAttribution(write)}${write.port_id ? ` · ${esc(p.outputPorts.find(port => port.id === write.port_id)?.name || write.port_id)}` : ""}</p>${agentPayload(write)}</div>${write.can_hide ? `<button type="button" data-agent-decision="hide" data-write-id="${esc(write.id)}">Hide</button>` : ""}</li>`).join("")}</ul>` : `<p class="quiet">No approved notes or feedback yet.</p>`)}</section>`;
  }

  function renderAgentIssues(p, port) {
    const writes = approvedAgentWrites(p.id, "data_issue").filter(w => w.port_id === port.id);
    return writes.length ? `<section class="section"><h3>Agent-reported data issues</h3>${agentActionMessage()}<ul class="agent-write-list">${writes.map(write => `<li data-agent-issue="${esc(write.id)}"><div><p class="quiet">${agentAttribution(write)}</p>${agentPayload(write)}</div></li>`).join("")}</ul></section>` : "";
  }

  async function agentRequest(path, body) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`api/${path}`, {method: body === undefined ? "GET" : "POST", cache: "no-store", credentials: "same-origin", signal: controller.signal,
        ...(body === undefined ? {} : {headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)})});
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(typeof result.detail === "string" ? result.detail : `Request failed (${response.status}).`);
      return result;
    } finally { clearTimeout(timer); }
  }

  function refreshAgentSurface() {
    const [route, id] = location.hash.replace(/^#\/?/, "").split("/");
    if (route === "tasks") renderTasks();
    else if (route === "product" && byId[id] && ["Overview", "Ports and contracts", "Use"].includes(state.tab)) {
      const content = document.querySelector("#product-content");
      if (content) content.innerHTML = productTab(byId[id]);
    }
  }

  function auditQueryString(extra = {}) {
    const params = new URLSearchParams();
    if (auditUi.action) params.set("action_type", auditUi.action);
    if (auditUi.outcome) params.set("outcome", auditUi.outcome);
    for (const [key, value] of Object.entries(extra)) if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
    const q = params.toString();
    return q ? `?${q}` : "";
  }

  function renderGovernanceAudit() {
    const heading = `<div class="audit-head"><div><h2 id="governance-audit-title">Agent and app audit log</h2><p class="panel-note">Append-only audit trail of MCP tool calls, write decisions and state deletions. Arguments are SHA-256 hashed only.</p></div>${agentUi.available && auditUi.loaded ? `<div class="audit-actions"><a class="audit-export-link" href="api/agent-audit${auditQueryString({format: "csv"})}" download="agent-audit.csv" data-audit-export="csv">Export CSV</a><a class="audit-export-link" href="api/agent-audit${auditQueryString({format: "json", download: 1})}" download="agent-audit.json" data-audit-export="json">Export JSON</a></div>` : ""}</div>`;
    if (!agentUi.available) {
      return `${heading}<p class="panel-note" data-audit-offline>Durable agent and app audit log filtering and JSON/CSV export are available when served by the app (<code>/api/agent-audit</code>).</p>`;
    }
    const filters = `<div class="audit-filters"><label>Action <select id="audit-filter-action" aria-label="Filter audit by action"><option value="">All actions</option><option value="mcp_tool" ${auditUi.action === "mcp_tool" ? "selected" : ""}>MCP tool</option><option value="write_decision" ${auditUi.action === "write_decision" ? "selected" : ""}>Write decision</option><option value="state_delete" ${auditUi.action === "state_delete" ? "selected" : ""}>State delete</option><option value="incident" ${auditUi.action === "incident" ? "selected" : ""}>Incident</option><option value="product_request" ${auditUi.action === "product_request" ? "selected" : ""}>Product request</option><option value="pr_proposal" ${auditUi.action === "pr_proposal" ? "selected" : ""}>PR proposal</option></select></label><label>Outcome <select id="audit-filter-outcome" aria-label="Filter audit by outcome"><option value="">All outcomes</option><option value="ok" ${auditUi.outcome === "ok" ? "selected" : ""}>ok</option><option value="denied" ${auditUi.outcome === "denied" ? "selected" : ""}>denied</option><option value="rate_limited" ${auditUi.outcome === "rate_limited" ? "selected" : ""}>rate_limited</option><option value="error" ${auditUi.outcome === "error" ? "selected" : ""}>error</option></select></label><button type="button" data-audit-refresh>Refresh</button>${auditUi.store ? `<span class="quiet">Store: <code>${esc(auditUi.store)}</code> · Scope: <strong>${esc(auditUi.scope)}</strong></span>` : ""}</div>`;
    if (auditUi.loading || !auditUi.loaded) {
      return `${heading}${filters}${auditUi.error
        ? `<p class="agent-api-note" role="alert">${esc(auditUi.error)} <button type="button" data-audit-refresh>Try again</button></p>`
        : `<p class="panel-note" data-audit-loading>Loading audit log…</p>`}`;
    }
    const rows = [...auditUi.entries].reverse();
    if (!rows.length) return `${heading}${filters}<p class="panel-note">No audit records match the current filters.</p>`;
    return `${heading}${filters}<div class="table-scroll"><table class="audit-table"><thead><tr><th>Time (UTC)</th><th>Client</th><th>Action</th><th>Tool</th><th>Product</th><th>Outcome</th><th class="number">Count</th><th class="number">ms</th></tr></thead><tbody>${rows.slice(0, 50).map(e => `<tr data-audit-row="${esc(e.id || "")}"><td><time>${esc((e.time || "").replace("T", " ").slice(0, 19))}</time></td><td>${esc(e.source_client || "")}</td><td><code>${esc(e.action_type || "mcp_tool")}</code></td><td><code>${esc(e.tool || "")}</code></td><td>${e.product_id ? `<code>${esc(e.product_id)}</code>` : `<span class="quiet">-</span>`}</td><td><span class="${e.outcome === "ok" ? "success" : "critical"}">${esc(e.outcome || "")}</span></td><td class="number">${fmt(e.result_count || 0)}</td><td class="number">${esc(e.duration_ms ?? 0)}</td></tr>`).join("")}</tbody></table></div>`;
  }

  function refreshAuditSurface() {
    const section = document.querySelector("#governance-audit");
    if (section) section.innerHTML = renderGovernanceAudit();
  }

  async function loadAuditData() {
    if (!agentUi.available) return false;
    if (auditUi.loading) { auditUi.pendingReload = true; return false; }
    auditUi.loading = true; auditUi.loaded = false; auditUi.pendingReload = false; auditUi.error = ""; auditUi.entries = [];
    refreshAuditSurface();
    try {
      const result = await agentRequest(`agent-audit${auditQueryString({limit: 100})}`);
      if (!Array.isArray(result.entries)) throw Error("The app returned an incomplete audit response.");
      auditUi.entries = result.entries; auditUi.store = result.store || ""; auditUi.scope = result.scope || "mine"; auditUi.loaded = true;
    } catch (error) {
      auditUi.error = `Audit log could not be loaded. ${error.name === "AbortError" ? "The request timed out." : error.message}`;
    } finally {
      auditUi.loading = false;
      refreshAuditSurface();
      if (auditUi.pendingReload) { auditUi.pendingReload = false; loadAuditData(); }
    }
    return auditUi.loaded;
  }

  async function loadProductRequests() {
    if (!agentUi.available) return;
    try {
      const result = await agentRequest("product-requests");
      if (Array.isArray(result.requests)) {
        state.productRequests = result.requests;
        if (location.hash === "#/governance") renderGovernance();
      }
    } catch { /* retain local fallback on offline/unconfigured server */ }
  }

  async function loadAgentData() {
    if (!agentUi.available || agentUi.loading) return false;
    agentUi.loading = true; agentUi.loaded = false; agentUi.error = ""; agentUi.writes = [];
    refreshAgentSurface();
    try {
      const result = await agentRequest("agent-writes");
      if (!Array.isArray(result.writes)) throw Error("The app returned an incomplete response.");
      agentUi.writes = result.writes; agentUi.loaded = true;
    } catch (error) {
      agentUi.error = `Agent data could not be loaded. ${error.name === "AbortError" ? "The request timed out." : error.message}`;
    } finally { agentUi.loading = false; refreshAgentSurface(); }
    return agentUi.loaded;
  }

  async function performAgentAction(button, path, body, message, focusId) {
    if (agentUi.busy || agentUi.loading) return;
    agentUi.busy = true; button.disabled = true; button.setAttribute("aria-busy", "true");
    try {
      const outcome = await agentRequest(path, body);
      const refreshed = await loadAgentData();
      let finalMessage = message;
      if (outcome?.pr_result) {
        const pr = outcome.pr_result;
        finalMessage = pr.pr_url
          ? `Draft PR #${pr.pr_number} opened on ${pr.branch} (${pr.pr_url}).`
          : `Draft PR prepared on branch ${pr.branch} (${pr.mode}).`;
      }
      toast(refreshed ? finalMessage : `${finalMessage} Refresh agent data to see the result.`);
      document.getElementById(focusId)?.focus({preventScroll: true});
    } catch (error) {
      const note = document.querySelector("[data-agent-message]");
      if (note) { note.textContent = `The change was not saved. ${error.name === "AbortError" ? "The request timed out. Check its status before trying again." : error.message}`; note.hidden = false; note.focus(); }
    } finally { agentUi.busy = false; button.disabled = false; button.removeAttribute("aria-busy"); }
  }

  function currentIncidents() {
    return agentUi.available ? incidentsUi.items : state.incidents;
  }

  function incidentSeverityBadge(severity) {
    const s = ["critical", "warning", "info"].includes(severity) ? severity : "warning";
    const mark = s === "critical" ? "!" : s === "warning" ? "▲" : "i";
    return `<span class="incident-sev sev-${s}"><span aria-hidden="true">${mark}</span> ${esc(s)}</span>`;
  }

  async function loadIncidents() {
    if (!agentUi.available || incidentsUi.loading) return;
    incidentsUi.loading = true; incidentsUi.error = "";
    try {
      const res = await fetch("api/incidents", {credentials: "same-origin", headers: {Accept: "application/json"}});
      if (!res.ok) throw new Error(`Could not load incidents (${res.status}).`);
      const body = await res.json();
      incidentsUi.items = Array.isArray(body.incidents) ? body.incidents : [];
      incidentsUi.loaded = true;
    } catch (err) {
      incidentsUi.error = err.message || "Could not load incidents.";
    } finally {
      incidentsUi.loading = false;
      if (location.hash === "#/tasks") renderTasks();
      else if (location.hash.startsWith("#/product/") && state.tab === "Ports and contracts") {
        const p = currentProduct();
        if (p) renderProduct(p.id);
      }
    }
  }

  function renderProductIncidents(p) {
    const active = currentIncidents().filter(inc => inc.product_id === p.id && inc.status !== "resolved");
    if (!active.length) return "";
    return `<section class="product-incidents" data-product-incidents="${esc(p.id)}" aria-label="Active incidents"><h3>${icon("alert", true)}${active.length} active ${active.length === 1 ? "incident" : "incidents"} on this product</h3><ul>${active.map(inc => `<li>${incidentSeverityBadge(inc.severity)}<span class="incident-status st-${esc(inc.status)}">${esc(inc.status)}</span><strong>${esc(inc.title)}</strong><a href="#/tasks">Manage in My tasks ${icon("arrow", true)}</a></li>`).join("")}</ul></section>`;
  }

  function renderIncidentWorkbench() {
    const items = currentIncidents();
    const openCount = items.filter(inc => inc.status !== "resolved").length;
    const visibleProducts = products.filter(canBrowse);
    const productOptions = visibleProducts.map(p => `<option value="${esc(p.id)}">${code(p)} · ${esc(p.name)}</option>`).join("");
    const statusNote = incidentsUi.error
      ? `<p class="form-error" role="alert">${esc(incidentsUi.error)} <button type="button" class="text-button" data-incidents-retry>Retry</button></p>`
      : incidentsUi.loading && !incidentsUi.loaded
        ? `<p class="quiet">Loading incidents…</p>`
        : "";
    const cards = items.length
      ? `<ul class="incident-list">${items.map(inc => {
          const p = byId[inc.product_id];
          const prodLabel = p && canBrowse(p) ? `${chip(p, "small")} ${productLink(p)}` : `<code>${esc(inc.product_id)}</code>`;
          const nextStates = inc.status === "open"
            ? [["acknowledged", "Acknowledge"], ["mitigating", "Start mitigating"], ["resolved", "Resolve"]]
            : inc.status === "acknowledged"
              ? [["mitigating", "Start mitigating"], ["resolved", "Resolve"]]
              : inc.status === "mitigating"
                ? [["resolved", "Resolve"]]
                : [];
          const controls = nextStates.length
            ? `<div class="incident-controls">
                <label>Assignee<input type="text" data-incident-assignee="${esc(inc.id)}" value="${esc(inc.assignee || "")}" placeholder="Owner or steward"></label>
                <label>Root cause<input type="text" data-incident-root-cause="${esc(inc.id)}" value="${esc(inc.root_cause_category || "")}" placeholder="e.g. schema_drift, upstream_delay"></label>
                <label>Resolution note<input type="text" data-incident-resolution="${esc(inc.id)}" value="${esc(inc.resolution_note || "")}" placeholder="Short summary of action taken"></label>
                <div class="incident-actions">${nextStates.map(([st, lbl]) => `<button type="button" data-incident-transition="${st}" data-incident-id="${esc(inc.id)}" ${incidentsUi.busy ? "disabled" : ""}>${esc(lbl)}</button>`).join("")}</div>
              </div>`
            : "";
          return `<li class="incident-card" data-incident-row="${esc(inc.id)}" data-incident-status="${esc(inc.status)}">
            <div class="incident-head">${incidentSeverityBadge(inc.severity)}<span class="incident-status st-${esc(inc.status)}">${esc(inc.status)}</span><h3>${esc(inc.title)}</h3></div>
            <div class="incident-meta"><span>${prodLabel}</span>${inc.created_by_label ? `<span>Reported by ${esc(inc.created_by_label)}</span>` : ""}${inc.assignee ? `<span>Assignee: <strong>${esc(inc.assignee)}</strong></span>` : ""}${inc.root_cause_category ? `<span>Root cause: <code>${esc(inc.root_cause_category)}</code></span>` : ""}</div>
            ${inc.summary ? `<p>${esc(inc.summary)}</p>` : ""}
            ${inc.resolution_note ? `<p class="quiet"><strong>Resolution:</strong> ${esc(inc.resolution_note)}</p>` : ""}
            ${controls}
          </li>`;
        }).join("")}</ul>`
      : `<p class="quiet">No incidents reported yet. Use "Report an incident" above to track a contract breach, freshness delay, or quality regression.</p>`;
    return `<section class="section incident-workbench" id="incident-workbench" aria-labelledby="incidents-heading">
      <div class="incident-workbench-head"><h2 class="section-heading" id="incidents-heading">Incidents</h2><span class="quiet" data-incident-count>${openCount} open · ${items.length} total</span></div>
      ${statusNote}
      <details class="incident-create" id="incident-create-details"><summary>${icon("plus", true)}Report an incident</summary>
        <form id="incident-create-form" class="incident-form">
          <label class="field">Data product<select id="incident-product" required>${productOptions}</select></label>
          <label class="field">Severity<select id="incident-severity"><option value="warning">Warning</option><option value="critical">Critical</option><option value="info">Info</option></select></label>
          <label class="field field-wide">Title<input id="incident-title" type="text" required maxlength="180" placeholder="Short summary of the quality or SLA issue"></label>
          <label class="field field-wide">Impact and details<textarea id="incident-summary" rows="2" required maxlength="2000" placeholder="What failed, which consumers are affected, and what checks confirmed it"></textarea></label>
          <div class="field-wide"><button type="submit" class="primary" ${incidentsUi.busy ? "disabled" : ""}>Report incident</button><p class="form-error" id="incident-form-error" role="alert" hidden></p></div>
        </form>
      </details>
      ${cards}
    </section>`;
  }

  async function submitNewIncident(form) {
    if (incidentsUi.busy) return;
    const product_id = form.querySelector("#incident-product")?.value || "";
    const severity = form.querySelector("#incident-severity")?.value || "warning";
    const title = form.querySelector("#incident-title")?.value.trim() || "";
    const summary = form.querySelector("#incident-summary")?.value.trim() || "";
    const errEl = form.querySelector("#incident-form-error");
    if (!product_id || !title || !summary) {
      if (errEl) { errEl.textContent = "Product, title, and details are required."; errEl.hidden = false; }
      return;
    }
    if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
    incidentsUi.busy = true;
    try {
      let created;
      if (agentUi.available) {
        created = await agentRequest("incidents", {product_id, severity, title, summary});
        incidentsUi.items = [created, ...incidentsUi.items];
        incidentsUi.loaded = true;
      } else {
        const now = new Date().toISOString();
        created = {
          id: `inc-${Date.now().toString(36)}`,
          product_id, port_id: null, source_write_id: null,
          title, severity, summary, status: "open",
          assignee: null, root_cause_category: null, resolution_note: null,
          created_by: data.meta.user.id || "local",
          created_by_label: data.meta.user.name || "Current user",
          created_at: now, updated_at: now,
        };
        state.incidents = [created, ...state.incidents];
        writeStore("incidents", state.incidents);
      }
      incidentsUi.busy = false;
      renderTasks();
      toast("Incident reported");
    } catch (err) {
      incidentsUi.busy = false;
      if (errEl) { errEl.textContent = err.message || "Could not create incident."; errEl.hidden = false; }
    } finally {
      incidentsUi.busy = false;
    }
  }

  async function transitionIncident(incidentId, nextStatus, button) {
    if (incidentsUi.busy) return;
    const card = button.closest("[data-incident-row]");
    const assignee = card?.querySelector("[data-incident-assignee]")?.value.trim() || "";
    const root_cause_category = card?.querySelector("[data-incident-root-cause]")?.value.trim() || "";
    const resolution_note = card?.querySelector("[data-incident-resolution]")?.value.trim() || "";
    const payload = {status: nextStatus};
    if (assignee) payload.assignee = assignee;
    if (root_cause_category) payload.root_cause_category = root_cause_category;
    if (resolution_note) payload.resolution_note = resolution_note;
    incidentsUi.busy = true; button.disabled = true;
    try {
      if (agentUi.available) {
        const updated = await agentRequest(`incidents/${encodeURIComponent(incidentId)}/transition`, payload);
        incidentsUi.items = incidentsUi.items.map(item => item.id === incidentId ? updated : item);
      } else {
        const now = new Date().toISOString();
        state.incidents = state.incidents.map(item => item.id === incidentId ? {
          ...item,
          status: nextStatus,
          assignee: assignee || item.assignee,
          root_cause_category: root_cause_category || item.root_cause_category,
          resolution_note: resolution_note || item.resolution_note,
          updated_at: now,
        } : item);
        writeStore("incidents", state.incidents);
      }
      incidentsUi.busy = false;
      renderTasks();
      toast(`Incident marked ${nextStatus}`);
    } catch (err) {
      incidentsUi.busy = false;
      incidentsUi.error = err.message || "Could not update incident.";
      renderTasks();
    } finally {
      incidentsUi.busy = false;
    }
  }

  function renderTasks() {
    const mine = (data.tasks || []).filter(task => data.meta.user.groups.includes(task.group));
    const filtered = state.taskKind === "all" ? mine : mine.filter(task => task.kind === state.taskKind);
    const kindButtons = [["all", `All (${mine.length})`], ...Object.entries(taskKindNames).map(([key, label]) => [key, `${label} (${mine.filter(t => t.kind === key).length})`])];
    main.innerHTML = `<div class="page-heading"><div><h1>My tasks</h1><p>Actions from the registry and Git for your groups (${esc(data.meta.user.groups.join(", "))}).</p></div><span class="quiet">${mine.length} open</span></div>
    <p class="summary-line">Access requests to approve live in the access management system. <a href="https://access.example/requests" target="_blank" rel="noopener">Open access management approvals ${icon("external", true)}</a><span class="sample-mark" title="Invented figures for the prototype">Sample data</span></p>
    ${renderAgentApprovals()}${renderIncidentWorkbench()}<h2 class="section-heading agent-registry-heading">Registry and repository tasks</h2><div class="task-filters" role="group" aria-label="Filter tasks by kind">${kindButtons.map(([key, label]) => `<button class="filter-chip" data-task-kind="${key}" aria-pressed="${state.taskKind === key}">${esc(label)}</button>`).join("")}</div>
    ${filtered.length ? `<div class="table-scroll"><table class="tasks-table"><caption class="sr-only">Open tasks for your groups</caption><thead><tr><th>Kind</th><th>Product</th><th>What to do</th><th>Due or age</th><th>Action</th></tr></thead><tbody>${filtered.map(task => {
      const p = byId[task.product];
      const link = task.external
        ? `<a href="${esc(task.url)}" target="_blank" rel="noopener">${esc(task.link_label)} ${icon("external", true)}</a>`
        : `<a href="#/product/${task.product}" data-task-tab="${esc(task.tab || "Overview")}">${esc(task.link_label)} ${icon("arrow", true)}</a>`;
      return `<tr data-task-row="${task.kind}" data-task-contract="${esc(task.contract_id || "")}"><td><span class="task-kind">${esc(taskKindNames[task.kind] || task.kind)}</span></td><td>${p && canBrowse(p) ? `${chip(p)}<br>${productLink(p)}` : esc(task.product)}</td><td>${esc(task.summary)}</td><td><span class="task-due">${esc(task.due)}</span></td><td>${link}</td></tr>`;
    }).join("")}</tbody></table></div>` : `<div class="empty-state"><h3>No open tasks</h3><p>Pull requests awaiting your review in Git, late or missing BU parts for global domain products, SLA breaches on owned products, failing contract checks and deprecations reaching sunset in 30 days appear here automatically. Access requests to approve live in the access management system.</p>${state.taskKind !== "all" ? `<button data-task-kind="all">Show all tasks</button>` : `<a class="button-link" href="#/find">Browse the hall plan ${icon("arrow", true)}</a>`}</div>`}`;
  }

  function renderRequests() {
    main.innerHTML = `<div class="page-heading"><div><h1>My requests</h1><p>Requests raised through this app. Follow each reference to the access management system.</p></div></div><p class="summary-line">The app keeps this list of the requests you raised here. Access management decides.</p>${state.requests.length ? `<div class="table-scroll"><table class="request-log"><caption class="sr-only">Your requests raised through the marketplace</caption><thead><tr><th>Product</th><th>Port</th><th>For whom</th><th>Purpose</th><th>Sent time</th><th>Access management reference</th><th>Track request</th></tr></thead><tbody>${[...state.requests].reverse().map(request => {
      const p = byId[request.product];
      const visible = canBrowse(p);
      const prLine = request.prRef ? `<br><small class="request-pr-ref">For ${esc(request.forProductName || request.forProduct)} · <a href="${esc(request.prUrl || "https://git.example/products/pull/560")}" target="_blank" rel="noopener">${esc(request.prRef)} ${icon("external", true)}</a> on approval</small>` : "";
      const consumerLine = request.forConsumerName ? `<br><small class="request-pr-ref">Consumer entry: ${esc(request.forConsumerName)} (<code>${esc(request.forConsumer)}</code>)</small>` : "";
      return `<tr><td>${visible ? `${chip(p)}<br>${productLink(p)}` : "Product unavailable"}</td><td>${request.ports.map(port => esc(visible ? p.outputPorts.find(item => item.id === port.id)?.name || port.id : "Requested port")).join("<br>")}</td><td>${esc(request.principal)}${prLine}${consumerLine}</td><td><span class="request-purpose" title="${esc(request.purpose)}">${esc(request.purpose)}</span></td><td><time datetime="${esc(request.sentAt)}">${new Date(request.sentAt).toLocaleString("en-GB", {dateStyle: "medium", timeStyle: "short"})}</time></td><td><code>${esc(request.reference)}</code></td><td><a href="https://access.example/requests/${encodeURIComponent(request.reference)}" target="_blank" rel="noopener">Status in access management ${icon("external", true)}</a></td></tr>`;
    }).join("")}</tbody></table></div>` : `<div class="empty-state"><h3>No requests yet</h3><p>Requests you raise here are listed here. Their status lives in the access management system.</p><a class="button-link" href="#/find">Find a product ${icon("arrow", true)}</a></div>`}`;
  }

  function renderGuide() {
    main.innerHTML = `<div class="page-heading"><div><h1>How to use the marketplace</h1><p>Read the intro for your persona, then take a tour. Each tour runs on the live screens and puts everything back when it ends.</p></div></div>
    ${guidePersonas.map(section => {
      const stories = guideTours.filter(tour => tour.persona === section.id);
      return `<section class="guide-persona" data-guide-persona="${esc(section.id)}" aria-labelledby="guide-persona-${esc(section.id)}"><h2 id="guide-persona-${esc(section.id)}">${esc(section.title)}</h2><div class="guide-intro" data-guide-intro="${esc(section.id)}"><ul class="guide-list">${section.items.map(item => `<li><strong>${esc(item.lead)}</strong> ${esc(item.text)}</li>`).join("")}</ul></div><div class="workflow-grid${stories.length === 2 ? " two-col" : ""}">${stories.map(tour => `<article class="workflow-card" data-workflow="${esc(tour.id)}"><div class="workflow-head"><span class="workflow-code">${esc(tour.code)}</span><div><h3>${esc(tour.title)}</h3><p class="workflow-role">${esc(tour.role)}</p></div></div><blockquote class="workflow-story">"${esc(tour.story)}"</blockquote><p class="workflow-see"><strong>What you will see:</strong> ${esc(tour.see)}</p><ol class="workflow-steps">${tour.steps.map(step => `<li>${esc(step.text)}</li>`).join("")}</ol><div class="workflow-actions"><button type="button" data-start-tour="${esc(tour.id)}">Start tour ${icon("arrow", true)}</button></div></article>`).join("")}</div></section>`;
    }).join("")}`;
  }

  function renderUnavailable(message) {
    main.innerHTML = `<div class="page-heading"><h1>Product unavailable</h1></div><div class="empty-state"><h3>${icon("lock")} ${esc(message)}</h3><p>Use the marketplace to find products your account groups can browse.</p><a class="button-link" href="#/find">Return to Find ${icon("arrow", true)}</a></div>`;
  }

  function syncPersonaUI() {
    const persona = personaById(state.viewRole);
    const brand = document.querySelector("#brand-link");
    if (brand) brand.setAttribute("href", `#/${persona.home}`);
    if (personaTrigger) {
      personaTrigger.dataset.currentRole = persona.id;
      personaTrigger.setAttribute("aria-label", `View as, ${persona.label}`);
      personaTrigger.setAttribute("title", `View as, ${persona.label}`);
    }
    const monogram = document.querySelector("#persona-monogram");
    const label = document.querySelector("#persona-label");
    const sub = document.querySelector("#persona-sub");
    if (monogram) monogram.textContent = persona.monogram;
    if (label) label.textContent = persona.label;
    if (sub) sub.textContent = persona.sub;
    const navMine = document.querySelector('[data-nav="mine"]');
    const navKpis = document.querySelector('[data-nav="kpis"]');
    const navBu = document.querySelector('[data-nav="bu"]');
    if (navMine) navMine.hidden = state.viewRole !== "owner";
    if (navKpis) navKpis.hidden = state.viewRole !== "gdo";
    if (navBu) navBu.hidden = state.viewRole !== "owner";
    if (state.personaOpen) renderPersonaPopover();
  }

  function applyRole(role) {
    state.viewRole = role === "gdo" ? "gdo" : "owner";
    try { localStorage.setItem("mkt.view_role", state.viewRole); } catch {}
    state.expandedAnalyses.clear();
    syncPersonaUI();
    if (state.scopeOpen) renderScopePopover();
  }

  function renderPersonaPopover() {
    if (!personaPopover) return;
    personaPopover.innerHTML = `<div class="persona-popover-title">View as</div>${personas.map(p => {
      const checked = state.viewRole === p.id;
      return `<button type="button" class="persona-option" role="menuitemradio" tabindex="-1" data-persona-option="${esc(p.id)}" aria-checked="${checked}"><span class="persona-option-text"><strong>${esc(p.label)}</strong><small>${esc(p.sub)}</small></span>${checked ? `<span class="persona-check" aria-hidden="true">${icon("check", true)}</span>` : `<span class="persona-check" aria-hidden="true"></span>`}</button>`;
    }).join("")}`;
  }

  function openPersonaPicker(focusEnd = false) {
    if (!personaTrigger || !personaPopover) return;
    closeScopePicker(false);
    tooltip.hidden = true;
    document.querySelectorAll("details[open]").forEach(el => { el.open = false; });
    state.personaOpen = true;
    personaPopover.hidden = false;
    personaTrigger.setAttribute("aria-expanded", "true");
    renderPersonaPopover();
    const options = [...personaPopover.querySelectorAll('[role="menuitemradio"]')];
    const current = options.find(el => el.dataset.personaOption === state.viewRole);
    (focusEnd ? options[options.length - 1] : current || options[0])?.focus();
  }

  function closePersonaPicker(restoreFocus = false) {
    if (!state.personaOpen) return;
    state.personaOpen = false;
    if (personaPopover) { personaPopover.hidden = true; personaPopover.innerHTML = ""; }
    personaTrigger?.setAttribute("aria-expanded", "false");
    if (restoreFocus && personaTrigger?.isConnected) personaTrigger.focus();
  }

  function selectPersona(role) {
    applyRole(role);
    closePersonaPicker(false);
    const home = `#/${personaById(state.viewRole).home}`;
    if (location.hash !== home) location.hash = home; else renderRoute();
    announce(`Viewing as ${personaById(state.viewRole).label}.`);
  }

  function movePersonaFocus(current, key) {
    const options = [...personaPopover.querySelectorAll('[role="menuitemradio"]')];
    if (!options.length) return;
    if (key === "Home") { options[0].focus(); return; }
    if (key === "End") { options[options.length - 1].focus(); return; }
    const index = options.indexOf(current);
    options[(index + (key === "ArrowDown" ? 1 : -1) + options.length) % options.length]?.focus();
  }

  function dismissGuideNote() {
    if (state.guideDismissed) return;
    state.guideDismissed = true;
    try { localStorage.setItem("mkt.guide_dismissed", "1"); } catch { /* ignore */ }
  }

  function navigateSync(hash) {
    const normalized = hash.startsWith("#") ? hash : "#" + hash;
    if (location.hash !== normalized) history.replaceState(null, "", normalized);
    renderRoute();
  }

  function scopeAllListMarkup(query) {
    const q = query.trim().toLowerCase();
    const matched = data.bus.filter(bu => !q || bu.name.toLowerCase().includes(q) || bu.id.toLowerCase().includes(q) || bu.region.toLowerCase().includes(q));
    if (!matched.length) return {count: 0, html: `<p class="scope-empty">No matching BU.</p>`};
    const regions = [...new Set(matched.map(bu => bu.region))];
    const html = regions.map(region => {
      const slug = region.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const items = matched.filter(bu => bu.region === region);
      return `<div class="scope-region-group" role="group" aria-labelledby="scope-region-${slug}"><div class="scope-region-label" id="scope-region-${slug}">${esc(region)}</div>${items.map(bu => `<div class="scope-option scope-option-row" role="option" tabindex="-1" data-scope-option="${bu.id}" data-scope-section="all" aria-selected="${state.scope === bu.id}"><span class="scope-bu-name">${esc(bu.name)}</span><span class="scope-bu-meta">${esc(bu.id)}</span></div>`).join("")}</div>`;
    }).join("");
    return {count: matched.length, html};
  }

  function renderScopePopover() {
    const showYours = state.viewRole !== "gdo" && data.meta.user.bus.length > 0;
    const all = scopeAllListMarkup(state.scopeQuery);
    const countLabel = state.scopeQuery.trim() ? `${all.count} of ${data.bus.length}` : String(data.bus.length);
    scopePopover.innerHTML = `<div role="listbox" id="scope-listbox" aria-label="Marketplace scope"><div class="scope-option" role="option" tabindex="-1" data-scope-option="Group" data-scope-section="group" aria-selected="${state.scope === "Group"}"><strong>Group marketplace</strong><small>Global domain products and BU products listed for the group.</small></div>${showYours ? `<div class="scope-group" role="group" aria-labelledby="scope-your-bus-label" data-scope-group="yours"><div class="scope-group-label" id="scope-your-bus-label">Your BUs</div>${data.meta.user.bus.map(id => `<div class="scope-option" role="option" tabindex="-1" data-scope-option="${id}" data-scope-section="yours" aria-selected="${state.scope === id}"><strong>${esc(bus[id].name)} · local marketplace</strong></div>`).join("")}</div>` : ""}<div class="scope-group"><div class="scope-group-head"><span class="scope-group-label" id="scope-all-bus-label">All BUs</span><span class="quiet scope-all-count" id="scope-all-count">${countLabel}</span></div><div class="scope-search-wrap"><input type="search" id="scope-search" value="${esc(state.scopeQuery)}" placeholder="Search BUs by name, id or region" aria-label="Search BUs by name, id or region" autocomplete="off"></div><div class="scope-all-list" id="scope-all-list" role="group" aria-labelledby="scope-all-bus-label">${all.html}</div></div></div>`;
  }

  function updateScopeAllList() {
    const list = scopePopover.querySelector("#scope-all-list");
    const counter = scopePopover.querySelector("#scope-all-count");
    if (!list) return;
    const all = scopeAllListMarkup(state.scopeQuery);
    list.innerHTML = all.html;
    if (counter) counter.textContent = state.scopeQuery.trim() ? `${all.count} of ${data.bus.length}` : String(data.bus.length);
  }

  function openScopePicker(focusEnd = false) {
    tooltip.hidden = true;
    document.querySelectorAll("details[open]").forEach(el => { el.open = false; });
    state.scopeQuery = "";
    state.scopeOpen = true;
    scopePopover.hidden = false;
    scopeTrigger.setAttribute("aria-expanded", "true");
    renderScopePopover();
    if (innerWidth <= 719) scopePopover.style.top = `${Math.round(scopeTrigger.getBoundingClientRect().bottom + 6)}px`;
    else scopePopover.style.top = "";
    const options = [...scopePopover.querySelectorAll('[role="option"]')];
    const current = options.find(el => el.dataset.scopeOption === state.scope);
    (focusEnd ? options[options.length - 1] : current || options[0])?.focus();
  }

  function closeScopePicker(restoreFocus = false) {
    if (!state.scopeOpen) return;
    state.scopeOpen = false;
    state.scopeQuery = "";
    scopePopover.hidden = true;
    scopePopover.innerHTML = "";
    scopePopover.style.top = "";
    scopeTrigger.setAttribute("aria-expanded", "false");
    if (restoreFocus && scopeTrigger?.isConnected) scopeTrigger.focus();
  }

  function selectScope(nextScope) {
    state.scope = nextScope;
    state.selected = null;
    state.markedAisle = state.aisle;
    clearSavedViewSelection();
    syncScope();
    closeScopePicker(true);
    if (location.hash !== "#/find") location.hash = "/find"; else renderFind();
  }

  function moveScopeFocus(current, key) {
    const options = [...scopePopover.querySelectorAll('[role="option"]')];
    if (!options.length) return;
    if (key === "Home") { options[0].focus(); return; }
    if (key === "End") { options[options.length - 1].focus(); return; }
    const index = options.indexOf(current);
    const next = options[(index + (key === "ArrowDown" ? 1 : -1) + options.length) % options.length];
    next?.focus();
  }

  function captureTourSnapshot() {
    return {
      hash: location.hash || `#/${personaById(state.viewRole).home}`,
      scope: state.scope,
      viewRole: state.viewRole,
      query: state.query,
      exhibitor: state.exhibitor,
      hall: state.hall,
      aisle: state.aisle,
      markedAisle: state.markedAisle,
      selected: state.selected,
      policy: state.policy,
      watchingOnly: state.watchingOnly,
      starsOnly: state.starsOnly,
      directorySort: state.directorySort,
      activeView: state.activeView,
      tab: state.tab,
      kpiRegion: state.kpiRegion,
      selectedKpi: state.selectedKpi,
      kpiSortKey: state.kpiSortKey,
      kpiSortDirection: state.kpiSortDirection,
      towerRegion: state.towerRegion,
      towerFamilies: [...state.towerFamilies],
      towerSearch: state.towerSearch,
      towerHideEmpty: state.towerHideEmpty,
      towerSelection: state.towerSelection ? {...state.towerSelection} : null,
      lastProduct,
      filters: Object.fromEntries(Object.entries(state.filters).map(([k, v]) => [k, [...v]])),
      expandedAnalyses: [...state.expandedAnalyses],
      drafts: JSON.parse(JSON.stringify(state.drafts)),
      panel: state.panel && !state.panel.tourSample ? JSON.parse(JSON.stringify(state.panel, (k, v) => v instanceof Set ? [...v] : v)) : null
    };
  }

  function applyTourStepState(tourId, stepId) {
    if (tourId === "s1") {
      applyRole("owner");
      if (stepId === "owned" || stepId === "needs") {
        navigateSync("#/mine");
      } else if (stepId === "quality") {
        state.pendingTab = "Quality";
        navigateSync("#/product/motor_claims_notification");
      } else if (stepId === "use") {
        state.pendingTab = "Use";
        navigateSync("#/product/motor_claims_notification");
      } else if (stepId === "versions") {
        state.pendingTab = "Versions";
        navigateSync("#/product/motor_claims_notification");
      }
      return;
    }
    if (tourId === "s2") {
      applyRole("owner");
      if (stepId === "search") {
        clearFindState();
        state.scope = "Group"; syncScope();
        state.firstLoad = false;
        state.query = "claims payments"; search.value = state.query;
        navigateSync("#/find");
      } else if (stepId === "open") {
        state.pendingTab = "Overview";
        navigateSync("#/product/claims_payments_ledger");
      } else if (stepId === "contracts") {
        state.pendingTab = "Ports and contracts";
        navigateSync("#/product/claims_payments_ledger");
      } else if (stepId === "quality") {
        state.pendingTab = "Quality";
        navigateSync("#/product/claims_payments_ledger");
      } else if (stepId === "request") {
        state.pendingTab = "Ports and contracts";
        navigateSync("#/product/claims_payments_ledger");
        const owned = byId.motor_claims_notification;
        state.panel = {
          type: "request",
          product: "claims_payments_ledger",
          selectedPort: "payments",
          step: 2,
          ports: new Set(["payments"]),
          principal: `product:${owned.id}`,
          servicePrincipal: owned.runAs,
          purpose: "Join notified motor claims with settled payments so BU A analysts can see which notified claims are already paid.",
          error: "",
          phase: "idle",
          tourSample: true
        };
        panel.hidden = false; renderPanel();
      }
      return;
    }
    if (tourId === "s3") {
      applyRole("owner");
      state.pendingTab = "Overview";
      navigateSync("#/product/motor_claims_notification");
      if (stepId === "open") return;
      const p = byId.motor_claims_notification;
      const draftDoc = JSON.parse(JSON.stringify(data.contracts[p.outputPorts[0].contractId].doc));
      if (stepId === "draft") {
        state.panel = {type: "change", product: p.id, change: "contract", port: p.outputPorts[0].id, mode: "form", draft: draftDoc, checked: false, phase: "idle", rawYaml: null, excelImported: "", dirty: false, tourSample: true};
      } else {
        draftDoc.description.limitations = "Daily refresh at 05:00 UTC. " + draftDoc.description.limitations;
        state.panel = {type: "change", product: p.id, change: "contract", port: p.outputPorts[0].id, mode: "yaml", draft: draftDoc, checked: stepId === "check" || stepId === "pr", phase: "idle", rawYaml: yaml(draftDoc), excelImported: "", dirty: false, tourSample: true};
      }
      panel.hidden = false; renderPanel();
      return;
    }
    if (tourId === "s4") {
      applyRole("gdo");
      state.scope = "Group"; syncScope();
      if (stepId === "home" || stepId === "table") {
        state.kpiRegion = "All"; state.selectedKpi = "";
        navigateSync("#/kpis");
      } else if (stepId === "reuse") {
        state.kpiRegion = "All"; state.selectedKpi = "reuse";
        navigateSync("#/kpis");
      } else if (stepId === "access-time") {
        state.kpiRegion = "All"; state.selectedKpi = "time_to_access";
        navigateSync("#/kpis");
      } else if (stepId === "product") {
        state.pendingTab = "KPIs";
        navigateSync("#/product/marketplace_kpis");
      }
      return;
    }
    if (tourId === "s5") {
      applyRole("gdo");
      state.scope = "Group"; syncScope();
      if (stepId === "role") navigateSync("#/about");
      else if (stepId === "group" || stepId === "kpis") {
        state.towerRegion = "All"; state.towerFamilies.clear(); state.towerSearch = ""; state.towerHideEmpty = false; state.towerSelection = null;
        navigateSync("#/group");
      }
      else navigateSync("#/governance");
    }
  }

  function positionTourCard(scrollTarget = false) {
    if (!state.tour || tourCard.hidden) return;
    const tour = guideTours.find(item => item.id === state.tour.id);
    const step = tour?.steps[state.tour.step];
    const target = step ? document.querySelector(step.target) : null;
    if (!target) return;
    if (scrollTarget) {
      if (target.closest("#side-panel")) target.scrollIntoView({block: "nearest", behavior: "auto"});
      else if (step.id === "contracts" && target.closest(".contract-section")) target.closest(".contract-section").scrollIntoView({block: "start", behavior: "auto"});
      else if (target.getBoundingClientRect().height > main.clientHeight * 0.55) target.scrollIntoView({block: "start", behavior: "auto"});
      else target.scrollIntoView({block: "center", inline: "nearest", behavior: "auto"});
    }
    if (innerWidth <= 480) {
      tourCard.style.left = "";
      tourCard.style.top = "";
      return;
    }
    const rect = target.getBoundingClientRect();
    const cardW = tourCard.offsetWidth || 340;
    const cardH = tourCard.offsetHeight || 160;
    const railRight = innerWidth > 719 ? (document.querySelector(".rail")?.getBoundingClientRect().right || 0) : 0;
    const topbarBottom = document.querySelector(".topbar")?.getBoundingClientRect().bottom || 0;
    const footerTop = document.querySelector(".sample-footer")?.getBoundingClientRect().top || innerHeight;
    const minLeft = railRight + 12;
    const maxLeft = Math.max(minLeft, innerWidth - cardW - 12);
    const minTop = topbarBottom + 12;
    const maxTop = Math.max(minTop, footerTop - cardH - 12);
    const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
    const gap = 12;
    let left, top;
    if (target.closest("#side-panel")) {
      const panelRect = panel.getBoundingClientRect();
      if (panelRect.left - gap - cardW >= minLeft) {
        left = panelRect.left - gap - cardW;
        top = clamp(rect.top, minTop, maxTop);
      } else {
        left = clamp(rect.left, minLeft, maxLeft);
        top = rect.bottom + gap + cardH <= footerTop - 12 ? rect.bottom + gap : clamp(rect.top - gap - cardH, minTop, maxTop);
      }
    } else if (rect.right + gap + cardW <= innerWidth - 12) {
      left = rect.right + gap;
      top = clamp(rect.top, minTop, maxTop);
    } else if (rect.left - gap - cardW >= minLeft) {
      left = rect.left - gap - cardW;
      top = clamp(rect.top, minTop, maxTop);
    } else if (rect.bottom + gap + cardH <= footerTop - 12) {
      left = clamp(rect.left, minLeft, maxLeft);
      top = rect.bottom + gap;
    } else if (rect.top - gap - cardH >= minTop) {
      left = clamp(rect.left, minLeft, maxLeft);
      top = rect.top - gap - cardH;
    } else {
      left = maxLeft;
      top = maxTop;
    }
    tourCard.style.left = `${Math.round(clamp(left, minLeft, maxLeft))}px`;
    tourCard.style.top = `${Math.round(clamp(top, minTop, maxTop))}px`;
  }

  function runTourStep() {
    if (!state.tour) return;
    const tour = guideTours.find(item => item.id === state.tour.id);
    if (!tour) { endTour(); return; }
    const step = tour.steps[state.tour.step];
    applyTourStepState(tour.id, step.id);
    document.querySelectorAll(".tour-target").forEach(el => el.classList.remove("tour-target"));
    const target = document.querySelector(step.target);
    if (target) target.classList.add("tour-target");
    const isLast = state.tour.step === tour.steps.length - 1;
    tourCard.innerHTML = `<div class="tour-head"><span class="tour-progress">Step ${state.tour.step + 1} of ${tour.steps.length}</span><span class="tour-title">${esc(tour.code)} · ${esc(tour.title)}</span></div><p class="tour-text">${esc(step.text)}</p><div class="tour-actions"><button type="button" data-tour-action="back" ${state.tour.step === 0 ? "disabled" : ""}>Back</button><button type="button" class="${isLast ? "" : "primary"}" data-tour-action="next" ${isLast ? "disabled" : ""}>Next</button><button type="button" class="${isLast ? "primary tour-end" : "text-button tour-end"}" data-tour-action="end">End tour</button></div>`;
    tourCard.hidden = false;
    positionTourCard(true);
    requestAnimationFrame(() => positionTourCard(false));
    tourCard.querySelector(isLast ? '[data-tour-action="end"]' : '[data-tour-action="next"]')?.focus();
    announce(`Step ${state.tour.step + 1} of ${tour.steps.length}. ${step.text}`);
  }

  function startTour(tourId) {
    if (!guideTours.some(item => item.id === tourId)) return;
    closeScopePicker(false);
    closePersonaPicker(false);
    dismissGuideNote();
    const snapshot = state.tour ? state.tour.snapshot : captureTourSnapshot();
    state.tour = {id: tourId, step: 0, snapshot};
    runTourStep();
  }

  function endTour() {
    if (!state.tour) return;
    const {id: endedId, snapshot} = state.tour;
    state.tour = null;
    document.querySelectorAll(".tour-target").forEach(el => el.classList.remove("tour-target"));
    tourCard.hidden = true;
    tourCard.innerHTML = "";
    state.panel = null; panel.hidden = true; panel.innerHTML = "";
    state.scope = snapshot.scope;
    applyRole(snapshot.viewRole);
    state.query = snapshot.query; search.value = snapshot.query;
    state.exhibitor = snapshot.exhibitor;
    state.hall = snapshot.hall; state.aisle = snapshot.aisle; state.markedAisle = snapshot.markedAisle;
    state.selected = snapshot.selected; state.policy = snapshot.policy;
    state.watchingOnly = snapshot.watchingOnly; state.starsOnly = snapshot.starsOnly;
    state.directorySort = snapshot.directorySort; state.activeView = snapshot.activeView;
    state.tab = snapshot.tab; state.pendingTab = snapshot.tab; lastProduct = snapshot.lastProduct;
    state.kpiRegion = snapshot.kpiRegion ?? "All";
    state.selectedKpi = snapshot.selectedKpi ?? "";
    state.kpiSortKey = snapshot.kpiSortKey ?? "current";
    state.kpiSortDirection = snapshot.kpiSortDirection ?? -1;
    state.towerRegion = snapshot.towerRegion ?? "All";
    state.towerFamilies = new Set(snapshot.towerFamilies || []);
    state.towerSearch = snapshot.towerSearch ?? "";
    state.towerHideEmpty = Boolean(snapshot.towerHideEmpty);
    state.towerSelection = snapshot.towerSelection ? {...snapshot.towerSelection} : null;
    Object.keys(state.filters).forEach(key => { state.filters[key] = new Set(snapshot.filters[key] || []); });
    state.expandedAnalyses = new Set(snapshot.expandedAnalyses);
    state.drafts = snapshot.drafts;
    syncScope();
    navigateSync(snapshot.hash);
    if (snapshot.panel) {
      state.panel = snapshot.panel;
      if (Array.isArray(state.panel.ports)) state.panel.ports = new Set(state.panel.ports);
      panel.hidden = false; renderPanel();
    } else if (location.hash === "#/guide") {
      document.querySelector(`[data-start-tour="${endedId}"]`)?.focus();
    }
    announce("Tour ended. Previous view restored.");
  }

  function defaultConsumerDraft(p) {
    const port = p.outputPorts[0];
    const doc = data.contracts[port.contractId]?.doc;
    const ownerGroup = data.meta.user.groups.includes(p.team.name) ? p.team.name : (data.meta.user.groups[0] || "bu_a_users");
    return {
      id: `${p.id}_service`,
      name: `${p.name} service`,
      kind: "API",
      owner_group: ownerGroup,
      bu: data.meta.user.tenant || "BU-A",
      service_principal: `sp_${p.id}_service`,
      purpose: `Reads ${p.name} (${port.name}) for operational workflows.`,
      reads: [{product: p.id, port: port.id, contract_version: doc?.version || port.version}],
      output_to: "internal",
      review_date: "2027-05-30",
      status: "proposed",
      platform: p.platform || "databricks"
    };
  }

  function consumerChecklist(draft, p) {
    const idOk = /^[a-z][a-z0-9_]{2,62}$/.test((draft.id || "").trim());
    const identityOk = Boolean((draft.owner_group || "").trim() && (draft.service_principal || "").trim());
    const purposeOk = (draft.purpose || "").trim().length >= 15;
    const readsList = Array.isArray(draft.reads) ? draft.reads : [];
    const validReads = readsList.length > 0 && readsList.every(r => {
      const prod = byId[r.product] || p;
      const port = prod?.outputPorts.find(pt => pt.id === r.port);
      return Boolean(port && (!r.contract_version || r.contract_version === data.contracts[port.contractId]?.doc.version));
    });
    const disallowedPort = draft.output_to === "outside_group"
      ? readsList.map(r => (byId[r.product] || p)?.outputPorts.find(pt => pt.id === r.port)).find(pt => pt && !pt.outbound_allowed)
      : null;
    const outboundOk = !disallowedPort;
    const reviewOk = /^\d{4}-\d{2}-\d{2}$/.test((draft.review_date || "").trim());
    return [
      {id: "consumer-id", label: "Consumer ID matches naming rule", ok: idOk, detail: idOk ? draft.id : "Use lowercase letters, numbers and underscores (3–63 chars)"},
      {id: "consumer-identity", label: "Owner group and service principal set", ok: identityOk, detail: identityOk ? `${draft.owner_group} · ${draft.service_principal}` : "Set both owner_group and service_principal"},
      {id: "consumer-purpose", label: "Purpose described", ok: purposeOk, detail: purposeOk ? "Purpose recorded" : "Describe why this service reads the product (at least 15 characters)"},
      {id: "consumer-reads", label: "Declared ports and contract versions exist", ok: validReads, detail: validReads ? readsList.map(r => `${r.product}/${r.port} v${r.contract_version}`).join(", ") : "Select an existing output port and contract version"},
      {id: "consumer-outbound", label: "Output destination allowed by port terms", ok: outboundOk, detail: outboundOk ? `Output: ${outputToLabel(draft.output_to)}` : `${disallowedPort.name} sets outboundAllowed: false; cannot send outside the group`},
      {id: "consumer-review", label: "Review date set", ok: reviewOk, detail: reviewOk ? draft.review_date : "Set an annual review date (YYYY-MM-DD)"},
    ];
  }

  function detectBreakingChange(p, view) {
    if (view.change === "deprecate") {
      return {breaking: true, reasons: [`Deprecating ${p.name} affects every downstream product and consumer before sunset.`]};
    }
    if (view.change !== "contract") return {breaking: false, reasons: []};
    const portObj = p.outputPorts.find(pt => pt.id === view.port);
    if (!portObj) return {breaking: false, reasons: []};
    const orig = data.contracts[portObj.contractId]?.doc;
    if (!orig) return {breaking: false, reasons: []};
    const reasons = [];
    const origProps = orig.schema.flatMap(s => s.properties);
    const draftProps = view.draft.schema.flatMap(s => s.properties);
    const rawYaml = view.mode === "yaml" && typeof view.rawYaml === "string" ? view.rawYaml : null;
    origProps.forEach((op, idx) => {
      const dp = draftProps.find(x => x.name === op.name) || draftProps[idx];
      if (!dp || dp.name !== op.name) {
        reasons.push(`Removed or renamed property ${op.name}`);
        return;
      }
      if (rawYaml && !new RegExp(`name:\\s*["']?${op.name}["']?\\b`).test(rawYaml)) {
        reasons.push(`Removed property ${op.name}`);
      }
      if (dp.classification !== op.classification) {
        reasons.push(`Classification changed on ${op.name} (${op.classification} → ${dp.classification})`);
      }
      if (dp.logicalType && op.logicalType && dp.logicalType !== op.logicalType) {
        reasons.push(`Type changed on ${op.name} (${op.logicalType} → ${dp.logicalType})`);
      }
    });
    if (rawYaml) {
      const verMatch = rawYaml.match(/^version:\s*["']?(\d+)\.\d+\.\d+["']?/m);
      const origMajor = (orig.version || "1.0.0").split(".")[0];
      if (verMatch && verMatch[1] !== origMajor) {
        reasons.push(`Major contract version bump (v${orig.version} → v${verMatch[1]}.x)`);
      }
    }
    return {breaking: reasons.length > 0, reasons};
  }

  function breakingImpact(p, view) {
    const portKey = `${p.id}/${view.port}`;
    const isAllPorts = view.change === "deprecate";
    const prodIds = new Set();
    data.lineage_edges.forEach(edge => {
      if (isAllPorts ? baseId(edge.from) === p.id : edge.from === portKey) {
        const targetId = baseId(edge.to);
        if (targetId !== p.id && byId[targetId]) prodIds.add(targetId);
      }
    });
    const downstreamProducts = [...prodIds].map(id => byId[id]);
    const affectedConsumers = consumers.filter(c => c.reads.some(r => r.product === p.id && (isAllPorts || r.port === view.port)));
    return {downstreamProducts, affectedConsumers};
  }

  const newPortKinds = [
    ["table", "Table"], ["view", "View"], ["metric_view", "Metric view for KPIs"],
    ["volume", "Volume of files"], ["model", "Model or agent"], ["share", "OpenSharing share"],
    ["topic", "Kafka topic"], ["external", "Port on another platform"]
  ];
  const portTypes = {table: "tables", view: "views", metric_view: "metricViews", volume: "files", model: "models", share: "shares", topic: "topics", external: "tables"};
  const portId = name => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const fieldValue = (doc, path) => path.split(".").reduce((value, key) => value?.[key], doc);
  const hasValue = value => typeof value === "string" ? Boolean(value.trim()) : Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;

  function nextPortSuffix(p, kind) {
    const prefix = {metric_view: "k", model: "a", volume: "f"}[kind] || "p";
    let number = 1;
    while (p.outputPorts.some(port => port.suffix === `${prefix}${number}`)) number++;
    return `${prefix}${number}`;
  }

  function newPortEntry(p, view) {
    const port = view.newPort;
    const platform = port.kind === "external" ? port.server : port.kind === "topic" ? "kafka" : "databricks";
    const values = {portKind: port.kind === "external" ? "table" : port.kind, platform, location: port.location,
      ...(platform === "databricks" ? {securable: port.location} : {}), suffix: nextPortSuffix(p, port.kind),
      requestMode: port.requestMode, outboundAllowed: false,
      ...(port.requestMode === "external" ? {requestUrl: port.requestUrl} : {}),
      ...(["disabled", "hidden"].includes(port.requestMode) ? {requestNote: port.requestNote} : {})};
    return {id: portId(port.name), name: port.name.trim(), type: portTypes[port.kind], version: "1.0.0",
      contractId: `${p.id}-${portId(port.name)}`,
      customProperties: Object.entries(values).map(([property, value]) => ({property, value, vendor: "data-marketplace"}))};
  }

  function portDetailsError(p, view) {
    const port = view.newPort;
    if (!/^[a-z][a-z0-9_]{2,62}$/.test(portId(port.name))) return "Give the port a name that produces an ID of 3 to 63 letters, digits or underscores, starting with a letter.";
    if (p.outputPorts.some(item => item.id === portId(port.name))) return "This product already has a port with that ID. Choose another name.";
    if (!port.location.trim()) return "Enter the Unity Catalog object or platform location this port points at.";
    if (port.requestMode === "external" && !/^https:\/\/[^\s]+$/.test(port.requestUrl)) return "Enter an HTTPS request URL for the external request mode.";
    if (["disabled", "hidden"].includes(port.requestMode) && !port.requestNote.trim()) return "Explain why requests are unavailable for this port.";
    return "";
  }

  function startPortContract(sourceId) {
    const view = state.panel;
    const p = byId[view.product];
    const src = contractImportSources.find(item => item.id === sourceId);
    if (!isOwner(p) || view.change !== "add-port" || (!src && sourceId !== "template")) return;
    const port = view.newPort;
    const entry = newPortEntry(p, view);
    const app = extensions(entry);
    const doc = JSON.parse(JSON.stringify(data.contract_template.doc));
    Object.assign(doc, {id: entry.contractId, name: entry.name, team: {name: p.team.name}});
    doc.description.purpose = `Contract for ${entry.name}, an output port of ${p.name}.`;
    const locationParts = port.location.split(".");
    const server = {server: "prod", type: app.platform, environment: "prod"};
    if (app.platform === "databricks") Object.assign(server, {catalog: locationParts[0], schema: locationParts[1] || p.id});
    else if (app.platform === "snowflake") Object.assign(server, {database: locationParts[0], schema: locationParts[1] || "PUBLIC"});
    else if (app.platform === "bigquery") Object.assign(server, {project: locationParts[0], dataset: locationParts[1] || p.id});
    doc.servers = [server];
    const object = doc.schema[0];
    object.name = locationParts.at(-1);
    object.physicalName = port.location;
    object.physicalType = port.kind === "metric_view" || port.kind === "view" ? "view" : port.kind === "external" ? "table" : port.kind;
    if (src) object.properties = src.properties.map(prop => ({...prop,
      authoritativeDefinitions: [{type: "glossary", url: "glossary://term/TERM-001/v1", description: "Core record identifier"}]}));
    if (port.kind === "metric_view") {
      object.properties.forEach(prop => Object.assign(prop, {semanticType: "dimension", transformLogic: prop.name}));
      object.properties.push({name: "record_count", logicalType: "number", description: "Number of source records in each group.",
        classification: "internal", semanticType: "measure", transformLogic: "COUNT(*)",
        authoritativeDefinitions: [{type: "glossary", url: "glossary://term/TERM-CLM-0030/v1", description: "Notification count"}]});
    }
    view.portContract = doc;
    view.portSource = sourceId;
    view.portCommand = src?.command || "";
    view.checked = false;
    renderPanel(); queueDraftSave();
    announce("ODCS 3.2.0 sample draft ready. No import command was run.");
  }

  // Read the block structure emitted by yaml(), including quoted scalar values.
  // Unsupported syntax stays in the saved draft and blocks the proposal.
  function parseProductYaml(text) {
    if (text.trim().startsWith("{")) return JSON.parse(text);
    const lines = text.split("\n").filter(line => line.trim() && !line.trimStart().startsWith("#")).map(line => {
      if (/\t/.test(line)) throw new Error("Use spaces for YAML indentation.");
      return {indent: line.length - line.trimStart().length, text: line.trim()};
    });
    let index = 0;
    const scalar = value => {
      if (/^["\[{]/.test(value)) return JSON.parse(value);
      if (value.startsWith("'")) {
        if (!value.endsWith("'")) throw new Error("Close the quoted YAML value.");
        return value.slice(1, -1).replace(/''/g, "'");
      }
      try { return JSON.parse(value); } catch { return value; }
    };
    const block = indent => {
      const sequence = /^-(?:\s|$)/.test(lines[index].text);
      const result = sequence ? [] : {};
      while (index < lines.length && lines[index].indent === indent) {
        const line = lines[index++].text;
        if (sequence) {
          if (!/^-(?:\s|$)/.test(line)) throw new Error("Keep each YAML list item on its own line.");
          const value = line.slice(1).trim();
          result.push(value ? scalar(value) : index < lines.length && lines[index].indent > indent ? block(lines[index].indent) : null);
        } else {
          const match = line.match(/^([a-zA-Z][a-zA-Z0-9_]*):(?:\s+(.*))?$/);
          if (!match || Object.hasOwn(result, match[1])) throw new Error("Check YAML field names and indentation; each field must appear once.");
          result[match[1]] = match[2] !== undefined ? scalar(match[2]) : index < lines.length && lines[index].indent > indent ? block(lines[index].indent) : [];
        }
      }
      return result;
    };
    if (!lines.length || lines[0].indent !== 0) throw new Error("Start with the product's top-level YAML fields.");
    const doc = block(0);
    if (index !== lines.length || Array.isArray(doc)) throw new Error("Keep the generated YAML indentation and list structure.");
    return doc;
  }

  function ownerChangeChecklist(p, view) {
    const adding = view.change === "add-port";
    const doc = adding ? view.portContract : view.productDraft;
    const objects = Array.isArray(doc?.schema) ? doc.schema : [];
    const props = objects.flatMap(object => Array.isArray(object.properties) ? object.properties : []);
    const editable = ["description", "support", "team", "tags", "status"];
    const unchanged = !adding && doc && Object.keys({...p.spec, ...doc}).filter(key => !editable.includes(key)).every(key => JSON.stringify(doc[key]) === JSON.stringify(p.spec[key]));
    const productShapeOk = !adding && doc && ["purpose", "usage", "limitations"].every(key => typeof doc.description?.[key] === "string") &&
      typeof doc.team?.name === "string" && Array.isArray(doc.team?.members) && doc.team.members.every(member => member && typeof member === "object") &&
      Array.isArray(doc.support) && doc.support.every(item => item && typeof item.channel === "string" && (!item.url || typeof item.url === "string"));
    const lintOk = adding
      ? Boolean(doc?.apiVersion === "v3.2.0" && doc.kind === "DataContract" && objects.length && props.length && props.every(prop => hasValue(prop.name) && hasValue(prop.logicalType)))
      : Boolean(!view.productError && productShapeOk && doc?.apiVersion === "v1.1.0" && doc.kind === "DataProduct" && unchanged);
    const required = adding ? data.contract_template.mandatory_fields : ["description.purpose", "description.usage", "description.limitations", "team.name", "support", "status"];
    let mandatoryOk = Boolean(doc && required.every(path => hasValue(fieldValue(doc, path))));
    if (!adding) mandatoryOk = mandatoryOk && Array.isArray(doc.support) && doc.support.every(item => hasValue(item.channel)) &&
      Array.isArray(doc.team?.members) && doc.team.members.some(member => member?.role === "steward" && hasValue(member.username || member.name)) &&
      ["proposed", "draft", "active", "deprecated", "retired"].includes(doc.status) && (!doc.tags || Array.isArray(doc.tags) && doc.tags.every(tag => typeof tag === "string"));
    const termsOk = adding ? Boolean(props.length && props.every(prop => prop.authoritativeDefinitions?.some(term => term.type === "glossary" && (String(term.url).startsWith("glossary://term/") || String(term.url).startsWith("https://"))))) : unchanged;
    const qualityOk = adding ? Boolean(objects.length && objects.every(object => object.quality?.length || object.properties?.some(prop => prop.quality?.length))) : unchanged;
    const namingError = adding ? portDetailsError(p, view) : "";
    const namingOk = adding ? Boolean(doc && !namingError && doc.id === `${p.id}-${portId(view.newPort.name)}`) : Boolean(doc?.id === p.id && /^[a-z][a-z0-9_]{2,62}$/.test(doc?.id));
    return [
      {id: "lint", label: adding ? "Lint · ODCS 3.2.0" : "Lint · ODPS 1.1.0", ok: lintOk, detail: lintOk ? "Document structure checked in this sample draft." : view.productError || "Start a valid contract, or restore the product's read-only fields."},
      {id: "mandatory", label: "Mandatory fields", ok: mandatoryOk, detail: mandatoryOk ? "Description, ownership and required document fields are set." : "Complete the required fields, support channels, owner and steward."},
      {id: "terms", label: "Term links", ok: termsOk, detail: adding ? "Every exposed property needs a Group glossary link." : "Existing term links are retained."},
      {id: "quality", label: "Quality rules", ok: qualityOk, detail: adding ? "Each schema object needs a quality rule." : "Existing port contracts and quality rules are retained."},
      {id: "naming", label: "Naming and references", ok: namingOk, detail: namingError || (adding ? "Unique port ID, contract reference and next free stand suffix." : "Product ID, ports and repository references are retained.")}
    ];
  }

  function changeChooser(p, view) {
    const choices = isOwner(p) ? [
      ...(p.status === "draft" ? [["publish", "Publish"]] : []), ["product", "Edit product details"], ["add-port", "Add an output port"],
      ["contract", "Edit contract of a port"], ["consumer", "Register a service"],
      ...(p.owner_kind === "bu" ? [["promote", "Promote to global"], ["contribute", "Contribute as a part of a global domain product"]] : []), ["deprecate", "Deprecate"]
    ] : [["contract", "Propose a change as a consumer"]];
    return `${view.restoredAt ? `<p class="draft-restored">Draft restored from ${savedTime(view.restoredAt)} · <button class="text-button" data-action="discard-draft">Discard</button></p>` : ""}<label class="field">Choose a change<select id="change-kind">${choices.map(([value, label]) => `<option value="${value}" ${view.change === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>${!isOwner(p) ? `<p class="panel-note">Propose a contract change as a consumer. The product owner reviews your proposal.</p>` : ""}`;
  }

  function addPortMarkup(p, view) {
    const port = view.newPort;
    const entry = newPortEntry(p, view);
    const codeMarkup = `<span id="new-port-code">${portCode(p, {suffix: nextPortSuffix(p, port.kind)})}</span>`;
    const steps = `<div class="panel-steps"><span>${view.portStep === 1 ? "<strong>1 · Port details</strong>" : "1 · Port details"}</span><span>${view.portStep === 2 ? "<strong>2 · Contract and files</strong>" : "2 · Contract and files"}</span><span>3 · Checks</span></div>`;
    if (view.portStep === 1) return `${steps}<div class="owner-fields"><label class="field">Port kind<select id="add-port-kind">${newPortKinds.map(([value, label]) => `<option value="${value}" ${port.kind === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>${port.kind === "external" ? `<label class="field">Server type<select id="add-port-server">${platformOrder.filter(value => value !== "databricks").map(value => `<option value="${value}" ${port.server === value ? "selected" : ""}>${platformLabel(value)}</option>`).join("")}</select></label>` : ""}<label class="field">Port name<input id="add-port-name" value="${esc(port.name)}" placeholder="Channel KPIs" required></label></div><p class="panel-note">Stand code ${codeMarkup} · Next free suffix in this product.</p><label class="field">${port.kind === "external" || port.kind === "topic" ? "Platform location" : "Unity Catalog object"}<input id="add-port-location" value="${esc(port.location)}" placeholder="${port.kind === "external" ? "DATABASE.SCHEMA.OBJECT" : port.kind === "topic" ? "claims.intake.events.v1" : `${p.catalog || "catalog"}.${p.id}.channel_kpis`}" required></label><label class="field">Request mode<select id="add-port-request-mode">${[["request", "Request through the access management system"], ["external", "External request link"], ["disabled", "Requests unavailable"], ["hidden", "No request action"]].map(([value, label]) => `<option value="${value}" ${port.requestMode === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>${port.requestMode === "external" ? `<label class="field">Request URL<input id="add-port-request-url" type="url" value="${esc(port.requestUrl)}" placeholder="https://access.example/requests/new"></label>` : ["disabled", "hidden"].includes(port.requestMode) ? `<label class="field">Request note<input id="add-port-request-note" value="${esc(port.requestNote)}"></label>` : ""}${view.portError ? `<p class="form-error" role="alert">${esc(view.portError)}</p>` : ""}`;
    const doc = {...p.spec, outputPorts: [...p.spec.outputPorts, entry]};
    const addition = yaml([entry], 2);
    const specYaml = esc(yaml(doc)).replace(esc(addition), `<mark data-new-port>${esc(addition)}</mark>`);
    const contractPath = p.source.path.replace(/odps\.yaml$/, `contracts/${entry.id}.odcs.yaml`);
    return `${steps}<div class="contract-editor-bar"><button data-action="port-back">${icon("back", true)}Port details</button><span>${esc(entry.name)} · ${codeMarkup}</span></div><p class="panel-note"><code>${esc(port.location)}</code> · ${esc(port.requestMode)}</p><div class="contract-start-row"><label class="field">Start a contract · ODCS 3.2.0<select id="port-contract-source"><option value="">Choose a starting point…</option>${[["unity", "Import from a Unity Catalog table"], ["snowflake", "Import from a Snowflake schema"], ["sql", "Import from SQL DDL"], ["template", "Group ODCS 3.2.0 template"]].map(([value, label]) => `<option value="${value}" ${view.portSource === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>${view.portCommand ? `<p class="contract-start-cmd">Command: <code>${esc(view.portCommand)}</code> · Sample import; no command is run.</p>` : ""}<p class="panel-note">Template: <code>${esc(data.contract_template.source.repository)}/${esc(data.contract_template.source.path)}</code> @ <code>${esc(data.contract_template.source.commit)}</code>. Mandatory fields, Group term links and quality rules are included for review.</p></div><div class="change-files"><section class="change-file"><h3>ODPS spec · new output port highlighted</h3><p class="source-location"><code>${esc(p.source.repository)} @ ${esc(p.source.commit)}<br>${esc(p.source.path)}</code></p><pre id="new-port-spec" tabindex="0" aria-label="ODPS spec with the new output port highlighted">${specYaml}</pre></section><section class="change-file"><h3>New contract · ODCS 3.2.0</h3><p class="source-location"><code>${esc(p.source.repository)} @ ${esc(p.source.commit)}<br>${esc(contractPath)}</code></p><pre id="new-port-contract" tabindex="0" aria-label="New ODCS 3.2.0 contract">${view.portContract ? esc(yaml(view.portContract)) : "Choose a starting point to draft this contract."}</pre></section></div>`;
  }

  function productDetailsMarkup(view) {
    const doc = view.productDraft;
    const editorBar = `<div class="contract-editor-bar"><div class="segmented" aria-label="Product editor mode">${["form", "yaml"].map(mode => `<button data-editor-mode="${mode}" aria-pressed="${view.mode === mode}">${mode === "form" ? "Form" : "YAML"}</button>`).join("")}</div></div>`;
    if (view.mode === "yaml") return `${editorBar}<label class="field">ODPS product details<textarea class="mono" id="change-yaml" rows="20" spellcheck="false">${esc(view.productYaml ?? yaml(doc))}</textarea></label>${view.productError ? `<p class="form-error" role="alert">${esc(view.productError)}</p>` : ""}`;
    return `${editorBar}${["purpose", "usage", "limitations"].map(key => `<label class="field">${key[0].toUpperCase() + key.slice(1)}<textarea id="product-${key}" rows="3" required>${esc(doc.description[key] || "")}</textarea></label>`).join("")}<div class="owner-fields"><label class="field">Owner team<input id="team-name-field" value="${esc(doc.team.name)}" required></label><label class="field">Steward group<input id="product-steward" value="${esc(doc.team.members.find(member => member.role === "steward")?.username || doc.team.members.find(member => member.role === "steward")?.name || "")}" required></label></div><h3 class="owner-support-heading">Support channels</h3>${doc.support.map((item, index) => `<div class="owner-fields"><label class="field">Support channel ${index + 1}<input data-product-support="${index}" data-support-key="channel" value="${esc(item.channel || "")}" required></label><label class="field">Support URL ${index + 1}<input data-product-support="${index}" data-support-key="url" type="url" value="${esc(item.url || "")}"></label></div>`).join("")}<div class="panel-actions"><button class="text-button" data-action="add-support">${icon("plus", true)}Add a support channel</button></div><label class="field">Tags<input id="product-tags" value="${esc((doc.tags || []).join(", "))}" placeholder="claims, daily_refresh"></label><label class="field">Status<select id="product-status">${["proposed", "draft", "active", "deprecated", "retired"].map(status => `<option ${doc.status === status ? "selected" : ""}>${status}</option>`).join("")}</select></label>`;
  }

  function ownerChangePanel(p, view, reviewers) {
    view.newPort ||= {kind: "table", name: "", location: "", server: "snowflake", requestMode: "request", requestUrl: "", requestNote: ""};
    view.portStep ||= 1;
    view.productDraft ||= JSON.parse(JSON.stringify(p.spec));
    const checks = ownerChangeChecklist(p, view);
    const failed = checks.filter(check => !check.ok);
    const choosingPort = view.change === "add-port" && view.portStep === 1;
    const checklist = view.checked ? `<ul class="publish-checklist" data-owner-checklist>${checks.map(item => `<li class="publish-check" data-owner-check="${item.id}" data-check-result="${item.ok ? "pass" : "fail"}"><span class="check-badge ${item.ok ? "pass" : "fail"}">${icon(item.ok ? "check" : "close", true)}${item.ok ? "Pass" : "Fail"}</span><span>${esc(item.label)}</span><small>${esc(item.detail)}</small></li>`).join("")}</ul><p class="${failed.length ? "form-error" : "panel-note"}" role="status">${failed.length ? `Cannot open pull request: ${failed.length} checks failed. Correct the fields above and check again.` : "All 5 checks passed. Ready for pull request review."}</p>` : !choosingPort ? `<p class="panel-note">Check lint, mandatory fields, term links, quality rules and naming before opening the pull request.</p>` : "";
    return `${changeChooser(p, view)}${view.change === "add-port" ? addPortMarkup(p, view) : productDetailsMarkup(view)}${checklist}${view.prError ? `<p class="form-error" data-pr-error role="alert">${esc(view.prError)}</p>` : ""}<div class="panel-actions">${choosingPort ? `<button class="primary" data-action="port-next">Continue to contract${icon("arrow", true)}</button>` : `<button data-action="lint">${icon("check", true)}Check</button><button class="primary" data-action="open-pr" ${view.checked && !failed.length && !view.prBusy ? "" : "disabled"}>${view.prBusy ? "Opening pull request…" : `Open pull request${icon("external", true)}`}</button>`}<span class="draft-status" id="draft-status" role="status">${view.savedAt ? `Draft saved ${savedTime(view.savedAt)}` : ""}</span></div><p class="panel-note">Reviewers: ${esc(reviewers.join(", "))}. A merged pull request changes the product after CI and the release job.</p>${agentUi.available ? "" : `<p class="panel-note">Sample proposal. Imports and checks are simulated; nothing is sent.</p>`}`;
  }

  function openPanel(type, product, port, initialChange) {
    flushDraft();
    lastPanelTrigger = document.activeElement;
    tooltip.hidden = true;
    const p = typeof product === "string" ? byId[product] : product;
    if (type !== "ask" && type !== "intake" && !canBrowse(p)) return;
    const requestablePorts = p ? p.outputPorts.filter(item => (item.request_mode || "request") === "request") : [];
    const defaultPorts = port && requestablePorts.some(item => item.id === port) ? [port] : requestablePorts.map(item => item.id);
    const defaultChange = isOwner(p) ? initialChange || (p?.status === "draft" ? "publish" : "contract") : "contract";
    state.panel = type === "request"
      ? {type, product: p.id, selectedPort: port || p.outputPorts[0]?.id || "", step: 1, ports: new Set(defaultPorts), principal: "Me", purpose: "", error: "", phase: "idle"}
      : type === "change"
        ? {type, product: p.id, change: defaultChange, port: p.outputPorts[0].id, mode: "form", draft: JSON.parse(JSON.stringify(data.contracts[p.outputPorts[0].contractId].doc)), consumerDraft: defaultConsumerDraft(p), consumerYaml: null, checked: false, phase: "idle", rawYaml: null, excelImported: "", importSource: "", importCommand: ""}
        : type === "intake"
          ? {type, title: state.query.trim(), business_use_case: "", target_domain: state.hall || data.domains[0].hall, target_bu: state.scope !== "Group" ? state.scope : data.bus[0].id, required_grain: "", freshness_sla: "Daily", phase: "idle", submitted: null, error: ""}
          : {type, messages: [], question: ""};
    if (type === "change" && state.drafts[p.id] && (!initialChange || state.drafts[p.id].change === initialChange)) {
      const saved = JSON.parse(JSON.stringify(state.drafts[p.id]));
      Object.assign(state.panel, saved, {restoredAt: saved.savedAt, checked: false, dirty: false});
      if (!state.panel.consumerDraft) state.panel.consumerDraft = defaultConsumerDraft(p);
    }
    if (type === "change" && !isOwner(p)) state.panel.change = "contract";
    panel.hidden = false; renderPanel();
    requestAnimationFrame(() => panel.querySelector("[data-close-panel]")?.focus());
  }

  function closePanel() {
    flushDraft();
    state.panel = null; panel.hidden = true; panel.innerHTML = "";
    if (!state.tour && lastPanelTrigger?.isConnected) lastPanelTrigger.focus();
  }

  function persistDraft(view) {
    if (!view.dirty || view.phase === "done" || view.tourSample) return;
    const savedAt = new Date().toISOString();
    state.drafts[view.product] = {change: view.change, port: view.port, mode: view.mode, draft: JSON.parse(JSON.stringify(view.draft)), rawYaml: view.rawYaml, consumerDraft: view.consumerDraft ? JSON.parse(JSON.stringify(view.consumerDraft)) : null, consumerYaml: view.consumerYaml ?? null, sunset: view.sunset, notice: view.notice, domainProduct: view.domainProduct, importSource: view.importSource || "", importCommand: view.importCommand || "", savedAt};
    Object.assign(state.drafts[view.product], JSON.parse(JSON.stringify({newPort: view.newPort, portStep: view.portStep, portContract: view.portContract,
      portSource: view.portSource, portCommand: view.portCommand, productDraft: view.productDraft, productYaml: view.productYaml, productError: view.productError})));
    if (!writeStore("drafts", state.drafts)) return;
    view.savedAt = savedAt; view.dirty = false;
    if (state.panel === view && panel.querySelector("#draft-status")) panel.querySelector("#draft-status").textContent = `Draft saved ${savedTime(savedAt)}`;
  }

  function queueDraftSave() {
    const view = state.panel;
    if (view?.type !== "change" || view.phase === "done" || view.tourSample) return;
    saveEditor(); view.dirty = true;
    clearTimeout(draftTimer);
    const status = panel.querySelector("#draft-status");
    if (status) status.textContent = "Saving draft…";
    draftTimer = setTimeout(() => persistDraft(view), 800);
  }

  function flushDraft() {
    clearTimeout(draftTimer);
    if (state.panel?.type === "change" && state.panel.dirty && !state.panel.tourSample) { saveEditor(); persistDraft(state.panel); }
  }

  function discardDraft() {
    const view = state.panel;
    clearTimeout(draftTimer); view.dirty = false;
    delete state.drafts[view.product]; writeStore("drafts", state.drafts);
    openPanel("change", view.product, null, ["consumer", "add-port", "product"].includes(view.change) ? view.change : undefined);
  }

  function renderPanel() {
    const view = state.panel;
    if (!view) return;
    const p = byId[view.product];
    const title = view.type === "request" ? "Request access" : view.type === "intake" ? "Request a new data product" : view.type === "change" ? ({consumer: "Register a service", "add-port": "Add an output port", product: "Edit product details"}[view.change] || (isOwner(p) ? "Propose a change" : "Propose a change as a consumer")) : "Ask the marketplace";
    panel.classList.toggle("is-file-draft", view.type === "change" && view.change === "add-port" && view.portStep === 2);
    panel.innerHTML = `<div class="panel-header"><h2 id="panel-title">${title}</h2><button class="icon-button" data-close-panel aria-label="Close panel">${icon("close")}</button></div><div class="panel-body">${p ? `<div class="panel-product">${chip(p)}<span>${esc(p.name)}</span></div>` : ""}${view.type === "request" ? requestPanel(p, view) : view.type === "intake" ? intakePanel(view) : view.type === "change" ? changePanel(p, view) : askPanel(view)}</div>`;
    const addition = panel.querySelector("[data-new-port]");
    const spec = panel.querySelector("#new-port-spec");
    if (addition && spec) spec.scrollTop = addition.offsetTop - 16;
  }

  function intakePanel(view) {
    if (view.phase === "done" && view.submitted) {
      return `<div class="state-message" data-intake-submitted><h3 class="success">${icon("check", true)}Product request recorded</h3><p>Tracked under <strong>Governance → Coverage and demand</strong> with status <code>${esc(view.submitted.status)}</code>.</p><pre tabindex="0" aria-label="GitHub issue payload">${esc(JSON.stringify(view.submitted.github_issue_payload, null, 2))}</pre><div class="panel-actions"><button type="button" class="primary" data-close-panel>Done</button></div></div>`;
    }
    return `<p>Capture unmet data demand as a structured request for the target domain and BU. Requests appear under Governance → Coverage and demand and produce a ready-to-file GitHub Issue payload.</p>
    <form id="intake-form" class="intake-form">
      <label class="field">Product title<input id="intake-title" name="title" required maxlength="200" placeholder="e.g. Commercial property exposure by postcode" value="${esc(view.title)}"></label>
      <label class="field">Business use case<textarea id="intake-use-case" name="business_use_case" required rows="3" maxlength="2000" placeholder="What decision, reporting or AI workflow needs this data?">${esc(view.business_use_case)}</textarea></label>
      <div class="owner-fields">
        <label class="field">Target domain<select id="intake-domain" name="target_domain">${data.domains.map(d => `<option value="${esc(d.hall)}" ${view.target_domain === d.hall ? "selected" : ""}>${esc(d.hall)} · ${esc(d.name)}</option>`).join("")}</select></label>
        <label class="field">Target BU<select id="intake-bu" name="target_bu">${data.bus.map(b => `<option value="${esc(b.id)}" ${view.target_bu === b.id ? "selected" : ""}>${esc(b.name)}</option>`).join("")}<option value="Group" ${view.target_bu === "Group" ? "selected" : ""}>Group domain team</option></select></label>
      </div>
      <div class="owner-fields">
        <label class="field">Required grain / key metrics<input id="intake-grain" name="required_grain" maxlength="500" placeholder="e.g. policy_id x month; sum_insured_eur" value="${esc(view.required_grain)}"></label>
        <label class="field">Desired freshness SLA<input id="intake-sla" name="freshness_sla" maxlength="120" value="${esc(view.freshness_sla)}"></label>
      </div>
      ${view.error ? `<p class="critical" role="alert">${esc(view.error)}</p>` : ""}
      <div class="panel-actions"><button type="submit" class="primary" data-action="submit-intake">Submit request</button><button type="button" data-close-panel>Cancel</button></div>
    </form>`;
  }

  function publishChecklist(p) {
    const contractsList = p.outputPorts.map(port => data.contracts[port.contractId]?.doc).filter(Boolean);
    const allProps = contractsList.flatMap(c => c.schema.flatMap(s => s.properties));
    const missingDesc = allProps.filter(prop => !prop.description || !prop.description.trim());
    const missingTerms = allProps.filter(prop => !(prop.authoritativeDefinitions || []).length);
    const missingQuality = p.outputPorts.filter(port => !qualityRules(data.contracts[port.contractId].doc).length && !data.contracts[port.contractId].doc.schema.some(schema => schema.properties.some(prop => prop.quality?.length)));
    const idOk = /^[a-z][a-z0-9_]{2,62}$/.test(p.id);
    const teamOk = Boolean(p.team.name.trim() && memberName(p, "steward").trim());
    const supportOk = Boolean(p.support[0]?.channel?.trim());
    return [
      {id: "ports", label: "At least one output port", ok: p.outputPorts.length > 0, detail: p.outputPorts.length ? `${p.outputPorts.length} output ${p.outputPorts.length === 1 ? "port" : "ports"} declared` : "Add at least one output port"},
      {id: "descriptions", label: "Every port has a contract with descriptions", ok: p.outputPorts.length > 0 && contractsList.length === p.outputPorts.length && missingDesc.length === 0, detail: missingDesc.length ? `${missingDesc.length} ${missingDesc.length === 1 ? "property has" : "properties have"} no description` : "All contract properties described"},
      {id: "terms", label: "Every exposed property links a term", ok: allProps.length > 0 && missingTerms.length === 0, detail: missingTerms.length ? `${missingTerms.length} ${missingTerms.length === 1 ? "property lacks" : "properties lack"} a business term` : "All exposed properties linked to glossary terms"},
      {id: "quality", label: "Quality rules defined", ok: p.outputPorts.length > 0 && missingQuality.length === 0, detail: missingQuality.length ? `${missingQuality.length} ${missingQuality.length === 1 ? "port has" : "ports have"} no quality rules` : "Quality rules present on every port"},
      {id: "team", label: "Owner and steward groups set", ok: teamOk, detail: teamOk ? `${p.team.name} · ${memberName(p, "steward")}` : "Set team.name and a team member with role steward"},
      {id: "support", label: "Support channel set", ok: supportOk, detail: supportOk ? p.support[0]?.channel : "Set support[0].channel before publishing"},
      {id: "naming", label: "ID matches naming rule (^[a-z][a-z0-9_]{2,62}$)", ok: idOk, detail: idOk ? p.id : `ID "${p.id}" breaks the naming pattern`},
    ];
  }

  const selectedOwnedProduct = view => view?.principal?.startsWith("product:") ? byId[view.principal.slice("product:".length)] : null;
  const selectedRegisteredConsumer = view => view?.principal?.startsWith("consumer:") ? consumerById[view.principal.slice("consumer:".length)] : null;

  function requestPrincipalControls(view) {
    const myOwned = state.viewRole === "owner" ? ownedProducts() : [];
    const myConsumers = userConsumers();
    const forProd = selectedOwnedProduct(view);
    const forConsumer = selectedRegisteredConsumer(view);
    const forProductGroup = myOwned.length
      ? `<optgroup label="For my product">${myOwned.map(item => `<option value="product:${esc(item.id)}" ${view.principal === `product:${item.id}` ? "selected" : ""}>${esc(item.name)} (${esc(item.runAs)})</option>`).join("")}</optgroup>`
      : "";
    const forServiceGroup = myConsumers.length
      ? `<optgroup label="A registered service">${myConsumers.map(item => `<option value="consumer:${esc(item.id)}" ${view.principal === `consumer:${item.id}` ? "selected" : ""}>${esc(item.name)} (${esc(item.service_principal)})</option>`).join("")}</optgroup>`
      : "";
    const showSp = view.principal === "service" || Boolean(forProd) || Boolean(forConsumer);
    const spValue = forProd ? (view.servicePrincipal || forProd.runAs) : forConsumer ? (view.servicePrincipal || forConsumer.service_principal) : (view.servicePrincipal || "");
    const prNote = forProd
      ? `<p class="request-pr-note" id="request-input-port-note">On approval, a pull request adds this port to ${esc(forProd.name)}'s input ports.</p>`
      : forConsumer
        ? `<p class="request-pr-note" id="request-consumer-note">For registered service <strong>${esc(forConsumer.name)}</strong> (<code>${esc(forConsumer.id)}</code> · ${esc(forConsumer.kind)}). The access management system receives service principal <code>${esc(forConsumer.service_principal)}</code>.</p>`
        : "";
    return {
      selectHtml: `<label class="field">Request for<select id="request-principal"><option ${view.principal === "Me" ? "selected" : ""}>Me</option>${data.meta.user.bus.map(id => `<option value="${id.toLowerCase().replace("-", "_")}_users" ${view.principal === id.toLowerCase().replace("-", "_") + "_users" ? "selected" : ""}>My group: ${id.toLowerCase().replace("-", "_")}_users</option>`).join("")}${forProductGroup}${forServiceGroup}<option value="service" ${view.principal === "service" ? "selected" : ""}>A service principal</option></select></label>${showSp ? `<label class="field">Service principal identifier<input id="service-principal" value="${esc(spValue)}" placeholder="Application identifier" required></label>` : ""}`,
      prNote
    };
  }

  function requestPanel(p, view) {
    if (isExternal(p)) {
      const platformName = platformLabel(p.platform);
      const orderedPorts = view.selectedPort
        ? [...p.outputPorts.filter(port => port.id === view.selectedPort), ...p.outputPorts.filter(port => port.id !== view.selectedPort)]
        : p.outputPorts;
      const {selectHtml, prNote} = requestPrincipalControls(view);
      return `<div class="external-request-box" data-external-request="${esc(p.platform)}"><p>This port is outside Unity Catalog, so the request goes to the access management system directly.</p><p>After the access management system approves, the <strong>${esc(platformName)}</strong> owners (<code>${esc(p.team.name)}</code>) grant access.</p></div>${selectHtml}<label class="field" for="request-purpose">Purpose</label><textarea id="request-purpose" rows="4" placeholder="Describe why this port is needed before opening the access management system.">${esc(view.purpose || "")}</textarea>${prNote}<h3>External ports on ${esc(platformName)}</h3>${orderedPorts.map(port => {
        const url = resolveRequestUrl(p, port);
        const doc = data.contracts[port.contractId].doc;
        return `<div class="request-port-static" data-external-request-port="${esc(port.id)}"><div>${portCode(p, port)} <strong>${esc(port.name)}</strong><small>${kinds[port.kind].label} · ${classification(doc)} · <code>${identifier(port.location || "")}</code></small></div><p class="quiet">${esc(termsOfUse(doc))}</p><code class="external-request-url">${esc(url)}</code><div><a class="button-link primary" data-request-mode="external" href="${esc(url)}" target="_blank" rel="noopener">Request in the access management system ${icon("external", true)}</a></div></div>`;
      }).join("")}<p class="panel-note">Placeholder access management link (.example) with product, port and platform filled in. No live request is sent.</p>`;
    }
    if (view.phase === "done") return `<div class="state-message"><h3 class="success">${icon("check")}Request sent.</h3><p>Request sent. Access management routes it to ${esc(p.team.name)}. Track it in access management or in My requests.</p>${view.prRef ? `<p>On approval, simulated pull request <code>${esc(view.prRef)}</code> adds this port to ${esc(view.forProductName)}'s input ports.</p>` : ""}${view.forConsumerName ? `<p>Consumer entry: <strong>${esc(view.forConsumerName)}</strong> (<code>${esc(view.forConsumerId)}</code>).</p>` : ""}<p><code>${esc(view.reference)}</code></p><a href="https://access.example/requests/${view.reference}" target="_blank" rel="noopener">Track it in access management ${icon("external", true)}</a><a href="#/requests">My requests ${icon("arrow", true)}</a></div><p class="panel-note">Simulated request. No message or access request was sent.</p>`;
    if (view.phase === "error") return `<div class="state-message"><h3 class="critical">${icon("alert")}Request could not be routed</h3><p>This product has no request destination. Its owner is notified.</p><p class="panel-note">Simulated error. Contact ${esc(p.team.name)} through ${esc(p.support[0]?.channel)}.</p></div><div class="panel-actions"><button data-action="request-retry">Back to request</button></div>`;
    const requestable = p.outputPorts.filter(port => (port.request_mode || "request") === "request");
    const chosen = requestable.filter(port => view.ports.has(port.id));
    const portRows = p.outputPorts.map(port => {
      const mode = port.request_mode || "request";
      if (mode === "hidden") return "";
      if (mode === "request") {
        return `<label class="request-port" data-request-mode="request"><input type="checkbox" data-request-port="${port.id}" ${view.ports.has(port.id) ? "checked" : ""}><span>${portCode(p, port)} <strong>${esc(port.name)}</strong><small>${kinds[port.kind].label} · ${classification(data.contracts[port.contractId].doc)}</small></span></label>`;
      }
      if (mode === "external") {
        return `<div class="request-port-static"><div>${portCode(p, port)} <strong>${esc(port.name)}</strong><small>${kinds[port.kind].label} · ${classification(data.contracts[port.contractId].doc)}</small></div><div>${portRequestControl(p, port, true)}</div></div>`;
      }
      return `<div class="request-port-static"><div>${portCode(p, port)} <strong>${esc(port.name)}</strong><small>${kinds[port.kind].label} · ${classification(data.contracts[port.contractId].doc)}</small></div><div>${portRequestControl(p, port, true)}</div></div>`;
    }).join("");
    const {selectHtml, prNote} = requestPrincipalControls(view);
    return `<div class="panel-steps"><span>${view.step === 1 ? "<strong>1 · Ports and terms</strong>" : "1 · Ports and terms"}</span><span>${view.step === 2 ? "<strong>2 · Purpose and requester</strong>" : "2 · Purpose and requester"}</span></div>${view.step === 1 ? `<h3>Which ports do you need?</h3>${portRows}<div class="terms"><strong>Terms of use</strong>${chosen.map(port => `<p><strong>${esc(port.name)}</strong> · ${esc(classification(data.contracts[port.contractId].doc))}<br>${esc(termsOfUse(data.contracts[port.contractId].doc))}</p>`).join("") || "<p>Select a port to see its terms.</p>"}</div><div class="panel-actions"><button class="primary" data-action="request-next" ${chosen.length ? "" : "disabled"}>Continue${icon("arrow", true)}</button></div>` : `<p class="quiet">${chosen.length} ${chosen.length === 1 ? "port" : "ports"} selected. Request terms apply to each selected contract.</p><form id="request-form" novalidate>${selectHtml}<label class="field" for="request-purpose">Purpose</label><textarea id="request-purpose" rows="5" placeholder="Describe the analysis and why these ports are needed." aria-describedby="purpose-help${view.error ? " purpose-error" : ""}" aria-invalid="${Boolean(view.error)}" required minlength="20">${esc(view.purpose)}</textarea><p class="panel-note" id="purpose-help">At least 20 characters. The owner reviews this purpose in the access management system.</p>${prNote}${view.error ? `<p class="form-error" id="purpose-error" role="alert">${esc(view.error)}</p>` : ""}<div class="panel-actions"><button type="button" data-action="request-back" ${view.phase === "submitting" ? "disabled" : ""}>Back</button><button type="submit" class="primary" ${view.phase === "submitting" ? "disabled" : ""}>${view.phase === "submitting" ? "Sending to access management" : "Send request"}</button></div><p class="panel-note">Raised as you through Request for access; Access management decides.</p></form>`}`;
  }

  function changePanel(p, view) {
    if (!isOwner(p)) view.change = "contract";
    const domainProducts = sorted.filter(item => item.owner_kind === "domain");
    const target = byId[view.domainProduct] || domainProducts.find(item => item.domain === p.domain) || domainProducts[0];
    view.domainProduct = target.id;
    if (!view.consumerDraft) view.consumerDraft = defaultConsumerDraft(p);
    const cDraft = view.consumerDraft;
    const reviewers = view.change === "consumer"
      ? [...new Set([p.team.name, cDraft.owner_group, ...(cDraft.output_to === "outside_group" ? [bus[p.tenant]?.data_office_group || "data_office"] : [])].filter(Boolean))]
      : p.owner_kind === "domain"
        ? [p.team.name, "data_office"]
        : view.change === "contribute"
          ? [p.team.name, target.team.name]
          : [p.team.name, bus[p.tenant].data_office_group, ...(view.change === "promote" ? ["data_office"] : [])];
    const breakingInfo = view.change === "contract" || view.change === "deprecate" ? detectBreakingChange(p, view) : {breaking: false, reasons: []};
    if (view.phase === "done") {
      const receipt = view.prReceipt;
      if (receipt) {
        const isLive = receipt.mode === "github" && receipt.pr_url;
        const linkMarkup = isLive
          ? `<a href="${esc(receipt.pr_url)}" target="_blank" rel="noopener">Open draft pull request #${esc(receipt.pr_number)} ${icon("external", true)}</a>`
          : `<p class="panel-note">Preview mode (no repository token configured). Ready to branch <code>${esc(receipt.branch)}</code> and update <code>${esc(receipt.file_path)}</code> in <code>${esc(receipt.repository)}</code>.</p>`;
        return `<div class="state-message" data-pr-receipt="${esc(receipt.mode)}"><h3 class="success">${icon("branch")}${isLive ? `Draft pull request #${esc(receipt.pr_number)} opened` : "Pull request proposal prepared"}</h3><p>Branch <code>${esc(receipt.branch)}</code> · file <code>${esc(receipt.file_path)}</code>. Reviewers: ${esc(reviewers.join(", "))}.</p>${linkMarkup}</div>`;
      }
      const branch = view.change === "consumer" ? `consumer/${(cDraft.id || p.id).replace(/_/g, "-")}-1` : `change/${p.id.replace(/_/g, "-")}-1`;
      const extraNote = view.change === "publish"
        ? " Status changes from draft to active on merge."
        : view.change === "consumer"
          ? " Consumer entry is added in Git next to the products on merge; access still goes through the access management system."
          : breakingInfo.breaking
            ? " Owners of the affected downstream products and consumers get the breaking-change notice."
            : "";
      return `<div class="state-message"><h3 class="success">${icon("branch")}Pull request opened</h3><p>Branch ${esc(branch)} and pull request #482 opened in the product repository. Reviewers: ${esc(reviewers.join(", "))}.${extraNote}</p><a href="https://git.example/products/pull/482" target="_blank" rel="noopener">Open pull request #482 ${icon("external", true)}</a></div><p class="panel-note">Simulated change. No repository was changed.</p>`;
    }
    if (["add-port", "product"].includes(view.change)) return ownerChangePanel(p, view, reviewers);
    const properties = view.draft.schema.flatMap(s => s.properties);
    const checklist = view.change === "publish" ? publishChecklist(p) : view.change === "consumer" ? consumerChecklist(cDraft, p) : null;
    const failedChecks = checklist ? checklist.filter(c => !c.ok) : [];
    const canOpenPr = view.change === "publish" ? failedChecks.length === 0 : view.change === "consumer" ? (view.checked && failedChecks.length === 0) : view.checked;
    const publishMarkup = view.change === "publish" ? `<div class="terms"><strong>Publish checklist</strong><p>Publishing makes this draft visible to ${esc(bus[p.tenant].name)} users and changes status to active. Every check must pass.</p></div><ul class="publish-checklist">${checklist.map(item => `<li class="publish-check" data-publish-check="${item.id}" data-check-result="${item.ok ? "pass" : "fail"}"><span class="check-badge ${item.ok ? "pass" : "fail"}">${icon(item.ok ? "check" : "close", true)}${item.ok ? "Pass" : "Fail"}</span><span>${esc(item.label)}</span><small>${esc(item.detail)}</small></li>`).join("")}</ul><p class="panel-note publish-effect"><strong>Effect after merge:</strong> Status becomes active; the product becomes visible to ${esc(bus[p.tenant].name)} users.</p>${failedChecks.length ? `<p class="form-error publish-blocked" role="status">Cannot open pull request: ${failedChecks.length} publish ${failedChecks.length === 1 ? "check failed" : "checks failed"} (${esc(failedChecks.map(c => c.label).join("; "))}).</p>` : `<p class="panel-note" role="status">All ${checklist.length} publish checks passed. Ready to open a pull request.</p>`}` : "";
    const consumerPortId = cDraft.reads?.[0]?.port || p.outputPorts[0].id;
    const consumerMarkup = view.change === "consumer"
      ? `<div class="contract-editor-bar"><div class="segmented" aria-label="Consumer editor mode">${["form", "yaml"].map(mode => `<button data-editor-mode="${mode}" aria-pressed="${view.mode === mode}">${mode === "form" ? "Form" : "YAML"}</button>`).join("")}</div></div>${view.mode === "yaml"
        ? `<label class="field">Consumer entry (YAML)<textarea class="mono" id="change-yaml" rows="18" spellcheck="false">${esc(view.consumerYaml ?? yaml(cDraft))}</textarea></label>`
        : `<label class="field">Service name<input id="consumer-name" value="${esc(cDraft.name)}"></label><label class="field">Consumer ID<input id="consumer-id" value="${esc(cDraft.id)}"></label><label class="field">Kind<select id="consumer-kind">${consumerKinds.map(k => `<option value="${esc(k)}" ${cDraft.kind === k ? "selected" : ""}>${esc(k)}</option>`).join("")}</select></label><label class="field">Owner group<input id="consumer-owner" value="${esc(cDraft.owner_group)}"></label><label class="field">BU<select id="consumer-bu">${data.bus.map(bu => `<option value="${esc(bu.id)}" ${cDraft.bu === bu.id ? "selected" : ""}>${esc(bu.name)}</option>`).join("")}</select></label><label class="field">Service principal<input id="consumer-sp" value="${esc(cDraft.service_principal)}"></label><label class="field">Port read<select id="consumer-port">${p.outputPorts.map(port => `<option value="${esc(port.id)}" ${consumerPortId === port.id ? "selected" : ""}>${esc(port.name)} · v${esc(data.contracts[port.contractId]?.doc.version || port.version)}</option>`).join("")}</select></label><label class="field">Where the output goes<select id="consumer-output">${Object.entries(outputToLabels).map(([val, lbl]) => `<option value="${esc(val)}" ${cDraft.output_to === val ? "selected" : ""}>${esc(lbl)}</option>`).join("")}</select></label><label class="field">Platform<select id="consumer-platform">${platformOrder.map(pl => `<option value="${esc(pl)}" ${cDraft.platform === pl ? "selected" : ""}>${esc(platformLabel(pl))}</option>`).join("")}</select></label><label class="field">Review date<input id="consumer-review-date" type="date" value="${esc(cDraft.review_date)}"></label><label class="field">Status<select id="consumer-status">${["proposed", "active"].map(st => `<option value="${esc(st)}" ${cDraft.status === st ? "selected" : ""}>${esc(st)}</option>`).join("")}</select></label><label class="field">Purpose<textarea id="consumer-purpose" rows="3">${esc(cDraft.purpose)}</textarea></label>`}
      <div class="terms"><strong>Consumer checklist</strong><p>Recorded in Git next to the products. Every check must pass before opening the pull request.</p></div><ul class="publish-checklist" data-consumer-checklist>${checklist.map(item => `<li class="publish-check" data-consumer-check="${item.id}" data-check-result="${item.ok ? "pass" : "fail"}"><span class="check-badge ${item.ok ? "pass" : "fail"}">${icon(item.ok ? "check" : "close", true)}${item.ok ? "Pass" : "Fail"}</span><span>${esc(item.label)}</span><small>${esc(item.detail)}</small></li>`).join("")}</ul>`
      : "";
    let lintMarkup = "";
    if (view.change !== "publish") {
      if (view.checked) {
        if (view.change === "consumer") {
          lintMarkup = failedChecks.length
            ? `<div class="lint-result" role="status"><strong class="critical">Check failed: ${failedChecks.length} ${failedChecks.length === 1 ? "issue" : "issues"}</strong><p>${esc(failedChecks.map(c => c.detail).join(" · "))}</p></div>`
            : `<div class="lint-result" role="status"><strong>Check complete: 0 errors</strong><p>Consumer entry is valid and ready for pull request review.</p></div>`;
        } else if (breakingInfo.breaking) {
          const impact = breakingImpact(p, view);
          const prodItems = impact.downstreamProducts.length
            ? impact.downstreamProducts.map(prod => canBrowse(prod) ? `${esc(prod.name)} (<code>${esc(prod.team.name)}</code>)` : "Restricted product").join("; ")
            : "None declared";
          const consItems = impact.affectedConsumers.length
            ? impact.affectedConsumers.map(c => `${esc(c.name)} · ${esc(c.kind)} (<code>${esc(c.owner_group)}</code>)`).join("; ")
            : "None registered";
          lintMarkup = `<div class="lint-result" data-breaking-change="true" role="status"><strong class="critical">Breaking change detected</strong><p>${esc(breakingInfo.reasons.join("; "))}.</p><ul class="publish-checklist"><li class="publish-check" data-impact="downstream-products"><span class="check-badge fail">${icon("alert", true)}${impact.downstreamProducts.length}</span><span>Downstream products</span><small>${prodItems}</small></li><li class="publish-check" data-impact="affected-consumers"><span class="check-badge fail">${icon("alert", true)}${impact.affectedConsumers.length}</span><span>Affected consumers</span><small>${consItems}</small></li></ul><p class="panel-note">Owners of the listed downstream products and affected consumers get the notice when the pull request opens.</p></div>`;
        } else {
          lintMarkup = `<div class="lint-result" role="status"><strong>Check complete: 0 errors, 1 warning</strong><p>Warning: confirm downstream consumers have reviewed the proposed change.</p></div>`;
        }
      } else {
        lintMarkup = `<p class="panel-note">Check the proposal before opening a pull request.</p>`;
      }
    }
    return `${changeChooser(p, view)}${view.change === "publish" ? publishMarkup : view.change === "consumer" ? consumerMarkup : view.change === "contract" ? `<label class="field">Output port<select id="change-port">${p.outputPorts.map(port => `<option value="${port.id}" ${view.port === port.id ? "selected" : ""}>${esc(port.name)} · /${port.suffix}</option>`).join("")}</select></label><div class="contract-editor-bar"><div class="segmented" aria-label="Contract editor mode">${["form", "yaml"].map(mode => `<button data-editor-mode="${mode}" aria-pressed="${view.mode === mode}">${mode === "form" ? "Form" : "YAML"}</button>`).join("")}</div><label class="button-link excel-import">${icon("file", true)}Import from Excel<input type="file" id="excel-import" accept=".xlsx" class="sr-only"></label></div><div class="contract-start-row"><label class="field">Start a contract · ODCS 3.2.0<select id="contract-import-source"><option value="">Choose a Data Contract CLI source…</option>${contractImportSources.map(src => `<option value="${esc(src.id)}" ${view.importSource === src.id ? "selected" : ""}>${esc(src.label)}</option>`).join("")}</select></label>${view.importCommand ? `<p class="contract-start-cmd" role="status">Command: <code>${esc(view.importCommand)}</code> · Sample draft prefilled below (no command run).</p>` : ""}</div>${view.excelImported ? `<p class="excel-import-notice" role="status">Converted to ODCS 3.2.0 with the Data Contract CLI (<code>datacontract import --format excel</code>); review the result below</p>` : ""}${view.mode === "yaml" ? `<label class="field">ODCS 3.2.0 contract<textarea class="mono" id="change-yaml" rows="18" spellcheck="false">${esc(view.rawYaml ?? yaml(view.draft))}</textarea></label>` : properties.map((prop, i) => `<div class="edit-property"><code>${esc(prop.name)}</code><label>Description<input data-edit-description="${i}" value="${esc(prop.description)}"></label><label>Classification<select data-edit-classification="${i}">${["public", "internal", "confidential", "restricted"].map(value => `<option ${prop.classification === value ? "selected" : ""}>${value}</option>`).join("")}</select></label></div>`).join("")}` : view.change === "contribute" ? `<label class="field">Global domain product<select id="contribution-product">${domainProducts.map(item => `<option value="${item.id}" ${target.id === item.id ? "selected" : ""}>${code(item)} · ${esc(item.name)}</option>`).join("")}</select></label><p class="panel-note">The BU owner and the global domain owner review the part contract and delivery commitment.</p>` : view.change === "promote" ? `<div class="terms"><strong>Global publication</strong><p>The pull request changes the publication to global. Group terms, contracts and browse groups are checked in CI. The Data Office joins the product reviewers.</p><p>Current publication: ${p.publication}.</p></div>` : `<label class="field">Sunset date<input id="sunset-date" type="date" value="${view.sunset ?? "2027-03-31"}"></label><label class="field">Deprecation notice<textarea id="deprecation-notice">${esc(view.notice ?? "Move consumers to the replacement port before the sunset date.")}</textarea></label>`}${lintMarkup}${view.prError ? `<p class="form-error" data-pr-error role="alert">${esc(view.prError)}</p>` : ""}<div class="panel-actions">${view.change !== "publish" ? `<button data-action="lint">${icon("check", true)}Check</button>` : ""}<span class="draft-status" id="draft-status" role="status">${view.savedAt ? `Draft saved ${savedTime(view.savedAt)}` : ""}</span><button class="primary" data-action="open-pr" ${canOpenPr && !view.prBusy ? "" : "disabled"}>${view.prBusy ? "Opening pull request…" : `Open pull request${icon("external", true)}`}</button></div><p class="panel-note">Reviewers: ${esc(reviewers.join(", "))}. A merged pull request changes the product after CI and the release job.</p>`;
  }

  function askPanel(view) {
    return `<h3>Find the right stand.</h3><span class="chat-label">Genie Agent over the registry</span><p class="quiet">Try a question about a product, its contracts or its dependencies. Answers cite the sample registry.</p>${data.ask_examples.map((example, i) => `<button class="example-question" data-example="${i}">${icon("ask", true)}${esc(example.question)}</button>`).join("")}${view.messages.map(message => `<div class="chat-message question"><strong>You</strong><p>${esc(message.question)}</p></div><div class="chat-message"><strong>Marketplace · scripted sample answer</strong><p>${esc(message.answer)}</p><div class="chat-citations">${message.citations.map(id => { const p = byId[id]; return `<a href="#/product/${id}" data-citation>${chip(p)}${esc(p.name)}</a>`; }).join("")}</div></div>`).join("")}<form class="chat-composer" id="ask-form"><label for="ask-question">Ask a question</label><textarea id="ask-question" rows="3" placeholder="What data can help with motor claims?" required></textarea><div class="panel-actions"><button class="primary" type="submit">Ask the marketplace${icon("arrow", true)}</button></div><p class="panel-note">Scripted answers with invented data. No live Genie request is made.</p></form>`;
  }

  function askQuestion(question, exampleIndex) {
    const example = data.ask_examples[exampleIndex ?? (/deliver|their part|missing part/i.test(question) ? 2 : /depend|upstream|downstream|change|reads|graph/i.test(question) ? 1 : 0)];
    state.panel.messages.push({question, answer: example.answer, citations: example.citations});
    renderPanel();
    panel.querySelector(".chat-message.question:last-of-type")?.scrollIntoView({block: "nearest"});
    panel.querySelector("#ask-question")?.focus();
  }

  function submitRequest() {
    const view = state.panel;
    if (!view || view.phase === "submitting") return;
    view.purpose = panel.querySelector("#request-purpose").value;
    view.principal = panel.querySelector("#request-principal").value;
    const forProd = selectedOwnedProduct(view);
    const forConsumer = selectedRegisteredConsumer(view);
    view.servicePrincipal = panel.querySelector("#service-principal")?.value || (forProd ? forProd.runAs : forConsumer ? forConsumer.service_principal : "");
    if (view.purpose.trim().length < 20) {
      view.error = "Describe the purpose in at least 20 characters."; renderPanel(); panel.querySelector("#request-purpose").focus(); return;
    }
    if ((view.principal === "service" || forProd || forConsumer) && !view.servicePrincipal.trim()) {
      view.error = "Enter a service principal identifier."; renderPanel(); panel.querySelector("#service-principal").focus(); return;
    }
    view.error = ""; view.phase = "submitting"; view.sentAt = new Date().toISOString(); renderPanel();
    setTimeout(() => {
      const p = byId[view.product];
      view.phase = p.request_destination ? "done" : "error";
      if (view.phase === "done") {
        let reference = 100000 + Math.floor(Math.random() * 900000);
        const usedReferences = new Set(state.requests.map(request => request.reference));
        while (usedReferences.has("ACCESS-REQ-" + reference)) {
          reference = reference === 999999 ? 100000 : reference + 1;
        }
        view.reference = "ACCESS-REQ-" + reference;
        const principal = (forProd || forConsumer || view.principal === "service") ? view.servicePrincipal.trim() : view.principal;
        const entry = {
          product: p.id,
          ports: p.outputPorts.filter(port => view.ports.has(port.id)).map(port => ({id: port.id, securable: port.securable})),
          principal,
          purpose: view.purpose.trim(),
          sentAt: view.sentAt,
          reference: view.reference
        };
        if (forProd) {
          const prNum = 560 + state.requests.length + 1;
          entry.forProduct = forProd.id;
          entry.forProductName = forProd.name;
          entry.prRef = `PR #${prNum}`;
          entry.prUrl = `https://git.example/products/pull/${prNum}`;
          view.prRef = entry.prRef;
          view.forProductName = forProd.name;
        }
        if (forConsumer) {
          entry.forConsumer = forConsumer.id;
          entry.forConsumerName = forConsumer.name;
          view.forConsumerId = forConsumer.id;
          view.forConsumerName = forConsumer.name;
        }
        state.requests.push(entry);
        writeStore("request_log", state.requests);
        const existingBuyBox = main.querySelector(".product-actions .buy-box");
        if (location.hash === `#/product/${p.id}` && existingBuyBox) existingBuyBox.outerHTML = buyBox(p);
      }
      if (state.panel === view) renderPanel();
      if (location.hash === "#/requests") renderRequests();
      announce(view.phase === "done" ? "Request sent to the access management system." : "This product has no request destination.");
    }, 750);
  }

  function deleteAllAppData() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith("mkt.")) keys.push(key);
      }
      keys.forEach(key => localStorage.removeItem(key));
    } catch { /* ignore */ }
    state.watches = {};
    state.stars = new Set();
    state.drafts = {};
    state.views = [];
    state.defaultView = "";
    state.activeView = "";
    state.requests = [];
    state.productRequests = [];
    state.incidents = [];
    state.dismissedAnnouncements = new Set();
    state.watchingOnly = false;
    state.starsOnly = false;
    state.guideDismissed = false;
    state.confirmingDelete = false;
    if (location.protocol === "http:" || location.protocol === "https:") {
      fetch("api/state", {method: "DELETE"}).catch(() => {});
    }
    syncSavedViews();
    if (location.hash === "#/about") renderAbout();
    announce("All app data deleted from this browser.");
    toast("Your app data was deleted.");
  }

  function startContractFromSource(sourceId) {
    const view = state.panel;
    const src = contractImportSources.find(item => item.id === sourceId);
    if (!view || view.type !== "change" || !src) return;
    const imported = JSON.parse(JSON.stringify(view.draft));
    imported.apiVersion = "v3.2.0";
    if (src.server) imported.servers = [JSON.parse(JSON.stringify(src.server))];
    imported.schema = [{
      name: src.table,
      properties: src.properties.map(prop => ({
        ...prop,
        authoritativeDefinitions: [{type: "glossary", url: "https://glossary.example/term/TERM-001", description: "Core record identifier"}]
      }))
    }];
    view.draft = imported;
    view.rawYaml = `# Prefilled draft via: ${src.command}\n${yaml(imported)}`;
    view.mode = "yaml";
    view.importSource = src.id;
    view.importCommand = src.command;
    view.excelImported = "";
    view.checked = false;
    renderPanel();
    queueDraftSave();
    panel.querySelector("#change-yaml")?.focus();
    announce(`Draft contract prefilled for ${src.label}.`);
  }

  function importExcelContract(file) {
    const view = state.panel;
    if (!view || view.type !== "change") return;
    const imported = JSON.parse(JSON.stringify(view.draft));
    imported.apiVersion = "v3.2.0";
    const table = imported.schema[0];
    if (table && Array.isArray(table.properties)) {
      if (table.properties[0]) {
        table.properties[0].description = `${table.properties[0].description || table.properties[0].name} (imported from ${file.name})`;
      }
      if (!table.properties.some(prop => prop.name === "imported_batch_ref")) {
        const sampleTerm = table.properties[0]?.authoritativeDefinitions?.[0] || {type: "glossary", url: "https://glossary.example/term/TERM-CLM-099", description: "Group term"};
        table.properties.push({
          name: "imported_batch_ref",
          logicalType: "string",
          description: `Batch reference imported from ${file.name}`,
          classification: "internal",
          authoritativeDefinitions: [sampleTerm],
        });
      }
    }
    view.draft = imported;
    view.rawYaml = `# Source: ${file.name} via datacontract import --format excel\n${yaml(imported)}`;
    view.mode = "yaml";
    view.excelImported = file.name;
    view.checked = false;
    renderPanel();
    queueDraftSave();
    panel.querySelector("#change-yaml")?.focus();
    announce("Excel contract converted to ODCS YAML.");
  }

  function rerenderGraph() {
    const p = currentProduct();
    if (!p) return;
    if (location.hash.startsWith("#/graph/")) renderGraph(p.id);
    else { const section = document.querySelector("#product-content"); section.innerHTML = renderGraphBody(p); setupGraph(p); }
  }

  function showTab(tab, focus = false) {
    const available = productTabs(currentProduct());
    if (!available.includes(tab)) return;
    state.tab = tab;
    graphObserver?.disconnect();
    document.querySelectorAll("[data-tab][role='tab']").forEach(el => { const active = el.dataset.tab === tab; el.setAttribute("aria-selected", String(active)); el.tabIndex = active ? 0 : -1; });
    const content = document.querySelector("#product-content");
    const p = currentProduct();
    if (!content || !p) return;
    content.setAttribute("aria-labelledby", `tab-${available.indexOf(tab)}`);
    content.innerHTML = productTab(p);
    if (tab === "Graph") setupGraph(p);
    if (focus) document.querySelector(`[role="tab"][data-tab="${tab}"]`)?.focus();
  }

  const routes = {mine: renderMine, kpis: renderKpisHome, find: renderFind, group: renderGroup, bu: renderBu, product: renderProduct, graph: renderGraph, governance: renderGovernance, guide: renderGuide, about: renderAbout, tasks: renderTasks, requests: renderRequests};

  function renderRoute() {
    closePanel(); closeScopePicker(false); closePersonaPicker(false); tooltip.hidden = true; graphObserver?.disconnect();
    document.querySelector("#toast").hidden = true; clearTimeout(toastTimer);
    state.confirmingDelete = false;
    syncSavedViews(); syncScope(); syncPersonaUI();
    const fallbackRoute = personaById(state.viewRole).home;
    const [route = fallbackRoute, id] = location.hash.replace(/^#\/?/, "").split("/");
    const name = Object.prototype.hasOwnProperty.call(routes, route) ? route : fallbackRoute;
    document.querySelectorAll("[data-nav]").forEach(link => { if (link.dataset.nav === name) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current"); });
    document.querySelector("#rail").classList.remove("menu-open");
    document.querySelector("#menu-button").setAttribute("aria-expanded", "false");
    main.classList.toggle("group-view", name === "group");
    document.title = `${name === "product" ? byId[id]?.name || "Product" : {mine: "My products", kpis: "Marketplace KPIs", find: "Find", group: "Group view", bu: "My BU", graph: "Product graph", governance: "Governance", guide: "Guide", about: "About", tasks: "My tasks", requests: "My requests"}[name]} · Data Marketplace`;
    routes[name](id);
    if (["tasks", "product"].includes(name)) { loadAgentData(); loadIncidents(); }
    if (name === "governance") { loadAuditData(); loadProductRequests(); }
    if (name === "product" && state.tab === "Ports and contracts" && state.highlightedColumn && state.highlightedColumn.productId === id) {
      const targetRow = document.querySelector(`[data-contract-port="${CSS.escape(state.highlightedColumn.portId)}"] [data-contract-column="${CSS.escape(state.highlightedColumn.column)}"]`);
      if (targetRow) {
        targetRow.scrollIntoView({block: "center", behavior: "instant"});
        announce(`Column ${state.highlightedColumn.column} highlighted on port ${state.highlightedColumn.portId}.`);
      }
    } else {
      main.scrollTop = 0;
      window.scrollTo(0, 0);
    }
  }

  function clearFilters() {
    state.query = ""; search.value = ""; state.exhibitor = "All"; state.hall = null; state.aisle = null; state.markedAisle = null; state.selected = null; state.policy = null; state.watchingOnly = false; state.starsOnly = false; state.directorySort = "hall"; state.activeView = "";
    Object.values(state.filters).forEach(set => set.clear());
    syncSavedViews();
    renderFind();
  }

  async function copyText(text, label = "SQL") {
    try { if (!navigator.clipboard) throw new Error("Fallback"); await navigator.clipboard.writeText(text); }
    catch {
      const input = document.createElement("textarea"); input.value = text; input.style.position = "fixed"; input.style.opacity = "0"; document.body.append(input); input.select();
      const copied = document.execCommand("copy"); input.remove();
      if (!copied) { toast("Select and copy the SQL from the contract or KPI preview."); return; }
    }
    toast(`${label} copied to clipboard.`);
  }

  document.addEventListener("click", event => {
    if (state.scopeOpen && !event.target.closest("#scope-picker")) closeScopePicker(false);
    if (state.personaOpen && !event.target.closest("#persona-picker")) closePersonaPicker(false);
    const target = event.target.closest("button, a, [data-row], [data-column-row], [data-scope-option], [data-persona-option], [data-kpi-row]");
    if (!target || target.disabled) return;
    if (target.hasAttribute("data-directory-mode")) {
      const m = target.dataset.directoryMode;
      state.directoryMode = ["columns", "semantic"].includes(m) ? m : "products";
      renderFind();
      document.querySelector(`[data-directory-mode="${state.directoryMode}"]`)?.focus();
      return;
    }
    if (target.hasAttribute("data-incidents-retry")) { loadIncidents(); return; }
    if (target.hasAttribute("data-incident-transition")) {
      transitionIncident(target.dataset.incidentId, target.dataset.incidentTransition, target);
      return;
    }
    if (target.hasAttribute("data-jump-column")) {
      const productId = target.dataset.jumpProduct, portId = target.dataset.jumpPort, column = target.dataset.jumpColumn;
      state.pendingTab = "Ports and contracts";
      state.pendingColumn = {productId, portId, column};
      if (target.tagName !== "A") {
        const nextHash = `#/product/${productId}`;
        if (location.hash === nextHash) renderRoute(); else location.hash = nextHash;
      }
      return;
    }
    if (target.hasAttribute("data-expand-term")) {
      const id = target.dataset.expandTerm;
      state.expandedTerm = state.expandedTerm === id ? "" : id;
      updateTermLookup();
      document.querySelector(`[data-expand-term="${CSS.escape(id)}"]`)?.focus();
      return;
    }
    if (target.hasAttribute("data-agent-retry")) { loadAgentData(); return; }
    if (target.hasAttribute("data-audit-refresh")) { loadAuditData(); return; }
    if (target.hasAttribute("data-agent-decision")) {
      const action = target.dataset.agentDecision, note = target.closest("[data-agent-approval]")?.querySelector('[name="decision_note"]')?.value;
      performAgentAction(target, `agent-writes/${encodeURIComponent(target.dataset.writeId)}/${action}`, note ? {note} : {},
        {approve: "Write approved.", reject: "Write rejected.", hide: "Feedback hidden."}[action], action === "hide" ? "agent-notes-title" : "agent-approvals-title"); return;
    }
    if (target.id === "scope-trigger") { state.scopeOpen ? closeScopePicker(true) : openScopePicker(); return; }
    if (target.hasAttribute("data-scope-option")) { selectScope(target.dataset.scopeOption); return; }
    if (target.id === "persona-trigger") { state.personaOpen ? closePersonaPicker(true) : openPersonaPicker(); return; }
    if (target.hasAttribute("data-persona-option")) { selectPersona(target.dataset.personaOption); return; }
    if (target.hasAttribute("data-kpi-region")) { state.kpiRegion = target.dataset.kpiRegion; renderKpisHome(); document.querySelector(`[data-kpi-region="${state.kpiRegion}"]`)?.focus(); return; }
    if (target.hasAttribute("data-kpi-sort")) { const key = target.dataset.kpiSort; state.kpiSortDirection = state.kpiSortKey === key ? state.kpiSortDirection * -1 : -1; state.kpiSortKey = key; renderKpisHome(); document.querySelector(`[data-kpi-sort="${state.kpiSortKey}"]`)?.focus(); return; }
    if (target.hasAttribute("data-kpi-select")) { state.selectedKpi = target.dataset.kpiSelect; renderKpisHome(); document.querySelector(`[data-kpi-select="${state.selectedKpi}"]`)?.focus(); return; }
    if (target.hasAttribute("data-kpi-row") && !event.target.closest("a")) { state.selectedKpi = target.dataset.kpiRow; renderKpisHome(); document.querySelector(`[data-kpi-select="${state.selectedKpi}"]`)?.focus(); return; }
    if (target.hasAttribute("data-start-tour")) { startTour(target.dataset.startTour); return; }
    if (target.hasAttribute("data-tour-action")) {
      const action = target.dataset.tourAction;
      if (action === "end") { endTour(); return; }
      if (!state.tour) return;
      const tour = guideTours.find(item => item.id === state.tour.id);
      if (action === "next" && tour && state.tour.step < tour.steps.length - 1) { state.tour.step += 1; runTourStep(); }
      else if (action === "back" && state.tour.step > 0) { state.tour.step -= 1; runTourStep(); }
      return;
    }
    if (target.hasAttribute("data-copy")) { copyText(target.dataset.copy, target.dataset.copyLabel); return; }
    if (target.hasAttribute("data-close-panel")) { closePanel(); return; }
    if (target.hasAttribute("data-dismiss-announcement")) {
      const aid = target.dataset.dismissAnnouncement;
      if (aid) {
        state.dismissedAnnouncements.add(aid);
        writeStore("dismissed_announcements", [...state.dismissedAnnouncements]);
        renderRoute();
      }
      return;
    }
    if (target.hasAttribute("data-aisle")) { selectAisle(target.dataset.aisle); return; }
    if (target.hasAttribute("data-star")) { toggleStar(target.dataset.star); return; }
    if (target.hasAttribute("data-watch")) { updateWatch(target.dataset.watch, {enabled: !state.watches[target.dataset.watch]?.enabled}); return; }
    if (target.hasAttribute("data-row") && !event.target.closest("a")) { selectProduct(target.dataset.row, false); return; }
    if (target.hasAttribute("data-tab")) { showTab(target.dataset.tab); return; }
    if (target.hasAttribute("data-yaml")) { const el = document.getElementById(`yaml-${target.dataset.yaml}`); el.hidden = !el.hidden; target.setAttribute("aria-expanded", String(!el.hidden)); return; }
    if (target.hasAttribute("data-tower-region")) { state.towerRegion = target.dataset.towerRegion; updateTowerFilters(); return; }
    if (target.hasAttribute("data-tower-family")) { const fam = target.dataset.towerFamily; if (state.towerFamilies.has(fam)) state.towerFamilies.delete(fam); else state.towerFamilies.add(fam); updateTowerFilters(); return; }
    if (target.hasAttribute("data-tower-bu")) {
      const bu = target.dataset.towerBu;
      state.towerSelection = state.towerSelection?.type === "bu" && state.towerSelection.bu === bu ? null : {type: "bu", bu};
      updateTowerSelection(); return;
    }
    if (target.hasAttribute("data-tower-hall")) {
      const hall = target.dataset.towerHall;
      state.towerSelection = state.towerSelection?.type === "hall" && state.towerSelection.hall === hall ? null : {type: "hall", hall};
      updateTowerSelection(); return;
    }
    if (target.hasAttribute("data-tower-select-tile")) {
      const [hall, bu] = target.dataset.towerSelectTile.split("|");
      state.towerSelection = {type: "tile", hall, bu};
      updateTowerSelection();
      document.querySelector(`.tower-tile[data-matrix-hall="${CSS.escape(hall)}"][data-matrix-bu="${CSS.escape(bu)}"]`)?.scrollIntoView({block: "nearest", inline: "nearest"});
      return;
    }
    if (target.hasAttribute("data-matrix-hall")) {
      if ((event.altKey || event.shiftKey) && target.closest("#group-matrix")) {
        state.towerSelection = {type: "tile", hall: target.dataset.matrixHall, bu: target.dataset.matrixBu};
        updateTowerSelection(); return;
      }
      clearFindState(); state.hall = target.dataset.matrixHall; state.exhibitor = target.dataset.matrixBu; state.scope = "Group"; syncScope(); location.hash = "/find"; return;
    }
    if (target.hasAttribute("data-bu-find")) { clearFindState(); state.scope = target.dataset.buFind; state.exhibitor = state.scope; syncScope(); location.hash = "/find"; return; }
    if (target.hasAttribute("data-policy")) { clearFindState(); state.policy = target.dataset.policy; state.scope = "Group"; syncScope(); location.hash = "/find"; return; }
    if (target.hasAttribute("data-sort")) { state.sortDirection = state.sortKey === target.dataset.sort ? state.sortDirection * -1 : 1; state.sortKey = target.dataset.sort; renderGovernance(); document.querySelector(`[data-sort="${state.sortKey}"]`)?.focus(); return; }
    if (target.hasAttribute("data-analysis")) { const id = target.dataset.analysis; if (state.expandedAnalyses.has(id)) state.expandedAnalyses.delete(id); else state.expandedAnalyses.add(id); renderGovernance(); document.querySelector(`[data-analysis="${id}"]`)?.focus(); return; }
    if (target.hasAttribute("data-task-kind")) { state.taskKind = target.dataset.taskKind; renderTasks(); document.querySelector(`[data-task-kind="${state.taskKind}"]`)?.focus(); return; }
    if (target.hasAttribute("data-task-tab")) { state.pendingTab = target.dataset.taskTab; return; }
    if (target.hasAttribute("data-graph-view")) { state.graphView = target.dataset.graphView === "impact" ? "impact" : "visual"; rerenderGraph(); document.querySelector(`[data-graph-view="${state.graphView}"]`)?.focus(); return; }
    if (target.hasAttribute("data-graph-window")) { state.graphWindow = Number(target.dataset.graphWindow) || 90; rerenderGraph(); document.querySelector(`[data-graph-window="${state.graphWindow}"]`)?.focus(); return; }
    if (target.hasAttribute("data-graph-direction")) { state.graphDirection = target.dataset.graphDirection; rerenderGraph(); return; }
    if (target.hasAttribute("data-graph-depth")) { state.graphDepth = Number(target.dataset.graphDepth); rerenderGraph(); return; }
    if (target.hasAttribute("data-graph-classification")) { const value = target.dataset.graphClassification; if (state.graphClassification.has(value)) state.graphClassification.delete(value); else state.graphClassification.add(value); rerenderGraph(); document.querySelector(`[data-graph-classification="${value}"]`)?.focus(); return; }
    if (target.hasAttribute("data-graph-certification")) { const value = target.dataset.graphCertification; if (state.graphCertification.has(value)) state.graphCertification.delete(value); else state.graphCertification.add(value); rerenderGraph(); document.querySelector(`[data-graph-certification="${value}"]`)?.focus(); return; }
    if (target.hasAttribute("data-graph-select")) { const id = target.dataset.graphSelect; state.graphSelectedNode = state.graphSelectedNode === id ? "" : id; rerenderGraph(); document.querySelector(`[data-graph-select="${id}"]`)?.focus(); return; }
    if (target.hasAttribute("data-editor-mode")) {
      saveEditor();
      if (state.panel.change !== "product" || !state.panel.productError) state.panel.mode = target.dataset.editorMode;
      renderPanel(); queueDraftSave(); return;
    }
    if (target.hasAttribute("data-example")) { const index = Number(target.dataset.example); askQuestion(data.ask_examples[index].question, index); return; }
    if (target.hasAttribute("data-citation")) { closePanel(); return; }
    switch (target.dataset.action) {
      case "product-yaml": {
        const block = document.querySelector("#product-yaml"); block.hidden = !block.hidden;
        target.setAttribute("aria-expanded", String(!block.hidden)); target.innerHTML = `${icon("code", true)}${block.hidden ? "Show" : "Hide"} ODPS YAML`; break;
      }
      case "ask": openPanel("ask"); break;
      case "request": openPanel("request", target.dataset.product || currentProduct(), target.dataset.port); break;
      case "change": openPanel("change", target.dataset.product || currentProduct(), null, target.dataset.change); break;
      case "register-service": openPanel("change", target.dataset.product || currentProduct(), null, "consumer"); break;
      case "clear-filters": clearFilters(); break;
      case "clear-aisle": clearSavedViewSelection(); state.aisle = null; state.markedAisle = null; state.selected = null; renderFind(); break;
      case "show-more": state.directoryLimit += 50; renderFind(false); document.querySelector('[data-action="show-more"]')?.focus(); break;
      case "toggle-filters": state.filtersOpen = !state.filtersOpen; renderFind(); document.querySelector('[data-action="toggle-filters"]')?.focus(); break;
      case "watching-filter": clearSavedViewSelection(); state.watchingOnly = !state.watchingOnly; renderFind(); document.querySelector('[data-action="watching-filter"]')?.focus(); break;
      case "stars-filter": clearSavedViewSelection(); state.starsOnly = !state.starsOnly; renderFind(); document.querySelector('[data-action="stars-filter"]')?.focus(); break;
      case "save-view": state.namingView = true; renderFind(); document.querySelector("#view-name")?.focus(); break;
      case "cancel-save-view": state.namingView = false; state.viewName = ""; state.viewDefault = false; renderFind(); document.querySelector('[data-action="save-view"]')?.focus(); break;
      case "toggle-default-view": toggleDefaultView(); document.querySelector('[data-action="toggle-default-view"]')?.focus(); break;
      case "discard-draft": discardDraft(); break;
      case "port-next": {
        const view = state.panel, p = byId[view.product];
        if (!isOwner(p)) break;
        saveEditor();
        view.portError = portDetailsError(p, view);
        if (!view.portError) view.portStep = 2;
        view.checked = false;
        if (view.portStep === 2 && view.portSource) startPortContract(view.portSource);
        else { renderPanel(); queueDraftSave(); }
        break;
      }
      case "port-back": state.panel.portStep = 1; state.panel.checked = false; renderPanel(); queueDraftSave(); break;
      case "add-support": {
        if (!isOwner(byId[state.panel.product]) || state.panel.change !== "product") break;
        saveEditor(); state.panel.productDraft.support.push({channel: "", url: ""});
        state.panel.productYaml = null; state.panel.checked = false;
        renderPanel(); queueDraftSave();
        panel.querySelector('[data-product-support]:last-of-type')?.focus();
        break;
      }
      case "graph-ports": state.graphPorts = !state.graphPorts; rerenderGraph(); break;
      case "graph-hide-unrelated": state.graphHideUnrelated = !state.graphHideUnrelated; rerenderGraph(); document.querySelector('[data-action="graph-hide-unrelated"]')?.focus(); break;
      case "graph-clear-filters": state.graphHideUnrelated = false; state.graphSelectedNode = ""; state.graphClassification.clear(); state.graphCertification.clear(); rerenderGraph(); break;
      case "export-impact-csv": {
        const p = currentProduct();
        if (!p) break;
        const impact = buildImpactAnalysis(p, graphData(p));
        const csvRows = impact.rows.map(r => [
          r.standCode, r.name, r.kind, r.depth,
          r.affectedColumns.length ? r.affectedColumns.join("; ") : "Port-level",
          r.owner, r.status, r.activity
        ]);
        if (impact.maskedCount) {
          csvRows.push(["", `${impact.maskedCount} hidden local dependent(s) (names masked)`, "Restricted", "", "", "Restricted", "Outside browse scope", ""]);
        }
        downloadCsv(`${p.id}-impact-${state.graphWindow}d.csv`,
          ["Stand code", "Dependent", "Kind", "Hop", "Affected columns", "Owner", "Lineage status", "Activity"], csvRows);
        break;
      }
      case "export-directory-csv": {
        const filterEligible = scoped().filter(matchesFiltersOnly);
        if (state.directoryMode === "columns") {
          const cols = matchingColumns(filterEligible);
          downloadCsv(`marketplace-columns-${state.scope.toLowerCase()}.csv`,
            ["Column", "Business name", "Type", "Semantic type", "Classification", "Product stand", "Product", "Port", "Terms", "Quality"],
            cols.map(c => [c.prop.name, c.prop.businessName || "", c.prop.logicalType || "", c.prop.semanticType || "", c.prop.classification || "", c.standCode, c.p.name, c.port.name, c.defs.map(t => t.id).join("; "), c.quality || ""]));
        } else if (state.directoryMode === "semantic") {
          const q = state.query.trim();
          const key = semanticCacheKey(q);
          const eligibleSet = new Set(filterEligible.map(p => p.id));
          const sem = (agentUi.available && semanticUi.query === key && !semanticUi.error && semanticUi.items.length)
            ? semanticUi.items.map(item => ({p: byId[item.product_id || item.id], score: Number(item.score ?? 0.5), matchedOn: item.matched_on || []})).filter(i => i.p && eligibleSet.has(i.p.id))
            : localSemanticSearch(filterEligible, q);
          downloadCsv(`marketplace-semantic-${state.scope.toLowerCase()}.csv`,
            ["Stand code", "Product ID", "Name", "Domain", "Owner", "Score", "Matched concepts"],
            sem.map(({p, score, matchedOn}) => [code(p), p.id, p.name, p.domain, ownerName(p), score <= 1 ? `${Math.round(score * 100)}%` : score.toFixed(1), matchedOn.join("; ")]));
        } else {
          const found = scoped().filter(matches);
          downloadCsv(`marketplace-products-${state.scope.toLowerCase()}.csv`,
            ["Stand code", "Product ID", "Name", "Domain", "Owner", "Type", "Platform", "Certification", "Status", "SLA"],
            found.map(p => [code(p), p.id, p.name, p.domain, ownerName(p), typeNames[p.type] || p.type, platformLabel(p.platform), p.certification, p.status, p.health.sla]));
        }
        break;
      }
      case "export-coverage-csv": {
        const covRows = data.coverage.by_bu.filter(row => governanceBu(row.bu)).map(row => {
          const total = row.working_tables + row.product_tables;
          const pct = total ? Math.round(row.product_tables / total * 100) : 0;
          return [bus[row.bu]?.name || row.bu, row.working_tables, row.product_tables, `${pct}%`];
        });
        downloadCsv("governance-coverage.csv", ["BU", "Working tables", "In products", "Coverage"], covRows);
        break;
      }
      case "export-analyses-csv": {
        const aRows = data.analyses.map(a => [a.id, a.name, a.scope, a.last_run, a.findings.filter(f => governanceBu(f.bu)).length, a.findings.length]);
        downloadCsv("governance-analyses.csv", ["ID", "Analysis", "Scope", "Last run", "Visible findings", "Group total"], aRows);
        break;
      }
      case "delete-data-ask": state.confirmingDelete = true; renderAbout(); document.querySelector('[data-action="delete-data-confirm"]')?.focus(); break;
      case "delete-data-cancel": state.confirmingDelete = false; renderAbout(); document.querySelector('[data-action="delete-data-ask"]')?.focus(); break;
      case "delete-data-confirm": deleteAllAppData(); break;
      case "request-new-product": openPanel("intake"); break;
      case "dismiss-guide-note": dismissGuideNote(); renderFind(false); break;
      case "tower-clear-selection": state.towerSelection = null; updateTowerSelection(); break;
      case "tower-reset-filters": {
        state.towerRegion = "All"; state.towerFamilies.clear(); state.towerSearch = ""; state.towerHideEmpty = false; state.towerHideEmptyTouched = true;
        const input = document.querySelector("#tower-bu-search"); if (input) input.value = "";
        updateTowerFilters(); break;
      }
      case "tower-open-directory": {
        clearFindState();
        if (target.dataset.dirHall) state.hall = target.dataset.dirHall;
        if (target.dataset.dirBu) state.exhibitor = target.dataset.dirBu;
        state.scope = "Group"; syncScope(); location.hash = "/find"; break;
      }
      case "request-next": state.panel.step = 2; renderPanel(); panel.querySelector("#request-principal")?.focus(); break;
      case "request-back": saveRequest(); state.panel.step = 1; renderPanel(); break;
      case "request-retry": state.panel.phase = "idle"; renderPanel(); break;
      case "lint": {
        saveEditor();
        state.panel.checked = true;
        renderPanel();
        const prod = byId[state.panel.product];
        if (["add-port", "product"].includes(state.panel.change)) {
          const failed = ownerChangeChecklist(prod, state.panel).filter(check => !check.ok).length;
          announce(failed ? `Check failed: ${failed} issues.` : "All 5 proposal checks passed.");
        } else if (state.panel.change === "consumer") {
          const failed = consumerChecklist(state.panel.consumerDraft, prod).filter(c => !c.ok).length;
          announce(failed ? `Check failed: ${failed} issues.` : "Check complete: 0 errors.");
        } else if (detectBreakingChange(prod, state.panel).breaking) {
          announce("Breaking change detected. Affected downstream products and consumers listed.");
        } else {
          announce("Check complete: 0 errors, 1 warning.");
        }
        break;
      }
      case "open-pr": {
        const prod = byId[state.panel.product];
        if (state.tour || state.panel.tourSample || (!isOwner(prod) && state.panel.change !== "contract")) break;
        saveEditor();
        const ready = state.panel.change === "publish"
          ? publishChecklist(prod).every(c => c.ok)
          : ["add-port", "product"].includes(state.panel.change)
            ? (state.panel.checked && ownerChangeChecklist(prod, state.panel).every(check => check.ok))
          : state.panel.change === "consumer"
            ? (state.panel.checked && consumerChecklist(state.panel.consumerDraft, prod).every(c => c.ok))
            : state.panel.checked;
        if (!ready) break;
        if (agentUi.available) {
          submitChangePr(prod, state.panel);
        } else {
          clearTimeout(draftTimer); state.panel.dirty = false; delete state.drafts[state.panel.product]; writeStore("drafts", state.drafts); state.panel.phase = "done"; renderPanel(); announce("Sample pull request 482 opened.");
        }
        break;
      }
      default: break;
    }
  });

  function clearFindState() {
    state.query = ""; search.value = ""; state.hall = null; state.aisle = null; state.markedAisle = null; state.selected = null; state.policy = null; state.exhibitor = "All"; state.watchingOnly = false; state.starsOnly = false; state.directorySort = "hall"; state.directoryMode = "products"; state.namingView = false; state.viewDefault = false; state.activeView = "";
    Object.values(state.filters).forEach(set => set.clear());
  }

  function syncScope() {
    const label = state.scope === "Group" ? "Group" : (bus[state.scope]?.name || state.scope);
    const current = document.querySelector("#scope-current");
    if (current) current.textContent = label;
    if (scopeTrigger) scopeTrigger.dataset.currentScope = state.scope;
    if (state.scopeOpen) {
      scopePopover.querySelectorAll("[data-scope-option]").forEach(el => {
        el.setAttribute("aria-selected", String(el.dataset.scopeOption === state.scope));
      });
    }
  }

  function saveRequest() {
    const view = state.panel;
    if (!view || view.type !== "request") return;
    view.purpose = panel.querySelector("#request-purpose")?.value ?? view.purpose;
    view.principal = panel.querySelector("#request-principal")?.value ?? view.principal;
    view.servicePrincipal = panel.querySelector("#service-principal")?.value ?? view.servicePrincipal;
  }

  function saveEditor() {
    const view = state.panel;
    if (!view || view.type !== "change") return;
    if (view.change === "add-port") {
      if (panel.querySelector("#add-port-name")) {
        const port = view.newPort;
        port.name = panel.querySelector("#add-port-name").value;
        port.kind = panel.querySelector("#add-port-kind").value;
        port.location = panel.querySelector("#add-port-location").value;
        port.server = panel.querySelector("#add-port-server")?.value || port.server;
        port.requestMode = panel.querySelector("#add-port-request-mode").value;
        port.requestUrl = panel.querySelector("#add-port-request-url")?.value ?? port.requestUrl;
        port.requestNote = panel.querySelector("#add-port-request-note")?.value ?? port.requestNote;
      }
      return;
    }
    if (view.change === "product") {
      if (view.mode === "yaml" && panel.querySelector("#change-yaml")) {
        view.productYaml = panel.querySelector("#change-yaml").value;
        try {
          const doc = parseProductYaml(view.productYaml);
          if (!doc.description || typeof doc.description !== "object" || Array.isArray(doc.description) ||
              !doc.team || !Array.isArray(doc.team.members) || !doc.team.members.every(member => member && typeof member === "object") || !Array.isArray(doc.support) ||
              !doc.support.every(item => item && typeof item === "object") || (doc.tags && !Array.isArray(doc.tags))) {
            throw new Error("Keep description, team, support channels and tags in the generated YAML structure.");
          }
          view.productDraft = doc; view.productError = "";
        } catch (error) { view.productError = `YAML could not be read. ${error.message}`; }
      } else if (panel.querySelector("#product-purpose")) {
        const doc = view.productDraft;
        for (const key of ["purpose", "usage", "limitations"]) doc.description[key] = panel.querySelector(`#product-${key}`).value;
        doc.team.name = panel.querySelector("#team-name-field").value;
        let steward = doc.team.members.find(member => member.role === "steward");
        if (!steward) { steward = {role: "steward", username: ""}; doc.team.members.push(steward); }
        steward[Object.hasOwn(steward, "username") ? "username" : "name"] = panel.querySelector("#product-steward").value;
        panel.querySelectorAll("[data-product-support]").forEach(input => { doc.support[Number(input.dataset.productSupport)][input.dataset.supportKey] = input.value; });
        const tags = panel.querySelector("#product-tags").value.split(",").map(tag => tag.trim()).filter(Boolean);
        if (tags.length || Object.hasOwn(doc, "tags")) doc.tags = tags;
        doc.status = panel.querySelector("#product-status").value;
        view.productYaml = null; view.productError = "";
      }
      return;
    }
    const scalar = text => { try { return JSON.parse(text); } catch { return text.replace(/^['"]|['"]$/g, ""); } };
    if (view.change === "consumer") {
      const p = byId[view.product];
      if (!view.consumerDraft) view.consumerDraft = defaultConsumerDraft(p);
      if (view.mode === "yaml" && panel.querySelector("#change-yaml")) {
        view.consumerYaml = panel.querySelector("#change-yaml").value;
        view.consumerYaml.split("\n").forEach(line => {
          const top = line.match(/^(id|name|kind|owner_group|bu|service_principal|purpose|output_to|review_date|status|platform):\s*(.*)$/);
          if (top) view.consumerDraft[top[1]] = scalar(top[2]);
          const readField = line.match(/^\s+(product|port|contract_version):\s*(.*)$/);
          if (readField && view.consumerDraft.reads?.[0]) view.consumerDraft.reads[0][readField[1]] = scalar(readField[2]);
        });
      } else if (panel.querySelector("#consumer-name")) {
        const c = view.consumerDraft;
        c.name = panel.querySelector("#consumer-name")?.value ?? c.name;
        c.id = panel.querySelector("#consumer-id")?.value ?? c.id;
        c.kind = panel.querySelector("#consumer-kind")?.value ?? c.kind;
        c.owner_group = panel.querySelector("#consumer-owner")?.value ?? c.owner_group;
        c.bu = panel.querySelector("#consumer-bu")?.value ?? c.bu;
        c.service_principal = panel.querySelector("#consumer-sp")?.value ?? c.service_principal;
        c.output_to = panel.querySelector("#consumer-output")?.value ?? c.output_to;
        c.platform = panel.querySelector("#consumer-platform")?.value ?? c.platform;
        c.review_date = panel.querySelector("#consumer-review-date")?.value ?? c.review_date;
        c.status = panel.querySelector("#consumer-status")?.value ?? c.status;
        c.purpose = panel.querySelector("#consumer-purpose")?.value ?? c.purpose;
        const selectedPortId = panel.querySelector("#consumer-port")?.value;
        if (selectedPortId && p) {
          const portObj = p.outputPorts.find(pt => pt.id === selectedPortId);
          if (portObj) {
            c.reads = [{product: p.id, port: portObj.id, contract_version: data.contracts[portObj.contractId]?.doc.version || portObj.version}];
          }
        }
        view.consumerYaml = null;
      }
      return;
    }
    if (view.mode === "yaml" && panel.querySelector("#change-yaml")) {
      view.rawYaml = panel.querySelector("#change-yaml").value;
      const properties = view.draft.schema.flatMap(s => s.properties);
      let property, indent = -1;
      view.rawYaml.split("\n").forEach(line => {
        const field = line.match(/^(\s*)(name|description|classification|logicalType):\s*(.*)$/);
        if (!field) return;
        const value = scalar(field[3]);
        if (field[2] === "name") {
          const found = properties.find(p => p.name === value);
          if (found) { property = found; indent = field[1].length; }
        } else if (property && field[1].length === indent) property[field[2]] = value;
      });
    }
    else {
      const properties = view.draft.schema.flatMap(s => s.properties);
      panel.querySelectorAll("[data-edit-description]").forEach(input => { properties[Number(input.dataset.editDescription)].description = input.value; });
      panel.querySelectorAll("[data-edit-classification]").forEach(input => { properties[Number(input.dataset.editClassification)].classification = input.value; });
      view.rawYaml = null;
    }
    view.sunset = panel.querySelector("#sunset-date")?.value ?? view.sunset;
    view.notice = panel.querySelector("#deprecation-notice")?.value ?? view.notice;
  }

  document.addEventListener("change", event => {
    const target = event.target;
    if (target.id === "view-role") {
      applyRole(target.value);
      renderAbout(); document.querySelector("#view-role").focus(); return;
    }
    if (target.id === "saved-views") { restoreView(target.value); return; }
    if (target.id === "directory-sort") { clearSavedViewSelection(); state.directorySort = target.value; renderFind(); document.querySelector("#directory-sort")?.focus(); return; }
    if (target.id === "view-default") { state.viewDefault = target.checked; return; }
    if (target.id === "excel-import") { const file = target.files?.[0]; if (file) importExcelContract(file); return; }
    if (target.id === "contract-import-source") { if (target.value) startContractFromSource(target.value); return; }
    if (target.id === "port-contract-source") { if (target.value) startPortContract(target.value); return; }
    if (target.dataset.watchEvents) {
      const key = target.dataset.watchEvents;
      const events = new Set(state.watches[key]?.events || watchEvents);
      target.checked ? events.add(target.value) : events.delete(target.value);
      updateWatch(key, {enabled: true, events: [...events]}); return;
    }
    if (target.id === "exhibitor-select") { clearSavedViewSelection(); state.exhibitor = target.value; renderFind(); document.querySelector("#exhibitor-select")?.focus(); }
    if (target.dataset.filter) {
      clearSavedViewSelection();
      const set = state.filters[target.dataset.filter]; target.checked ? set.add(target.value) : set.delete(target.value);
      const key = target.dataset.filter; renderFind();
      const checkbox = document.querySelector(`[data-filter="${key}"][value="${target.value}"]`); if (checkbox) { checkbox.closest("details").open = true; checkbox.focus(); }
    }
    if (target.dataset.requestPort) { target.checked ? state.panel.ports.add(target.dataset.requestPort) : state.panel.ports.delete(target.dataset.requestPort); renderPanel(); panel.querySelector(`[data-request-port="${target.dataset.requestPort}"]`)?.focus(); }
    if (target.id === "request-principal") {
      saveRequest();
      if (target.value.startsWith("product:")) {
        state.panel.servicePrincipal = byId[target.value.slice("product:".length)]?.runAs || "";
      } else if (target.value.startsWith("consumer:")) {
        state.panel.servicePrincipal = consumerById[target.value.slice("consumer:".length)]?.service_principal || "";
      } else if (target.value !== "service") {
        state.panel.servicePrincipal = "";
      }
      renderPanel();
      panel.querySelector(target.value === "service" ? "#service-principal" : "#request-principal")?.focus();
    }
    if (target.id === "change-kind") {
      saveEditor();
      const owner = isOwner(byId[state.panel.product]);
      state.panel.change = owner ? target.value : "contract";
      if (["product", "add-port"].includes(state.panel.change)) state.panel.mode = "form";
      state.panel.checked = false; renderPanel(); queueDraftSave();
    }
    if (["add-port-kind", "add-port-server", "add-port-request-mode"].includes(target.id)) {
      saveEditor(); state.panel.checked = false; state.panel.portError = "";
      renderPanel(); panel.querySelector(`#${target.id}`)?.focus(); queueDraftSave();
    }
    if (["consumer-kind", "consumer-bu", "consumer-port", "consumer-output", "consumer-platform", "consumer-review-date", "consumer-status"].includes(target.id)) {
      saveEditor(); state.panel.checked = false; renderPanel(); panel.querySelector(`#${target.id}`)?.focus(); queueDraftSave();
    }
    if (target.id === "contribution-product") { state.panel.domainProduct = target.value; state.panel.checked = false; renderPanel(); queueDraftSave(); }
    if (target.id === "change-port") { state.panel.port = target.value; const p = byId[state.panel.product]; state.panel.draft = JSON.parse(JSON.stringify(data.contracts[p.outputPorts.find(port => port.id === target.value).contractId].doc)); state.panel.rawYaml = null; state.panel.excelImported = ""; state.panel.importSource = ""; state.panel.importCommand = ""; state.panel.checked = false; renderPanel(); queueDraftSave(); }
    if (target.id === "blast-select") { state.graphBlast = target.value; rerenderGraph(); document.querySelector("#blast-select")?.focus(); }
    if (target.id === "audit-filter-action") { auditUi.action = target.value; loadAuditData(); return; }
    if (target.id === "audit-filter-outcome") { auditUi.outcome = target.value; loadAuditData(); return; }
    if (target.id === "tower-hide-empty") { state.towerHideEmptyTouched = true; state.towerHideEmpty = target.checked; updateTowerFilters(); return; }
    if (target.hasAttribute("data-edit-classification")) { state.panel.checked = false; const button = panel.querySelector('[data-action="open-pr"]'); if (button) button.disabled = true; queueDraftSave(); }
  });

  document.addEventListener("input", event => {
    if (event.target.id === "view-name") { state.viewName = event.target.value; event.target.setCustomValidity(""); }
    if (event.target.id === "scope-search") { state.scopeQuery = event.target.value; updateScopeAllList(); }
    if (event.target.id === "tower-bu-search") { state.towerSearch = event.target.value; updateTowerFilters(); }
    if (event.target.id === "term-lookup-input") { state.termLookupQuery = event.target.value; updateTermLookup(); }
  });

  search.addEventListener("input", () => {
    clearSavedViewSelection();
    state.query = search.value;
    if (!location.hash.startsWith("#/find")) location.hash = "/find"; else renderFind();
  });

  panel.addEventListener("input", event => {
    if (state.panel?.type === "change" && state.panel.change !== "publish" && event.target.id !== "excel-import" && event.target.id !== "contract-import-source") {
      state.panel.checked = false;
      state.panel.prError = "";
      const button = panel.querySelector('[data-action="open-pr"]'); if (button) button.disabled = true;
      panel.querySelector(".lint-result")?.remove();
      panel.querySelector("[data-pr-error]")?.remove();
      queueDraftSave();
    }
  });

  async function submitIntake() {
    const view = state.panel;
    if (!view || view.type !== "intake") return;
    const title = panel.querySelector("#intake-title")?.value.trim() || "";
    const business_use_case = panel.querySelector("#intake-use-case")?.value.trim() || "";
    const target_domain = panel.querySelector("#intake-domain")?.value || data.domains[0].hall;
    const target_bu = panel.querySelector("#intake-bu")?.value || data.bus[0].id;
    const required_grain = panel.querySelector("#intake-grain")?.value.trim() || "";
    const freshness_sla = panel.querySelector("#intake-sla")?.value.trim() || "Daily";
    Object.assign(view, {title, business_use_case, target_domain, target_bu, required_grain, freshness_sla, error: ""});
    if (!title || !business_use_case) { view.error = "Title and business use case are required."; renderPanel(); return; }
    const payload = {title, business_use_case, target_domain, target_bu, required_grain, freshness_sla};
    let created;
    if (agentUi.available) {
      try { created = await agentRequest("product-requests", payload); }
      catch (err) { view.error = err.message || "Could not submit request."; renderPanel(); return; }
    } else {
      created = {
        id: `req-${Date.now().toString(36)}`,
        ...payload,
        status: "new",
        github_issue_payload: {
          title: `[Product Request] ${title}`,
          labels: ["product-request", `domain:${target_domain}`, `bu:${target_bu}`],
          body: `## Requested data product\n\n- **Title:** ${title}\n- **Target domain:** \`${target_domain}\`\n- **Target BU:** \`${target_bu}\`\n- **Required grain / metrics:** ${required_grain || "Not specified"}\n- **Desired freshness SLA:** ${freshness_sla}\n\n### Business use case\n${business_use_case}\n`,
        },
        created_at: new Date().toISOString(),
      };
    }
    state.productRequests = [created, ...state.productRequests];
    writeStore("product_requests", state.productRequests);
    view.phase = "done"; view.submitted = created;
    renderPanel();
    if (location.hash === "#/governance") renderGovernance();
    toast("Product request saved");
  }

  async function submitChangePr(prod, view) {
    if (view.prBusy) return;
    view.prBusy = true;
    view.prError = "";
    renderPanel();
    const changeKindMap = {"add-port": "add_port", product: "product_edit"};
    const change_kind = changeKindMap[view.change] || "contract_change";
    const port_id = view.change === "contract" ? view.port : null;
    let patch;
    let rationale;
    let file_path = null;
    let new_content = null;
    if (view.change === "add-port") {
      patch = {change: "add_port", port: {name: view.newPort?.name, kind: view.newPort?.kind, location: view.newPort?.location, server: view.newPort?.server}};
      rationale = `Add output port ${view.newPort?.name || "new port"} to ${prod.name}.`;
    } else if (view.change === "product") {
      patch = {change: "product_edit", status: view.productDraft?.status || prod.status, tags: view.productDraft?.tags || []};
      rationale = `Update product metadata for ${prod.name}.`;
    } else if (view.change === "deprecate") {
      patch = {change: "deprecate", sunset_date: view.sunset || "2027-03-31", notice: view.notice || ""};
      rationale = `Propose deprecation schedule for ${prod.name}.`;
    } else if (view.change === "publish") {
      patch = {change: "publish", target_status: "active"};
      rationale = `Publish ${prod.name} from draft to active.`;
    } else if (view.change === "promote") {
      patch = {change: "promote", publication: "global"};
      rationale = `Promote ${prod.name} to global publication.`;
    } else if (view.change === "contribute") {
      patch = {change: "contribute", domain_product: view.domainProduct || ""};
      rationale = `Contribute ${prod.name} as a BU part to global domain product.`;
    } else if (view.change === "consumer") {
      patch = {change: "consumer", consumer_id: view.consumerDraft?.id || "", name: view.consumerDraft?.name || "", kind: view.consumerDraft?.kind || ""};
      rationale = `Register consumer ${view.consumerDraft?.name || "entry"} for ${prod.name}.`;
    } else {
      const props = (view.draft?.schema || []).flatMap(s => s.properties || []).map(pr => ({
        name: pr.name, description: pr.description || "", classification: pr.classification || "internal"
      }));
      patch = {change: "contract", port_id, properties: props.slice(0, 40)};
      rationale = `Propose ODCS contract update for ${prod.name} (${port_id || "primary port"}).`;
      const portObj = prod.outputPorts.find(pt => pt.id === port_id);
      const cEntry = portObj ? data.contracts[portObj.contractId] : null;
      const srcPath = cEntry?.registry?.source?.path || "";
      const yamlText = view.rawYaml ?? (view.draft ? yaml(view.draft) : "");
      const emailLike = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
      if (yamlText && /^(products|domains)\/[A-Za-z0-9._/-]+\.(ya?ml|json)$/.test(srcPath) && new TextEncoder().encode(yamlText).length <= 16 * 1024 && !emailLike.test(yamlText)) {
        file_path = srcPath;
        new_content = yamlText;
      }
    }
    const payload = {product_id: prod.id, port_id, change_kind, patch, rationale};
    if (file_path && new_content) { payload.file_path = file_path; payload.new_content = new_content; }
    try {
      const receipt = await agentRequest("prs/propose", payload);
      if (!receipt || typeof receipt !== "object" || !receipt.mode || !receipt.branch) {
        throw Error(typeof receipt?.detail === "string" ? receipt.detail : "Pull request could not be created.");
      }
      clearTimeout(draftTimer);
      view.dirty = false;
      view.prBusy = false;
      view.prError = "";
      view.prReceipt = receipt;
      delete state.drafts[prod.id];
      writeStore("drafts", state.drafts);
      view.phase = "done";
      if (state.panel === view) renderPanel();
      announce(receipt.mode === "github" && receipt.pr_number ? `Draft pull request ${receipt.pr_number} opened.` : `Pull request proposal prepared on branch ${receipt.branch}.`);
    } catch (err) {
      view.prBusy = false;
      view.prError = err.message || "Could not propose pull request.";
      if (state.panel === view) {
        renderPanel();
        panel.querySelector("[data-pr-error]")?.focus();
      }
    }
  }

  document.addEventListener("submit", event => {
    if (event.target.id === "save-view-form") { event.preventDefault(); saveView(); }
    if (event.target.id === "request-form") { event.preventDefault(); submitRequest(); }
    if (event.target.id === "intake-form") { event.preventDefault(); submitIntake(); }
    if (event.target.id === "incident-create-form") { event.preventDefault(); submitNewIncident(event.target); }
    if (event.target.id === "ask-form") { event.preventDefault(); const question = panel.querySelector("#ask-question").value.trim(); if (question) askQuestion(question); }
  });

  document.addEventListener("keydown", event => {
    const editing = event.target.matches("input, textarea, select, [contenteditable]");
    if (event.target === personaTrigger && !state.personaOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault(); openPersonaPicker(event.key === "ArrowUp"); return;
    }
    if (state.personaOpen) {
      if (event.key === "Escape") { event.preventDefault(); closePersonaPicker(true); return; }
      const pOpt = event.target.closest("[data-persona-option]");
      if (pOpt) {
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) { event.preventDefault(); movePersonaFocus(pOpt, event.key); return; }
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectPersona(pOpt.dataset.personaOption); return; }
      }
    }
    if (event.target === scopeTrigger && !state.scopeOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault(); openScopePicker(event.key === "ArrowUp"); return;
    }
    if (state.scopeOpen) {
      if (event.key === "Escape") { event.preventDefault(); closeScopePicker(true); return; }
      if (event.target.id === "scope-search") {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          const targetOpt = scopePopover.querySelector("#scope-all-list [role='option']") || scopePopover.querySelector("[role='option']");
          targetOpt?.focus(); return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          const above = [...scopePopover.querySelectorAll('[data-scope-section="group"], [data-scope-section="yours"]')];
          const all = [...scopePopover.querySelectorAll('[role="option"]')];
          (above[above.length - 1] || all[all.length - 1])?.focus(); return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          const first = scopePopover.querySelector("#scope-all-list [data-scope-option]");
          if (first) selectScope(first.dataset.scopeOption); return;
        }
        return;
      }
      const option = event.target.closest("[data-scope-option]");
      if (option) {
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) { event.preventDefault(); moveScopeFocus(option, event.key); return; }
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectScope(option.dataset.scopeOption); return; }
      }
      if (event.target.closest("#scope-picker")) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const options = [...scopePopover.querySelectorAll('[role="option"]')];
          (event.key === "ArrowDown" ? options[0] : options[options.length - 1])?.focus(); return;
        }
        if (event.key === "Backspace") {
          event.preventDefault();
          const input = scopePopover.querySelector("#scope-search");
          if (input) { input.focus(); input.value = input.value.slice(0, -1); state.scopeQuery = input.value; updateScopeAllList(); }
          return;
        }
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          const input = scopePopover.querySelector("#scope-search");
          if (input) { input.focus(); input.value += event.key; state.scopeQuery = input.value; updateScopeAllList(); }
          return;
        }
      }
    }
    if (event.key === "/" && !editing && !state.scopeOpen && !state.personaOpen) { event.preventDefault(); search.focus(); }
    if (event.key === "Escape") {
      tooltip.hidden = true;
      if (state.tour) { endTour(); return; }
      if (state.panel) closePanel();
      else if (state.aisle && location.hash === "#/find") {
        const key = state.aisle; state.aisle = null; state.markedAisle = null; state.selected = null; clearSavedViewSelection(); renderFind();
        document.querySelector(`[data-aisle="${key}"]`)?.focus();
      }
      else if (state.towerSelection && location.hash === "#/group") {
        state.towerSelection = null; updateTowerSelection();
      }
      document.querySelectorAll("details[open]").forEach(el => { el.open = false; el.querySelector("summary")?.focus(); });
      document.querySelector("#rail").classList.remove("menu-open"); document.querySelector("#menu-button").setAttribute("aria-expanded", "false");
    }
    const towerTile = event.target.closest(".tower-tile[data-matrix-hall]");
    if (towerTile && event.key === " ") {
      event.preventDefault();
      state.towerSelection = {type: "tile", hall: towerTile.dataset.matrixHall, bu: towerTile.dataset.matrixBu};
      updateTowerSelection();
      return;
    }
    const stand = event.target.closest("[data-aisle]");
    if (stand) {
      const stands = [...document.querySelectorAll(".hall:not(.is-collapsed) [data-aisle]")];
      if (event.key === "Enter") { event.preventDefault(); selectAisle(stand.dataset.aisle); }
      else if (["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault(); let next;
        if (event.key === "Home") next = stands[0];
        else if (event.key === "End") next = stands[stands.length - 1];
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight") next = stands[(stands.indexOf(stand) + (event.key === "ArrowRight" ? 1 : -1) + stands.length) % stands.length];
        else {
          const r = stand.getBoundingClientRect();
          const candidates = stands.filter(el => { const b = el.getBoundingClientRect(); return event.key === "ArrowDown" ? b.top > r.top + 6 : b.top < r.top - 6; });
          next = candidates.sort((a, b) => { const score = el => { const box = el.getBoundingClientRect(); return Math.abs(box.top - r.top) * 2 + Math.abs(box.left - r.left); }; return score(a) - score(b); })[0] || stand;
        }
        stands.forEach(el => { el.tabIndex = el === next ? 0 : -1; }); next.focus();
      }
    }
    const tab = event.target.closest('[role="tab"]');
    if (tab && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      event.preventDefault(); const available = productTabs(currentProduct()), index = available.indexOf(state.tab);
      showTab(available[event.key === "Home" ? 0 : event.key === "End" ? available.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + available.length) % available.length], true);
    }
    const row = event.target.closest("[data-row]");
    if (row && !event.target.closest("a") && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); if (event.key === "Enter") location.hash = `/product/${row.dataset.row}`; else selectProduct(row.dataset.row, false); }
    const colRow = event.target.closest("[data-column-row]");
    if (colRow && !event.target.closest("a") && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      state.pendingTab = "Ports and contracts";
      state.pendingColumn = {productId: colRow.dataset.jumpProduct, portId: colRow.dataset.jumpPort, column: colRow.dataset.jumpColumn};
      const nextHash = `#/product/${colRow.dataset.jumpProduct}`;
      if (location.hash === nextHash) renderRoute(); else location.hash = nextHash;
    }
  });

  function showTooltip(stand) {
    tooltip.innerHTML = `${hallChip(stand.dataset.hall)}<strong>${esc(stand.dataset.tooltip)}</strong>`;
    tooltip.hidden = false;
    const r = stand.getBoundingClientRect();
    const box = tooltip.getBoundingClientRect();
    tooltip.style.left = `${Math.max(8, Math.min(r.left, innerWidth - box.width - 8))}px`;
    tooltip.style.top = `${r.bottom + box.height + 16 > innerHeight ? r.top - box.height - 8 : r.bottom + 8}px`;
  }
  document.addEventListener("mouseover", event => {
    const stand = event.target.closest("[data-aisle]"); if (stand) showTooltip(stand);
    const node = event.target.closest("[data-node]"); if (node) highlightPath(node.dataset.node, true);
    const cell = event.target.closest("#group-matrix .tower-cell[data-col-hall]");
    if (cell) setTowerCrosshair(cell.dataset.rowBu, cell.dataset.colHall);
    else if (event.target.closest("#group-matrix")) {
      const rh = event.target.closest(".tower-row-head[data-crosshair-bu]");
      const ch = event.target.closest(".tower-col-head[data-crosshair-hall]");
      setTowerCrosshair(rh?.dataset.crosshairBu || "", ch?.dataset.crosshairHall || "");
    }
  });
  document.addEventListener("mouseout", event => {
    if (event.target.closest("[data-aisle]")) tooltip.hidden = true;
    if (event.target.closest("[data-node]")) highlightPath("", false);
    if (event.target.closest("#group-matrix") && !event.relatedTarget?.closest("#group-matrix")) setTowerCrosshair("", "");
  });
  document.addEventListener("focusin", event => {
    const stand = event.target.closest("[data-aisle]"); if (stand) showTooltip(stand);
    const cell = event.target.closest("#group-matrix .tower-cell[data-col-hall]");
    if (cell) setTowerCrosshair(cell.dataset.rowBu, cell.dataset.colHall);
  });
  document.addEventListener("focusout", event => {
    if (event.target.closest("[data-aisle]")) tooltip.hidden = true;
    if (event.target.closest("#group-matrix") && !event.relatedTarget?.closest("#group-matrix")) setTowerCrosshair("", "");
  });
  document.addEventListener("scroll", () => { tooltip.hidden = true; if (state.tour) requestAnimationFrame(() => positionTourCard(false)); }, true);
  const compactTopbar = window.matchMedia("(max-width: 719px)");
  const region = document.querySelector(".region");
  const placeRegion = () => document.querySelector(compactTopbar.matches ? ".rail-bottom" : ".topbar").append(region);
  compactTopbar.addEventListener("change", placeRegion);
  placeRegion();
  document.querySelector("#menu-button").addEventListener("click", () => {
    const open = document.querySelector("#rail").classList.toggle("menu-open"); document.querySelector("#menu-button").setAttribute("aria-expanded", String(open));
  });
  document.querySelector(".skip-link").addEventListener("click", event => { event.preventDefault(); main.focus(); });
  window.addEventListener("hashchange", renderRoute);
  window.addEventListener("beforeunload", flushDraft);
  window.addEventListener("resize", () => { updateGuide(); if (state.tour) positionTourCard(false); });
  syncPersonaUI();
  if (!location.hash || location.hash === "#") history.replaceState(null, "", `#/${personaById(state.viewRole).home}`);
  const initialRoute = location.hash.replace(/^#\/?/, "").split("/")[0] || personaById(state.viewRole).home;
  if (initialRoute === "find" && state.defaultView) {
    const def = state.views.find(view => view.name === state.defaultView);
    if (def) { state.activeView = def.name; applySavedViewState(def); }
  }
  renderRoute();
})();
