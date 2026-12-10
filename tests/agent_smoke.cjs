/* A2 browser coverage: MCP is the interface. All API responses are local fixtures; no live services. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function checkAgentStatic(page, visit, noOverflow) {
  await visit("tasks");
  assert.equal(await page.locator('a[href="#/agents"], [data-nav="agents"]').count(), 0, "No Agents link in the navigation.");
  assert.equal(await page.getByText("Agent cards", {exact: true}).count(), 0);
  assert(await page.getByRole("heading", {name: "Agent approvals", exact: true}).isVisible());
  assert(await page.getByText(/Agent approvals are available when served by the app/).isVisible());
  await noOverflow("Standalone agent approvals");
  await visit("agents");
  assert.equal(await page.getByRole("heading", {name: "Agent cards", exact: true}).count(), 0, "#/agents is not a route.");
  await visit("product/motor_claims_notification");
  await page.getByRole("tab", {name: "Overview", exact: true}).click();
  assert(await page.getByRole("heading", {name: "Notes and feedback", exact: true}).isVisible());
}

async function checkAgentHttp(page, origin, root, artifactDir, noOverflow) {
  const person = "person-a", label = "ada@example.com", product = "motor_claims_notification", port = "notifications", created = "2026-12-01T10:00:00+00:00";
  const payloads = {
    feedback: {kind: "question", message: "Can we compare the monthly totals?"},
    data_issue: {summary: "Freshness check failed", rule_id: "freshness", sample_evidence: "Partition 2026-12-01 is missing"},
    consumer_registration: {consumer_name: "Quality report agent", service_principal: "sp-quality-report", purpose: "Prepare a monthly quality report", output_description: "Internal report"},
  };
  const clients = {feedback: "Claude Desktop", data_issue: "Cursor", consumer_registration: "Internal agent runner"};
  const writes = ["feedback", "data_issue", "consumer_registration"].flatMap(kind => ["pending", "approved"].map(status => ({id: `${kind}-${status}`, kind, status,
    source_client: clients[kind], on_behalf_of: person, ...(kind === "feedback" ? {on_behalf_of_label: label} : {}), product_id: product, port_id: kind === "feedback" ? null : port, payload: payloads[kind], created_at: created,
    decided_at: status === "approved" ? created : null, decided_by: status === "approved" ? person : null, decision_note: null,
    can_hide: status === "approved" && kind === "feedback", owner_triage: status === "approved" && kind === "data_issue"})));
  const calls = [];
  let malformedWrites = false;
  let prErrorDetail = "";
  const incidents = [];
  const indexPattern = `${origin}/index.html*`;
  const apiPattern = new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/(?:agent(?:s|-writes|-audit)|product-requests|incidents|semantic-search|prs/propose)(?:[/?].*)?$`);
  const auditRows = [
    {id: "0001-a", time: "2026-12-10T10:00:00+00:00", caller: person, caller_label: label, source_client: "Cursor", action_type: "mcp_tool", tool: "search_columns", product_id: null, port_id: null, argument_hash: "a".repeat(64), outcome: "ok", result_count: 4, duration_ms: 11.2, write_id: null},
    {id: "0002-b", time: "2026-12-10T10:01:00+00:00", caller: person, caller_label: label, source_client: "web-app", action_type: "write_decision", tool: "approve_write", product_id: product, port_id: port, argument_hash: "b".repeat(64), outcome: "ok", result_count: 1, duration_ms: 4.5, write_id: "feedback-approved"},
    {id: "0003-c", time: "2026-12-10T10:02:00+00:00", caller: person, caller_label: label, source_client: "Claude Code", action_type: "mcp_tool", tool: "root_cause_analysis", product_id: "claims_reserving_inputs", port_id: null, argument_hash: "c".repeat(64), outcome: "denied", result_count: 0, duration_ms: 2.1, write_id: null},
  ];
  await page.route(indexPattern, route => route.fulfill({status: 200, contentType: "text/html", body: fs.readFileSync(path.join(root, "prototype/index.html"), "utf8").replace("</head>", '<meta name="marketplace-app" content="true"></head>')}));
  await page.route(apiPattern, async route => {
    const request = route.request(), parsedUrl = new URL(request.url()), pathname = parsedUrl.pathname;
    const body = request.postData() ? request.postDataJSON() : null;
    calls.push({path: pathname, method: request.method(), body});
    let status = 200;
    let result;
    if (pathname === "/api/agent-audit") {
      const actionF = parsedUrl.searchParams.get("action_type") || "";
      const outcomeF = parsedUrl.searchParams.get("outcome") || "";
      const entries = auditRows.filter(r => (!actionF || r.action_type === actionF) && (!outcomeF || r.outcome === outcomeF));
      result = {entries, store: "lakebase", scope: "mine", next_cursor: null};
    } else if (pathname === "/api/product-requests") {
      result = {requests: [], scope: "self"};
    } else if (pathname === "/api/incidents" && request.method() === "GET") {
      result = {incidents};
    } else if (pathname === "/api/incidents" && request.method() === "POST") {
      status = 201;
      const rec = {
        id: `inc-smoke-${incidents.length + 1}`,
        product_id: body.product_id, port_id: body.port_id || null, source_write_id: null,
        title: body.title, severity: body.severity || "warning", summary: body.summary,
        status: "open", assignee: null, root_cause_category: null, resolution_note: null,
        created_by: person, created_by_label: label, created_at: created, updated_at: created,
      };
      incidents.unshift(rec);
      result = rec;
    } else if (/^\/api\/incidents\/[^/]+\/transition$/.test(pathname) && request.method() === "POST") {
      const incId = pathname.split("/")[3];
      const rec = incidents.find(item => item.id === incId);
      if (!rec) { status = 404; result = {detail: "Unknown incident"}; }
      else {
        rec.status = body.status;
        if (body.assignee !== undefined) rec.assignee = body.assignee;
        if (body.root_cause_category !== undefined) rec.root_cause_category = body.root_cause_category;
        if (body.resolution_note !== undefined) rec.resolution_note = body.resolution_note;
        rec.updated_at = created;
        result = rec;
      }
    } else if (pathname === "/api/semantic-search" && request.method() === "GET") {
      const q = (parsedUrl.searchParams.get("q") || "").toLowerCase();
      if (q.includes("solvency")) {
        result = {
          mode: "conceptual_fallback",
          results: [
            {id: "claims_reserving_inputs", score: 16.2, matched_on: ["reserve", "claims", "solvency"]},
          ],
        };
      } else {
        result = {
          mode: "vector_search",
          query: q,
          results: [
            {id: product, score: 0.94, matched_on: ["motor", "claims", "notification"]},
          ],
        };
      }
    } else if (pathname === "/api/prs/propose" && request.method() === "POST") {
      if (prErrorDetail) {
        result = {detail: prErrorDetail};
      } else {
        status = 201;
        result = {
          mode: "github",
          repository: "example-org/motor-claims",
          base_branch: "main",
          branch: "mkt/motor-claims-notification-a1b2",
          file_path: body.file_path || `products/${body.product_id}/proposals/notifications-contract-change-a1b2.proposal.json`,
          title: `Propose contract update for ${body.product_id}`,
          draft: true,
          pr_number: 712,
          pr_url: "https://git.example/products/pull/712",
        };
      }
    } else if (request.method() === "GET") result = {writes: malformedWrites ? null : writes.filter(w => w.status !== "hidden")};
    else {
      const [, , , id, action] = pathname.split("/");
      result = writes.find(w => w.id === id);
      result.status = {approve: "approved", reject: "rejected", hide: "hidden"}[action];
      result.can_hide = result.status === "approved" && result.kind === "feedback";
      result.owner_triage = result.status === "approved" && result.kind === "data_issue";
      result.decided_by = person;
    }
    await route.fulfill({status, contentType: "application/json", body: JSON.stringify(result)});
  });
  const visit = async route => { await page.goto(`${origin}/index.html?agent-smoke=1#/${route}`); await page.waitForFunction(() => document.querySelector("main h1")); await page.waitForFunction(() => !document.querySelector("[data-agent-loading]")); };
  try {
    // My tasks: approvals show the MCP client and the person, never an agent card or a grant.
    await visit("tasks");
    assert.equal(await page.locator('a[href="#/agents"], [data-nav="agents"], [data-agent-card], [data-agent-register]').count(), 0);
    assert.equal(await page.locator("[data-agent-approval]").count(), 3);
    assert.equal(await page.locator("[data-agent-triage]").count(), 1);
    const triage = await page.locator("[data-agent-triage]").innerText();
    for (const value of [`via ${clients.data_issue} for ${person}`, payloads.data_issue.summary, payloads.data_issue.rule_id, payloads.data_issue.sample_evidence]) assert(triage.includes(value), `Triage shows ${value}`);
    const approval = page.locator('[data-agent-approval="feedback-pending"]');
    const text = await approval.innerText();
    for (const value of [`via ${clients.feedback} for ${label}`, payloads.feedback.message]) assert(text.includes(value), `Approval shows ${value}`);
    assert(!/\bgrant\b/i.test(await page.locator(".agent-approvals").innerText()), "Approvals show no grant id.");
    const registration = await page.locator('[data-agent-approval="consumer_registration-pending"]').innerText();
    for (const value of [`via ${clients.consumer_registration} for ${person}`, ...Object.values(payloads.consumer_registration)]) assert(registration.includes(value), `Registration shows ${value}`);
    await approval.getByLabel("Decision note (optional)").fill("Checked with the contract");
    await approval.getByRole("button", {name: "Approve", exact: true}).focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("[data-agent-approval]").length === 2);
    assert(calls.some(c => c.path.endsWith("/feedback-pending/approve") && c.body.note === "Checked with the contract"));
    await page.locator('[data-agent-approval="data_issue-pending"]').getByRole("button", {name: "Reject", exact: true}).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-agent-approval]").length === 1);
    await noOverflow("Agent approvals");
    await page.evaluate(() => { document.querySelector("#toast").hidden = true; });
    await page.getByRole("heading", {name: "My tasks", exact: true}).scrollIntoViewIfNeeded();
    await page.screenshot({path: path.join(artifactDir, "agent-approvals.png")});
    await page.setViewportSize({width: 390, height: 844});
    await page.getByRole("heading", {name: "My tasks", exact: true}).scrollIntoViewIfNeeded();
    await noOverflow("Phone agent approvals");
    await page.screenshot({path: path.join(artifactDir, "agent-approvals-mobile.png")});
    await page.setViewportSize({width: 1440, height: 900});

    // Product page: approved writes only, each attributed to the MCP client and the person.
    await visit(`product/${product}`);
    await page.getByRole("tab", {name: "Overview", exact: true}).click();
    assert.equal(await page.locator("[data-agent-feedback]").count(), 2, "Pending feedback is absent; the newly approved note is shown.");
    assert((await page.locator('[data-agent-feedback="feedback-approved"]').innerText()).includes(`via ${clients.feedback} for ${label}`));
    await page.locator('[data-agent-feedback="feedback-approved"]').getByRole("button", {name: "Hide", exact: true}).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-agent-feedback]").length === 1);
    assert(calls.some(c => c.path.endsWith("/feedback-approved/hide")));
    await page.locator("[data-agent-feedback]").scrollIntoViewIfNeeded();
    await page.evaluate(() => { document.querySelector("#toast").hidden = true; });
    await noOverflow("Approved agent notes");
    await page.screenshot({path: path.join(artifactDir, "agent-feedback.png")});
    await page.getByRole("tab", {name: "Ports and contracts", exact: true}).click();
    assert.equal(await page.locator("[data-agent-issue]").count(), 1, "Pending and rejected issues are absent from quality.");
    const issue = await page.locator("[data-agent-issue]").innerText();
    for (const value of [`via ${clients.data_issue} for ${person}`, payloads.data_issue.rule_id, payloads.data_issue.sample_evidence]) assert(issue.includes(value), `Issue shows ${value}`);
    await page.locator("[data-agent-issue]").scrollIntoViewIfNeeded();
    await noOverflow("Approved agent issues");
    await page.screenshot({path: path.join(artifactDir, "agent-issues.png")});
    await page.getByRole("tab", {name: "Use", exact: true}).click();
    assert.equal(await page.locator("[data-agent-consumer]").count(), 1, "Pending consumers are absent from Use.");
    const consumer = await page.locator("[data-agent-consumer]").innerText();
    for (const value of ["Agent", `via ${clients.consumer_registration}`, ...Object.values(payloads.consumer_registration)]) assert(consumer.includes(value), `Consumer shows ${value}`);
    assert.equal(await page.locator("[data-agent-consumer] a").count(), 0, "Agent consumers link to no agent card.");
    await page.locator("#use-consumers").scrollIntoViewIfNeeded();
    await noOverflow("Approved agent consumers");
    await page.screenshot({path: path.join(artifactDir, "agent-consumers.png")});
    await page.locator("#use-consumers").getByText(/Registration grants no data access/).waitFor();

    // Approving the last pending registration adds it to Consumers.
    await visit("tasks");
    await page.locator('[data-agent-approval="consumer_registration-pending"]').getByRole("button", {name: "Approve", exact: true}).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-agent-approval]").length === 0);
    await page.getByText("No agent writes are waiting for your approval.").waitFor();
    await visit(`product/${product}`);
    await page.getByRole("tab", {name: "Use", exact: true}).click();
    assert.equal(await page.locator("[data-agent-consumer]").count(), 2, "Approving a registration adds it to Consumers.");

    // Failed loads show an error with a retry, never stale state.
    malformedWrites = true;
    await visit("tasks");
    await page.getByRole("alert").filter({hasText: "Agent data could not be loaded"}).waitFor();
    assert.equal(await page.locator("[data-agent-approval]").count(), 0, "Failed loads do not show stale approvals.");
    await page.screenshot({path: path.join(artifactDir, "agent-approvals-error.png")});
    malformedWrites = false;
    await page.getByRole("button", {name: "Try again", exact: true}).click();
    await page.getByText("No agent writes are waiting for your approval.").waitFor();

    // Governance: durable audit log view, filtering, and CSV/JSON export links.
    await visit("governance");
    await page.waitForFunction(() => document.querySelectorAll("[data-audit-row]").length === 3);
    assert((await page.locator("#governance-audit").innerText()).includes("lakebase"));
    await page.locator("#audit-filter-outcome").selectOption("denied");
    await page.waitForFunction(() => document.querySelectorAll("[data-audit-row]").length === 1);
    const csvHref = await page.locator('[data-audit-export="csv"]').getAttribute("href");
    const jsonHref = await page.locator('[data-audit-export="json"]').getAttribute("href");
    assert(csvHref.includes("outcome=denied") && csvHref.includes("format=csv"));
    assert(jsonHref.includes("outcome=denied") && jsonHref.includes("format=json"));
    await page.locator("#audit-filter-outcome").selectOption("");
    await page.waitForFunction(() => document.querySelectorAll("[data-audit-row]").length === 3);
    await page.locator("#governance-audit").scrollIntoViewIfNeeded();
    await noOverflow("Governance audit log desktop");
    await page.screenshot({path: path.join(artifactDir, "governance-audit.png")});
    await page.setViewportSize({width: 390, height: 844});
    await noOverflow("Governance audit log phone");
    await page.setViewportSize({width: 1440, height: 900});

    // Incidents workbench: create, transition, product summary strip, and resolve.
    await visit("tasks");
    await page.locator("#incident-create-details summary").click();
    await page.locator("#incident-product").selectOption(product);
    await page.locator("#incident-severity").selectOption("critical");
    await page.locator("#incident-title").fill("Daily notifications partition delayed");
    await page.locator("#incident-summary").fill("Freshness SLA exceeded by 45 minutes after upstream feed retry.");
    await page.locator('#incident-create-form button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelectorAll("[data-incident-row]").length === 1);
    assert(calls.some(c => c.path === "/api/incidents" && c.method === "POST" && c.body.product_id === product));
    const incCard = page.locator('[data-incident-row="inc-smoke-1"]');
    assert.equal(await incCard.getAttribute("data-incident-status"), "open");
    await incCard.locator("[data-incident-assignee]").fill("claims-steward");
    await incCard.locator("[data-incident-root-cause]").fill("upstream_delay");
    await incCard.locator('[data-incident-transition="acknowledged"]').click();
    await page.waitForFunction(() => document.querySelector('[data-incident-row="inc-smoke-1"]')?.dataset.incidentStatus === "acknowledged");
    assert(calls.some(c => c.path === "/api/incidents/inc-smoke-1/transition" && c.body.status === "acknowledged" && c.body.assignee === "claims-steward"));
    await page.locator("#incident-workbench").scrollIntoViewIfNeeded();
    await page.evaluate(() => { document.querySelector("#toast").hidden = true; });
    await noOverflow("Incident workbench desktop");
    await page.screenshot({path: path.join(artifactDir, "incident-workbench.png")});
    await page.setViewportSize({width: 390, height: 844});
    await noOverflow("Incident workbench phone");
    await page.setViewportSize({width: 1440, height: 900});

    // Product page shows the active incident strip in Ports and contracts.
    await visit(`product/${product}`);
    await page.getByRole("tab", {name: "Ports and contracts", exact: true}).click();
    await page.locator(`[data-product-incidents="${product}"]`).waitFor();
    assert((await page.locator(`[data-product-incidents="${product}"]`).innerText()).includes("Daily notifications partition delayed"));

    // Resolve the incident on My tasks.
    await visit("tasks");
    const resolveCard = page.locator('[data-incident-row="inc-smoke-1"]');
    await resolveCard.locator("[data-incident-resolution]").fill("Upstream feed replayed and partition verified.");
    await resolveCard.locator('[data-incident-transition="resolved"]').click();
    await page.waitForFunction(() => document.querySelector('[data-incident-row="inc-smoke-1"]')?.dataset.incidentStatus === "resolved");
    assert((await page.locator("[data-incident-count]").innerText()).includes("0 open"));

    // Find: Semantic search mode invokes /api/semantic-search and renders ranked conceptual matches.
    await visit("find");
    await page.locator('[data-directory-mode="semantic"]').click();
    await page.locator("#global-search").fill("car accident reporting");
    await page.waitForFunction(() => document.querySelector('[data-semantic-mode="vector_search"]'));
    assert(calls.some(c => c.path === "/api/semantic-search" && c.method === "GET"));
    assert(await page.locator(`[data-semantic-row="${product}"]`).isVisible());
    assert((await page.locator(`[data-semantic-row="${product}"]`).innerText()).includes("94% match"));
    await noOverflow("Semantic search desktop");
    await page.screenshot({path: path.join(artifactDir, "semantic-search.png")});
    await page.setViewportSize({width: 390, height: 844});
    await noOverflow("Semantic search phone");
    await page.setViewportSize({width: 1440, height: 900});
    await page.locator("#global-search").fill("solvency capital reserve");
    await page.waitForFunction(() => document.querySelector('[data-semantic-mode="conceptual_fallback"]'));
    const fallbackText = await page.locator('[data-semantic-row="claims_reserving_inputs"]').innerText();
    assert(fallbackText.includes("Score 16.2") && !fallbackText.includes("1620%"), "Fallback score renders as Score 16.2, never 1620%.");
    await page.locator('[data-directory-mode="products"]').click();
    await page.locator("#global-search").fill("");

    // UI Contract Editor -> POST /api/prs/propose (error preserves draft; success renders live draft PR receipt).
    await visit(`product/${product}`);
    await page.locator('[data-action="change"]').first().click();
    await page.locator("#side-panel [data-edit-description]").first().fill("Unique notification ID updated for direct PR proposal.");
    await page.locator('#side-panel [data-action="lint"]').click();
    await page.locator("#side-panel .lint-result").waitFor();
    prErrorDetail = "Only a product owner, steward or Data Office member may propose a direct PR";
    await page.locator('#side-panel [data-action="open-pr"]').click();
    await page.locator("#side-panel [data-pr-error]").waitFor();
    assert((await page.locator("#side-panel [data-pr-error]").innerText()).includes("Only a product owner"));
    assert.equal(await page.locator("#side-panel [data-pr-receipt]").count(), 0, "Failed PR keeps draft open.");
    prErrorDetail = "";
    await page.locator('#side-panel [data-action="open-pr"]').click();
    await page.locator('#side-panel [data-pr-receipt="github"]').waitFor();
    assert(calls.some(c => c.path === "/api/prs/propose" && c.method === "POST" && c.body.product_id === product));
    const receiptText = await page.locator('#side-panel [data-pr-receipt="github"]').innerText();
    assert(receiptText.includes("Draft pull request #712 opened"), "Live PR receipt shows PR number.");
    await noOverflow("Served PR receipt desktop");
    await page.screenshot({path: path.join(artifactDir, "pr-propose-served.png")});
    await page.locator('#side-panel [data-close-panel]').click();

    assert(calls.every(c => [
      "/api/agent-writes", "/api/agent-audit", "/api/product-requests",
      "/api/incidents", "/api/semantic-search", "/api/prs/propose",
    ].some(prefix => c.path.startsWith(prefix))), "The page never calls /api/agents.");
  } finally {
    await page.unroute(indexPattern);
    await page.unroute(apiPattern);
    await page.setViewportSize({width: 1440, height: 900});
  }
}

module.exports = {checkAgentStatic, checkAgentHttp};
