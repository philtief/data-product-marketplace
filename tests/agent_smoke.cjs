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
  const indexPattern = `${origin}/index.html*`;
  const apiPattern = new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/(?:agent(?:s|-writes|-audit)|product-requests)(?:[/?].*)?$`);
  const auditRows = [
    {id: "0001-a", time: "2026-12-10T10:00:00+00:00", caller: person, caller_label: label, source_client: "Cursor", action_type: "mcp_tool", tool: "search_columns", product_id: null, port_id: null, argument_hash: "a".repeat(64), outcome: "ok", result_count: 4, duration_ms: 11.2, write_id: null},
    {id: "0002-b", time: "2026-12-10T10:01:00+00:00", caller: person, caller_label: label, source_client: "web-app", action_type: "write_decision", tool: "approve_write", product_id: product, port_id: port, argument_hash: "b".repeat(64), outcome: "ok", result_count: 1, duration_ms: 4.5, write_id: "feedback-approved"},
    {id: "0003-c", time: "2026-12-10T10:02:00+00:00", caller: person, caller_label: label, source_client: "Claude Code", action_type: "mcp_tool", tool: "root_cause_analysis", product_id: "claims_reserving_inputs", port_id: null, argument_hash: "c".repeat(64), outcome: "denied", result_count: 0, duration_ms: 2.1, write_id: null},
  ];
  await page.route(indexPattern, route => route.fulfill({status: 200, contentType: "text/html", body: fs.readFileSync(path.join(root, "prototype/index.html"), "utf8").replace("</head>", '<meta name="marketplace-app" content="true"></head>')}));
  await page.route(apiPattern, async route => {
    const request = route.request(), parsedUrl = new URL(request.url()), pathname = parsedUrl.pathname;
    calls.push({path: pathname, method: request.method(), body: request.postDataJSON()});
    let result;
    if (pathname === "/api/agent-audit") {
      const actionF = parsedUrl.searchParams.get("action_type") || "";
      const outcomeF = parsedUrl.searchParams.get("outcome") || "";
      const entries = auditRows.filter(r => (!actionF || r.action_type === actionF) && (!outcomeF || r.outcome === outcomeF));
      result = {entries, store: "lakebase", scope: "mine", next_cursor: null};
    } else if (pathname === "/api/product-requests") {
      result = {requests: [], scope: "self"};
    } else if (request.method() === "GET") result = {writes: malformedWrites ? null : writes.filter(w => w.status !== "hidden")};
    else {
      const [, , , id, action] = pathname.split("/");
      result = writes.find(w => w.id === id);
      result.status = {approve: "approved", reject: "rejected", hide: "hidden"}[action];
      result.can_hide = result.status === "approved" && result.kind === "feedback";
      result.owner_triage = result.status === "approved" && result.kind === "data_issue";
      result.decided_by = person;
    }
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(result)});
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

    assert(calls.every(c => c.path.startsWith("/api/agent-writes") || c.path.startsWith("/api/agent-audit") || c.path.startsWith("/api/product-requests")), "The page never calls /api/agents.");
  } finally {
    await page.unroute(indexPattern);
    await page.unroute(apiPattern);
    await page.setViewportSize({width: 1440, height: 900});
  }
}

module.exports = {checkAgentStatic, checkAgentHttp};
