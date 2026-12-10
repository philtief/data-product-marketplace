/* Optional browser checks. Uses an installed Playwright and browser; downloads nothing. */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const {checkAgentStatic, checkAgentHttp} = require("./agent_smoke.cjs");

const root = path.resolve(__dirname, "..");
const artifactDir = path.join(__dirname, "artifacts");
fs.rmSync(artifactDir, { recursive: true, force: true });
fs.mkdirSync(artifactDir, { recursive: true });
const imageDir = path.join(root, "docs", "img");
fs.rmSync(imageDir, { recursive: true, force: true });
fs.mkdirSync(imageDir, { recursive: true });
const cached = path.join(os.homedir(), ".npm", "_npx");
const modules = [process.env.PLAYWRIGHT_MODULE, "playwright", ...(fs.existsSync(cached) ? fs.readdirSync(cached).map(name => path.join(cached, name, "node_modules", "playwright")) : [])].filter(Boolean);
let playwright;
for (const name of modules) {
  try { playwright = require(name); break; } catch { /* Try the next installed location. */ }
}
assert(playwright, "Install Playwright locally or set PLAYWRIGHT_MODULE to an installed module.");
let executablePath = process.env.PROTOTYPE_BROWSER || playwright.chromium.executablePath();
if (!fs.existsSync(executablePath) && process.platform === "darwin") {
  const cache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  const names = fs.existsSync(cache) ? fs.readdirSync(cache).filter(name => name.startsWith("chromium_headless_shell-")).sort() : [];
  executablePath = names.map(name => path.join(cache, name, "chrome-headless-shell-mac-arm64", "chrome-headless-shell")).find(name => fs.existsSync(name));
}
assert(executablePath && fs.existsSync(executablePath), "Set PROTOTYPE_BROWSER to an installed Chromium executable.");
const flags = process.platform === "darwin" ? ["--single-process", "--no-zygote", "--in-process-gpu", "--disable-gpu", "--disable-crash-reporter", "--enable-features=NetworkServiceInProcess"] : [];

async function serve() {
  const server = spawn("python3", ["-m", "http.server", "0", "--bind", "127.0.0.1", "--directory", path.join(root, "prototype")], { env: { ...process.env, PYTHONUNBUFFERED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  const url = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Local HTTP server did not start.")), 5000);
    server.stdout.on("data", chunk => { output += chunk; const match = output.match(/port (\d+)/); if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); } });
    server.stderr.on("data", chunk => { output += chunk; });
    server.on("exit", code => { clearTimeout(timer); reject(new Error(`HTTP server exited ${code}: ${output}`)); });
  });
  return { server, url };
}

async function checkAgentFeatures(page, visit, noOverflow) {
  await visit("product/motor_claims_notification");
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  const sections = page.locator("[data-agent-port]");
  assert.equal(await sections.count(), 4, "Each output port shows what agents receive.");
  const names = ["search_products", "search_columns", "get_product", "get_port_contract", "get_context_pack", "get_graph", "get_quality", "get_access_path", "list_domains", "list_terms", "get_term_context", "root_cause_analysis"];
  for (const section of await sections.all()) {
    assert(await section.getByRole("heading", { name: "For agents", exact: true }).isVisible());
    for (const name of names) assert((await section.locator(".agent-tools").innerText()).includes(name));
    assert((await section.locator("[data-agent-endpoint]").innerText()).includes("/mcp"));
    const port = await section.getAttribute("data-agent-port");
    const expected = await page.evaluate(port => window.MKT_CONTEXT_PACK(window.MKT_DATA, "motor_claims_notification", port), port);
    const toggle = section.locator("summary");
    await toggle.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    assert(await toggle.evaluate(el => document.activeElement === el), "The JSON disclosure is in the keyboard tab order.");
    await page.keyboard.press("Enter");
    assert(await section.locator("details").evaluate(el => el.open));
    assert.deepEqual(JSON.parse(await section.locator("[data-agent-json]").innerText()), expected);
    assert((await section.innerText()).includes(expected.quality.latest.status));
    assert((await section.innerText()).includes(expected.sources.contract.commit));
    await page.keyboard.press("Tab");
    assert(await section.locator("[data-agent-json]").evaluate(el => document.activeElement === el), "The JSON can be scrolled with the keyboard.");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    assert(!(await section.locator("details").evaluate(el => el.open)));
  }
  const first = sections.first();
  await first.scrollIntoViewIfNeeded();
  await noOverflow("Agent context summary");
  await first.screenshot({path: path.join(artifactDir, "for-agents.png")});
  await page.setViewportSize({width: 390, height: 844});
  await first.getByRole("heading", {name: "For agents", exact: true}).scrollIntoViewIfNeeded();
  await noOverflow("Phone agent context summary");
  await page.screenshot({path: path.join(artifactDir, "for-agents-mobile.png")});
  await first.locator("summary").focus();
  await page.keyboard.press("Enter");
  await first.locator("summary").scrollIntoViewIfNeeded();
  await noOverflow("Phone agent context JSON");
  await page.screenshot({path: path.join(artifactDir, "for-agents-json-mobile.png")});
  await page.setViewportSize({width: 1440, height: 900});
}

async function checkTask19Features(page, visit, panel, noOverflow) {
  await page.setViewportSize({ width: 1440, height: 1250 });
  await visit("mine");
  const owned = page.locator('[data-owned-product="motor_claims_notification"]');
  for (const row of await page.locator("[data-owned-product]").all()) {
    assert.equal(await row.getByRole("button", { name: "Propose a change", exact: true }).count(), 1);
    assert.equal(await row.getByRole("button", { name: "Add an output port", exact: true }).count(), 1);
  }
  await owned.getByRole("button", { name: "Add an output port", exact: true }).click();
  assert.equal(await panel.locator("#change-kind").inputValue(), "add-port");
  assert((await panel.locator(".panel-product").innerText()).includes("Motor claims notification"));
  const originalPorts = await page.evaluate(() => window.MKT_DATA.products.find(p => p.spec.id === "motor_claims_notification").spec.outputPorts.length);
  for (const [kind, suffix] of [["table", "p3"], ["view", "p3"], ["metric_view", "k2"], ["volume", "f1"], ["model", "a2"], ["share", "p3"], ["topic", "p3"], ["external", "p3"]]) {
    await panel.locator("#add-port-kind").selectOption(kind);
    assert((await panel.locator("#new-port-code").innerText()).includes(suffix), `${kind} gets the next free ${suffix[0]} suffix: ${await panel.locator("#new-port-code").innerText()}`);
  }
  assert(await panel.locator("#add-port-server").isVisible(), "An external port asks for its server type.");
  await panel.locator("#add-port-server").selectOption("snowflake");
  await panel.locator("#add-port-kind").selectOption("metric_view");
  await panel.locator("#add-port-name").fill("Channel KPIs");
  await panel.locator("#add-port-location").fill("bu_a_global.motor_claims_notification.channel_kpis");
  await panel.locator("#add-port-request-mode").selectOption("request");
  await panel.locator('[data-action="port-next"]').click();
  assert(await panel.locator('[data-action="open-pr"]').isDisabled());
  await panel.locator("#port-contract-source").selectOption("unity");
  assert((await panel.locator(".contract-start-cmd").innerText()).includes("datacontract import --format unity"));
  const files = panel.locator(".change-files");
  assert.equal(await files.locator(".change-file").count(), 2);
  const contractText = await panel.locator("#new-port-contract").innerText();
  assert(contractText.startsWith('apiVersion: "v3.2.0"'));
  assert(contractText.includes('semanticType: "measure"') && contractText.includes('semanticType: "dimension"'));
  const specText = await panel.locator("#new-port-spec").innerText();
  for (const value of ['outputPorts:', 'id: "channel_kpis"', 'type: "metricViews"', 'value: "k2"', 'motor_claims_notification-channel_kpis']) assert(specText.includes(value), value);
  assert((await panel.locator("[data-new-port]").innerText()).includes('id: "channel_kpis"'));
  assert((await files.innerText()).includes("products/motor_claims_notification/contracts/channel_kpis.odcs.yaml"));
  assert((await files.innerText()).includes("bu-a-data-products"));
  const positions = await files.locator(".change-file").evaluateAll(els => els.map(el => ({ x: el.getBoundingClientRect().x, y: el.getBoundingClientRect().y })));
  assert(positions[1].x > positions[0].x && Math.abs(positions[1].y - positions[0].y) < 2, "The two repository files sit side by side on desktop.");
  await panel.getByRole("button", { name: "Check", exact: true }).click();
  assert.equal(await panel.locator('[data-owner-check][data-check-result="pass"]').count(), 5);
  assert(await panel.locator('[data-action="open-pr"]').isEnabled());
  assert((await panel.innerText()).includes("A merged pull request changes the product after CI and the release job."));
  const highlightedPort = await panel.locator("[data-new-port]").evaluate(el => {
    const port = el.getBoundingClientRect(), file = el.closest("pre").getBoundingClientRect();
    return port.top >= file.top && port.top < file.bottom;
  });
  assert(highlightedPort, "The new ODPS output port is in view in its file preview.");
  await panel.locator('[data-action="open-pr"]').scrollIntoViewIfNeeded();
  await noOverflow("Add output port");
  await page.screenshot({ path: path.join(artifactDir, "add-port.png") });
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("mkt.drafts") || "{}").motor_claims_notification?.portContract?.apiVersion === "v3.2.0");
  await page.keyboard.press("Escape");
  await page.reload();
  await page.locator('[data-owned-product="motor_claims_notification"]').getByRole("button", { name: "Add an output port", exact: true }).click();
  assert((await panel.locator(".draft-restored").innerText()).includes("Draft restored"));
  assert.equal(await panel.locator("#new-port-contract").innerText(), contractText);
  assert(await panel.locator('[data-action="open-pr"]').isDisabled(), "Restored drafts need fresh checks.");
  assert.equal(await page.evaluate(() => window.MKT_DATA.products.find(p => p.spec.id === "motor_claims_notification").spec.outputPorts.length), originalPorts, "The proposal does not add a live port.");

  // Each starter supplies an ODCS 3.2.0 draft. The template is pinned in the group repository.
  for (const source of ["snowflake", "sql", "template"]) {
    await panel.locator("#port-contract-source").selectOption(source);
    assert((await panel.locator("#new-port-contract").innerText()).startsWith('apiVersion: "v3.2.0"'));
    await panel.getByRole("button", { name: "Check", exact: true }).click();
    assert(await panel.locator('[data-action="open-pr"]').isEnabled());
  }
  assert((await panel.innerText()).includes("group-data-products") && (await panel.innerText()).includes("templates/odcs-v3.2.0.yaml"));
  await panel.locator("#change-kind").selectOption("product");
  const limitations = "Daily refresh at 05:00 UTC. Incomplete notifications may change within 48 hours.";
  await panel.locator("#product-limitations").fill(limitations);
  await panel.locator("#product-tags").fill("claims, daily_refresh");
  await panel.getByRole("button", { name: "YAML", exact: true }).click();
  const productYaml = await panel.locator("#change-yaml").inputValue();
  assert(productYaml.includes(limitations) && productYaml.includes('"daily_refresh"'));
  await panel.locator("#change-yaml").fill(productYaml.replace("05:00 UTC", "04:00 UTC"));
  await panel.getByRole("button", { name: "Form", exact: true }).click();
  assert.equal(await panel.locator("#product-limitations").inputValue(), limitations.replace("05:00 UTC", "04:00 UTC"));
  await panel.locator("#product-limitations").fill("");
  await panel.getByRole("button", { name: "Check", exact: true }).click();
  assert(await panel.locator('[data-action="open-pr"]').isDisabled(), "Missing required details fail the checklist.");
  assert.equal(await panel.locator('[data-owner-check="mandatory"][data-check-result="fail"]').count(), 1);
  await panel.locator("#product-limitations").fill(limitations);
  await page.keyboard.press("Escape");
  await page.reload();
  await page.locator('[data-owned-product="motor_claims_notification"]').getByRole("button", { name: "Propose a change", exact: true }).click();
  assert.equal(await panel.locator("#change-kind").inputValue(), "product");
  assert.equal(await panel.locator("#product-limitations").inputValue(), limitations);
  await panel.getByRole("button", { name: "YAML", exact: true }).click();
  await panel.locator("#change-yaml").fill("description:\n  limitations: [broken");
  await panel.getByRole("button", { name: "Check", exact: true }).click();
  assert(await panel.locator('[data-action="open-pr"]').isDisabled(), "Invalid YAML cannot pass the checklist.");
  await panel.locator("#change-yaml").fill(productYaml);
  await panel.getByRole("button", { name: "Check", exact: true }).click();
  assert.equal(await panel.locator('[data-owner-check][data-check-result="pass"]').count(), 5);
  assert(await panel.locator('[data-action="open-pr"]').isEnabled());
  await noOverflow("Edit product details");
  await page.screenshot({ path: path.join(artifactDir, "edit-product.png") });

  await page.setViewportSize({ width: 390, height: 844 });
  await noOverflow("Phone product editor");
  await panel.locator("#change-kind").selectOption("add-port");
  await noOverflow("Phone output-port files");
  const phoneFiles = await panel.locator(".change-file").evaluateAll(els => els.map(el => el.getBoundingClientRect().y));
  assert(phoneFiles[1] > phoneFiles[0], "File previews stack on a phone.");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await visit("product/motor_claims_notification");
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Add an output port", exact: true }).count(), 1);
  await page.getByRole("button", { name: "Add an output port", exact: true }).click();
  assert.equal(await panel.locator("#change-kind").inputValue(), "add-port");
  await page.keyboard.press("Escape");
  await visit("product/claims_payments_ledger");
  assert.equal(await page.getByRole("button", { name: "Propose a change", exact: true }).count(), 0);
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Add an output port", exact: true }).count(), 0);
  await page.getByRole("button", { name: "Propose a change as a consumer", exact: true }).click();
  assert.deepEqual(await panel.locator("#change-kind option").allTextContents(), ["Propose a change as a consumer"]);
  assert((await panel.innerText()).includes("owner reviews"));
  await page.keyboard.press("Escape");
  await visit("guide");
  assert((await page.locator('[data-guide-intro="owner"]').innerText()).includes("Add an output port: choose the kind, point it at the data, start its contract, open the pull request."));
  await page.evaluate(() => localStorage.removeItem("mkt.drafts"));
  await page.reload();
}

async function checkTask17Features(page, visit, noOverflow) {
  await page.setViewportSize({ width: 1440, height: 1250 });
  await visit("product/motor_claims_notification");
  const repositoryCount = await page.evaluate(() => window.MKT_DATA.repositories?.length);
  assert.equal(repositoryCount, 13, "The repository index includes the group and all 12 BUs.");
  assert.equal(await page.locator(".region small").innerText(), `Registry refreshed 10:42 · ${repositoryCount} repositories`);
  await page.getByRole("tab", { name: "Versions", exact: true }).click();
  assert.equal(await page.locator("#product-source").count(), 1, "Versions must show the spec and contract sources.");
  const sourceText = await page.locator("#product-source").innerText();
  for (const text of ["Source", "bu-a-data-products", "products/motor_claims_notification/odps.yaml", "products/motor_claims_notification/contracts/notifications.odcs.yaml"]) {
    assert(sourceText.includes(text), `Versions source missing ${text}`);
  }
  const sources = await page.evaluate(() => {
    const p = window.MKT_DATA.products.find(p => p.spec.id === "motor_claims_notification");
    return [p.registry.source, ...p.spec.outputPorts.map(port => window.MKT_DATA.contracts[port.contractId].registry.source)];
  });
  for (const source of sources) {
    assert(sourceText.includes(source.path) && sourceText.includes(source.commit), `Missing provenance for ${source.path}`);
  }
  assert((await page.locator("#open-prs").innerText()).includes("#542"), "Versions keeps the open pull requests.");
  await noOverflow("Versions source");
  await page.screenshot({ path: path.join(artifactDir, "versions-source.png") });

  await page.setViewportSize({ width: 1440, height: 1250 });
  await visit("product/claims_notification_group");
  await page.getByRole("tab", { name: "Parts", exact: true }).click();
  for (const [bu, status, label] of [["BU-A", "due", "Due"], ["BU-B", "conforms", "Conforms"], ["BU-D", "fails", "Fails"]]) {
    const row = page.locator(`.parts-table [data-part="${bu}"]`);
    assert((await row.innerText()).includes("Implements "), `${bu} must name the implemented group part contract.`);
    assert((await row.locator(`[data-conformance="${status}"]`).innerText()).includes(label));
  }
  assert((await page.locator('.parts-table [data-part="BU-A"]').innerText()).includes("2.1.0"), "Due names the current group version.");
  assert((await page.locator('.parts-table [data-part="BU-D"]').innerText()).includes("Missing required column notification_timestamp"));
  const groupContract = page.locator('.parts-table [data-part="BU-A"] .group-part-contract');
  await groupContract.locator("summary").click();
  assert((await groupContract.locator("pre").innerText()).includes('kind: "DataContract"'), "The group part contract is viewable as ODCS.");
  assert((await groupContract.locator("pre").innerText()).includes('version: "2.0.0"'), "The implemented older group version remains viewable.");
  await groupContract.locator("summary").click();
  await noOverflow("Parts conformance");
  assert(await page.locator(".part-contract summary").evaluateAll(els => els.every(el => getComputedStyle(el).listStyleType === "none" && el.querySelector('svg use[href="#i-chevron"]'))), "Part disclosures use the app chevron.");
  assert(await page.locator(".parts-table tbody th").evaluateAll(els => els.every(el => getComputedStyle(el).backgroundColor === "rgb(255, 255, 255)")), "Parts BU cells use neutral plates; source stand codes carry the hall.");
  await checkStandHeaderMetadata(page);
  await page.screenshot({ path: path.join(artifactDir, "parts-conformance.png") });

  await visit("bu/BU-A");
  const contribution = page.locator(".contributions tbody tr").filter({ hasText: "Claims notification, group view" });
  assert((await contribution.innerText()).includes("Due") && (await contribution.innerText()).includes("2.1.0"));
  await contribution.locator('[data-task-tab="Parts"]').click();
  await page.getByRole("tab", { name: "Parts", exact: true }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Parts", exact: true }).getAttribute("aria-selected"), "true");

  await visit("tasks");
  const ownTasks = await page.evaluate(() => window.MKT_DATA.tasks.filter(t => t.contract_id && window.MKT_DATA.meta.user.groups.includes(t.group)));
  assert(ownTasks.some(t => t.conformance === "due") && ownTasks.some(t => t.conformance === "fails"), "The signed-in BUs have both update and repair examples.");
  for (const task of ownTasks) {
    const row = page.locator(`[data-task-contract="${task.contract_id}"]`);
    assert.equal(await row.count(), 1);
    assert((await row.innerText()).includes(task.summary));
  }
  assert.equal(await page.locator('[data-task-contract="claims_notification_group-bu-d-part"]').count(), 0, "Other BUs' conformance tasks stay hidden.");
  const originalUser = await page.evaluate(() => window.MKT_DATA.meta.user);
  await page.evaluate(() => {
    window.MKT_DATA.meta.user.groups = ["bu_d_users"];
    window.MKT_DATA.meta.user.bus = ["BU-D"];
    location.hash = "#/find";
  });
  await page.getByRole("heading", { name: "Find a data product", exact: true }).waitFor();
  await page.locator('[data-nav="tasks"]').click();
  const failingTask = page.locator('[data-task-contract="claims_notification_group-bu-d-part"]');
  assert((await failingTask.innerText()).includes("Fix") && (await failingTask.innerText()).includes("notification_timestamp"));
  await failingTask.locator('[data-task-tab="Parts"]').click();
  await page.getByRole("tab", { name: "Parts", exact: true }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Parts", exact: true }).getAttribute("aria-selected"), "true");
  await page.evaluate(user => Object.assign(window.MKT_DATA.meta.user, user), originalUser);

  await page.setViewportSize({ width: 1440, height: 1050 });
  await visit("governance");
  const repositories = await page.evaluate(() => window.MKT_DATA.repositories);
  assert.equal(await page.locator("#governance-repositories tbody tr").count(), repositories.length);
  for (const repo of repositories) {
    const row = page.locator(`[data-repository="${repo.id}"]`);
    const text = await row.innerText();
    for (const value of [repo.id, repo.head_commit, repo.last_sync_at]) assert(text.includes(value), `Repository row missing ${value}`);
    const count = await page.evaluate(id => window.MKT_DATA.products.filter(p => p.registry.source.repository === id).length, repo.id);
    assert.equal(await row.locator(".repository-products").innerText(), String(count));
    assert(text.includes(repo.last_arrival === "push" ? "Release-job push" : "Nightly pull"));
    if (repo.failed_push_at) assert(text.includes(repo.failed_push_at) && text.includes("Repaired"), "A repaired push must show both times in its one repository row.");
  }
  await page.locator("#governance-repositories").evaluate(el => el.scrollIntoView({ block: "start" }));
  await noOverflow("Governance repositories");
  await page.screenshot({ path: path.join(artifactDir, "governance-repositories.png") });

  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ["Versions", "Parts"]) {
    await visit("product/claims_notification_group");
    await page.getByRole("tab", { name: tab, exact: true }).click();
    await noOverflow(`Phone ${tab}`);
  }
  await visit("governance");
  await noOverflow("Phone repositories");
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function graphStaysInCanvas(page) {
  await page.waitForFunction(() => document.querySelectorAll(".graph-edges path").length > 0);
  const problems = await page.evaluate(() => {
    const svg = document.querySelector(".graph-edges");
    const issues = [];
    if (getComputedStyle(svg).overflow !== "hidden") issues.push("SVG is not clipped");
    for (const edge of svg.querySelectorAll("path")) {
      for (let i = 0; i <= 40; i++) {
        const point = edge.getPointAtLength(edge.getTotalLength() * i / 40);
        if (point.x < 0 || point.y < 0 || point.x > svg.clientWidth || point.y > svg.clientHeight) {
          issues.push(`${edge.dataset.edgeFrom} → ${edge.dataset.edgeTo} leaves the canvas`);
          break;
        }
      }
      const target = document.querySelector(`[data-node="${edge.dataset.edgeTo}"]`);
      if (target?.dataset.direction === "down") {
        const end = edge.getPointAtLength(edge.getTotalLength());
        if (Math.abs(end.x - (target.getBoundingClientRect().left - svg.getBoundingClientRect().left)) > 1) issues.push("Downstream edge misses the node's left edge");
      }
    }
    return issues;
  });
  assert.deepEqual(problems, [], "Graph edges must stay inside the canvas and enter downstream nodes on the left.");
}

async function checkAppState(page, visit, panel, selectScope) {
  const product = "motor_claims_notification";
  await visit(`product/${product}`);
  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  let headerWatch = page.locator(`[data-watch="${product}"]`);
  assert.equal(await headerWatch.innerText(), "Watch");
  const headerMenu = page.locator(`[data-watch-target="${product}"]`);
  await headerMenu.locator("summary").click();
  assert.equal(await headerMenu.locator('input:checked').count(), 4, "All watch events start enabled.");
  assert.equal(await headerMenu.locator(".watch-hint").count(), 0, "A BU A reader must not see the non-reader hint.");
  await headerWatch.click();
  await headerMenu.getByLabel("SLA breach", { exact: true }).uncheck();
  await page.reload();
  await page.waitForFunction(() => document.querySelector(".product-heading"));
  headerWatch = page.locator(`[data-watch="${product}"]`);
  assert.equal(await headerWatch.innerText(), "Watching");
  await headerMenu.locator("summary").click();
  assert.equal(await headerMenu.locator('input:checked').count(), 3, "Watch event choices survive reload.");
  await headerMenu.locator("summary").click();
  await page.locator(`[data-watch="${product}/notifications"]`).click();
  await headerWatch.click();
  await visit("find");
  await page.getByRole("button", { name: "Watching", exact: true }).click();
  assert.deepEqual(await page.locator("[data-row]").evaluateAll(rows => rows.map(row => row.dataset.row)), [product], "A watched port includes its product in the Watching filter.");
  await visit(`product/${product}`);
  await page.reload();
  assert.equal(await page.locator(`[data-watch="${product}"]`).innerText(), "Watch");
  assert.equal(await page.locator(`[data-watch="${product}/notifications"]`).innerText(), "Watching", "Product and port watches are independent.");

  const nonReader = await page.evaluate(() => window.MKT_DATA.products.find(p => p.registry.publication === "global" && p.spec.tenant !== "BU-A" && !Object.hasOwn(p.registry.use.reader_groups_by_bu, "BU-A")).spec.id);
  await visit(`product/${nonReader}`);
  await page.locator(`[data-watch-target="${nonReader}"] summary`).click();
  assert(await page.locator(`[data-watch-target="${nonReader}"]`).getByText("Kept in the app's state store. You are not in this product's reader group, so release notices to readers do not reach you.", { exact: true }).isVisible());
  await page.screenshot({ path: path.join(artifactDir, "watch-events.png") });
  const crossReader = await page.evaluate(() => window.MKT_DATA.products.find(p => p.registry.publication === "global" && p.spec.tenant !== "BU-A" && Object.hasOwn(p.registry.use.reader_groups_by_bu, "BU-A")).spec.id);
  await visit(`product/${crossReader}`);
  assert.equal(await page.locator(".watch-hint").count(), 0, "Cross-BU readers receive the same reader treatment.");

  await visit("find");
  await selectScope("BU-A");
  await page.locator("#exhibitor-select").selectOption("BU-A");
  await page.locator("#global-search").fill("motor");
  await page.locator(".filter-menu").filter({ has: page.locator('[data-filter="certification"]') }).locator("summary").click();
  await page.locator('[data-filter="certification"][value="gold"]').check();
  await page.locator(".filter-menu[open] summary").click();
  await page.getByRole("button", { name: "Watching", exact: true }).click();
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await page.getByLabel("View name", { exact: true }).fill("Motor <claims>");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.reload();
  await page.locator("#saved-views").selectOption({ label: "Motor <claims>" });
  assert.equal(await page.locator("#global-search").inputValue(), "motor");
  assert.equal(await page.locator("#scope-trigger").getAttribute("data-current-scope"), "BU-A");
  assert((await page.locator("#scope-trigger").innerText()).includes("BU A"));
  assert.equal(await page.locator("#exhibitor-select").inputValue(), "BU-A");
  assert(await page.locator('[data-filter="certification"][value="gold"]').isChecked());
  assert.equal(await page.getByRole("button", { name: "Watching", exact: true }).getAttribute("aria-pressed"), "true");
  assert.deepEqual(await page.locator("[data-row]").evaluateAll(rows => rows.map(row => row.dataset.row)), [product]);
  await page.screenshot({ path: path.join(artifactDir, "saved-view.png") });
  await page.locator("#global-search").fill("changed after saving");
  assert.equal(await page.locator("#saved-views").inputValue(), "", "Editing the search must let the same saved view be chosen again.");
  await page.locator("#saved-views").selectOption({ label: "Motor <claims>" });
  assert.equal(await page.locator("#global-search").inputValue(), "motor");
  await visit("about");
  await page.locator("#saved-views").selectOption("");
  await page.locator("#saved-views").selectOption({ label: "Motor <claims>" });
  await page.waitForURL(/#\/find/);
  assert.equal(await page.locator("#global-search").inputValue(), "motor", "A saved view can reopen Find from another route.");

  await visit("requests");
  assert.equal(await page.locator(".request-log tbody tr").count(), 1, "A failed access management submission must not be logged.");
  const requestsText = await page.locator("main").innerText();
  assert(requestsText.includes("The app keeps this list of the requests you raised here. Access management decides."));
  assert(!/no api/i.test(requestsText), "My requests must not claim Databricks has no API.");
  const accessLink = await page.getByRole("link", { name: "Status in access management", exact: true }).getAttribute("href");
  assert.match(accessLink, /^https:\/\/access\.example\/requests\/ACCESS-REQ-\d{6}$/);
  await page.reload();
  assert.equal(await page.getByRole("link", { name: "Status in access management", exact: true }).getAttribute("href"), accessLink);
  await visit(`product/${product}`);
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  await page.locator(".contract-section").first().getByRole("button", { name: "Request this port", exact: true }).click();
  await panel.getByRole("button", { name: "Continue" }).click();
  await panel.locator("#request-principal").selectOption("service");
  await panel.locator("#service-principal").fill("reporting-service-eu");
  const purpose = "Compare approved claim notifications for the <review> reporting workflow.";
  await panel.locator("#request-purpose").fill(purpose);
  await panel.getByRole("button", { name: "Send request", exact: true }).click();
  await page.keyboard.press("Escape");
  await visit("requests");
  await page.waitForFunction(() => document.querySelectorAll(".request-log tbody tr").length === 2);
  const serviceRow = page.locator(".request-log tbody tr").filter({ hasText: "reporting-service-eu" });
  assert.equal(await serviceRow.count(), 1, "A sent request is logged even after the panel is closed.");
  assert.equal(await serviceRow.locator(".request-purpose").getAttribute("title"), purpose);
  assert.equal(await serviceRow.locator("td").nth(1).innerText(), "Notifications");
assert.equal(await serviceRow.locator("time[datetime]").count(), 1);
const requestReferences = await page.locator(".request-log tbody tr td:nth-child(6) code").allTextContents();
assert.equal(requestReferences.length, 2);
assert.equal(new Set(requestReferences).size, requestReferences.length, "Distinct requests must keep unique references after reload.");
  await page.screenshot({ path: path.join(artifactDir, "my-requests.png") });

  await visit(`product/${product}`);
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.equal(await panel.locator("#change-kind").inputValue(), "promote", "The earlier promotion choice is restored as a draft.");
  await panel.getByRole("button", { name: "Discard", exact: true }).click();
  const description = "Draft description retained after closing and reloading the editor.";
  await panel.locator('[data-edit-description="0"]').fill(description);
  await panel.locator('[data-edit-classification="0"]').selectOption("restricted");
  await page.waitForFunction(text => (localStorage.getItem("mkt.drafts") || "").includes(text), description);
  assert.match(await panel.locator("#draft-status").innerText(), /^Draft saved \d{2}:\d{2}$/);
  await page.keyboard.press("Escape");
  await page.reload();
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.match(await panel.locator(".draft-restored").innerText(), /^Draft restored from \d{2}:\d{2} · Discard$/);
  assert.equal(await panel.locator('[data-edit-description="0"]').inputValue(), description);
  assert.equal(await panel.locator('[data-edit-classification="0"]').inputValue(), "restricted");
  await panel.getByRole("button", { name: "YAML", exact: true }).click();
  const raw = (await panel.locator("#change-yaml").inputValue()).replace(description, "A draft edited and restored in YAML.");
  await panel.locator("#change-yaml").fill(raw);
  await page.waitForFunction(() => (localStorage.getItem("mkt.drafts") || "").includes("A draft edited and restored in YAML."));
  await page.reload();
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.equal(await panel.locator("#change-yaml").inputValue(), raw);
  await page.screenshot({ path: path.join(artifactDir, "draft-restored.png") });
  await page.keyboard.press("Escape");
  await visit(`product/${nonReader}`);
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.equal(await panel.locator(".draft-restored").count(), 0, "Drafts are isolated by product.");
  await page.keyboard.press("Escape");
  await visit(`product/${product}`);
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  await panel.getByRole("button", { name: "Discard", exact: true }).click();
  assert.equal(await panel.locator(".draft-restored").count(), 0);
  assert(!(await page.evaluate(() => localStorage.getItem("mkt.drafts"))).includes("A draft edited and restored in YAML."));
  await panel.locator('[data-edit-description="0"]').fill("Saved when the panel closes before the idle timer has elapsed.");
  await page.keyboard.press("Escape");
  await page.reload();
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.equal(await panel.locator('[data-edit-description="0"]').inputValue(), "Saved when the panel closes before the idle timer has elapsed.");
  await panel.getByRole("button", { name: "Check", exact: true }).click();
  await panel.getByRole("button", { name: "Open pull request", exact: true }).click();
  await page.waitForTimeout(900);
  await page.reload();
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.equal(await panel.locator(".draft-restored").count(), 0, "Opening a PR deletes the draft and cancels pending saves.");
  await page.keyboard.press("Escape");
  for (const route of ["about", "governance"]) {
    await visit(route);
    assert(await page.getByRole("button", { name: "State store: browser storage (optional Lakebase)", exact: true }).isDisabled());
    assert(await page.getByText("Watches, drafts, saved views and your request log. Optional server sync keeps this state in Lakebase.", { exact: true }).isVisible());
  }
  await page.getByRole("button", {name: "State store: browser storage (optional Lakebase)", exact: true}).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(artifactDir, "state-store.png") });
  const keys = await page.evaluate(() => Object.keys(localStorage));
  assert.deepEqual(keys.sort(), ["mkt.drafts", "mkt.request_log", "mkt.saved_views", "mkt.watches"]);
}

async function checkDomainProducts(page, visit, panel, noOverflow) {
  await visit("product/claims_notification_group");
  assert((await page.locator(".product-heading").innerText()).includes("Group · global domain product"));
  assert((await page.locator(".product-meta").innerText()).includes("Owner global_claims_domain_owners · Global Claims domain owner"));
  assert((await page.locator(".product-heading .stand-code").getAttribute("aria-label")).includes("C1·00·01"));
  const tabNames = await page.getByRole("tab").allTextContents();
  assert.deepEqual(tabNames.slice(0, 4), ["Overview", "Ports and contracts", "Parts", "KPIs"]);
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).press("ArrowRight");
  assert.equal(await page.getByRole("tab", { name: "Parts", exact: true }).getAttribute("aria-selected"), "true");
  assert.equal(await page.locator(".parts-table [data-part]").count(), 4);
  assert.equal(await page.locator(".parts-table td:nth-child(4) .part-status.missing").count(), 1);
  assert.equal(await page.locator(".parts-summary").innerText(), "Built from 4 BU parts · 2 delivered · 1 late · 1 missing");
  assert((await page.locator('.parts-table [data-part="BU-A"] a').getAttribute("href")).endsWith("/motor_claims_notification"));
  await page.locator(".part-contract summary").first().click();
  assert((await page.locator(".part-contract pre").first().innerText()).includes("notification_id"));
  await page.locator(".part-contract summary").first().click();
  await noOverflow("Domain product parts");
  await page.screenshot({ path: path.join(artifactDir, "domain-product-parts.png") });
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert((await panel.innerText()).includes("Reviewers: global_claims_domain_owners, data_office."));
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  assert.equal(await page.locator('[data-buy-box="reader"]').innerText(), "Open in Catalog Explorer");
  await page.locator('[data-overview-port="notifications"] [data-action="request"]').click();
  await panel.getByRole("button", { name: "Continue", exact: true }).click();
  await panel.locator("#request-purpose").fill("Review the harmonized claims notification totals for approved group reporting.");
  await panel.getByRole("button", { name: "Send request", exact: true }).click();
  await panel.getByRole("heading", { name: "Request sent.", exact: true }).waitFor();
  assert((await panel.innerText()).includes("Access management routes it to global_claims_domain_owners"));
  await page.keyboard.press("Escape");
  const teamProduct = await page.evaluate(() => window.MKT_DATA.products.find(p => p.registry.owner_kind === "domain" && p.registry.build === "domain_team").spec.id);
  await visit(`product/${teamProduct}`);
  await page.getByRole("tab", { name: "Inputs", exact: true }).click();
  assert(await page.locator(".domain-inputs tbody tr").count() >= 3);
  assert.equal(await page.getByRole("tab", { name: "Parts", exact: true }).count(), 0);
  await visit("bu/BU-A");
  assert(await page.getByRole("heading", { name: "Parts your BU contributes", exact: true }).isVisible());
  const contribution = page.locator(".contributions tbody tr").filter({ hasText: "Claims notification, group view" });
  assert.equal(await contribution.count(), 1);
  assert((await contribution.innerText()).includes("delivered"));
  assert((await contribution.innerText()).includes("global_claims_domain_owners"));
  await visit("product/motor_claims_notification");
  assert.equal(await page.locator(".registry-notice").innerText(), "Listed for the registry. Access through BU A.");
  await checkStandHeaderMetadata(page);
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  await panel.locator("#change-kind").selectOption("contribute");
  await panel.locator("#contribution-product").selectOption("claims_notification_group");
  assert((await panel.innerText()).includes("Reviewers: bu_a_claims_notification_owners, global_claims_domain_owners."));
  await panel.getByRole("button", { name: "Check", exact: true }).click();
  await panel.getByRole("button", { name: "Open pull request", exact: true }).click();
  assert((await panel.innerText()).includes("global_claims_domain_owners"));
  await page.keyboard.press("Escape");
  await page.locator('[data-action="ask"]').first().click();
  await panel.locator("#ask-question").fill("Which BUs have not delivered their part of claims notification?");
  await panel.locator("#ask-form").getByRole("button", { name: "Ask the marketplace", exact: true }).click();
  assert((await panel.locator(".chat-message:not(.question)").innerText()).includes("BU F has not delivered"));
  assert.equal(await panel.locator('.chat-citations .stand-code[aria-label="C1·00·01"]').count(), 1);
  await page.keyboard.press("Escape");
  await visit("graph/claims_notification_group");
  await page.locator('[data-graph-depth="1"]').click();
  assert.equal(await page.locator('[data-node^="part:claims_notification_group:"]').count(), 4);
  assert.equal(await page.locator('[data-node="motor_claims_notification"]').count(), 0);
  assert((await page.locator('[data-node="part:claims_notification_group:BU-F"]').innerText()).includes("missing"));
  await page.locator('[data-graph-depth="2"]').click();
  assert.equal(await page.locator('[data-node="motor_claims_notification"]').count(), 1);
  await graphStaysInCanvas(page);
  await visit("graph/motor_claims_notification");
  await page.locator('[data-graph-depth="1"]').click();
  assert.equal(await page.locator('[data-node="claims_notification_group"]').count(), 1, "The BU product links downstream to its global domain product.");
  await visit("about");
  assert((await page.locator(".prose").innerText()).includes("Global products from BUs are few"));
}

async function checkTask5Features(page, visit, panel, noOverflow, selectScope) {
  // 1. Visibility line & publish checklist (pass + fail drafts)
  await visit("product/product_catalogue");
  const restrictedVis = await page.locator(".product-visibility").innerText();
  assert(restrictedVis.includes("Restricted: bu_a_claims_notification_owners, bu_a_claims_stewards"));
  assert(restrictedVis.includes("Restricted products carry no BROWSE grant, so Discover does not list them. The registry shows them only to the named groups, who see them in Discover once the access management system makes them readers."));
  await page.screenshot({ path: path.join(artifactDir, "restricted-visibility.png") });

  await visit("product/policy_renewal_draft");
  assert(await page.getByRole("heading", { name: "Product unavailable" }).isVisible(), "Draft outside owner group must stay hidden.");
  await visit("product/bu_a_c1_03_001");
  assert(await page.getByRole("heading", { name: "Product unavailable" }).isVisible(), "Restricted product outside user groups must stay hidden.");

  await visit("product/claims_intake_draft");
  assert((await page.locator(".product-visibility").innerText()).includes("BU A users"));
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.equal(await panel.locator("#change-kind").inputValue(), "publish");
  assert(await panel.locator('[data-check-result="fail"]').count() >= 4, "Incomplete draft must show failing publish checks.");
  assert((await panel.locator('[data-check-result="fail"]').first().innerText()).includes("Fail"), "Failed check must include text, not colour alone.");
  assert(await panel.locator(".publish-blocked").isVisible(), "Blocked PR must show the reason.");
  assert(await panel.getByRole("button", { name: "Open pull request", exact: true }).isDisabled());
  await page.screenshot({ path: path.join(artifactDir, "publish-checklist.png") });
  await page.keyboard.press("Escape");

  await visit("product/motor_claims_triage_draft");
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  assert.equal(await panel.locator("#change-kind").inputValue(), "publish");
  assert.equal(await panel.locator('[data-check-result="fail"]').count(), 0, "Complete draft must pass every publish check.");
  assert.equal(await panel.locator('[data-check-result="pass"]').count(), 7);
  assert(await panel.getByRole("button", { name: "Open pull request", exact: true }).isEnabled());
  await panel.getByRole("button", { name: "Open pull request", exact: true }).click();
  assert(await panel.getByRole("heading", { name: "Pull request opened" }).isVisible());
  await page.keyboard.press("Escape");

  // 2. Request modes per port (all 4 modes on claims_service_group)
  await visit("product/claims_service_group");
  await noOverflow("Request modes overview");
  assert.equal(await page.locator('[data-buy-box="request"]').innerText(), "Request access");
  assert.equal(await page.locator('[data-overview-port="data"] [data-request-mode="request"]').count(), 1);
  const extLink = page.locator('[data-overview-port="claims_mcp"] [data-request-mode="external"]');
  assert.equal(await extLink.count(), 1);
  assert((await extLink.innerText()).includes("Request in access.example"));
  const resolvedHref = await extLink.getAttribute("href");
  assert(resolvedHref.startsWith("https://access.example/request?object=") && !resolvedHref.includes("{"), `External URL placeholder must resolve: ${resolvedHref}`);
  assert(await page.locator('[data-overview-port="partner_share"] [data-request-mode="disabled"] button').isDisabled());
  assert((await page.locator('[data-overview-port="partner_share"] .request-note').innerText()).includes("Shares are set up by the global hub"));
  assert.equal(await page.locator('[data-overview-port="internal_health"] .port-request-row').count(), 0, "Hidden port must show no request button.");
  await page.screenshot({ path: path.join(artifactDir, "request-modes.png") });
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  assert.equal(await page.locator('[data-contract-port="internal_health"] [data-request-mode]').count(), 0);
  await page.locator('[data-buy-box="request"]').click();
  assert.equal(await panel.locator('[data-request-port]').count(), 1, "Request panel only checks request-mode ports.");
  assert.equal(await panel.locator('[data-request-mode="external"]').count(), 1);
  assert.equal(await panel.locator('[data-request-mode="disabled"]').count(), 1);
  assert(!(await panel.innerText()).includes("Internal health"), "Hidden port must be omitted from the request panel.");
  await page.keyboard.press("Escape");

  // 3. Stars, sort, My stars filter, and default saved view
  await visit("product/motor_claims_notification");
  const starBtn = page.locator('.product-heading [data-star="motor_claims_notification"]');
  const beforeStars = Number(await starBtn.locator(".star-count").innerText());
  await starBtn.click();
  assert.equal(await starBtn.getAttribute("aria-pressed"), "true");
  assert.equal(Number(await starBtn.locator(".star-count").innerText()), beforeStars + 1);
  assert.equal(await page.evaluate(() => localStorage.getItem("mkt.star.motor_claims_notification")), "1");
  await visit("find");
  if (await page.locator('[data-action="clear-filters"]').count()) await page.locator('[data-action="clear-filters"]').click();
  await selectScope("Group");
  await page.locator("#global-search").fill("motor claims notification");
  await page.locator('[data-row="motor_claims_notification"]').waitFor();
  assert.equal(await page.locator('[data-row="motor_claims_notification"] [data-star="motor_claims_notification"]').getAttribute("aria-pressed"), "true");
  assert.equal(Number(await page.locator('[data-row="motor_claims_notification"] [data-star="motor_claims_notification"] .star-count').innerText()), beforeStars + 1);
  await page.locator("#global-search").fill("");
  await page.getByRole("button", { name: "My stars", exact: true }).click();
  assert.deepEqual(await page.locator("[data-row]").evaluateAll(rows => rows.map(row => row.dataset.row)), ["motor_claims_notification"]);
  await page.getByRole("button", { name: "My stars", exact: true }).click();
  await page.locator("#directory-sort").selectOption("stars");
  assert.equal(await page.locator("[data-row]").first().getAttribute("data-row"), "motor_claims_notification", "Most starred sort places the highest-starred product first.");
  await page.locator("#directory-sort").selectOption("recent");
  assert(await page.locator("[data-row]").count() > 0);
  await page.locator("#directory-sort").selectOption("hall");
  await page.locator("#global-search").fill("claims");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await page.getByLabel("View name", { exact: true }).fill("Claims default");
  await page.locator("#view-default").check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("mkt.view.default")), "Claims default");
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#directory-list[aria-busy="false"]') && document.querySelectorAll("[data-row]").length > 0);
  assert.equal(await page.locator("#global-search").inputValue(), "claims", "Default saved view must apply on load of Find.");
  assert(await page.locator("#saved-views").isVisible(), "Views select must be visible.");
  assert.equal(await page.locator("#saved-views").inputValue(), "Claims default", "Default saved view name must be selected in Views.");
  assert((await page.locator("#saved-views").evaluate(el => el.options[el.selectedIndex]?.textContent || "")).includes("Claims default"));
  assert.equal(await page.getByRole("button", { name: "Use as default", exact: true }).getAttribute("aria-pressed"), "true");
  await page.screenshot({ path: path.join(artifactDir, "default-view.png") });
  await page.getByRole("button", { name: "Use as default", exact: true }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("mkt.view.default")), null);
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();

  // 4. My tasks
  await visit("tasks");
  await noOverflow("My tasks");
  const tasksText = await page.locator("main").innerText();
  assert(tasksText.includes("Access requests to approve live in the access management system."));
  assert(!/no api/i.test(tasksText), "My tasks must not claim Databricks has no API.");
  assert(await page.getByRole("link", { name: "Open access management approvals", exact: true }).isVisible());
  for (const kind of ["pr_review", "bu_part", "sla_breach", "contract_check", "deprecation"]) {
    assert(await page.locator(`[data-task-row="${kind}"]`).count() >= 1, `My tasks missing kind ${kind}`);
  }
  assert(!(await page.locator("main").innerText()).includes("Policy admin B"), "Tasks for non-member groups must not appear.");
  await page.screenshot({ path: path.join(artifactDir, "tasks.png"), fullPage: true });
  await page.locator('[data-task-kind="sla_breach"]').click();
  assert.equal(await page.locator('[data-task-row="pr_review"]').count(), 0);
  assert(await page.locator('[data-task-row="sla_breach"]').count() >= 1);
  await page.locator('[data-task-kind="all"]').click();

  // 5. Governance: Coverage and demand + Analyses
  await visit("governance");
  await noOverflow("Governance coverage and analyses");
  assert(await page.getByRole("heading", { name: /Coverage and demand/ }).isVisible());
  assert(await page.getByRole("heading", { name: /Analyses/ }).isVisible());
  assert.equal(await page.locator("#governance-coverage tbody").first().locator("tr").count(), 2);
  assert((await page.locator("#governance-analyses").innerText()).includes("Run as Lakeflow Jobs or Genie over group_registry and system tables."));
  await page.locator('[data-analysis="access_review"]').click();
  assert(await page.locator('[data-analysis-panel="access_review"]').isVisible(), "Analysis findings must expand inline.");
  await page.evaluate(() => document.querySelector("#governance-coverage").scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifactDir, "governance-coverage.png") });
  await page.evaluate(() => document.querySelector("#governance-analyses").scrollIntoView({ block: "start" }));
  assert(await page.getByRole("heading", { name: /Analyses/ }).isVisible());
  assert(await page.locator('[data-analysis-panel="access_review"]').isVisible(), "Expanded analysis findings row must stay visible.");
  await page.screenshot({ path: path.join(artifactDir, "governance-analyses.png") });

  // 6. Excel import in Propose a change
  await visit("product/motor_claims_notification");
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  await panel.locator("#excel-import").setInputFiles({
    name: "claims_contract.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from("PK\x03\x04sample-xlsx")
  });
  assert(await panel.locator(".excel-import").isVisible());
  assert(await panel.locator(".excel-import-notice").isVisible());
  assert((await panel.locator(".excel-import-notice").innerText()).includes("Converted to ODCS 3.2.0 with the Data Contract CLI (datacontract import --format excel); review the result below"));
  assert(await panel.locator("#change-yaml").isVisible());
  const importedYaml = await panel.locator("#change-yaml").inputValue();
  assert(importedYaml.includes("claims_contract.xlsx") && importedYaml.includes("imported_batch_ref"));
  await page.screenshot({ path: path.join(artifactDir, "excel-import.png") });
  if (await panel.locator('[data-action="discard-draft"]').count()) await panel.locator('[data-action="discard-draft"]').click();
  await page.keyboard.press("Escape");

  // 7. Delete my app data on About (inline confirm, not modal)
  await visit("about");
  await noOverflow("About your data");
  assert(await page.getByRole("heading", { name: "Your data in this app", exact: true }).isVisible());
  assert((await page.locator("#your-data").innerText()).includes("In the app the same deletion runs when your account is removed from the identity provider."));
  assert(Number(await page.locator('[data-app-count="stars"]').innerText()) >= 1);
  assert(Number(await page.locator('[data-app-count="requests"]').innerText()) >= 1);
  await page.getByRole("button", { name: "Delete my app data", exact: true }).click();
  await page.evaluate(() => document.querySelector("#your-data").scrollIntoView({ block: "start" }));
  assert(await page.getByRole("heading", { name: "Your data in this app", exact: true }).isVisible());
  assert(await page.locator(".app-data-table").isVisible());
  assert(await page.locator(".inline-confirm").isVisible(), "Delete confirmation must be inline, not a modal.");
  await page.screenshot({ path: path.join(artifactDir, "delete-my-data.png") });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert(Number(await page.locator('[data-app-count="stars"]').innerText()) >= 1);
  await page.getByRole("button", { name: "Delete my app data", exact: true }).click();
  await page.getByRole("button", { name: "Confirm deletion", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("mkt."))), [], "Every mkt. key must be removed.");
  for (const field of ["watches", "stars", "drafts", "views", "requests"]) {
    assert.equal(await page.locator(`[data-app-count="${field}"]`).innerText(), "0");
  }
}


async function checkTask8Features(page, visit, panel, noOverflow, selectScope) {
  await visit("about");
  assert.equal(await page.getByLabel("View as:").inputValue(), "owner");
  await visit("governance");
  assert((await page.locator("#governance-coverage").innerText()).includes("The Data Office sees every BU."));
  const ownRows = await page.locator("[data-coverage-bu]").evaluateAll(rows => rows.map(row => row.dataset.coverageBu));
  assert.deepEqual(ownRows, ["BU-A", "BU-C"]);
  for (const button of await page.locator("[data-analysis]").all()) {
    if (await button.isEnabled() && await button.getAttribute("aria-expanded") !== "true") await button.click();
  }
  assert(!/bu_[bd]_/.test(await page.locator("main").innerHTML()), "Other BUs' table names, reader groups and findings must not reach analyst governance DOM.");
  assert((await page.locator("main").innerText()).includes("bu_a_work.claims_staging.raw_fnol_feed"));
  assert((await page.locator("main").innerText()).includes("bu_c_reporting_readers"));
  assert.equal(await page.locator("#governance-coverage .registry-lower tfoot").count(), 1, "Group totals remain visible as counts.");
  assert.equal(await page.locator("#governance-platforms tfoot").count(), 1, "Platform totals remain visible as counts.");
  assert((await page.locator("main").innerText()).includes("GP-01"));
  assert(!/GLOBAL-[1-6]|Data Quality Score/.test(await page.locator("main").innerText()));
  await visit("about");
  await page.getByLabel("View as:").selectOption("gdo");
  await visit("governance");
  assert.equal(await page.locator("[data-coverage-bu]").count(), 12);
  for (const button of await page.locator("[data-analysis]").all()) if (await button.isEnabled()) await button.click();
  const full = await page.locator("main").innerText();
  assert(full.includes("bu_b_work.policy_stage.policy_endorsement_snap") && full.includes("bu_d_work.fraud_lab.claim_network_edges"));
  assert(full.includes("bu_d_claims_readers") && full.includes("broker_directory across BU B and BU J"));
  await visit("about");
  await page.getByLabel("View as:").selectOption("owner");
  await visit("governance");
  assert(!/bu_[bd]_/.test(await page.locator("main").innerHTML()), "Switching back must remove elevated details.");

  await visit("find");
  if (await page.locator('[data-action="clear-filters"]').count()) await page.locator('[data-action="clear-filters"]').click();
  await selectScope("Group");
  assert((await page.locator(".exhibitor-filter").innerText()).startsWith("Highlight owner"));
  await page.locator("#global-search").fill("motor_claims_notification");
  assert.equal(await page.locator(".hall:not(.is-collapsed)").count(), 1);
  assert.equal(await page.locator(".hall.is-collapsed").count(), 9);
  assert.equal(await page.locator(".hall.is-collapsed .aisle:visible").count(), 0);
  assert((await page.locator(".hall.is-collapsed .hall-total").allTextContents()).every(value => value === "0"));
  await page.locator("#global-search").fill("no_such_product_8");
  assert.equal(await page.locator(".hall.is-collapsed").count(), 10);
  await page.getByRole("button", { name: "Clear the search and filters", exact: true }).click();
  assert.equal(await page.locator(".hall.is-collapsed").count(), 0);

  await page.setViewportSize({width: 1440, height: 1200});
  await visit("group");
  assert.equal(await page.locator(".tower-table [data-tower-hall]").count(), 10);
  assert.equal(await page.locator(".tower-table tr.tower-domain-row").count(), 1);
  await noOverflow("Group view capture");
  await page.screenshot({path: path.join(artifactDir, "group-view.png")});
  await page.setViewportSize({width: 1440, height: 1400});
  await visit("bu/BU-A");
  assert(await page.getByRole("heading", {name: "Parts your BU contributes", exact: true}).isVisible());
  assert(await page.getByRole("heading", {name: "Promotion pipeline", exact: true}).isVisible());
  await noOverflow("My BU capture");
  let pipelineHead = await page.locator(".pipeline-column h3").first().boundingBox();
  if (pipelineHead.y + pipelineHead.height >= 1370) {
    await page.setViewportSize({width: 1440, height: Math.ceil(pipelineHead.y + pipelineHead.height + 60)});
    pipelineHead = await page.locator(".pipeline-column h3").first().boundingBox();
  }
  assert(pipelineHead.y + pipelineHead.height < (page.viewportSize().height - 30), "My BU capture includes the pipeline stages as well as contributed parts.");
  await page.screenshot({path: path.join(artifactDir, "my-bu.png")});
  await page.setViewportSize({width: 1440, height: 900});

  await visit("product/motor_claims_notification");
  assert.equal(await page.locator(".product-heading .hall-code").innerText(), "C1");
  assert.equal(await page.locator(".product-heading .code-rest").innerText(), "03·01");
  assert.equal(await page.locator(".product-heading .stand-code").getAttribute("aria-label"), "C1·03·01");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {configurable: true, value: {writeText: async text => { window.copiedStandCode = text; }}}));
  await page.getByRole("button", {name: "Copy stand code", exact: true}).click();
  assert.equal(await page.evaluate(() => window.copiedStandCode), "C1·03·01");
  await page.locator("#toast").waitFor({state: "hidden"});
  assert.deepEqual(await page.evaluate(() => Object.keys(window.MKT_DATA.products[0])), ["spec", "registry"], "Rendering preserves the original spec/registry documents.");
  await page.getByRole("button", {name: "Show ODPS YAML", exact: true}).click();
  const odps = await page.locator("#product-yaml pre").innerText();
  assert(odps.startsWith('apiVersion: "v1.1.0"') && odps.includes('kind: "DataProduct"'));
  assert(!/^(registry|health|browse_groups|stars|releases):/m.test(odps));
  assert(odps.includes('name: "bu_a_claims_notification_owners"') && odps.includes('vendor: "data-marketplace"'));
  await page.getByRole("button", {name: "Hide ODPS YAML", exact: true}).click();
  await page.getByRole("tab", {name: "Ports and contracts", exact: true}).click();
  const notifications = page.locator('[data-contract-port="notifications"]');
  assert((await notifications.locator(".contract-facts").first().innerText()).includes("CI failed"));
  assert((await notifications.locator(".contract-facts").first().innerText()).includes("Classification: confidential"));
  assert.equal(await notifications.locator('[data-quality-dimension][data-result="failed"]').count(), 2);
  assert((await notifications.locator(".term-link").first().innerText()).includes("Claim notification identifier"));
  assert((await notifications.locator(".term-link").first().getAttribute("title")).includes("TERM-CLM-0012"));
  assert(!/term_group|term_bu/.test(await notifications.innerText()));
  await notifications.locator("[data-yaml]").click();
  const odcs = await notifications.locator("#yaml-notifications pre").innerText();
  assert(odcs.startsWith('apiVersion: "v3.2.0"'));
  assert(!/^(doc|registry|owner_group|terms_of_use|ci|classification|property_results|preview):/m.test(odcs));
  assert.equal(await notifications.locator(".contract-id code wbr").count(), 2, "Identifiers offer breaks at their dots.");
  assert.equal(await notifications.locator(".contract-id code").evaluate(el => getComputedStyle(el).overflowWrap), "normal");
  await page.getByRole("tab", {name: "Quality", exact: true}).click();
  const expected = await page.evaluate(() => {
    const {spec} = window.MKT_DATA.products.find(p => p.spec.id === "motor_claims_notification");
    return spec.outputPorts.map(port => ({id: port.id, passed: window.MKT_DATA.contracts[port.contractId].registry.ci.status === "passed"}));
  });
  for (const port of expected) assert.equal(await page.locator(`[data-quality-port="${port.id}"] .run`).last().getAttribute("aria-label"), `2026-11-30: ${port.passed ? "passed" : "failed"}`);
  assert(!/Within normal range|Above normal range|Below baseline/.test(await page.locator("#product-content").innerText()));
  assert.equal(await page.locator("#anomaly-detection .health-line").count(), 0);
  assert(await page.getByRole("heading", {name: "Expectations and contract tests", exact: true}).isVisible());
  await page.getByRole("tab", {name: "KPIs", exact: true}).click();
  assert(await page.getByRole("heading", {name: "Measures", exact: true}).isVisible());
  assert(await page.getByRole("heading", {name: "Dimensions", exact: true}).isVisible());
  assert((await page.locator("#product-content").innerText()).includes("COUNT(*)"));
  assert.equal(await page.locator(".sample-chart rect").count(), 4);
  await page.setViewportSize({width: 1440, height: 1100});
  await page.evaluate(() => document.querySelector(".tabs").scrollIntoView({block: "start"}));
  const chartBounds = await page.locator(".sample-chart").boundingBox();
  assert(chartBounds.y + chartBounds.height < 1070, "KPI capture includes the complete preview after the measure and dimension tables.");
  await noOverflow("KPI capture");
  await page.screenshot({path: path.join(artifactDir, "kpis.png")});
  await page.setViewportSize({width: 1440, height: 900});
  await page.getByRole("tab", {name: "Overview", exact: true}).click();
  await page.locator('[data-overview-port="notifications"] [data-action="request"]').click();
  assert((await panel.locator(".terms").innerText()).includes("Use for approved insurance analysis only."));
  await panel.getByRole("button", {name: "Continue", exact: true}).click();
  await panel.locator("#request-principal").selectOption("bu_a_users");
  await panel.locator("#request-purpose").fill("Compare approved motor claim notification volumes for the monthly BU A report.");
  await page.screenshot({path: path.join(artifactDir, "request-panel.png")});
  await page.keyboard.press("Escape");

  await visit("product/claims_intake_draft");
  assert(!(await page.locator(".health-line").innerText()).includes("Quality index"));
  await page.getByRole("button", {name: /^Propose a change(?: as a consumer)?$/}).click();
  assert.equal(await panel.locator('[data-publish-check="status"]').count(), 0);
  assert((await panel.locator(".publish-effect").innerText()).includes("Status becomes active"));
  await page.keyboard.press("Escape");
  const deprecated = await page.evaluate(() => {
    const p = window.MKT_DATA.products.find(p => p.spec.status === "deprecated" && p.registry.visibility === "group");
    return {id: p.spec.id, replacement: p.registry.replacement_product, sunset: p.registry.sunset_date};
  });
  await visit(`product/${deprecated.id}`);
  assert((await page.locator(".product-heading").innerText()).includes(deprecated.sunset));
  assert.equal(await page.locator('[data-buy-box="replacement"]').getAttribute("href"), `#/product/${deprecated.replacement}`);
  assert.equal(await page.locator(".product-actions .buy-box").count(), 1);
  assert((await page.locator(".deprecation-notice a").innerText()).length > 0);
}

async function checkTask9Features(page, visit, panel, noOverflow, selectScope) {
  // 1. Scope picker: no per-BU buttons in topbar, full BU list, search, keyboard, non-member BU, data office role
  await visit("find");
  if (await page.locator('[data-action="clear-filters"]').count()) await page.locator('[data-action="clear-filters"]').click();
  await selectScope("Group");
  const topbarButtons = await page.locator(".topbar button").allTextContents();
  assert.equal(topbarButtons.length, 2, `Topbar must hold only Ask and the scope picker trigger: ${JSON.stringify(topbarButtons)}`);
  assert(topbarButtons.every(text => !/^BU [A-Z]$/.test(text.trim())), "Topbar must hold no per-BU buttons.");
  assert.equal(await page.locator(".topbar [data-scope]").count(), 0);
  const trigger = page.locator("#scope-trigger");
  assert.equal(await trigger.getAttribute("aria-haspopup"), "listbox");
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  assert((await trigger.innerText()).includes("Marketplace") && (await trigger.innerText()).includes("Group"));
  const topbarBefore = (await page.locator(".topbar").boundingBox()).height;

  await trigger.click();
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  const topbarAfter = (await page.locator(".topbar").boundingBox()).height;
  assert(Math.abs(topbarAfter - topbarBefore) <= 1, `Topbar must not grow when picker opens (${topbarBefore} -> ${topbarAfter}).`);
  const popover = page.locator("#scope-popover");
  assert((await popover.locator('[data-scope-option="Group"]').innerText()).includes("Global domain products and BU products listed for the group."));
  assert.equal(await popover.locator('[data-scope-option="Group"]').getAttribute("aria-selected"), "true");
  assert((await popover.locator('[data-scope-group="yours"]').innerText()).includes("BU A · local marketplace"));
  assert((await popover.locator('[data-scope-group="yours"]').innerText()).includes("BU C · local marketplace"));
  const allIds = await popover.locator('#scope-all-list [role="option"]').evaluateAll(els => els.map(el => el.dataset.scopeOption));
  const expectedIds = await page.evaluate(() => window.MKT_DATA.bus.map(bu => bu.id));
  assert.deepEqual(allIds, expectedIds, "Picker must list every entry of data.bus.");
  assert((await popover.locator("#scope-all-list").innerText()).includes("EU West") && (await popover.locator("#scope-all-list").innerText()).includes("APAC"));
  const listStyle = await popover.locator("#scope-all-list").evaluate(el => ({maxHeight: parseFloat(getComputedStyle(el).maxHeight), overflowY: getComputedStyle(el).overflowY}));
  assert(listStyle.maxHeight > 0 && listStyle.maxHeight <= 260 && listStyle.overflowY === "auto", `All BUs list must have fixed max height and scroll: ${JSON.stringify(listStyle)}`);

  // Typing goes straight to the search field; searching "BU K" leaves one BU
  await page.keyboard.type("BU K");
  assert.equal(await popover.locator("#scope-search").inputValue(), "BU K");
  assert.equal(await popover.locator('#scope-all-list [role="option"]').count(), 1, 'Searching "BU K" must leave one BU.');
  assert.equal(await popover.locator('#scope-all-list [role="option"]').first().getAttribute("data-scope-option"), "BU-K");
  await page.screenshot({ path: path.join(artifactDir, "scope-picker.png") });

  // Escape closes and returns focus to the button
  await page.keyboard.press("Escape");
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  assert(await popover.isHidden());
  assert.equal(await page.evaluate(() => document.activeElement.id), "scope-trigger", "Escape must return focus to the scope trigger.");

  // ArrowDown opens, ArrowDown + Enter selects BU C and changes directory
  const groupCountText = await page.locator("#result-count").innerText();
  await page.keyboard.press("ArrowDown");
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await trigger.getAttribute("data-current-scope"), "BU-C");
  assert((await trigger.innerText()).includes("BU C"));
  const buCCountText = await page.locator("#result-count").innerText();
  assert.notEqual(buCCountText, groupCountText, "Choosing BU C must change the directory.");
  assert((await page.locator(".summary-line").innerText()).includes("local products in BU C"));
  assert.equal(await page.locator(".scope-notice").count(), 0);

  // Non-member BU (BU B): shows only what canBrowse allows + quiet notice under Find heading
  await selectScope("BU-B");
  assert.equal(await trigger.getAttribute("data-current-scope"), "BU-B");
  assert((await trigger.innerText()).includes("BU B"));
  assert.equal(await page.locator("#result-count").innerText(), groupCountText, "Non-member BU must show only what canBrowse allows.");
  assert.equal(await page.locator(".scope-notice").innerText(), "You are not a member of BU B. You see only what BU B shares with you.");

  // data office role hides "Your BUs" in picker
  await visit("about");
  await page.getByLabel("View as:").selectOption("gdo");
  await trigger.click();
  assert.equal(await popover.locator('[data-scope-group="yours"]').count(), 0, "Your BUs must be hidden in Data Office role.");
  assert.equal(await popover.locator('#scope-all-list [role="option"]').count(), 12);
  await page.keyboard.press("Escape");
  await page.getByLabel("View as:").selectOption("owner");
  await selectScope("Group");

  // 2. First-run guide note on Find (stored under mkt.* key)
  await visit("find");
  assert(await page.locator(".guide-note").isVisible(), "First-run guide note must appear on Find until dismissed.");
  assert((await page.locator(".guide-note").textContent()).includes("New here? Five short tours show how to run products, find data, change contracts and steer the marketplace."), "The compact guide line keeps the full introduction for screen readers.");
  assert.equal(await page.locator('.guide-note a[href="#/guide"]').innerText(), "Open the guide");
  await page.locator('[data-action="dismiss-guide-note"]').click();
  assert.equal(await page.locator(".guide-note").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("mkt.guide_dismissed")), "1");
  await page.reload();
  await page.waitForFunction(() => document.querySelector("main h1"));
  assert.equal(await page.locator(".guide-note").count(), 0, "Dismissed guide note must stay dismissed across reload.");
  await page.evaluate(() => localStorage.removeItem("mkt.guide_dismissed"));
  await page.reload();
  await page.waitForFunction(() => document.querySelector(".guide-note"));

  // 3. Guide page (#/guide) with two persona sections and all five tours (S1-S5)
  await page.locator('.guide-note a[href="#/guide"]').click();
  await page.waitForFunction(() => document.querySelector("main h1")?.textContent === "How to use the marketplace");
  assert.equal(await page.locator("[data-guide-persona]").count(), 2);
  assert.equal(await page.locator('[data-guide-persona="owner"] [data-workflow]').count(), 3);
  assert.equal(await page.locator('[data-guide-persona="gdo"] [data-workflow]').count(), 2);
  assert.equal(await page.locator("[data-workflow]").count(), 5);
  await noOverflow("Guide page");
  await page.screenshot({ path: path.join(artifactDir, "guide.png") });
  await page.setViewportSize({ width: 1440, height: 1880 });
  await noOverflow("Guide personas capture");
  await checkAcrylicPlates(page, ".workflow-card");
  await page.screenshot({ path: path.join(artifactDir, "guide-personas.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Switch scope to BU-C before starting tours so End tour / Escape restoration is verified
  await selectScope("BU-C");
  await visit("guide");
  const tourCard = page.locator("#tour-card");

  // S1: Start the day with my products (5 steps)
  await page.locator('[data-start-tour="s1"]').click();
  assert.equal(await page.evaluate(() => localStorage.getItem("mkt.guide_dismissed")), "1", "Starting a tour must dismiss the first-run note.");
  for (let i = 1; i <= 5; i++) {
    assert(await tourCard.isVisible());
    assert((await tourCard.locator(".tour-progress").innerText()).includes(`Step ${i} of 5`));
    assert.equal(await page.locator(".tour-target").count(), 1, `S1 step ${i} must highlight a target.`);
    assert(await page.locator(".tour-target").isVisible(), `S1 step ${i} target must be visible.`);
    if (i === 2) {
      await noOverflow("Tour S1 Needs you");
      await page.screenshot({ path: path.join(artifactDir, "tour-owner.png") });
    }
    if (i === 4) {
      await tourCard.getByRole("button", { name: "Back", exact: true }).click();
      assert((await tourCard.locator(".tour-progress").innerText()).includes("Step 3 of 5"));
      await tourCard.getByRole("button", { name: "Next", exact: true }).click();
      assert((await tourCard.locator(".tour-progress").innerText()).includes("Step 4 of 5"));
    }
    if (i < 5) await tourCard.getByRole("button", { name: "Next", exact: true }).click();
  }
  await tourCard.getByRole("button", { name: "End tour", exact: true }).click();
  assert(await tourCard.isHidden());
  assert.equal(await page.evaluate(() => location.hash), "#/guide");
  assert.equal(await trigger.getAttribute("data-current-scope"), "BU-C", "End tour must restore pre-tour scope.");
  assert.equal(await page.locator("#persona-label").innerText(), "Product owner, BU A", "End tour must restore pre-tour role.");

  // S2: Find payment data and use it in my product (5 steps)
  const reqBefore = await page.evaluate(() => localStorage.getItem("mkt.request_log"));
  await page.locator('[data-start-tour="s2"]').click();
  for (let i = 1; i <= 5; i++) {
    assert(await tourCard.isVisible());
    assert((await tourCard.locator(".tour-progress").innerText()).includes(`Step ${i} of 5`));
    assert.equal(await page.locator(".tour-target").count(), 1, `S2 step ${i} must highlight a target.`);
    assert(await page.locator(".tour-target").isVisible(), `S2 step ${i} target must be visible.`);
    if (i === 1) assert.equal(await page.locator("#global-search").inputValue(), "claims payments");
    if (i === 3) {
      await noOverflow("Tour S2 Ports and contracts");
      await page.screenshot({ path: path.join(artifactDir, "tour-find.png") });
    }
    if (i === 5) {
      assert.equal(await panel.locator("#service-principal").inputValue(), "sp_motor_claims_notification");
      assert((await panel.locator("#request-purpose").inputValue()).length >= 20, "S2 step 5 must pre-fill purpose.");
      assert(await panel.locator("#request-input-port-note").isVisible());
      assert.equal(await page.evaluate(() => localStorage.getItem("mkt.request_log")), reqBefore, "S2 must never send a request.");
    } else {
      await tourCard.getByRole("button", { name: "Next", exact: true }).click();
    }
  }
  await tourCard.getByRole("button", { name: "End tour", exact: true }).click();
  assert(await tourCard.isHidden());
  assert(await panel.isHidden());
  assert.equal(await page.evaluate(() => location.hash), "#/guide");
  assert.equal(await trigger.getAttribute("data-current-scope"), "BU-C", "End tour must restore pre-tour scope after S2.");
  assert.equal(await page.locator("#persona-label").innerText(), "Product owner, BU A", "End tour must restore pre-tour role after S2.");
  assert.equal(await page.evaluate(() => localStorage.getItem("mkt.request_log")), reqBefore);

  // S3: Change my product (5 steps), ended via Escape
  const draftsBefore = await page.evaluate(() => localStorage.getItem("mkt.drafts"));
  await page.locator('[data-start-tour="s3"]').click();
  for (let i = 1; i <= 5; i++) {
    assert(await tourCard.isVisible());
    assert((await tourCard.locator(".tour-progress").innerText()).includes(`Step ${i} of 5`));
    assert.equal(await page.locator(".tour-target").count(), 1, `S3 step ${i} must highlight a target.`);
    assert(await page.locator(".tour-target").isVisible(), `S3 step ${i} target must be visible.`);
    if (i === 3) assert((await panel.locator("#change-yaml").inputValue()).includes("05:00 UTC"));
    if (i === 4) assert(await panel.locator(".lint-result").isVisible());
    if (i === 5) assert(await panel.getByRole("button", { name: "Open pull request", exact: true }).isEnabled());
    else await tourCard.getByRole("button", { name: "Next", exact: true }).click();
  }
  await page.keyboard.press("Escape");
  assert(await tourCard.isHidden());
  assert(await panel.isHidden());
  assert.equal(await page.evaluate(() => location.hash), "#/guide");
  assert.equal(await trigger.getAttribute("data-current-scope"), "BU-C", "Escape must restore pre-tour scope.");
  assert.equal(await page.evaluate(() => localStorage.getItem("mkt.drafts")), draftsBefore, "S3 must not leave sample drafts behind.");

  // S4: Report the marketplace KPIs (5 steps), restores data office role back to owner on End tour
  await page.locator('[data-start-tour="s4"]').click();
  for (let i = 1; i <= 5; i++) {
    assert(await tourCard.isVisible());
    assert((await tourCard.locator(".tour-progress").innerText()).includes(`Step ${i} of 5`));
    assert.equal(await page.locator(".tour-target").count(), 1, `S4 step ${i} must highlight a target.`);
    assert(await page.locator(".tour-target").isVisible(), `S4 step ${i} target must be visible.`);
    if (i === 1) assert.equal(await page.locator("#persona-label").innerText(), "Data Office");
    if (i === 3) {
      assert.equal(await page.locator("[data-kpi-bu]").count(), 12, "S4 Reuse split must show all 12 BUs.");
      await noOverflow("Tour S4 Reuse by BU");
      await page.screenshot({ path: path.join(artifactDir, "tour-kpis.png") });
    }
    if (i < 5) await tourCard.getByRole("button", { name: "Next", exact: true }).click();
  }
  await tourCard.getByRole("button", { name: "End tour", exact: true }).click();
  assert(await tourCard.isHidden());
  assert.equal(await page.evaluate(() => location.hash), "#/guide");
  assert.equal(await trigger.getAttribute("data-current-scope"), "BU-C", "End tour must restore scope after S4.");
  assert.equal(await page.locator("#persona-label").innerText(), "Product owner, BU A", "End tour must restore role after S4.");

  // S5: Find where to invest (7 steps), restores data office role back to owner on End tour
  await page.locator('[data-start-tour="s5"]').click();
  for (let i = 1; i <= 7; i++) {
    assert(await tourCard.isVisible());
    assert((await tourCard.locator(".tour-progress").innerText()).includes(`Step ${i} of 7`));
    assert.equal(await page.locator(".tour-target").count(), 1, `S5 step ${i} must highlight a target.`);
    assert(await page.locator(".tour-target").isVisible(), `S5 step ${i} target must be visible.`);
    if (i === 1) {
      assert.equal(await page.locator("#view-role").inputValue(), "gdo");
      assert.equal(await page.locator("#persona-label").innerText(), "Data Office");
    }
    if (i === 3) {
      assert.equal(await page.locator("[data-coverage-bu]").count(), 12, "S5 Governance step must show all 12 BUs.");
      await noOverflow("Tour S5 Governance");
      await page.screenshot({ path: path.join(artifactDir, "tour-gdo.png") });
    }
    if (i < 7) await tourCard.getByRole("button", { name: "Next", exact: true }).click();
  }
  await tourCard.getByRole("button", { name: "End tour", exact: true }).click();
  assert(await tourCard.isHidden());
  assert.equal(await page.evaluate(() => location.hash), "#/guide");
  assert.equal(await trigger.getAttribute("data-current-scope"), "BU-C", "End tour must restore scope after S5.");
  assert.equal(await page.locator("#persona-label").innerText(), "Product owner, BU A", "End tour must restore role after S5.");
  await visit("governance");
  assert.equal(await page.locator("[data-coverage-bu]").count(), 2, "Restoring owner role must re-hide other BUs in Governance.");
  await selectScope("Group");
}

async function checkTask12Features(page, visit, panel, noOverflow, selectScope) {
  // 1. Platform filter on Find + platform-filter.png
  await visit("find");
  if (await page.locator('[data-action="clear-filters"]').count()) await page.locator('[data-action="clear-filters"]').click();
  await selectScope("Group");
  const platformMenu = page.locator(".filter-menu").filter({ has: page.locator('[data-filter="platform"]') });
  await platformMenu.locator("summary").click();
  const platformLabels = await platformMenu.locator("label").allTextContents();
  for (const name of ["Databricks", "Snowflake", "BigQuery", "PostgreSQL", "Kafka"]) {
    assert(platformLabels.some(text => text.includes(name)), `Platform filter missing ${name}: ${JSON.stringify(platformLabels)}`);
  }
  assert(!platformLabels.some(text => text.includes("SQL Server")), "Restricted SQL Server product must not leak into Analyst Platform filter.");
  await page.locator('[data-filter="platform"][value="snowflake"]').check();
  await platformMenu.locator("summary").click();
  const snowRows = await page.locator("[data-row]").evaluateAll(rows => rows.map(r => r.dataset.row));
  assert.deepEqual(snowRows.sort(), ["actuarial_loss_triangles", "claims_payments_ledger", "claims_recovery_tracker", "risk_exposure_ledger"]);
  assert.equal(await page.locator('[data-row] .platform-mark').count(), 4);
  assert((await page.locator('[data-row] .platform-mark').allTextContents()).every(t => t === "Snowflake"));
  assert.equal(await page.locator(".hall:not(.is-collapsed)").count(), 3, "Snowflake filter must keep only C1, D1 and D2 expanded.");
  assert.equal(await page.locator(".aisle-strip.is-lit").count(), 4, "Four aisles hold Snowflake products.");
  await noOverflow("Platform filter Snowflake");
  await page.screenshot({ path: path.join(artifactDir, "platform-filter.png") });
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();

  // 2. Restricted external product hidden from Find and direct navigation
  await page.locator("#global-search").fill("finance_subledger_extracts");
  assert.equal(await page.locator("[data-row]").count(), 0, "Restricted external product must stay hidden in Find.");
  await page.locator("#global-search").fill("");
  await visit("product/finance_subledger_extracts");
  assert(await page.getByRole("heading", { name: "Product unavailable" }).isVisible(), "Restricted external product must show Product unavailable on direct navigation.");

  // 3. Flagship Snowflake product (claims_payments_ledger) + external-product.png
  await visit("product/claims_payments_ledger");
  assert.equal(await page.locator(".external-platform-notice").innerText(), "Runs on Snowflake. Listed from its contract in Git; Unity Catalog does not hold this data.");
  assert(!(await page.locator("main").innerText()).includes("Open in Catalog Explorer"), "External product must never offer Open in Catalog Explorer.");
  assert.equal(await page.locator('[data-buy-box="request"]').innerText(), "Request access");
  const openSnowHref = await page.locator(".product-actions .catalog-link").getAttribute("href");
  assert(openSnowHref && openSnowHref.startsWith("https://app.snowflake.example/"), `Unexpected Snowflake URL: ${openSnowHref}`);

  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  await noOverflow("External product contracts");
  assert.equal(await page.locator(".contract-section").count(), 2);
  const paySection = page.locator('[data-contract-port="payments"]');
  const serverText = await paySection.locator('[data-contract-server="snowflake"]').innerText();
  assert(serverText.includes("bu-d-eu-west.snowflake.example") && serverText.includes("CLAIMS_DB") && serverText.includes("PAYMENTS") && serverText.includes("CLAIMS_RO_WH"));
  const useText = await paySection.locator('[data-use-platform="snowflake"]').innerText();
  assert(useText.includes("Open in Snowflake") && useText.includes("SELECT * FROM CLAIMS_DB.PAYMENTS.LEDGER LIMIT 10;") && useText.includes("datacontract test --server prod claims_payments_ledger-payments.yaml"));
  assert(!/SQL editor|notebook|Genie|Power BI/i.test(useText), `Snowflake Use this port leaked Databricks links: ${useText}`);
  await page.setViewportSize({ width: 1440, height: 1700 });
  await page.screenshot({ path: path.join(artifactDir, "external-product.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Request panel for external port
  await page.locator('[data-buy-box="request"]').click();
  const reqText = await panel.innerText();
  assert(reqText.includes("outside Unity Catalog") && reqText.includes("goes to the access management system directly") && reqText.includes("After the access management system approves") && reqText.includes("Snowflake"));
  const accessHref = await panel.locator('[data-external-request-port="payments"] [data-request-mode="external"]').getAttribute("href");
  assert.equal(accessHref, "https://access.example/request?product=claims_payments_ledger&port=payments&platform=snowflake");
  await page.keyboard.press("Escape");

  // Start a contract CLI sources in Propose a change
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  await panel.locator("#contract-import-source").selectOption("snowflake");
  assert((await panel.locator(".contract-start-cmd").innerText()).includes("datacontract import --format snowflake --source"));
  assert((await panel.locator("#change-yaml").inputValue()).includes('type: "snowflake"'));
  await panel.locator("#contract-import-source").selectOption("avro");
  assert((await panel.locator(".contract-start-cmd").innerText()).includes("datacontract import --format avro --source"));
  assert((await panel.locator("#change-yaml").inputValue()).includes('type: "kafka"'));
  if (await panel.locator('[data-action="discard-draft"]').count()) await panel.locator('[data-action="discard-draft"]').click();
  await page.keyboard.press("Escape");

  // Quality, Use, and Graph on external product
  await page.getByRole("tab", { name: "Quality", exact: true }).click();
  const qualText = await page.locator("#product-content").innerText();
  assert(qualText.includes("Data Contract CLI") && qualText.includes("prod") && qualText.includes("2026-11-30 06:05 UTC"));
  await page.getByRole("tab", { name: "Use", exact: true }).click();
  assert((await page.locator("#product-content").innerText()).includes("reported by the platform owner"));
  await page.getByRole("tab", { name: "Graph", exact: true }).click();
  await graphStaysInCanvas(page);
  assert((await page.locator('[data-node="claims_payments_ledger"]').innerText()).includes("Snowflake"));
  assert((await page.locator('[data-node="claims_reserving_inputs"]').innerText()).includes("external lineage"));
  assert.equal(await page.locator('.graph-edges path[data-edge-external="true"]').count(), 1);

  // External lineage edge seen from the Databricks consumer side
  await visit("graph/claims_reserving_inputs");
  assert((await page.locator('[data-node="claims_payments_ledger"]').innerText()).includes("Snowflake"));
  assert((await page.locator('[data-node="claims_payments_ledger"]').innerText()).includes("external lineage"));
  await graphStaysInCanvas(page);

  // 4. Kafka topic port
  await visit("product/real_time_claim_events");
  assert.equal(await page.locator(".external-platform-notice").innerText(), "Runs on Kafka. Listed from its contract in Git; Unity Catalog does not hold this data.");
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  assert((await page.locator('[data-contract-server="kafka"]').innerText()).includes("kafka-claims.bu-c.example:9092"));
  const kafkaUse = await page.locator('[data-use-platform="kafka"]').innerText();
  assert(kafkaUse.includes("Open in Kafka") && kafkaUse.includes("bootstrap.servers=kafka-claims.bu-c.example:9092") && kafkaUse.includes("datacontract test --server prod real_time_claim_events-claim_intake_topic.yaml"));
  assert(!/SQL editor|notebook|Genie|Power BI/i.test(kafkaUse));

  // 5. Governance Platforms table + new Analyses row + governance-platforms.png
  await visit("governance");
  await noOverflow("Governance platforms");
  assert.equal(await page.locator("#governance-platforms [data-platform-row]").count(), 6);
  const snowCells = await page.locator('[data-platform-row="snowflake"] td').allTextContents();
  assert.deepEqual(snowCells, ["4", "5", "5", "5", "1"]);
  const kafkaCells = await page.locator('[data-platform-row="kafka"] td').allTextContents();
  assert.deepEqual(kafkaCells, ["1", "1", "1", "0", "0"]);
  assert((await page.locator("#governance-analyses").innerText()).includes("External products without a passing contract test in the last 7 days"));
  await page.locator('[data-analysis="external_contract_tests"]').click();
  assert(await page.locator('[data-analysis-panel="external_contract_tests"]').isVisible());
  assert((await page.locator('[data-analysis-panel="external_contract_tests"]').innerText()).includes("Real-time claim events"));
  assert(!/bu_[bd]_/.test(await page.locator("main").innerHTML()), "Analyst Governance must still hide other BUs' findings.");
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.evaluate(() => document.querySelector("#governance-platforms").scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifactDir, "governance-platforms.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 6. About page route C paragraph
  await visit("about");
  assert(await page.getByRole("heading", { name: "Products from other platforms", exact: true }).isVisible());
  const aboutText = await page.locator(".prose").innerText();
  assert(aboutText.includes("Data Contract CLI") && aboutText.includes("no Databricks copy and no Unity Catalog object"));
}

async function checkTask13Features(page, visit, panel, noOverflow, selectScope, fileUrl) {
  // 1. Default owner home (#/mine), sidebar entries, Needs you, owned products & 12-week chart
  await page.goto(fileUrl);
  await page.waitForFunction(() => document.querySelector("main h1")?.textContent === "My products");
  assert.equal(await page.evaluate(() => location.hash), "#/mine", "Blank hash must land on the owner home #/mine.");
  assert(await page.locator('[data-nav="mine"]').isVisible(), "Owner sidebar must show My products.");
  assert(await page.locator('[data-nav="bu"]').isVisible(), "Owner sidebar must show My BU.");
  assert(await page.locator('[data-nav="kpis"]').isHidden(), "Owner sidebar must hide KPIs.");
  assert.equal(await page.locator("#persona-trigger").getAttribute("aria-haspopup"), "menu");
  assert.equal(await page.locator("#persona-trigger").getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("#persona-trigger").getAttribute("data-current-role"), "owner");
  assert.equal(await page.locator("#persona-label").innerText(), "Product owner, BU A");
  assert((await page.locator("main").innerText()).includes("Products your groups own: bu_a_claims_notification_owners."));

  // Needs you: 3 urgent tasks + 1 consumer review due within 30 days, starting with failed contract test naming port and columns
  assert.equal(await page.locator("#needs-you [data-needs-item]").count(), 4);
  const firstNeed = page.locator("#needs-you [data-needs-item]").first();
  const firstNeedText = await firstNeed.innerText();
  assert(firstNeedText.includes("Motor claims notification") && firstNeedText.includes("Notifications"), `First Needs you item must name product and port: ${firstNeedText}`);
  assert(firstNeedText.includes("incident_date") && firstNeedText.includes("lead_time_hours"), `First Needs you item must name failing columns: ${firstNeedText}`);
  await firstNeed.locator('[data-task-tab="Quality"]').click();
  await page.waitForFunction(() => document.querySelector(".product-heading") && document.querySelector("#quality-failing-rules"));
  const failRulesText = await page.locator("#quality-failing-rules").innerText();
  assert(failRulesText.includes("incident_date") && failRulesText.includes("lead_time_hours"));
  await visit("mine");

  // Owned products: 3 rows (1 active with 12-week chart + access management requests, 2 drafts with publish checklist)
  assert.equal(await page.locator("#owned-products [data-owned-product]").count(), 3);
  const motorRow = page.locator('[data-owned-product="motor_claims_notification"]');
  const motorText = await motorRow.innerText();
  assert.equal(await motorRow.locator(".stand-code").getAttribute("aria-label"), "C1·03·01");
  assert(motorText.includes("from the access management system") && motorText.includes("Notifications") && motorText.includes("Fail"));
  assert.equal(await motorRow.locator(".weekly-chart svg").count(), 1);
  assert((await motorRow.locator(".weekly-chart").innerText()).includes("14 Sep") && (await motorRow.locator(".weekly-chart").innerText()).includes("30 Nov"));
  const draftRow = page.locator('[data-owned-product="claims_intake_draft"]');
  assert((await draftRow.innerText()).includes("Publish checklist"));
  assert.equal(await draftRow.locator(".weekly-chart").count(), 0, "Drafts show publish checklist instead of query charts.");
  await page.setViewportSize({ width: 1440, height: 1120 });
  await noOverflow("Owner home");
  await checkCertificationStamps(page);
  await checkAcrylicPlates(page, ".needs-you-item");
  await page.screenshot({ path: path.join(artifactDir, "owner-home.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 2. Persona switch menu (ARIA, keyboard Escape focus return, switch to data office -> #/kpis)
  const personaTrigger = page.locator("#persona-trigger");
  const personaPopover = page.locator("#persona-popover");
  await personaTrigger.focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await personaTrigger.getAttribute("aria-expanded"), "true");
  assert(await personaPopover.isVisible());
  assert.equal(await personaPopover.locator("[data-persona-option]").count(), 2);
  assert.equal(await personaPopover.locator('[data-persona-option="owner"]').getAttribute("aria-checked"), "true");
  assert.equal(await personaPopover.locator('[data-persona-option="gdo"]').getAttribute("aria-checked"), "false");
  await page.screenshot({ path: path.join(artifactDir, "persona-switch.png") });
  await page.keyboard.press("Escape");
  assert(await personaPopover.isHidden());
  assert.equal(await personaTrigger.getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => document.activeElement.id), "persona-trigger", "Escape must return focus to the persona trigger.");

  await personaTrigger.click();
  await personaPopover.locator('[data-persona-option="gdo"]').click();
  await page.waitForFunction(() => document.querySelector("main h1")?.textContent === "Marketplace KPIs");
  assert.equal(await page.evaluate(() => location.hash), "#/kpis", "Switching to data office must land on #/kpis.");
  assert(await page.locator('[data-nav="kpis"]').isVisible(), "data office sidebar must show KPIs.");
  assert(await page.locator('[data-nav="mine"]').isHidden(), "data office sidebar must hide My products.");
  assert(await page.locator('[data-nav="bu"]').isHidden(), "data office sidebar must hide My BU.");
  assert.equal(await page.locator("#persona-label").innerText(), "Data Office");
  await page.locator("#scope-trigger").click();
  assert.equal(await page.locator('#scope-popover [data-scope-group="yours"]').count(), 0, "data office scope picker must hide Your BUs.");
  await page.keyboard.press("Escape");

  // 3. Data Office home (#/kpis): 8 rows, charts, the access management system note, split by BU, sort, region filter, product link
  assert.equal(await page.locator("#kpi-source-link").getAttribute("href"), "#/product/marketplace_kpis");
  assert.equal(await page.locator("#kpi-table [data-kpi-row]").count(), 8);
  assert.equal(await page.locator("#kpi-table .weekly-chart svg").count(), 8);
  assert((await page.locator('[data-kpi-row="time_to_access"]').innerText()).includes("Needs the access management system data. Sample values."));
  await page.evaluate(() => document.activeElement?.blur());
  await page.setViewportSize({ width: 1440, height: 1180 });
  await noOverflow("data office KPIs home");
  assert(await page.locator(".kpi-table thead th, .kpi-table tbody tr:not(.is-selected) th").evaluateAll(els => els.every(el => getComputedStyle(el).backgroundColor === "rgb(255, 255, 255)")), "KPI headers and row heads are white with rules.");
  await page.screenshot({ path: path.join(artifactDir, "gdo-kpis.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Selecting Reuse opens split by BU with all 12 BUs grouped by region in a fixed-height scrolling container
  await page.locator('[data-kpi-row="reuse"]').click();
  assert(await page.locator("#kpi-by-bu").isVisible());
  assert.equal(await page.locator("#kpi-by-bu [data-kpi-bu]").count(), 12);
  const splitText = await page.locator("#kpi-by-bu").innerText();
  assert(splitText.includes("EU West") && splitText.includes("APAC"));
  const scrollStyle = await page.locator(".kpi-bu-scroll").evaluate(el => ({
    maxHeight: parseFloat(getComputedStyle(el).maxHeight),
    overflowY: getComputedStyle(el).overflowY
  }));
  assert(scrollStyle.maxHeight > 0 && scrollStyle.maxHeight <= 400 && scrollStyle.overflowY === "auto", `KPI BU split must scroll inside fixed height: ${JSON.stringify(scrollStyle)}`);
  await page.setViewportSize({ width: 1440, height: 1120 });
  await page.locator("#kpi-by-bu").scrollIntoViewIfNeeded();
  await noOverflow("KPI split by BU");
  await page.screenshot({ path: path.join(artifactDir, "kpi-by-bu.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Sorting by current value and 12-week change updates row order
  const orderBefore = await page.locator("#kpi-by-bu [data-kpi-bu]").evaluateAll(rows => rows.map(r => r.dataset.kpiBu));
  await page.locator('[data-kpi-sort="current"]').click();
  const orderAfterCurrent = await page.locator("#kpi-by-bu [data-kpi-bu]").evaluateAll(rows => rows.map(r => r.dataset.kpiBu));
  assert.notDeepEqual(orderAfterCurrent, orderBefore, "Sorting by current value must change BU order.");
  await page.locator('[data-kpi-sort="change"]').click();
  const orderAfterChange = await page.locator("#kpi-by-bu [data-kpi-bu]").evaluateAll(rows => rows.map(r => r.dataset.kpiBu));
  assert.notDeepEqual(orderAfterChange, orderAfterCurrent, "Sorting by 12-week change must change BU order.");

  // Region filter narrows the KPI table and BU split
  const regionCounts = await page.evaluate(() => ({
    apac: window.MKT_DATA.bus.filter(bu => bu.region === "APAC").length,
    euWest: window.MKT_DATA.bus.filter(bu => bu.region === "EU West").length
  }));
  const totalBeforeFilter = await page.locator('[data-kpi-row="products_listed"] .kpi-num').innerText();
  await page.locator('[data-kpi-region="APAC"]').click();
  assert.equal(await page.locator("#kpi-by-bu [data-kpi-bu]").count(), regionCounts.apac, "APAC filter must show only APAC BUs.");
  const totalApac = await page.locator('[data-kpi-row="products_listed"] .kpi-num').innerText();
  assert.notEqual(totalApac, totalBeforeFilter, "Region filter must update KPI values.");
  await page.locator('[data-kpi-region="EU West"]').click();
  assert.equal(await page.locator("#kpi-by-bu [data-kpi-bu]").count(), regionCounts.euWest, "EU West filter must show only EU West BUs.");
  await page.locator('[data-kpi-region="All"]').click();
  assert.equal(await page.locator("#kpi-by-bu [data-kpi-bu]").count(), 12);

  // Marketplace KPIs product link & KPIs tab
  await page.locator("#kpi-source-link").click();
  await page.waitForFunction(() => document.querySelector(".product-heading")?.textContent.includes("Marketplace KPIs"));
  assert((await page.locator(".product-meta").innerText()).includes("Data Office"));
  await page.getByRole("tab", { name: "KPIs", exact: true }).click();
  const kpiTabText = await page.locator("#product-content").innerText();
  assert(kpiTabText.includes("products_listed") && kpiTabText.includes("time_to_access") && kpiTabText.includes("week") && kpiTabText.includes("region") && kpiTabText.includes("MEASURE("));
  assert(await page.locator(".sample-chart rect").count() >= 3);

  // Switch back to Product owner, BU A -> lands on #/mine
  await personaTrigger.click();
  await personaPopover.locator('[data-persona-option="owner"]').click();
  await page.waitForFunction(() => document.querySelector("main h1")?.textContent === "My products");
  assert.equal(await page.evaluate(() => location.hash), "#/mine");
  assert(await page.locator('[data-nav="mine"]').isVisible());
  assert(await page.locator('[data-nav="kpis"]').isHidden());

  // 4. "For my product" in Request panel (native + external)
  await visit("product/broker_portfolio");
  await page.locator('[data-buy-box="request"]').click();
  await panel.getByRole("button", { name: "Continue", exact: true }).click();
  assert.equal(await panel.locator('#request-principal optgroup[label="For my product"] option').count(), 3);
  await panel.locator("#request-principal").selectOption("product:motor_claims_notification");
  assert.equal(await panel.locator("#service-principal").inputValue(), "sp_motor_claims_notification");
  assert.equal(
    await panel.locator("#request-input-port-note").innerText(),
    "On approval, a pull request adds this port to Motor claims notification's input ports."
  );
  await panel.locator("#request-purpose").fill("Join broker portfolio data into Motor claims notification enrichment.");
  await panel.getByRole("button", { name: "Send request", exact: true }).click();
  await panel.getByRole("heading", { name: "Request sent.", exact: true }).waitFor();
  assert((await panel.innerText()).includes("PR #"));
  await page.keyboard.press("Escape");

  await visit("requests");
  const forProdRow = page.locator(".request-log tbody tr").filter({ hasText: "sp_motor_claims_notification" });
  assert.equal(await forProdRow.count(), 1, "Request for my product must appear in My requests.");
  assert((await forProdRow.innerText()).includes("PR #") && (await forProdRow.innerText()).includes("Motor claims notification"));

  // External port keeps the access management system-direct note alongside For my product
  await visit("product/claims_payments_ledger");
  await page.locator('[data-buy-box="request"]').click();
  await panel.locator("#request-principal").selectOption("product:motor_claims_notification");
  assert.equal(await panel.locator("#service-principal").inputValue(), "sp_motor_claims_notification");
  assert.equal(
    await panel.locator("#request-input-port-note").innerText(),
    "On approval, a pull request adds this port to Motor claims notification's input ports."
  );
  assert((await panel.locator(".external-request-box").innerText()).includes("goes to the access management system directly"));
  await page.keyboard.press("Escape");
}

async function checkFindViewport(page, visit) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await visit("find");
  await page.evaluate(() => document.fonts.ready);
  const desktop = await page.evaluate(() => {
    const plan = document.querySelector(".hall-plan").getBoundingClientRect();
    const main = document.querySelector("#main").getBoundingClientRect();
    const bottom = Math.min(innerHeight, main.bottom);
    const visibleHeight = Math.max(0, Math.min(plan.bottom, bottom) - Math.max(plan.top, main.top, 0));
    const hallC = document.querySelector('.family-C .hall').getBoundingClientRect();
    return { top: plan.top, height: plan.height, visibleHeight, planShare: visibleHeight / plan.height, viewportShare: visibleHeight / innerHeight, hallCBottom: hallC.bottom, bottom };
  });
  assert(desktop.planShare >= .5 && desktop.viewportShare >= .5, `At least half the hall plan and half the viewport height must show: ${JSON.stringify(desktop)}`);
  assert(desktop.hallCBottom <= desktop.bottom, `Hall C's first stand and aisles must fit above the desktop footer: ${JSON.stringify(desktop)}`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".rail-links .region").waitFor({ state: "attached" });
  const mobile = await page.evaluate(() => {
    const main = document.querySelector("#main").getBoundingClientRect();
    const heading = document.querySelector("main h1").getBoundingClientRect();
    const plan = document.querySelector(".hall-plan").getBoundingClientRect();
    const firstHall = document.querySelector(".hall").getBoundingClientRect();
    const controls = [".ask-button", ".views-select", ".scope-picker"].map(selector => document.querySelector(selector).getBoundingClientRect().top);
    const visibleHeight = Math.max(0, Math.min(plan.bottom, main.bottom, innerHeight) - Math.max(plan.top, main.top, 0));
    return { headingTop: heading.top, headingBottom: heading.bottom, hallTop: firstHall.top, hallBottom: firstHall.bottom, mainTop: main.top, bottom: Math.min(innerHeight, main.bottom), viewportShare: visibleHeight / innerHeight, controls };
  });
  assert(mobile.viewportShare >= .5, `The hall plan must fill at least 50% of the first phone viewport: ${JSON.stringify(mobile)}`);
  assert(mobile.headingTop >= mobile.mainTop && mobile.headingBottom <= mobile.bottom && mobile.hallTop > mobile.headingBottom && mobile.hallBottom <= mobile.bottom, `Find's heading and first hall must fit at 390 x 844: ${JSON.stringify(mobile)}`);
  assert(Math.max(...mobile.controls) - Math.min(...mobile.controls) <= 1, `Ask, Views and Marketplace share one phone row: ${JSON.stringify(mobile.controls)}`);
  const filters = page.locator('[data-action="toggle-filters"]');
  assert.equal(await filters.getAttribute("aria-expanded"), "false");
  for (const selector of [".summary-line", "#exhibitor-select", ".filter-chips", ".save-view-tools"]) {
    assert(await page.locator(selector).isHidden(), `${selector} folds into the phone Filters disclosure.`);
  }
  await filters.press("Enter");
  assert.equal(await filters.getAttribute("aria-expanded"), "true");
  assert.equal(await filters.getAttribute("aria-controls"), "find-filter-controls");
  for (const selector of [".summary-line", "#exhibitor-select", ".filter-chips", ".save-view-tools"]) {
    assert(await page.locator(`#find-filter-controls ${selector}`).isVisible(), `${selector} stays available inside Filters.`);
  }
  await page.locator("#exhibitor-select").selectOption("domain");
  assert.equal(await page.locator("[data-row]").count(), 46, "The disclosed owner picker still filters the directory.");
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await filters.press("Enter");
  assert.equal(await filters.getAttribute("aria-expanded"), "false");
  assert(await page.locator(".guide-note").isHidden(), "Find's guide banner is hidden on phones.");
  assert.equal(await page.locator(".topbar .region").count(), 0, "Phone region and refresh move into the menu.");
  await page.locator("#menu-button").click();
  assert(await page.locator(".rail-links #registry-refresh").isVisible());
  await page.locator("#menu-button").click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".topbar .region").waitFor({ state: "attached" });
  assert.equal(await page.locator(".topbar .region").count(), 1, "Desktop restores the original region/refresh node.");
  assert.equal(await page.locator(".topbar .region").evaluate(el => getComputedStyle(el).paddingLeft), "16px");
  assert(await page.locator("#exhibitor-select").isVisible(), "Desktop controls stay visible when the phone disclosure is closed.");
  console.log(`PASS: Find viewport: ${(desktop.planShare * 100).toFixed(1)}% of the hall plan, ${(desktop.viewportShare * 100).toFixed(1)}% of desktop height; ${(mobile.viewportShare * 100).toFixed(1)}% of phone height, first hall ends at ${mobile.hallBottom.toFixed(1)}px.`);
}

async function captureColdFind(file, errors, external) {
  // Hash navigation preserves a product selection; Find captures need a new context.
  const browser = await playwright.chromium.launch({ executablePath, headless: true, args: flags });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    page.on("request", request => { if (/^https?:/.test(request.url())) external.push(request.url()); });
    await page.goto(`${file}#/find`);
    await page.locator("[data-row]").first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const noLitRings = async label => {
      const rings = await page.evaluate(() => [...document.querySelectorAll("body *")]
        .filter(el => getComputedStyle(el).boxShadow.includes("rgb(255, 225, 77)"))
        .map(el => ({ classes: el.getAttribute("class"), aisle: el.closest("[data-aisle]")?.dataset.aisle })));
      assert.deepEqual(rings, [], `${label}: no element may have the lit ring without a selection or match.`);
      assert.equal(await page.locator('.aisle[aria-pressed="true"], .directory-row.is-selected, .aisle-strip.is-lit').count(), 0, label);
    };
    await noLitRings("Cold Find in a fresh browser context");
    await page.screenshot({ path: path.join(artifactDir, "desktop.png"), fullPage: true });
    await page.screenshot({ path: path.join(artifactDir, "desktop-viewport.png") });
    await page.locator('[data-aisle="C1·00"]').hover();
    await noLitRings("Hovering C1 · 00");
    await page.keyboard.press("Tab");
    await page.locator('[data-aisle="C1·00"]').focus();
    await noLitRings("Focusing C1 · 00");
    await page.locator('[data-row="policy_master"]').focus();
    await noLitRings("Focusing a directory row");
    await page.reload();
    await page.locator("[data-row]").first().waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(artifactDir, "mobile.png"), fullPage: true });
    await page.screenshot({ path: path.join(artifactDir, "mobile-viewport.png") });
  } finally { await context.close(); await browser.close(); }
}

async function checkAisleRingClearance(page, label) {
  const gaps = await page.locator('.aisle-strip.is-lit, .aisle[aria-pressed="true"] .aisle-strip').evaluateAll(strips => strips.map(strip => {
    const aisle = strip.closest(".aisle"), style = getComputedStyle(strip);
    const spreads = [...style.boxShadow.matchAll(/0px 0px 0px ([\d.]+)px/g)].map(([, value]) => Number(value));
    const reach = Math.max(...spreads, style.outlineStyle === "none" ? 0 : parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth));
    const box = strip.getBoundingClientRect();
    const labelBottom = Math.max(...[...aisle.querySelectorAll(".aisle-number, .aisle-name, .aisle-count")].map(el => el.getBoundingClientRect().bottom));
    const next = aisle.nextElementSibling;
    return { aisle: aisle.dataset.aisle, labelGap: box.top - reach - labelBottom, nextGap: next?.matches(".aisle") ? next.getBoundingClientRect().top - box.bottom - reach : null };
  }));
  assert(gaps.length, `${label}: measure a selected or lit aisle.`);
  assert(gaps.every(gap => gap.labelGap >= 2 && (gap.nextGap === null || gap.nextGap >= 2)), `${label}: rings must clear labels and neighbouring aisles by 2px: ${JSON.stringify(gaps)}`);
  console.log(`PASS: ${label}: minimum ring clearance ${Math.min(...gaps.flatMap(gap => [gap.labelGap, ...(gap.nextGap === null ? [] : [gap.nextGap])])).toFixed(1)}px.`);
}

async function checkStandHeaderMetadata(page) {
  const metadata = await page.locator(".acrylic-header .product-subtitle, .acrylic-header p").evaluateAll(els => els.map(el => {
    const probe = document.createElement("span");
    el.append(probe);
    probe.style.color = "var(--secondary)";
    const secondary = getComputedStyle(probe).color;
    probe.style.color = "var(--hall-ink)";
    const hallInk = getComputedStyle(probe).color;
    probe.remove();
    return { text: el.textContent.trim(), color: getComputedStyle(el).color, secondary, hallInk };
  }));
  assert(metadata.length, "A stand header must have metadata to check.");
  assert(metadata.every(meta => meta.color === meta.secondary && meta.color !== meta.hallInk), `Stand header metadata must use secondary ink: ${JSON.stringify(metadata)}`);
}

async function checkTowerDoubleRing(page, selector, keyline = "plate") {
  const rings = await page.locator(selector).evaluateAll(els => els.map(el => {
    const style = getComputedStyle(el);
    return { shadow: style.boxShadow, outline: style.outlineColor, offset: style.outlineOffset, top: style.borderTopColor, bottom: style.borderBottomColor, left: style.borderLeftColor, right: style.borderRightColor };
  }));
  assert(rings.length, `Missing selected tower ${keyline}: ${selector}`);
  for (const ring of rings) {
    if (keyline === "row head") {
      assert(ring.shadow.includes("rgb(255, 255, 255) 0px 0px 0px 4px inset") && ring.outline === "rgb(255, 225, 77)" && ring.offset === "-2px", `Selected tower row head needs white inside yellow: ${JSON.stringify(ring)}`);
    } else if (keyline === "row") {
      assert(ring.top === "rgb(255, 225, 77)" && ring.bottom === ring.top && ring.shadow.includes("rgb(255, 255, 255) 0px 2px 0px 0px inset") && ring.shadow.includes("rgb(255, 255, 255) 0px -2px 0px 0px inset"), `Selected tower row keylines need white inside yellow: ${JSON.stringify(ring)}`);
    } else if (keyline === "column") {
      assert(ring.left === "rgb(255, 225, 77)" && ring.right === ring.left && ring.shadow.includes("rgb(255, 255, 255) 1px 0px 0px 0px inset") && ring.shadow.includes("rgb(255, 255, 255) -1px 0px 0px 0px inset"), `Selected tower column keylines need white inside yellow: ${JSON.stringify(ring)}`);
    } else if (keyline === "row end") {
      assert(ring.shadow.includes("rgb(255, 225, 77) -2px 0px 0px 0px inset") && ring.shadow.includes("rgb(255, 255, 255) -4px 0px 0px 0px inset"), `Selected tower row must close its double ring: ${JSON.stringify(ring)}`);
    } else if (keyline === "column end") {
      assert(ring.bottom === "rgb(255, 225, 77)" && ring.shadow.includes("rgb(255, 255, 255) 0px -2px 0px 0px inset"), `Selected tower column must close its double ring: ${JSON.stringify(ring)}`);
    } else {
      assert(ring.shadow.includes("rgb(255, 255, 255) 0px 0px 0px 2px") && ring.shadow.includes("rgb(255, 225, 77) 0px 0px 0px 4px"), `Selected tower plates need the white/yellow double ring: ${JSON.stringify(ring)}`);
    }
  }
}

async function checkAcrylicPlates(page, selector, hallEdge = false) {
  const plates = await page.locator(selector).evaluateAll(els => els.map(el => {
    const cs = getComputedStyle(el);
    return { background: cs.backgroundColor, radius: cs.borderTopLeftRadius, shadow: cs.boxShadow, edge: cs.borderTopWidth };
  }));
  assert(plates.length, `Missing plates: ${selector}`);
  for (const plate of plates) {
    assert(!["rgb(255, 255, 255)", "rgba(0, 0, 0, 0)"].includes(plate.background), `${selector} needs its acrylic plate: ${JSON.stringify(plate)}`);
    assert.equal(plate.radius, "12px", selector);
    assert(plate.shadow.includes("0px 1px 2px") && plate.shadow.includes("0px 8px 24px"), `${selector} uses the shared lift: ${plate.shadow}`);
    if (hallEdge) assert.equal(plate.edge, "3px", selector);
  }
}

async function checkCertificationStamps(page, allTiers = false) {
  const stamps = await page.locator(".certification").evaluateAll(els => els.map(el => {
    const cs = getComputedStyle(el);
    return { tier: [...el.classList].find(c => c.startsWith("certification--"))?.replace("certification--", ""), word: el.textContent.trim().toLowerCase(), border: cs.borderTopStyle, width: cs.borderTopWidth, background: cs.backgroundColor, color: cs.color };
  }));
  assert(stamps.length, "Certification must render a stamp.");
  for (const stamp of stamps) {
    assert(["gold", "silver", "bronze", "none"].includes(stamp.tier), `Missing tier stamp: ${JSON.stringify(stamp)}`);
    assert.equal(stamp.word, stamp.tier === "none" ? "uncertified" : stamp.tier);
    assert.equal(stamp.border, { gold: "solid", silver: "double", bronze: "solid", none: "dashed" }[stamp.tier]);
    assert.equal(stamp.width, stamp.tier === "silver" ? "3px" : "1px");
    assert.equal(stamp.background, stamp.tier === "gold" ? "rgb(12, 58, 70)" : "rgb(255, 255, 255)");
    assert.equal(stamp.color, stamp.tier === "gold" ? "rgb(255, 255, 255)" : "rgb(12, 58, 70)");
  }
  if (allTiers) assert.deepEqual([...new Set(stamps.map(s => s.tier))].sort(), ["bronze", "gold", "none", "silver"]);
}

async function checkAcrylicPalette(page) {
  const checks = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const probe = document.createElement("span");
    document.body.append(probe);
    const rgb = color => {
      // Canvas resolves rgb(), color-mix() and CSS variables through the browser.
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n / 255);
    };
    const resolve = value => { probe.style.color = value; return rgb(getComputedStyle(probe).color); };
    const lum = c => c.map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
    const ratio = (a, b) => (Math.max(lum(a), lum(b)) + .05) / (Math.min(lum(a), lum(b)) + .05);
    const text = [];
    for (const fg of ["--ink", "--secondary", "--petrol", "--success", "--warning", "--critical"]) {
      for (const bg of ["--paper", "--panel", "--table-head", "--hover-wash", "--pressed-wash", "--lit-wash"]) {
        text.push({ pair: `${fg} on ${bg}`, contrast: ratio(resolve(`var(${fg})`), resolve(`var(${bg})`)) });
      }
    }
    const halls = [];
    for (const family of "ABCDE") {
      const chip = document.querySelector(`.family-${family} .hall-sign .hall-code`);
      const cs = getComputedStyle(chip);
      const tint = resolve(`var(--hall-${family.toLowerCase()}-tint)`);
      const signal = rgb(cs.backgroundColor);
      const fg = rgb(cs.color);
      const bestChip = Math.max(ratio(signal, resolve("#ffffff")), ratio(signal, resolve("#071012")));
      halls.push({ family, chip: ratio(fg, signal), bestChip, tintInk: ratio(tint, resolve(`var(--hall-${family.toLowerCase()}-ink)`)), ringBoundary: ratio(tint, resolve("var(--petrol)")) });
    }
    const strip = document.querySelector(".aisle-strip").cloneNode(true);
    const selected = document.createElement("button");
    selected.className = "aisle";
    selected.setAttribute("aria-pressed", "true");
    selected.append(strip);
    document.querySelector(".hall").append(selected);
    const ring = getComputedStyle(strip);
    const ringStyle = { shadow: ring.boxShadow, outline: ring.outlineColor, outlineWidth: ring.outlineWidth, outlineOffset: ring.outlineOffset };
    selected.remove();
    const result = { text, halls, ringStyle, litEdge: ratio(resolve("var(--lit)"), resolve("var(--petrol)")), lift: root.getPropertyValue("--lift").trim() };
    probe.remove();
    return result;
  });
  assert(checks.text.every(pair => pair.contrast >= 4.5), `Acrylic text contrast: ${JSON.stringify(checks.text.filter(pair => pair.contrast < 4.5))}`);
  for (const hall of checks.halls) {
    assert(hall.chip >= 4.5 && Math.abs(hall.chip - hall.bestChip) < .02, `Hall ${hall.family} must use the more legible white/dark code text: ${JSON.stringify(hall)}`);
    assert(hall.tintInk >= 4.5 && hall.ringBoundary >= 3, `Hall ${hall.family} tint text and selection boundary: ${JSON.stringify(hall)}`);
  }
  assert(checks.litEdge >= 3, "Lit yellow must contrast against the petrol perimeter.");
  assert(checks.ringStyle.shadow.includes("rgb(255, 255, 255) 0px 0px 0px 2px") && checks.ringStyle.shadow.includes("rgb(255, 225, 77) 0px 0px 0px 4px"), `Selected aisles need 2px white then 2px lit: ${JSON.stringify(checks.ringStyle)}`);
  assert.equal(checks.ringStyle.outline, "rgb(12, 58, 70)");
  assert.equal(checks.ringStyle.outlineWidth, "1px");
  assert.equal(checks.ringStyle.outlineOffset, "4px");
  assert(checks.lift, "The shared panel lift is a token.");
}

async function checkAcrylicTowerTiles(page) {
  const failures = await page.evaluate(() => {
    const host = document.createElement("div");
    document.querySelector("#main.group-view").append(host);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const lum = (color, base) => {
      ctx.clearRect(0, 0, 1, 1);
      if (base) { ctx.fillStyle = base; ctx.fillRect(0, 0, 1, 1); }
      ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
    };
    const issues = [];
    for (const family of "ABCDE") for (const step of [1, 2, 3]) {
      const tile = document.createElement("button");
      tile.className = `tower-tile family-${family} step-${step}`;
      tile.textContent = "8"; host.append(tile);
      const s = getComputedStyle(tile), fg = lum(s.color), bg = lum(s.backgroundColor);
      const contrast = (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
      if (contrast < 4.5 || s.borderRadius !== "6px" || s.borderTopWidth !== "1px" || s.borderTopColor !== "rgb(8, 38, 43)") issues.push({ family, step, contrast, radius: s.borderRadius, border: s.borderTop });
    }
    const selection = getComputedStyle(host, "::selection");
    for (const token of ["--tower-ground", "--tower-panel"]) {
      const fg = lum(selection.color), bg = lum(selection.backgroundColor, getComputedStyle(host).getPropertyValue(token));
      const contrast = (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
      if (contrast < 4.5) issues.push({ selection: token, contrast });
    }
    host.remove();
    return issues;
  });
  assert.deepEqual(failures, [], `Every hall/brightness combination needs AA counts and acrylic tile edges: ${JSON.stringify(failures)}`);
}

async function checkGroupContrast(page, label) {
  const failures = await page.evaluate(() => {
    const parseColor = str => {
      if (!str || str === "transparent") return null;
      const rgb = str.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
      if (rgb) {
        let a = rgb[4] === undefined ? 1 : (rgb[4].endsWith("%") ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4]));
        return [parseFloat(rgb[1]) / 255, parseFloat(rgb[2]) / 255, parseFloat(rgb[3]) / 255, a];
      }
      const srgb = str.match(/^color\(\s*srgb\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i);
      if (srgb) {
        let a = srgb[4] === undefined ? 1 : (srgb[4].endsWith("%") ? parseFloat(srgb[4]) / 100 : parseFloat(srgb[4]));
        return [parseFloat(srgb[1]), parseFloat(srgb[2]), parseFloat(srgb[3]), a];
      }
      return null;
    };
    const composite = (fg, bg) => {
      const a = fg[3];
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
    };
    const lum = c => {
      const lin = v => { const x = Math.max(0, Math.min(1, v)); return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    };
    const ratio = (c1, c2) => {
      const [l1, l2] = [lum(c1), lum(c2)].sort((a, b) => b - a);
      return (l1 + 0.05) / (l2 + 0.05);
    };
    const resolveBg = el => {
      const chain = [];
      for (let cur = el; cur; cur = cur.parentElement) {
        const bg = parseColor(getComputedStyle(cur).backgroundColor);
        if (bg && bg[3] > 0) {
          chain.push(bg);
          if (bg[3] >= 0.999) break;
        }
      }
      let out = [8 / 255, 38 / 255, 43 / 255, 1];
      for (let i = chain.length - 1; i >= 0; i--) out = composite(chain[i], out);
      return out;
    };
    const rootEl = document.querySelector("#main.group-view");
    if (!rootEl) return [{ text: "missing #main.group-view", ratio: 0 }];
    const bad = [];
    const seen = new Set();
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const el = node.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (el.closest(".sr-only, [hidden], script, style")) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      const fgRaw = parseColor(style.color);
      if (!fgRaw) continue;
      const bg = resolveBg(el);
      const fg = fgRaw[3] < 0.999 ? composite(fgRaw, bg) : fgRaw;
      const cr = ratio(fg, bg);
      if (cr < 4.5) {
        bad.push({
          tag: el.tagName.toLowerCase(),
          cls: el.className,
          text: el.textContent.trim().slice(0, 48),
          fg: style.color,
          bg: getComputedStyle(el).backgroundColor,
          ratio: Number(cr.toFixed(2))
        });
      }
    }
    return bad;
  });
  assert.deepEqual(failures, [], `WCAG AA contrast failed in Group view (${label}): ${JSON.stringify(failures.slice(0, 8))}`);
}

async function checkTask15Features(browser, page, visit, noOverflow, fileUrl, errors, external) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await visit("group");
  assert(await page.locator("#main.group-view").isVisible(), "Group view must apply .group-view night set.");
  await noOverflow("Task 15 Group tower desktop");

  // 1. Departure board, grid structure, non-empty counts, no zeros in empty cells
  const boardText = await page.locator(".tower-board").innerText();
  const boardFigures = await page.evaluate(() => {
    const data = window.MKT_DATA;
    const listed = data.products.filter(p => (p.registry || p).publication === "global");
    const domainCount = listed.filter(p => (p.registry || p).owner_kind === "domain").length;
    return {total: listed.length, domain: domainCount, bu: listed.length - domainCount};
  });
  for (const piece of ["Global products", String(boardFigures.total), "Global domain products", String(boardFigures.domain), "BU products listed", String(boardFigures.bu), "Certified share", "SLA runs met this week", "Cross-BU reader groups"]) {
    assert(boardText.includes(piece), `Departure board missing ${piece}: ${boardText}`);
  }
  assert(/\d+%/.test(boardText) && /\d+ \/ \d+/.test(boardText), `Departure board needs a share and a runs figure: ${boardText}`);
  assert.equal(await page.locator(".tower-table .tower-family-head").count(), 5, "Five family column groups A-E.");
  assert.equal(await page.locator(".tower-table [data-tower-hall]").count(), await page.evaluate(() => window.MKT_DATA.domains.length), "One column per hall.");
  assert.equal(await page.locator(".tower-table tr.tower-domain-row").count(), 1, "Domain owners first row.");
  assert.equal(await page.locator(".tower-table tr[data-tower-bu-row]").count(), 12, "One row per BU.");
  assert.equal(await page.locator(".tower-table .tower-tile").evaluateAll(els => els.every(el => /^\d+$/.test(el.textContent.trim()) && Number(el.textContent.trim()) > 0)), true, "Every non-empty tile shows its positive integer count.");
  assert.equal(await page.locator('.tower-table .tower-cell:not(:has(.tower-tile))').evaluateAll(els => els.every(el => el.textContent.trim() === "" && el.querySelector(".tower-dot"))), true, "Empty cells use a dot and never a zero.");
  const c1Name = await page.evaluate(() => window.MKT_DATA.domains.find(d => d.hall === "C1").name.replace(/ Management$/, ""));
  assert.equal(await page.locator('.tower-tile[data-matrix-hall="C1"][data-matrix-bu="BU-D"]').getAttribute("aria-label"), `5 global products in ${c1Name}, BU D`);

  // Check reduced-motion disables tile transition on the reducedMotion page
  assert.equal(await page.locator(".tower-tile").first().evaluate(el => getComputedStyle(el).transitionDuration), "0s", "prefers-reduced-motion must disable tile brightness transition.");

  // Check WCAG AA at rest
  await checkAcrylicTowerTiles(page);
  await checkGroupContrast(page, "default overview");

  // 2. Detail panel: default -> BU selected -> Tile selected -> Hall selected -> clear
  assert((await page.locator("#tower-detail").innerText()).includes("Group overview"));
  await page.locator('[data-tower-bu="BU-D"]').click();
  assert(await page.locator('tr[data-tower-row="BU-D"].is-row-selected').isVisible(), "Selecting BU row head highlights row.");
  const buDetail = await page.locator("#tower-detail").innerText();
  for (const piece of ["BU D", "EU West", "Global products", "Certified share", "SLA runs met this week", "Cross-BU reader groups"]) {
    assert(buDetail.includes(piece), `BU detail panel missing ${piece}`);
  }
  await checkGroupContrast(page, "BU selected");
  await checkTowerDoubleRing(page, 'tr.is-row-selected .tower-row-btn', "row head");
  await checkTowerDoubleRing(page, 'tr.is-row-selected > :is(th, td)', "row");
  await checkTowerDoubleRing(page, 'tr.is-row-selected > td:last-child', "row end");
  await page.screenshot({ path: path.join(artifactDir, "group-tower-selected.png") });

  // Inspect a tile from the detail panel -> lists products as links + Open in the directory
  await page.locator('#tower-detail [data-tower-select-tile="C1|BU-D"]').click();
  assert(await page.locator('.tower-tile[data-matrix-hall="C1"][data-matrix-bu="BU-D"].is-selected').isVisible(), "Selected tile gets lit outline.");
  const tileDetail = await page.locator("#tower-detail").innerText();
  assert(tileDetail.includes(`${c1Name} · BU D`) && tileDetail.includes("Open in the directory"));
  assert(await page.locator('#tower-detail a[href^="#/product/"]').count() === 5, "Tile detail lists its 5 product links.");
  await checkCertificationStamps(page);
  await checkTowerDoubleRing(page, '.tower-tile.is-selected');
  await checkGroupContrast(page, "tile selected");
  await page.screenshot({ path: path.join(artifactDir, "group-tower-tile-selected.png") });

  // Select a hall column head
  await page.locator('#group-matrix [data-tower-hall="C1"]').click();
  assert(await page.locator('#group-matrix [data-tower-hall="C1"].is-selected').isVisible(), "Selected hall head gets lit outline.");
  const hallDetail = await page.locator("#tower-detail").innerText();
  const c1Full = await page.evaluate(() => window.MKT_DATA.domains.find(d => d.hall === "C1").name);
  for (const piece of [c1Full, "Global Claims domain owner", "Domain products", "Contributing BUs", "BU D"]) {
    assert(hallDetail.includes(piece), `Hall detail panel missing ${piece}`);
  }
  await checkGroupContrast(page, "hall selected");
  await checkTowerDoubleRing(page, '.tower-col-btn.is-selected');
  await checkTowerDoubleRing(page, '.tower-cell.is-col-selected, .tower-vbar-cell.is-col-selected', "column");
  await checkTowerDoubleRing(page, '.tower-vbar-cell.is-col-selected', "column end");
  await page.screenshot({ path: path.join(artifactDir, "group-tower-column-selected.png") });
  await page.locator('[data-action="tower-clear-selection"]').click();
  assert((await page.locator("#tower-detail").innerText()).includes("Group overview"));

  // 3. Controls: region filter, family chips dimming, hide-empty toggle, BU search
  await page.locator('[data-tower-region="APAC"]').click();
  assert.equal(await page.locator("tr[data-tower-bu-row]:not([hidden])").count(), 2, "APAC region narrows to 2 BUs.");
  await page.locator('[data-tower-region="All"]').click();
  assert.equal(await page.locator("tr[data-tower-bu-row]:not([hidden])").count(), 12);

  await page.locator('[data-tower-family="C"]').click();
  assert.equal(await page.locator('[data-tower-family="C"]').getAttribute("aria-pressed"), "true");
  assert(await page.locator('.tower-tile[data-family-col="A"].is-dimmed').count() > 0, "Family C chip dims Family A tiles.");
  assert.equal(await page.locator('.tower-tile[data-family-col="C"].is-dimmed').count(), 0, "Family C tiles stay bright.");
  await checkGroupContrast(page, "family dimmed");

  await page.locator("#tower-hide-empty").check();
  const cActiveOes = await page.locator("tr[data-tower-bu-row]:not([hidden])").count();
  assert(cActiveOes > 0 && cActiveOes < 12, `Hide-empty with family C active must narrow BUs (got ${cActiveOes}).`);
  await page.locator("#tower-hide-empty").uncheck();
  await page.locator('[data-tower-family="C"]').click();

  await page.locator("#tower-bu-search").fill("BU D");
  assert.equal(await page.locator("tr[data-tower-bu-row]:not([hidden])").count(), 1, "BU search narrows to matching BU.");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "tower-bu-search", "BU search keeps focus while filtering.");
  await page.locator('[data-action="tower-reset-filters"]').click();
  assert.equal(await page.locator("tr[data-tower-bu-row]:not([hidden])").count(), 12);

  // 4. Clicking a tile still opens Find filtered by hall and BU
  await page.locator('.tower-tile[data-matrix-hall="C1"][data-matrix-bu="BU-D"]').click();
  await page.waitForURL(/#\/find/);
  await page.locator("[data-row]").first().waitFor();
  assert.equal(await page.locator("#exhibitor-select").inputValue(), "BU-D");
  assert.equal(await page.locator("[data-row]").count(), 5, "Clicking C1/BU-D tile opens its 5 products in Find.");
  assert(!(await page.locator("#main").evaluate(el => el.classList.contains("group-view"))), "Leaving Group view removes .group-view.");

  // 5. 70-BU synthetic stress test via addInitScript before app.js runs (normal motion to check 160ms transition)
  const browser70 = await playwright.chromium.launch({ executablePath, headless: true, args: flags });
  const context70 = await browser70.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "no-preference" });
  const page70 = await context70.newPage();
  page70.on("pageerror", error => errors.push(`70-BU Group: ${error.message}`));
  page70.on("console", msg => { if (msg.type() === "error") errors.push(`70-BU Group: ${msg.text()}`); });
  page70.on("request", req => { if (/^https?:/.test(req.url()) && !req.url().startsWith("http://127.0.0.1:")) external.push(req.url()); });
  try {
    await page70.addInitScript(() => {
      let store;
      Object.defineProperty(window, "MKT_DATA", {
        configurable: true,
        enumerable: true,
        get() { return store; },
        set(val) {
          const extraRegions = ["EU West", "EU Central", "APAC", "Americas"];
          const template = val.products.find(p => p.registry.publication === "global" && p.registry.owner_kind !== "domain");
          const domains = val.domains.map(d => d.hall);
          for (let i = 13; i <= 70; i++) {
            const code = String(i).padStart(2, "0");
            const id = `BU-${code}`;
            const region = extraRegions[(i - 13) % extraRegions.length];
            val.bus.push({ id, name: `BU ${code}`, region, workbench: `adb-bu-${code}.example`, data_office_group: `bu_${code}_data_office` });
            // Give 22 synthetic BUs between 1 and 5 global products; leave remaining 36 at 0
            if (i <= 34) {
              const count = (i % 5) + 1;
              for (let k = 0; k < count; k++) {
                const clone = JSON.parse(JSON.stringify(template));
                const hall = domains[(i * 3 + k) % domains.length];
                clone.spec.id = `synth_global_${code}_${k}`;
                clone.spec.name = `Synthetic ${hall} product ${code}-${k + 1}`;
                clone.spec.domain = hall;
                clone.spec.tenant = id;
                clone.registry.stand = 60 + k;
                val.products.push(clone);
              }
            }
          }
          store = val;
        }
      });
    });
    await page70.goto(`${fileUrl}#/group`);
    await page70.evaluate(() => document.fonts.ready);
    await page70.locator("#group-matrix .tower-table").waitFor();

    assert.equal(await page70.locator("tr[data-tower-bu-row]").count(), 70, "70-BU test must render all 70 BU rows.");
    assert.equal(await page70.locator("tr.tower-domain-row").count(), 1);
    const tileDuration = await page70.locator(".tower-tile").first().evaluate(el => getComputedStyle(el).transitionDuration);
    assert(tileDuration.startsWith("0.16s"), `Tile brightness transition must be 160ms (got ${tileDuration}).`);

    const metrics70 = await page70.evaluate(() => {
      const grid = document.querySelector("#group-matrix");
      const detail = document.querySelector("#tower-detail");
      const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const gridOverflowX = grid.scrollWidth - grid.clientWidth;
      const beforeHead = grid.querySelector("thead").getBoundingClientRect();
      const gridRect = grid.getBoundingClientRect();
      grid.scrollTop = 900;
      const scrolledTop = grid.scrollTop;
      const afterHead = grid.querySelector("thead").getBoundingClientRect();
      grid.scrollTop = 0;
      return {
        docOverflow,
        gridOverflowX,
        gridHeight: grid.clientHeight,
        gridScrollHeight: grid.scrollHeight,
        detailVisible: detail.getBoundingClientRect().top < window.innerHeight,
        scrolledTop,
        headPinned: Math.abs(afterHead.top - beforeHead.top) <= 1.5 && afterHead.top >= gridRect.top - 1
      };
    });
    assert(metrics70.docOverflow <= 0, `70-BU page must not overflow horizontally at 1440px (overflow=${metrics70.docOverflow}).`);
    assert(metrics70.gridOverflowX <= 1, `70-BU tower grid must have no horizontal scroll at 1440px (overflow=${metrics70.gridOverflowX}).`);
    assert(metrics70.gridHeight <= 580 && metrics70.gridScrollHeight > metrics70.gridHeight, `70-BU grid must scroll vertically inside fixed height: ${JSON.stringify(metrics70)}`);
    assert(metrics70.scrolledTop > 400 && metrics70.headPinned, `70-BU sticky header must stay visible after scrolling: ${JSON.stringify(metrics70)}`);
    assert(metrics70.detailVisible, "70-BU detail panel must remain visible beside the grid.");
    await page70.screenshot({ path: path.join(artifactDir, "group-tower-70.png") });

    // Toggle Hide BUs without global products narrows 70 -> 34
    await page70.locator("#tower-hide-empty").check();
    const nonEmptyCount = await page70.locator("tr[data-tower-bu-row]:not([hidden])").count();
    assert.equal(nonEmptyCount, 34, `Hide empty must narrow 70 BUs to 34 non-empty BUs (got ${nonEmptyCount}).`);
    await page70.locator("#tower-hide-empty").uncheck();
    assert.equal(await page70.locator("tr[data-tower-bu-row]:not([hidden])").count(), 70);
  } finally {
    await browser70.close();
  }

  // 6. 390px mobile layout: no page overflow, horizontal grid scroll with sticky first column, wrapped board, stacked detail
  await page.setViewportSize({ width: 390, height: 844 });
  await visit("group");
  await noOverflow("Task 15 Group tower mobile 390px");
  const mobileMetrics = await page.evaluate(() => {
    const grid = document.querySelector("#group-matrix");
    const detail = document.querySelector("#tower-detail");
    const board = document.querySelector(".tower-board");
    const gridRect = grid.getBoundingClientRect();
    const detailRect = detail.getBoundingClientRect();
    const firstHead = grid.querySelector("tr.tower-domain-row .tower-row-head");
    const leftBefore = firstHead.getBoundingClientRect().left;
    grid.scrollLeft = 240;
    const scrolledLeft = grid.scrollLeft;
    const leftAfter = firstHead.getBoundingClientRect().left;
    grid.scrollLeft = 0;
    return {
      gridScrollsX: grid.scrollWidth > grid.clientWidth + 40,
      scrolledLeft,
      stickyColPinned: Math.abs(leftAfter - leftBefore) <= 1.5 && Math.abs(leftAfter - gridRect.left) <= 3,
      detailBelowGrid: detailRect.top >= gridRect.bottom - 1,
      boardWrapped: board.getBoundingClientRect().height > 70
    };
  });
  assert(mobileMetrics.gridScrollsX && mobileMetrics.scrolledLeft > 100 && mobileMetrics.stickyColPinned, `Mobile grid must scroll horizontally with sticky first column: ${JSON.stringify(mobileMetrics)}`);
  assert(mobileMetrics.detailBelowGrid, `Mobile detail panel must stack under grid: ${JSON.stringify(mobileMetrics)}`);
  assert(mobileMetrics.boardWrapped, `Mobile departure board must wrap: ${JSON.stringify(mobileMetrics)}`);
  await checkGroupContrast(page, "mobile 390px");
  await page.screenshot({ path: path.join(artifactDir, "group-tower-mobile.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function checkTask14Features(page, visit, panel, noOverflow) {
  // 1. Motor claims notification Use tab: Consumers table + consumers.png
  await visit("product/motor_claims_notification");
  await page.getByRole("tab", { name: "Use", exact: true }).click();
  const consumersSection = page.locator("#use-consumers");
  await consumersSection.waitFor();
  assert.equal(await consumersSection.locator("[data-consumer-row]").count(), 5, "Motor claims notification must list all 5 consumers.");
  const consumersText = await consumersSection.innerText();
  for (const expected of [
    "Motor FNOL status API", "API", "Case handling copilot", "agent",
    "Motor KPI partner feed", "partner feed", "Broker claims export feed",
    "Claims photo audit workbench", "proposed", "Outside group · allowed",
    "Outside group · not allowed", "2026-12-18", "Due within 30 days"
  ]) {
    assert(consumersText.includes(expected), `Use tab Consumers table missing "${expected}": ${consumersText}`);
  }
  await page.setViewportSize({ width: 1440, height: 1120 });
  await consumersSection.scrollIntoViewIfNeeded();
  await noOverflow("Use tab consumers");
  await checkCertificationStamps(page);
  assert(await page.locator(".consumers-table tbody th").evaluateAll(els => els.every(el => getComputedStyle(el).backgroundColor === "rgb(255, 255, 255)")), "Consumer names use neutral plates.");
  await page.screenshot({ path: path.join(artifactDir, "consumers.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 2. Register a service: draft YAML with all fields, checklist, outbound gate, stops at Open pull request + register-service.png
  await consumersSection.getByRole("button", { name: "Register a service", exact: true }).click();
  assert(await panel.locator("[data-consumer-checklist]").isVisible(), "Register a service must display the consumer checklist.");
  assert(await panel.locator('[data-action="open-pr"]').isDisabled(), "Open pull request must stay disabled before Check.");
  await panel.locator('[data-editor-mode="yaml"]').click();
  const consumerYaml = await panel.locator("#change-yaml").inputValue();
  for (const field of [
    "id:", "name:", "kind:", "owner_group:", "bu:", "service_principal:",
    "purpose:", "reads:", "product:", "port:", "contract_version:",
    "output_to:", "review_date:", "status:", "platform:"
  ]) {
    assert(consumerYaml.includes(field), `Consumer YAML missing field "${field}": ${consumerYaml}`);
  }
  await page.setViewportSize({ width: 1440, height: 1320 });
  await noOverflow("Register a service panel");
  await page.screenshot({ path: path.join(artifactDir, "register-service.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Outbound check fails when choosing outside_group on Notifications (outboundAllowed: false)
  await panel.locator('[data-editor-mode="form"]').click();
  await panel.locator("#consumer-output").selectOption("outside_group");
  assert.equal(await panel.locator('[data-consumer-check="consumer-outbound"]').getAttribute("data-check-result"), "fail");
  await panel.locator('[data-action="lint"]').click();
  assert(await panel.locator('[data-action="open-pr"]').isDisabled(), "Disallowed outbound consumer must not enable Open pull request.");
  await panel.locator("#consumer-output").selectOption("internal");
  assert.equal(await panel.locator('[data-consumer-check="consumer-outbound"]').getAttribute("data-check-result"), "pass");
  await panel.locator('[data-action="lint"]').click();
  assert(await panel.locator('[data-action="open-pr"]').isEnabled(), "Valid consumer draft must enable Open pull request after Check.");
  await panel.locator('[data-action="open-pr"]').click();
  assert((await panel.innerText()).includes("Pull request opened") && (await panel.innerText()).includes("No repository was changed"));
  await page.keyboard.press("Escape");

  // 3. Breaking contract change lists affected consumers next to downstream products and states owners get notice
  await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
  await panel.locator('[data-edit-classification]').first().selectOption("restricted");
  await panel.locator('[data-action="lint"]').click();
  const breakingBox = panel.locator('[data-breaking-change="true"]');
  await breakingBox.waitFor();
  const breakingText = await breakingBox.innerText();
  assert(breakingText.includes("Downstream products") && breakingText.includes("Claims notification, group view"), `Breaking check missing downstream products: ${breakingText}`);
  assert(breakingText.includes("Affected consumers") && breakingText.includes("Motor FNOL status API") && breakingText.includes("Broker claims export feed"), `Breaking check missing affected consumers: ${breakingText}`);
  assert(breakingText.includes("owners") || breakingText.includes("Owners"), `Breaking check must state owners get notice: ${breakingText}`);
  assert(breakingText.includes("notice"), `Breaking check must state owners get notice: ${breakingText}`);
  if (await panel.locator('[data-action="discard-draft"]').count()) await panel.locator('[data-action="discard-draft"]').click();
  await page.keyboard.press("Escape");

  // 4. Request panel: "A registered service" lists user-group consumers, fills service principal and names consumer entry
  await visit("product/claimant_communications");
  await page.locator('[data-buy-box="request"]').click();
  await panel.getByRole("button", { name: "Continue", exact: true }).click();
  const serviceOptions = await panel.locator('#request-principal optgroup[label="A registered service"] option').count();
  assert(serviceOptions >= 3, `Expected at least 3 registered services for user groups, got ${serviceOptions}`);
  assert.equal(await panel.locator('#request-principal option[value="service"]').count(), 1, "Free-text service principal option must remain.");
  await panel.locator("#request-principal").selectOption("consumer:motor_fnol_status_api");
  assert.equal(await panel.locator("#service-principal").inputValue(), "sp_motor_fnol_status_api");
  const consumerNote = await panel.locator("#request-consumer-note").innerText();
  assert(consumerNote.includes("Motor FNOL status API") && consumerNote.includes("motor_fnol_status_api"));
  await panel.locator("#request-purpose").fill("Serve claimant communications status inside the Motor FNOL status API.");
  await panel.getByRole("button", { name: "Send request", exact: true }).click();
  await panel.getByRole("heading", { name: "Request sent.", exact: true }).waitFor();
  assert((await panel.innerText()).includes("Motor FNOL status API"));
  await page.keyboard.press("Escape");
  await visit("requests");
  const consumerReqRow = page.locator(".request-log tbody tr").filter({ hasText: "sp_motor_fnol_status_api" });
  assert.equal(await consumerReqRow.count(), 1, "Registered service request must appear in My requests.");
  assert((await consumerReqRow.innerText()).includes("Motor FNOL status API"));

  // 5. My products: consumers count per product and consumer reviews due within 30 days in Needs you
  await visit("mine");
  assert((await page.locator('[data-owned-consumers="motor_claims_notification"]').innerText()).includes("5 consumers"));
  const reviewNeed = page.locator('#needs-you [data-needs-kind="consumer_review"]');
  assert.equal(await reviewNeed.count(), 1, "Consumer review due within 30 days must appear in Needs you.");
  const reviewNeedText = await reviewNeed.innerText();
  assert(reviewNeedText.includes("Motor FNOL status API") && reviewNeedText.includes("2026-12-18") && reviewNeedText.includes("Due in 18 days"));

  // 6. Governance Analyses: both new rows with planted findings + governance-consumers.png
  await visit("governance");
  const analysesSection = page.locator("#governance-analyses");
  const analysesText = await analysesSection.innerText();
  assert(analysesText.includes("Service principals reading a product without a consumer entry"));
  assert(analysesText.includes("Consumers sending data outside the group from a port that does not allow it"));
  for (const id of ["unregistered_service_principals", "disallowed_outbound_consumers"]) {
    const btn = analysesSection.locator(`[data-analysis="${id}"]`);
    if (await btn.getAttribute("aria-expanded") !== "true") await btn.click();
  }
  const unregPanelText = await page.locator('[data-analysis-panel="unregistered_service_principals"]').innerText();
  assert(unregPanelText.includes("sp_legacy_claims_sync") && unregPanelText.includes("Policy master"), `Unexpected unregistered SP finding: ${unregPanelText}`);
  const outboundPanelText = await page.locator('[data-analysis-panel="disallowed_outbound_consumers"]').innerText();
  assert(outboundPanelText.includes("Broker claims export feed") && outboundPanelText.includes("Motor claims notification"), `Unexpected outbound finding: ${outboundPanelText}`);
  assert(!/bu_[bd]_/.test(await page.locator("main").innerHTML()), "Analyst Governance must still hide other BUs' findings.");
  await page.setViewportSize({ width: 1440, height: 1120 });
  await analysesSection.scrollIntoViewIfNeeded();
  await noOverflow("Governance consumer analyses");
  await page.screenshot({ path: path.join(artifactDir, "governance-consumers.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 7. Graph: service nodes with kind + outside-group consumer edge marked
  await visit("graph/motor_claims_notification");
  await page.locator("#blast-select").selectOption("");
  await page.waitForFunction(() => document.querySelectorAll('.graph-node[data-node-kind="service"]').length >= 4);
  assert((await page.locator('[data-node="motor_fnol_status_api"]').innerText()).includes("service · API"));
  assert((await page.locator('[data-node="claims_triage_copilot"]').innerText()).includes("service · agent"));
  assert((await page.locator('[data-node="motor_kpi_partner_feed"]').innerText()).includes("service · partner feed"));
  assert((await page.locator('[data-node="broker_claims_export_feed"]').innerText()).includes("outside group · not allowed"));
  await page.waitForFunction(() => document.querySelectorAll('.graph-edges path[data-edge-outbound="outside_group"]').length === 2);
  assert.equal(await page.locator('.graph-edges path[data-edge-outbound="outside_group"]').count(), 2);
  assert.equal(await page.locator('.graph-edges path[data-edge-outbound-disallowed="true"]').count(), 1);
  await graphStaysInCanvas(page);

  await visit("graph/claims_payments_ledger");
  assert((await page.locator('[data-node="settlement_recon_app"]').innerText()).includes("service · application · Snowflake"));
  await visit("graph/policy_master");
  assert((await page.locator('[data-node="sp_legacy_claims_sync"]').innerText()).includes("no contract"));

  // 8. Guide Consumers bullet & Section 4 review fixes
  await visit("guide");
  const ownerIntroItems = await page.locator('[data-guide-intro="owner"] li').allTextContents();
  const useIdx = ownerIntroItems.findIndex(text => text.startsWith("Use and request."));
  const consIdx = ownerIntroItems.findIndex(text => text.startsWith("Consumers."));
  assert(useIdx >= 0 && consIdx === useIdx + 1, `Consumers bullet must follow Use and request: ${JSON.stringify(ownerIntroItems)}`);
  assert(ownerIntroItems[consIdx].includes("consumer entries in Git") && ownerIntroItems[consIdx].includes("The Use tab lists them."));
  const s3Story = await page.locator('[data-workflow="s3"] .workflow-story').innerText();
  assert.equal(
    s3Story,
    '"As the owner of Motor claims notification, I want to update its limitations after the daily refresh moved from 06:00 to 05:00 UTC, so that consumers plan with the right time."'
  );

  // Section 4: Claims payments ledger Open reserves is a view + input-ports note by product type
  await visit("product/claims_payments_ledger");
  const openOverview = page.locator('[data-overview-port="open_reserves"]');
  assert.equal(await openOverview.locator('use[href="#i-view"]').count(), 1, "Open reserves overview must use view icon.");
  assert((await openOverview.innerText()).includes("views ·"), "Open reserves overview must show views port group.");
  const ledgerInputs = await page.locator(".input-list").innerText();
  assert.equal(ledgerInputs.trim(), "No input product declared.");
  await page.getByRole("tab", { name: "Ports and contracts", exact: true }).click();
  const openContract = page.locator('[data-contract-port="open_reserves"]');
  assert.equal(await openContract.locator('use[href="#i-view"]').count(), 1, "Open reserves contract header must use view icon.");
  assert((await openContract.innerText()).includes("View · port v1.2.0"));
  assert((await openContract.innerText()).includes("CLAIMS_DB.PAYMENTS.V_OPEN_RESERVES"));
  await openContract.locator('[data-yaml="open_reserves"]').click();
  const openYaml = await page.locator("#yaml-open_reserves").innerText();
  assert(openYaml.includes('physicalType: "view"') && openYaml.includes('name: "V_OPEN_RESERVES"'));

  // Source-aligned product without input ports keeps the source-system note
  await visit("product/customer_360_marketing");
  assert.equal(
    (await page.locator(".input-list").innerText()).trim(),
    "No input product declared. Source-aligned ports begin at the source system."
  );
}

async function checkReadmeArtPage(filename, errors, external, extraChecks) {
  const artBrowser = await playwright.chromium.launch({ executablePath, headless: true, args: flags });
  const context = await artBrowser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(`${filename}: ${error.message}`));
  page.on("console", message => { if (message.type() === "error") errors.push(`${filename}: ${message.text()}`); });
  page.on("request", request => { if (/^https?:/.test(request.url()) && !request.url().startsWith("http://127.0.0.1:")) external.push(request.url()); });
  try {
    await page.goto(pathToFileURL(path.join(root, "prototype", "readme-art", filename)).href);
    await page.evaluate(() => document.fonts.ready);
    const metrics = await page.evaluate(() => {
      const overflow = {
        scrollW: document.documentElement.scrollWidth,
        scrollH: document.documentElement.scrollHeight,
        innerW: window.innerWidth,
        innerH: window.innerHeight
      };
      const items = [];
      const seen = new Set();
      // Collect SVG <text> elements
      for (const el of document.querySelectorAll("svg text")) {
        const text = (el.textContent || "").trim();
        if (!text) continue;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        items.push({ text, tag: "svg:text", fontSize: parseFloat(style.fontSize), left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      }
      // Collect HTML leaf text elements (elements with direct non-whitespace text nodes)
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!node.nodeValue || !node.nodeValue.trim()) continue;
        const el = node.parentElement;
        if (!el || el.closest("svg") || el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
        if (seen.has(el)) continue;
        seen.add(el);
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        items.push({ text: el.innerText.trim(), tag: el.tagName.toLowerCase(), fontSize: parseFloat(style.fontSize), left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      }
      const outOfBounds = items.filter(b => b.left < 0 || b.top < 0 || b.right > 1600 || b.bottom > 900);
      const tooSmall = items.filter(b => b.fontSize < 16.9);
      const overlaps = [];
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i], b = items[j];
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 1 && oy > 1) {
            overlaps.push({ a: a.text, b: b.text, ox: Number(ox.toFixed(1)), oy: Number(oy.toFixed(1)) });
          }
        }
      }
      const allText = [document.body.innerText, ...[...document.querySelectorAll("svg text")].map(t => t.textContent)].join("\n");
      return { overflow, count: items.length, outOfBounds, tooSmall, overlaps, allText };
    });
    assert(metrics.overflow.scrollW <= 1600 && metrics.overflow.scrollH <= 900, `${filename} overflows canvas: ${JSON.stringify(metrics.overflow)}`);
    assert(metrics.count > 0, `${filename} rendered no visible text elements.`);
    assert.deepEqual(metrics.outOfBounds, [], `${filename} has text outside 1600x900 canvas: ${JSON.stringify(metrics.outOfBounds)}`);
    assert.deepEqual(metrics.tooSmall, [], `${filename} has text smaller than 17px: ${JSON.stringify(metrics.tooSmall)}`);
    assert.deepEqual(metrics.overlaps, [], `${filename} has overlapping text elements: ${JSON.stringify(metrics.overlaps)}`);
    if (filename !== "vision.html") await checkCertificationStamps(page);
    await extraChecks(page, metrics);
    if (filename === "vision.html") {
      await page.screenshot({ path: path.join(artifactDir, "readme-vision.png") });
    } else if (filename === "anatomy.html") {
      await page.screenshot({ path: path.join(artifactDir, "readme-anatomy.png") });
    } else if (filename === "journey.html") {
      await page.screenshot({ path: path.join(artifactDir, "readme-journey.png") });
    }
  } finally {
    await context.close();
    await artBrowser.close();
  }
}

(async () => {
  const browser = await playwright.chromium.launch({ executablePath, headless: true, args: flags });
  let server;
  const errors = [], external = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", locale: "en-GB", timezoneId: "UTC" });
  await page.addInitScript(() => {
    const NativeDate = Date;
    const fixed = NativeDate.parse("2026-12-01T10:42:00Z");
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [fixed])); }
      static now() { return fixed; }
    };
    let seed = 12345;
    Math.random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  });
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("request", request => { if (/^https?:/.test(request.url()) && !request.url().startsWith("http://127.0.0.1:")) external.push(request.url()); });
  const file = pathToFileURL(path.join(root, "prototype", "index.html")).href;
  const panel = page.locator("#side-panel");
  const selectScope = async scopeId => {
    await page.locator("#scope-trigger").click();
    await page.locator(`#scope-popover [data-scope-option="${scopeId}"]`).first().click();
  };
  const visit = async route => { await page.goto(`${file}#/${route}`); await page.waitForFunction(() => document.querySelector("main h1")); };
  const noOverflow = async label => {
    const size = await page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth, mainWidth: document.querySelector("#main")?.clientWidth || 0, mainScroll: document.querySelector("#main")?.scrollWidth || 0 }));
    assert(size.width <= size.viewport, `${label}: page overflows (${size.width} > ${size.viewport}).`);
    assert(size.mainScroll <= size.mainWidth, `${label}: main content overflows (${size.mainScroll} > ${size.mainWidth}).`);
    const standCodes = await page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll("[aria-label], [title]")].flatMap(el => [el.getAttribute("aria-label") || "", el.getAttribute("title") || ""])].join("\n").match(/[A-E][1-4]-\d\d-\d\d/g) || []);
    assert.deepEqual(standCodes, [], `${label}: rendered stand codes must use middle dots.`);
    const misplacedHalls = await page.locator('[class*="family-"]').evaluateAll(els => els
      .filter(el => [...el.classList].some(name => /^family-[A-E]$/.test(name)))
      // Product headers/nodes are stands; plan/tower aggregates are hall signs.
      .filter(el => !el.matches(".stand-code, .hall-row, .product-heading, .page-heading:has(.stand-code), .graph-node:has(.stand-code), .architecture-node:has(.stand-code), .tower-tile, .tower-family-head, .tower-family-chip, .tower-col-btn, .tower-vbar-cell, .tower-family-bars > li"))
      .map(el => ({ tag: el.tagName, classes: el.className, text: el.textContent.trim().slice(0, 80) })));
    assert.deepEqual(misplacedHalls, [], `${label}: hall-tint classes belong only to stands, hall signs and stand codes.`);
  };
  try {
    await captureColdFind(file, errors, external);
    await checkFindViewport(page, visit);
    await checkAgentFeatures(page, visit, noOverflow);
    await checkAgentStatic(page, visit, noOverflow);
    await checkTask19Features(page, visit, panel, noOverflow);
    await checkTask17Features(page, visit, noOverflow);
    await visit("requests");
    assert(await page.getByRole("heading", { name: "My requests", exact: true }).isVisible());
    assert(await page.getByText("Requests you raise here are listed here. Their status lives in the access management system.", { exact: true }).isVisible());
    await visit("find");
    await page.waitForFunction(() => document.querySelectorAll("[data-row]").length === 50);
    await page.evaluate(() => document.fonts.ready);
    await checkAcrylicPalette(page);
    assert.equal(await page.locator(".hall").count(), 10);
    assert.equal(await page.locator(".aisle").count(), 40);
    assert.equal(await page.locator(".stand").count(), 0, "The plan aggregates aisles instead of creating product cells.");
    assert.equal(await page.locator(".aisle-count").count(), 40);
    assert.equal(await page.locator(".directory-row .stand-code:not(.small):not(.large)").count(), 50, "Directory rows must use the middle chip size.");
    assert((await page.locator(".directory-row .stand-code").first().evaluate(el => getComputedStyle(el).fontVariantNumeric)).includes("tabular-nums"));
    await noOverflow("Desktop Find");
    const truncatedNames = await page.locator(".aisle-name").evaluateAll(elements => elements.filter(el => el.scrollWidth > el.clientWidth || getComputedStyle(el).textOverflow === "ellipsis" || el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).lineHeight) * 2 + 1).map(el => el.textContent));
    assert.deepEqual(truncatedNames, [], "At 1440px every capability name fits in at most two lines without truncation.");
    assert.equal(await page.locator(".hall-sign .stand-code .hall-code").count(), 10);
    assert((await page.locator(".summary-line").innerText()).includes("46 global domain products · 37 BU products listed for the registry · 94% certified · 4 SLA breaches today"));

    const footerClearance = await page.evaluate(() => document.querySelector("#main").getBoundingClientRect().bottom <= document.querySelector(".sample-footer").getBoundingClientRect().top + 1);
    assert(footerClearance, "The persistent footer must have its own space, outside scrolling content.");
    await page.setViewportSize({ width: 1024, height: 768 });
    assert(await page.getByText("Registry refreshed 10:42 · 13 repositories", {exact: true}).isVisible());
    assert.equal(await page.locator(".rail").evaluate(el => el.getBoundingClientRect().width), 64);
    assert.equal(await page.getByRole("navigation").getByRole("link", { name: "Find", exact: true }).count(), 1, "Icon navigation must retain an accessible name.");
    await noOverflow("Collapsed rail Find");
    const tabletPlan = await page.evaluate(() => { const plan = document.querySelector(".plan-scroll"), directory = document.querySelector(".find-workspace > section:last-child"); return {width: plan.clientWidth, scroll: plan.scrollWidth, planBottom: plan.getBoundingClientRect().bottom, directoryTop: directory.getBoundingClientRect().top}; });
    assert(tabletPlan.scroll <= tabletPlan.width, "Four halls must fit at 1024px without scrolling the plan sideways.");
    assert(tabletPlan.directoryTop > tabletPlan.planBottom, "The directory stacks below the plan under 1200px.");

    await page.screenshot({ path: path.join(artifactDir, "tablet.png") });
    await page.locator(".skip-link").focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "main");
    await page.setViewportSize({ width: 1440, height: 900 });

    assert.equal(await page.locator("#page-count").innerText(), "Showing 1 to 50 of 83");
    await page.getByRole("button", { name: "Show 50 more", exact: true }).click();
    assert.equal(await page.locator("[data-row]").count(), 83);
    await checkCertificationStamps(page, true);
    assert.equal(await page.locator("#page-count").innerText(), "Showing 1 to 83 of 83");
    assert.equal(await page.getByRole("button", { name: "Show 50 more", exact: true }).count(), 0);
    await page.locator("#global-search").fill("xyz-nothing-matches");
    assert.equal(await page.locator("[data-row]").count(), 0);
    assert.equal(await page.locator("[data-aisle]").count(), 40);
    assert.equal(await page.locator(".aisle-strip.is-lit").count(), 0);
    assert.equal(await page.locator(".aisle-strip.is-dim").count(), 40);
    await page.getByRole("button", { name: "Ask the marketplace", exact: true }).click();
    assert((await panel.locator(".chat-label").boundingBox()).y > (await panel.getByRole("heading", { name: "Find the right stand." }).boundingBox()).y, "The Genie label belongs below the heading.");
    await page.screenshot({ path: path.join(artifactDir, "ask.png") });
    await panel.locator('[data-example="0"]').click();
    assert(await panel.locator("[data-citation]").count() > 0);
    await page.keyboard.press("Escape");
    assert(await panel.isHidden());
    await page.locator("#global-search").fill("");
    const stripBeforeFilter = await page.locator('[data-aisle="C1·03"] .aisle-strip').elementHandle();
    await page.locator("#exhibitor-select").selectOption("domain");
    assert(await stripBeforeFilter.evaluate(el => el === document.querySelector('[data-aisle="C1·03"] .aisle-strip')), "Filtering relights existing strips in place.");
    assert.equal(await page.locator(".aisle-strip.is-lit").count(), 10);
    await checkAisleRingClearance(page, "Lit domain aisles at 1440px");
    await page.setViewportSize({ width: 390, height: 844 });
    await checkAisleRingClearance(page, "Lit domain aisles at 390px");
    await page.setViewportSize({ width: 1440, height: 900 });
    assert.equal(await page.locator('.aisle:not([data-aisle-number="0"]) .aisle-strip.is-lit').count(), 0);
    assert.equal(await page.locator("[data-row]").count(), 46);
    assert.equal(await page.locator(".aisle-count").filter({ hasText: /^\d+ of \d+$/ }).count(), 40);
    await page.screenshot({ path: path.join(artifactDir, "domain-stands.png") });
    await page.locator("#exhibitor-select").selectOption("BU-A");
    const buAShares = await page.locator("[data-aisle]").evaluateAll(rows => rows.map(row => ({key: row.dataset.aisle, matching: Number(row.dataset.matching), total: Number(row.dataset.total), width: parseFloat(row.querySelector(".aisle-fill").style.width)})));
    const buAExpected = await page.evaluate(() => window.MKT_DATA.products.filter(p => p.registry.publication === "global" && p.spec.tenant === "BU-A").map(p => `${p.spec.domain}·${String(p.registry.aisle).padStart(2, "0")}`));
    for (const share of buAShares) {
      assert.equal(share.matching, buAExpected.filter(key => key === share.key).length);
      assert(Math.abs(share.width - (share.total ? share.matching / share.total * 100 : 0)) < .01);
    }
    await page.screenshot({ path: path.join(artifactDir, "exhibitor.png") });
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await page.locator('[data-aisle="C1·03"]').click();
    assert.equal(await page.locator('[data-aisle="C1·03"]').getAttribute("aria-pressed"), "true");
    const outlineCheck = await page.evaluate(() => {
      const lum = rgb => {
        const [r, g, b] = rgb.match(/\d+/g).map(n => { const v = Number(n) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const strip = document.querySelector('[data-aisle="C1·03"] .aisle-strip');
      const hall = strip.closest(".hall");
      const outline = getComputedStyle(strip);
      const bg = getComputedStyle(hall).backgroundColor;
      const l1 = lum(outline.outlineColor), l2 = lum(bg);
      return { width: parseFloat(outline.outlineWidth), style: outline.outlineStyle, contrast: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
    });
    assert(outlineCheck.width >= 1 && outlineCheck.style === "solid" && outlineCheck.contrast >= 3.0, `Selected aisle double-ring perimeter contrast failed: ${JSON.stringify(outlineCheck)}`);
    assert((await page.locator(".directory-selection").innerText()).includes("C1 · 03 Claims notification"));
    const linkedIds = await page.locator("[data-row]").evaluateAll(rows => rows.map(row => row.dataset.row));
    const linkedExpected = await page.evaluate(() => window.MKT_DATA.products.filter(p => p.registry.publication === "global" && p.spec.domain === "C1" && p.registry.aisle === 3).map(p => p.spec.id));
    assert.deepEqual(linkedIds.sort(), linkedExpected.sort(), "The selected aisle must filter the directory.");
    await page.screenshot({ path: path.join(artifactDir, "linked-selection.png") });
    await page.locator('[data-aisle="C1·03"]').press("ArrowUp");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.aisle), "C1·02");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator('[data-aisle="C1·02"]').getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".directory-selection").count(), 0);
    assert.equal(await page.locator("[data-row]").count(), 50);
    await page.locator('[data-row="policy_master"]').press("Space");
    const selectedRow = page.locator('.directory-row.is-selected');
    assert.equal(await selectedRow.count(), 1, "Capture exactly one selected directory row.");
    const selectedRowRing = await selectedRow.evaluate(el => getComputedStyle(el).boxShadow);
    assert(!selectedRowRing.includes("inset") && selectedRowRing.includes("rgb(255, 255, 255) 0px 0px 0px 2px") && selectedRowRing.includes("rgb(255, 225, 77) 0px 0px 0px 4px"), `Selected rows need full white/yellow rings: ${selectedRowRing}`);
    const sideBars = await selectedRow.evaluate(el => {
      const cs = getComputedStyle(el);
      return {
        left: cs.borderLeftWidth, right: cs.borderRightWidth,
        pseudo: ["::before", "::after"].map(pseudo => {
          const style = getComputedStyle(el, pseudo);
          return style.display === "none" || ["none", "normal"].includes(style.content);
        })
      };
    });
    assert.equal(sideBars.left, sideBars.right, "Selection cannot add a one-sided border.");
    assert(sideBars.pseudo.every(Boolean), `Selection cannot add a pseudo-element side bar: ${JSON.stringify(sideBars)}`);
    await page.locator(".directory-row.is-selected").scrollIntoViewIfNeeded();
    await page.locator("#main").evaluate(el => { el.scrollTop = 0; });
    const selectionInView = await selectedRow.evaluate(el => {
      const row = el.getBoundingClientRect(), main = document.querySelector("#main").getBoundingClientRect();
      return row.top >= main.top && row.bottom <= main.bottom && document.querySelector("main h1").getBoundingClientRect().top >= main.top;
    });
    assert(selectionInView, "The selected-row capture includes the full row and Find heading.");
    await page.screenshot({ path: path.join(artifactDir, "directory-selected.png") });
    const policyAisle = await page.evaluate(() => { const p = window.MKT_DATA.products.find(p => p.spec.id === "policy_master"); return `${p.spec.domain}·${String(p.registry.aisle).padStart(2, "0")}`; });
    assert.equal(await page.locator(`[data-aisle="${policyAisle}"]`).getAttribute("aria-pressed"), "true");
    await checkAisleRingClearance(page, "Directory selection at 1440px");
    await page.setViewportSize({ width: 390, height: 844 });
    await checkAisleRingClearance(page, "Directory selection at 390px");
    await page.setViewportSize({ width: 1440, height: 900 });
    await selectScope("BU-A");
    assert.equal(await page.locator("#page-count").innerText(), "Showing 1 to 50 of 170");
    assert(await stripBeforeFilter.evaluate(el => el === document.querySelector('[data-aisle="C1·03"] .aisle-strip')), "Scope changes keep the same aisle strips in place.");
    await page.locator("#exhibitor-select").selectOption("BU-A");
    const filteredNameIssues = await page.locator(".aisle-name").evaluateAll(elements => elements.filter(el => el.scrollWidth > el.clientWidth || getComputedStyle(el).textOverflow === "ellipsis" || el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).lineHeight) * 2 + 1).map(el => el.textContent));
    assert.deepEqual(filteredNameIssues, [], "The longest capability still fits beside matching-share counts in BU scope.");
    await page.locator("#exhibitor-select").selectOption("All");

    assert((await page.locator(".summary-line").innerText()).includes("87 local products in BU A"));
    await page.screenshot({ path: path.join(artifactDir, "bu-view.png") });
    while (await page.getByRole("button", { name: "Show 50 more", exact: true }).count()) await page.getByRole("button", { name: "Show 50 more", exact: true }).click();
    const visible = await page.locator("[data-row]").evaluateAll(elements => elements.map(el => el.dataset.row));
    const allowed = await page.evaluate(() => {
      const u = window.MKT_DATA.meta.user;
      const canBrowse = p => {
        if (p.registry.registration === "external") {
          const groups = p.registry.listing_groups || [];
          return groups.includes("all_account_users") || groups.some(g => u.groups.includes(g)) || u.groups.includes(p.spec.team.name);
        }
        if (p.spec.status === "draft") return u.groups.includes(p.spec.team.name);
        if (p.registry.visibility === "group") return true;
        if (p.registry.visibility === "restricted") return (p.registry.restricted_groups || []).some(g => u.groups.includes(g)) || u.groups.includes(p.spec.team.name);
        return u.bus.includes(p.spec.tenant);
      };
      return window.MKT_DATA.products.filter(p => canBrowse(p) && (p.registry.publication === "global" || p.spec.tenant === "BU-A")).map(p => p.spec.id);
    });
    assert.deepEqual([...visible].sort(), allowed.sort());
    assert(!visible.includes("policy_renewal_draft") && !visible.includes("bu_a_c1_03_001"), "Hidden drafts and restricted products must not appear in Find.");
    assert(visible.includes("motor_claims_triage_draft") && visible.includes("product_catalogue"), "User's own drafts and accessible restricted products must appear in Find.");
    const threeDigit = await page.evaluate(() => { const p = window.MKT_DATA.products.find(p => p.spec.tenant === "BU-A" && p.registry.stand > 99); return {id: p.spec.id, code: `${p.spec.domain}·${String(p.registry.aisle).padStart(2, "0")}·${p.registry.stand}`}; });
    assert((await page.locator(`[data-row="${threeDigit.id}"] .stand-code`).getAttribute("aria-label")).includes(threeDigit.code));
    await page.locator('[data-aisle="C1·03"]').click();
    assert.equal(await page.locator("[data-row]").count(), 50, "A busy aisle starts on a page of 50.");
    assert(await page.getByRole("button", { name: "Show 50 more", exact: true }).isVisible());
    await page.keyboard.press("Escape");
    await selectScope("Group");

    await visit("group");
    assert.equal(await page.locator(".tower-table [data-tower-hall]").count(), 10);
    assert.equal(await page.locator(".tower-table tr[data-tower-bu-row]").count(), 12);
    assert.equal(await page.locator(".tower-table tr.tower-domain-row .tower-hbar-num").innerText(), "46");
    assert.equal(await page.locator(".tower-table tr.tower-domain-row .tower-tile").evaluateAll(buttons => buttons.reduce((n, b) => n + Number(b.textContent), 0)), 46);
    await page.locator("[data-matrix-hall]").first().click();
    await page.waitForURL(/#\/find/);
    await page.locator("[data-row]").first().waitFor();
    assert(await page.locator("[data-row]").count() > 0);
    await visit("bu/BU-A");
    assert.equal(await page.locator(".pipeline-column").count(), 4);
    await noOverflow("My BU");
    await visit("governance");
    assert.equal(await page.locator("[data-sort]").count(), 4);
    await page.locator('[data-sort="dq"]').click();
    await page.locator('[data-sort="dq"]').click();
    assert.equal(await page.locator('th[aria-sort="descending"]').count(), 1);
    await page.locator("[data-policy]").first().click();
    await page.waitForURL(/#\/find/);
    await page.locator("[data-row]").first().waitFor();
    assert(await page.locator("[data-row]").count() > 0);
    await visit("about");
    assert(await page.getByRole("heading", { name: "What is invented" }).isVisible());
    assert((await page.locator(".prose").innerText()).includes("with a row filter on browse groups (ABAC where enabled)."));
    const hidden = await page.evaluate(() => window.MKT_DATA.products.find(p => p.registry.publication === "local" && !["BU-A", "BU-C"].includes(p.spec.tenant)).spec.id);
    await visit(`product/${hidden}`);
    assert(await page.getByRole("heading", { name: "Product unavailable" }).isVisible());

    await visit("product/motor_claims_notification");
    for (const tab of ["Overview", "Ports and contracts", "KPIs", "Graph", "Quality", "Use", "Versions"]) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      assert(await page.locator("#product-content").innerText(), `${tab} is blank.`);
      assert(!/fabric/i.test(await page.locator("main").innerText()), `Product ${tab} must not mention Fabric.`);
      await noOverflow(`Product ${tab}`);
      if (tab === "Ports and contracts") {
        assert.equal(await page.locator(".contract-section").count(), 4);
        const useLinks = await page.locator('[data-contract-port="notifications"] .use-links a').allTextContents();
        assert(useLinks.some(t => t.includes("SQL editor")) && useLinks.some(t => t.includes("notebook")) && useLinks.some(t => t.includes("Genie")) && useLinks.some(t => t.includes("Power BI")));
        assert(useLinks.every(t => !/fabric/i.test(t)));
        await page.evaluate(() => document.querySelector('[data-contract-port="notifications"]').scrollIntoView({ block: "start" }));
        assert(await page.locator('[data-contract-port="notifications"] .port-quality-summary').isVisible());
        assert((await page.locator('[data-contract-port="notifications"] .port-quality-summary').innerText()).includes("2 of 7 columns failing"));
        assert(await page.locator('[data-contract-port="notifications"] .contract-table').isVisible());
        assert(await page.locator('[data-contract-port="notifications"] .contract-table th', { hasText: "Quality" }).isVisible());
        assert(await page.locator('[data-contract-port="notifications"] .prop-quality.fail use[href="#i-close"]').count() >= 2);
        assert(await page.locator('[data-contract-port="notifications"] .prop-quality.pass').count() >= 1);
        assert(await page.locator('[data-contract-port="notifications"] .prop-quality.none').count() >= 1);
        await page.screenshot({ path: path.join(artifactDir, "column-quality.png") });
        await page.locator('[data-yaml="notifications"]').click();
        assert(await page.locator("#yaml-notifications").isVisible());
      }
      if (tab === "KPIs") assert.equal(await page.locator(".sample-chart rect").count(), 4);
      if (tab === "Quality") {
        assert.equal((await page.locator(".run-result-key").innerText()).replace(/\s+/g, " ").trim(), "Pass · Fail");
        assert((await page.locator("#product-content").innerText()).includes("Sample health comes from expectations and contract tests."));
        assert(await page.locator('.run.fail use[href="#i-close"]').count() > 0);
        assert(await page.locator('.run.pass use[href="#i-check"]').count() > 0);
        assert.notEqual(await page.locator(".run.fail").first().evaluate(el => getComputedStyle(el).backgroundColor), "rgb(179, 38, 30)", "Critical fill is reserved for destructive confirmation.");
        assert.equal(await page.locator(".run.fail").first().evaluate(el => getComputedStyle(el).color), "rgb(179, 38, 30)");
        assert.equal(await page.locator(".run-result-key use").count(), 2, "The run key pairs both words with drawn marks.");

        assert((await page.locator("#product-content table tbody tr:first-child td").nth(1).evaluate(el => getComputedStyle(el).fontVariantNumeric)).includes("tabular-nums"));
        await page.screenshot({ path: path.join(artifactDir, "quality.png") });
        await page.locator("#product-content table").scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(artifactDir, "quality-history.png") });
      }
    }
    await page.getByRole("tab", { name: "Overview", exact: true }).click();
    assert((await page.locator(".product-visibility").innerText()).includes("Everyone in the group"));
    assert.equal(await page.locator('[data-buy-box="reader"]').innerText(), "Open in Catalog Explorer");
    assert((await page.locator(".health-line strong").first().evaluate(el => getComputedStyle(el).fontVariantNumeric)).includes("tabular-nums"));
    await checkCertificationStamps(page);
    await checkAcrylicPlates(page, ".product-heading", true);
    await checkStandHeaderMetadata(page);
    await page.locator("#main").evaluate(el => { el.scrollTop = 0; });
    await page.screenshot({ path: path.join(artifactDir, "product.png"), fullPage: true });
    await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
    const description = "A revised notification identifier description for the proposed contract.";
    await panel.locator('[data-edit-description="0"]').fill(description);
    await panel.getByRole("button", { name: "YAML", exact: true }).click();
    assert((await panel.locator("#change-yaml").inputValue()).includes(description));
    const yamlDescription = "Description revised in YAML and kept when switching back to the form.";
    await panel.locator("#change-yaml").fill((await panel.locator("#change-yaml").inputValue()).replace(description, yamlDescription));
    await panel.getByRole("button", { name: "Form", exact: true }).click();
    assert.equal(await panel.locator('[data-edit-description="0"]').inputValue(), yamlDescription);
    await panel.getByRole("button", { name: "Check", exact: true }).click();
    assert(await panel.getByText("Check complete: 0 errors, 1 warning", { exact: true }).isVisible());
    await panel.getByRole("button", { name: "Open pull request", exact: true }).click();
    assert(await panel.getByRole("heading", { name: "Pull request opened" }).isVisible());
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^Propose a change(?: as a consumer)?$/ }).click();
    await panel.locator("#change-kind").selectOption("promote");
    assert((await panel.innerText()).includes("data_office"));
    await page.keyboard.press("Escape");

    // Non-reader buy box transition: Request access -> Request pending · sent HH:MM
    await visit("product/broker_portfolio");
    assert.equal(await page.locator('[data-buy-box="request"]').innerText(), "Request access");
    await page.locator('[data-buy-box="request"]').click();
    await panel.getByRole("button", { name: "Continue" }).click();
    await panel.getByRole("button", { name: "Send request", exact: true }).click();
    assert(await panel.getByText("Describe the purpose in at least 20 characters.", { exact: true }).isVisible());
    await panel.locator("#request-purpose").fill("Compare broker portfolio segments across approved BU reader groups.");
    await panel.getByRole("button", { name: "Send request", exact: true }).click();
    assert(await panel.getByRole("button", { name: "Sending to access management" }).isDisabled());
    await panel.getByRole("heading", { name: "Request sent.", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.match(await page.locator('[data-buy-box="pending"]').innerText(), /^Request pending · sent \d{2}:\d{2}$/);

    await visit("product/legal_matter_aggregates");
    await page.getByRole("button", { name: "Request access", exact: true }).click();
    await panel.getByRole("button", { name: "Continue" }).click();
    await panel.locator("#request-purpose").fill("Review legal matter aggregates for the approved reporting use case.");
    await panel.getByRole("button", { name: "Send request", exact: true }).click();
    await panel.getByText("This product has no request destination. Its owner is notified.", { exact: true }).waitFor();
    await page.keyboard.press("Escape");

    await visit("graph/motor_claims_notification");
    await page.waitForFunction(() => document.querySelectorAll(".graph-edges path").length > 0);
    assert(await page.getByText("no contract", { exact: true }).isVisible());
    assert(await page.getByText("Not visible to you", { exact: true }).isVisible());
    assert.equal(await page.locator('[data-node="working_tables"]').count(), 0, "An analyst must not see producer working tables.");
    await page.getByRole("button", { name: "Show ports", exact: true }).click();
    assert.equal(await page.locator('.center-column [data-node]').count(), 5);
    await page.locator("#blast-select").selectOption("notifications");
    assert(await page.locator(".graph-node.is-highlight").count() > 3);
    assert.equal(await page.locator(".graph-node.is-selected-port").count(), 1);
    const blastStyles = await page.locator(".graph-node.is-highlight").evaluateAll(nodes => nodes.map(node => ({fill: getComputedStyle(node).backgroundColor, border: getComputedStyle(node).borderTopWidth})));
    assert(blastStyles.every(style => style.fill === "rgb(255, 255, 255)" && style.border === "2px"), "Blast nodes use hall-ink borders and retain their white plates.");
    await page.waitForFunction(() => document.querySelectorAll(".graph-edges path.is-highlight").length > 0);
    await page.locator(".graph-node.is-highlight").first().hover();
    const edgeStyles = await page.locator(".graph-edges path.is-highlight").evaluateAll(edges => edges.map(edge => ({stroke: getComputedStyle(edge).stroke, width: getComputedStyle(edge).strokeWidth})));
    assert(edgeStyles.length > 0 && edgeStyles.every(style => style.stroke === "rgb(16, 35, 43)" && style.width === "2px"), `Blast edge styles: ${JSON.stringify(edgeStyles)}`);

    await page.locator('[data-graph-depth="2"]').click();
    assert(await page.locator('[data-node="finance_scorecard"]').isVisible());
    await graphStaysInCanvas(page);
    const graphCheck = await page.evaluate(() => {
      const svg = document.querySelector(".graph-edges");
      const columns = document.querySelector(".graph-columns");
      const paths = [...svg.querySelectorAll("path")];
      const pairs = paths.map(p => `${p.dataset.edgeFrom}→${p.dataset.edgeTo}`);
      const brokerEdges = paths.filter(p => p.dataset.edgeFrom === "broker_portfolio").map(p => {
        const style = getComputedStyle(p);
        return {to: p.dataset.edgeTo, width: style.strokeWidth, dash: style.strokeDasharray, stroke: style.stroke};
      });
      const widthTwo = paths.filter(p => getComputedStyle(p).strokeWidth === "2px").map(p => `${p.dataset.edgeFrom}→${p.dataset.edgeTo}`);
      const blastEdges = paths.filter(p => p.classList.contains("is-highlight")).map(p => `${p.dataset.edgeFrom}→${p.dataset.edgeTo}`);
      const nonBlastWidths = paths.filter(p => !p.classList.contains("is-highlight")).map(p => getComputedStyle(p).strokeWidth);
      const rootOutsideBlast = ["claims_genie", "claims_performance_group", "claims_exposure_group", "claims_service_group"].map(target => {
        const edge = paths.find(p => p.dataset.edgeFrom === "motor_claims_notification" && p.dataset.edgeTo === target);
        return {target, found: Boolean(edge), width: edge ? getComputedStyle(edge).strokeWidth : null, highlight: edge ? edge.classList.contains("is-highlight") : null};
      });
      const paintOrder = Boolean(svg.compareDocumentPosition(columns) & Node.DOCUMENT_POSITION_FOLLOWING) && Number(getComputedStyle(svg).zIndex) < Number(getComputedStyle(columns).zIndex);
      const opaqueNodes = [...document.querySelectorAll(".graph-node")].every(node => {
        const style = getComputedStyle(node);
        return (style.backgroundColor !== "transparent" && style.backgroundColor !== "rgba(0, 0, 0, 0)") || style.backgroundImage.includes("linear-gradient");
      });
      return {pairs, uniquePairs: new Set(pairs).size, brokerEdges, widthTwo, blastEdges, nonBlastWidths, rootOutsideBlast, paintOrder, opaqueNodes};
    });
    assert.equal(graphCheck.pairs.length, graphCheck.uniquePairs, "At most one edge per (source, target) node pair.");
    assert(graphCheck.brokerEdges.length >= 1 && graphCheck.brokerEdges.length <= 2, `Expected 1–2 edges from Broker portfolio, got ${graphCheck.brokerEdges.length}`);
    assert(graphCheck.brokerEdges.every(e => e.width === "1px" && e.dash !== "none" && e.stroke === "rgb(79, 100, 112)"), `Broker portfolio edges must be dashed 1px secondary: ${JSON.stringify(graphCheck.brokerEdges)}`);
    assert.deepEqual(graphCheck.widthTwo, graphCheck.blastEdges, "Edges with stroke-width 2px must be exactly the blast-radius edges.");
    assert(graphCheck.nonBlastWidths.length > 0 && graphCheck.nonBlastWidths.every(w => w === "1px"), `Non-blast edges must be 1px: ${JSON.stringify(graphCheck.nonBlastWidths)}`);
    assert(graphCheck.rootOutsideBlast.every(e => e.found && e.width === "1px" && !e.highlight), `Non-blast downstream edges from root must be 1px: ${JSON.stringify(graphCheck.rootOutsideBlast)}`);
    assert(graphCheck.paintOrder && graphCheck.opaqueNodes, "SVG edge layer must paint beneath opaque node boxes.");
    await checkAcrylicPlates(page, ".page-heading", true);
    await checkStandHeaderMetadata(page);
    await page.screenshot({ path: path.join(artifactDir, "graph.png"), fullPage: true });

    const graphCountBefore = await page.locator(".graph-node").count();
    await page.getByRole("button", { name: "Hide unrelated", exact: true }).click();
    const graphCountAfter = await page.locator(".graph-node").count();
    assert(graphCountAfter < graphCountBefore, `Hide unrelated must reduce nodes (${graphCountAfter} vs ${graphCountBefore}).`);
    await page.waitForFunction(() => document.querySelectorAll(".graph-edges path").length > 0);
    const hiddenDashed = await page.locator('.graph-edges path[data-edge-from="broker_portfolio"]').evaluateAll(edges => edges.every(e => getComputedStyle(e).strokeDasharray !== "none"));
    assert(hiddenDashed, "Declared-only edges must remain dashed when hiding unrelated nodes.");
    await page.locator('[data-graph-depth="1"]').click();
    await page.locator('[data-graph-certification="gold"]').click();
    assert(await page.getByRole("button", { name: "Hide unrelated", exact: true }).isVisible());
    assert.equal(await page.getByRole("button", { name: "Hide unrelated", exact: true }).getAttribute("aria-pressed"), "true");
    assert(await page.locator('[data-graph-certification="gold"]').isVisible());
    assert.equal(await page.locator('[data-graph-certification="gold"]').getAttribute("aria-pressed"), "true");
    const combinedGraphCount = await page.locator(".graph-node").count();
    assert(combinedGraphCount >= 3 && combinedGraphCount < graphCountAfter, `Hide unrelated + Gold filter must narrow graph (${combinedGraphCount} vs ${graphCountAfter}).`);
    await graphStaysInCanvas(page);
    await page.screenshot({ path: path.join(artifactDir, "graph-hide-unrelated.png") });
    await page.locator('[data-graph-certification="gold"]').click();
    await page.locator('[data-graph-depth="2"]').click();
    await page.getByRole("button", { name: "Hide unrelated", exact: true }).click();
    await page.locator('[data-graph-certification="gold"]').click();
    assert(await page.locator(".graph-node").count() < graphCountBefore, "Certification filter chip must filter graph nodes.");
    await page.locator('[data-graph-certification="gold"]').click();
    await page.locator('[data-graph-classification="restricted"]').click();
    assert(await page.locator(".graph-node").count() < graphCountBefore, "Classification filter chip must filter graph nodes.");
    await page.locator('[data-graph-classification="restricted"]').click();

    // Tabular impact analysis & sanitized CSV exports.
    await page.locator("#blast-select").selectOption("notifications");
    await page.locator('[data-graph-view="impact"]').click();
    assert.equal(await page.locator('[data-graph-view="impact"]').getAttribute("aria-pressed"), "true");
    assert(await page.locator("#impact-analysis .impact-table").isVisible());
    const impactRows90 = await page.locator("[data-impact-row]").count();
    assert(impactRows90 >= 3, `Expected visible downstream blast rows in Impact table, got ${impactRows90}`);
    assert(await page.locator('[data-impact-masked]').isVisible(), "Masked local downstream dependents must be aggregated into a count line.");
    const maskedText = await page.locator('#impact-analysis').innerText();
    assert(!maskedText.includes("bu_b_private"), "Impact table must never leak masked node names.");
    await page.locator('[data-graph-window="395"]').click();
    assert.equal(await page.locator('[data-graph-window="395"]').getAttribute("aria-pressed"), "true");
    assert(await page.locator("[data-impact-row]").count() >= impactRows90);
    await page.locator('[data-graph-window="30"]').click();
    assert.equal(await page.locator('[data-graph-window="30"]').getAttribute("aria-pressed"), "true");
    await page.locator('[data-graph-window="90"]').click();
    await noOverflow("Graph impact table");
    await page.screenshot({ path: path.join(artifactDir, "graph-impact.png") });
    const csvCheck = await page.evaluate(() => {
      const csv = window.MKT_CSV.toCsv(
        ["Name", "Formula", "Comma"],
        [["Safe", "=CMD|' /C calc'!A0", "a, \"b\"\nc"], ["Plus", "+1+1", " -2"], ["At", "@SUM(A1)", "normal"]]
      );
      return csv;
    });
    assert(csvCheck.includes("'=CMD"), "CSV must neutralize leading =");
    assert(csvCheck.includes("'+1+1"), "CSV must neutralize leading +");
    assert(csvCheck.includes("' -2"), "CSV must neutralize leading whitespace + -");
    assert(csvCheck.includes("'@SUM(A1)"), "CSV must neutralize leading @");
    assert(csvCheck.includes('"a, ""b""\nc"'), "CSV must RFC-4180 quote commas, quotes, and newlines");
    await page.locator('[data-graph-view="visual"]').click();
    await visit("find");
    assert(await page.locator('[data-action="export-directory-csv"]').isVisible());
    await page.locator('[data-action="export-directory-csv"]').click();
    await page.locator('[data-directory-mode="columns"]').click();
    await page.locator('[data-action="export-directory-csv"]').click();
    await page.locator('[data-directory-mode="products"]').click();
    await visit("governance");
    assert(await page.locator('[data-action="export-coverage-csv"]').isVisible());
    assert(await page.locator('[data-action="export-analyses-csv"]').isVisible());

    await checkAppState(page, visit, panel, selectScope);
    await checkDomainProducts(page, visit, panel, noOverflow);
    await checkTask5Features(page, visit, panel, noOverflow, selectScope);
    await checkTask8Features(page, visit, panel, noOverflow, selectScope);
    await checkTask9Features(page, visit, panel, noOverflow, selectScope);
    await checkTask12Features(page, visit, panel, noOverflow, selectScope);
    await checkTask13Features(page, visit, panel, noOverflow, selectScope, file);
    await checkTask15Features(browser, page, visit, noOverflow, file, errors, external);
    await checkTask14Features(page, visit, panel, noOverflow);

    // First-class column search + glossary term reverse-lookup.
    await page.setViewportSize({ width: 1440, height: 900 });
    await visit("find");
    if (await page.locator('[data-action="clear-filters"]').count()) await page.locator('[data-action="clear-filters"]').click();
    await selectScope("Group");
    await page.locator('[data-directory-mode="columns"]').click();
    assert.equal(await page.locator('[data-directory-mode="columns"]').getAttribute("aria-pressed"), "true");
    await page.locator("#global-search").fill("notification_id");
    await page.waitForFunction(() => document.querySelectorAll("#directory-list [data-column-row]").length > 0);
    assert((await page.locator("#result-count").innerText()).includes("column"));
    await noOverflow("Column search desktop");
    await page.screenshot({ path: path.join(artifactDir, "column-search.png") });
    await page.locator('[data-column-row="motor_claims_notification/notifications/notification_id"] a').click();
    await page.waitForFunction(() => document.querySelector('[data-contract-port="notifications"] [data-contract-column="notification_id"].is-highlighted-column'));
    await noOverflow("Highlighted contract column");
    await page.screenshot({ path: path.join(artifactDir, "column-highlight.png") });

    // Governance business term reverse-lookup.
    await visit("governance");
    await page.locator("#term-lookup-input").fill("TERM-CLM-0012");
    await page.waitForFunction(() => document.querySelectorAll('#governance-term-bindings-body [data-term-row="TERM-CLM-0012"]').length === 1);
    await page.locator('[data-expand-term="TERM-CLM-0012"]').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-term-panel="TERM-CLM-0012"] .term-binding-list li').length > 0);
    await page.locator("#governance-term-bindings").scrollIntoViewIfNeeded();
    await noOverflow("Governance term reverse lookup desktop");
    await page.screenshot({ path: path.join(artifactDir, "term-reverse-lookup.png") });
    await page.locator('[data-term-panel="TERM-CLM-0012"] a[data-jump-column]').first().click();
    await page.waitForFunction(() => document.querySelector(".contract-table tr.is-highlighted-column"));

    // Time-bounded product & global announcements (active vs expired/future + live render + dismissible).
    const annCheck = await page.evaluate(() => {
      const now = new Date("2026-12-10T12:00:00Z");
      const sample = [
        { id: "ann-active", title: "Migration notice", message: "Schema v2 cutover scheduled.", severity: "warning", startsAt: "2026-12-01T00:00:00Z", endsAt: "2026-12-20T00:00:00Z" },
        { id: "ann-expired", title: "Old notice", message: "Already ended.", severity: "notice", startsAt: "2026-11-01T00:00:00Z", endsAt: "2026-11-30T00:00:00Z" },
        { id: "ann-future", title: "Future notice", message: "Not yet active.", severity: "deprecation", startsAt: "2026-12-25T00:00:00Z", endsAt: "2027-01-10T00:00:00Z" }
      ];
      return window.MKT_ANNOUNCEMENTS.activeAnnouncements(sample, now).map(item => item.id);
    });
    assert.deepEqual(annCheck, ["ann-active"], "Announcements must filter out expired and future windows.");
    await page.evaluate(() => {
      window.MKT_DATA.announcements = [
        { id: "ann-live", title: "Scheduled warehouse maintenance", message: "Read replicas remain online.", severity: "warning", startsAt: "2020-01-01T00:00:00Z", endsAt: "2099-01-01T00:00:00Z" }
      ];
    });
    await visit("find");
    assert(await page.locator('[data-announcement-id="ann-live"]').isVisible(), "Active announcement banner must render on Find.");
    await noOverflow("Announcement banner desktop");
    await page.screenshot({ path: path.join(artifactDir, "announcement-banner.png") });
    await page.locator('[data-dismiss-announcement="ann-live"]').click();
    assert.equal(await page.locator('[data-announcement-id="ann-live"]').count(), 0, "Dismissing an announcement must hide it.");
    await page.evaluate(() => { delete window.MKT_DATA.announcements; localStorage.removeItem("mkt.dismissed_announcements"); });

    // Structured data product intake form: Find empty state -> panel -> submit -> Governance demand table.
    await visit("find");
    await page.locator('[data-directory-mode="products"]').click();
    await page.locator("#global-search").fill("zzzz-unmatched-product-demand");
    await page.waitForSelector('.empty-state [data-action="request-new-product"]');
    await page.locator('.empty-state [data-action="request-new-product"]').click();
    await panel.locator("#intake-form").waitFor();
    await panel.locator("#intake-title").fill("Commercial Property Exposure by Postcode");
    await panel.locator("#intake-use-case").fill("Harmonize regional cat-risk aggregations across underwriting teams.");
    await panel.locator("#intake-grain").fill("One row per policy_id and postcode");
    await panel.locator("#intake-sla").fill("Daily by 07:00 CET");
    await panel.locator('#intake-form button[type="submit"]').click();
    await panel.locator("[data-intake-submitted]").waitFor();
    assert((await panel.locator("[data-intake-submitted] pre").innerText()).includes("[Product Request] Commercial Property Exposure by Postcode"));
    await noOverflow("Product intake panel desktop");
    await page.screenshot({ path: path.join(artifactDir, "product-intake.png") });
    await page.keyboard.press("Escape");
    await visit("governance");
    await page.locator("#governance-demand-requests").scrollIntoViewIfNeeded();
    assert((await page.locator("#governance-demand-requests").innerText()).includes("Commercial Property Exposure by Postcode"));
    await noOverflow("Governance demand requests desktop");
    await page.evaluate(() => { localStorage.removeItem("mkt.product_requests"); });

    // Reset to Products mode and clear search before continuing mobile Find checks.
    await visit("find");
    await page.locator('[data-directory-mode="products"]').click();
    await page.locator("#global-search").fill("");

    await visit("find");
    if (await page.locator('[data-action="clear-filters"]').count()) await page.locator('[data-action="clear-filters"]').click();
    await selectScope("Group");
    await page.setViewportSize({ width: 390, height: 844 });
    assert((await page.locator(".brand").innerText()).includes("Data Marketplace"), "The mobile brand needs its word space.");
    await noOverflow("Phone Find");
    const layout = await page.evaluate(() => {
      const rail = document.querySelector(".rail").getBoundingClientRect();
      const plan = document.querySelector(".plan-scroll").getBoundingClientRect();
      const directory = document.querySelector(".directory").getBoundingClientRect();
      return { railHeight: rail.height, planBottom: plan.bottom, directoryTop: directory.top, planScroll: document.querySelector(".plan-scroll").scrollWidth > plan.width };
    });
    assert.equal(layout.railHeight, 64);
    assert(layout.directoryTop > layout.planBottom);
    assert(layout.planScroll);
    assert(await page.locator("#exhibitor-select").isHidden());
    await page.locator('[data-action="toggle-filters"]').click();
    const exhibitorCheck = await page.evaluate(() => {
      const select = document.querySelector("#exhibitor-select");
      const style = getComputedStyle(select);
      const measure = text => {
        const probe = document.createElement("select");
        probe.style.cssText = `position:absolute;visibility:hidden;width:auto;min-width:0;font:${style.font};padding:${style.padding};border:${style.border};`;
        const option = document.createElement("option");
        option.textContent = text;
        probe.append(option);
        document.body.append(probe);
        const width = probe.getBoundingClientRect().width;
        probe.remove();
        return width;
      };
      const selectedText = select.options[select.selectedIndex].textContent;
      const longestText = [...select.options].map(o => o.textContent).sort((a, b) => b.length - a.length)[0];
      const rect = select.getBoundingClientRect();
      return {
        selectedText,
        longestText,
        scrollWidth: select.scrollWidth,
        clientWidth: select.clientWidth,
        renderedWidth: rect.width,
        selectedNeeded: measure(selectedText),
        longestNeeded: measure(longestText)
      };
    });
    assert(exhibitorCheck.scrollWidth <= exhibitorCheck.clientWidth, `Exhibitor select overflows: ${JSON.stringify(exhibitorCheck)}`);
    assert(exhibitorCheck.renderedWidth >= exhibitorCheck.selectedNeeded - 1, `Exhibitor select text clipped: ${JSON.stringify(exhibitorCheck)}`);
    assert(exhibitorCheck.renderedWidth >= exhibitorCheck.longestNeeded - 1, `Longest exhibitor option clipped: ${JSON.stringify(exhibitorCheck)}`);
    await page.screenshot({ path: path.join(artifactDir, "mobile-filters.png") });
    await page.locator('[data-action="toggle-filters"]').click();
    await page.locator("#menu-button").click();
    assert.equal(await page.locator("#menu-button").getAttribute("aria-expanded"), "true");
    await page.keyboard.press("Escape");
    await visit("product/motor_claims_notification");
    for (const tab of ["Overview", "Ports and contracts", "KPIs", "Quality", "Use", "Versions", "Graph"]) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await noOverflow(`Phone product ${tab}`);
    }
    await page.evaluate(() => document.querySelector(".tabs").scrollIntoView({block: "start"}));
    await page.screenshot({ path: path.join(artifactDir, "mobile-product.png"), fullPage: true });
    await visit("product/claims_payments_ledger");
    for (const tab of ["Overview", "Ports and contracts", "Quality", "Use", "Graph"]) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await noOverflow(`Phone external product ${tab}`);
    }
    for (const route of ["mine", "group", "bu/BU-A", "governance", "guide", "about", "tasks", "requests"]) { await visit(route); await noOverflow(`Phone ${route}`); }
    await page.locator("#menu-button").click();
    await page.locator("#persona-trigger").click();
    await page.locator('#persona-popover [data-persona-option="gdo"]').click();
    await page.waitForFunction(() => document.querySelector("main h1")?.textContent === "Marketplace KPIs");
    await noOverflow("Phone kpis");
    await page.locator('[data-kpi-row="reuse"]').click();
    assert(await page.locator("#kpi-by-bu").isVisible());
    await noOverflow("Phone kpis split");
    await page.locator("#menu-button").click();
    await page.locator("#persona-trigger").click();
    await page.locator('#persona-popover [data-persona-option="owner"]').click();
    await page.waitForFunction(() => document.querySelector("main h1")?.textContent === "My products");
    await visit("guide");
    await page.locator('[data-start-tour="s2"]').click();
    const mobileTourCard = page.locator("#tour-card");
    assert(await mobileTourCard.isVisible());
    const dockedBox = await mobileTourCard.boundingBox();
    assert(Math.abs(dockedBox.y + dockedBox.height - 844) <= 2 && dockedBox.width >= 388, `Tour card must dock at bottom at 390px: ${JSON.stringify(dockedBox)}`);
    await noOverflow("Phone docked tour card");
    await page.screenshot({ path: path.join(artifactDir, "guide-mobile.png") });
    await mobileTourCard.getByRole("button", { name: "End tour", exact: true }).click();
    assert(await mobileTourCard.isHidden());

    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(pathToFileURL(path.join(root, "prototype", "architecture.html")).href);
    await page.evaluate(() => document.fonts.ready);
    await noOverflow("Architecture");
    assert((await page.locator("main").innerText()).includes("A row filter on browse groups (ABAC where enabled)."));
    assert(await page.getByRole("heading", { name: "Group repository + one per BU", exact: true }).isVisible());
    const registryNode = page.locator(".architecture-node").filter({ has: page.getByRole("heading", { name: "group_registry", exact: true }) });
    for (const input of ["Release-job push", "nightly pull from Git", "Information schema", "system tables", "quality results", "access-request times (optional)"]) {
      assert((await registryNode.innerText()).toLowerCase().includes(input.toLowerCase()), `Registry inputs missing ${input}`);
    }
    assert.deepEqual(await page.locator(".architecture-node").evaluateAll(nodes => nodes.filter(node => node.scrollHeight > node.clientHeight + 1).map(node => node.innerText)), [], "Architecture node content must fit its box.");
    const clippedLabels = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll(".architecture-node")].map(el => el.getBoundingClientRect());
      return [...document.querySelectorAll(".architecture-edges text")].filter(el => {
        const label = el.getBoundingClientRect();
        return boxes.some(box => Math.min(label.right, box.right) > Math.max(label.left, box.left) && Math.min(label.bottom, box.bottom) > Math.max(label.top, box.top));
      }).map(el => el.textContent);
    });
    assert.deepEqual(clippedLabels, [], "Architecture edge labels must stay outside the node boxes.");
    await page.screenshot({ path: path.join(artifactDir, "architecture.png") });
    await checkReadmeArtPage("vision.html", errors, external, async (artPage, metrics) => {
      const checks = await artPage.evaluate(() => {
        const bus = window.MKT_DATA.bus;
        const productsById = Object.fromEntries(window.MKT_DATA.products.map(p => [p.spec.id, p]));
        const buLabels = [...document.querySelectorAll("[data-bu-label]")].map(el => ({
          id: el.getAttribute("data-bu-label"),
          text: el.textContent.trim()
        }));
        const ledgerChecks = [...document.querySelectorAll("[data-ledger-name]")].map(el => {
          const pid = el.getAttribute("data-ledger-name");
          return { pid, rendered: el.textContent.trim(), expected: productsById[pid]?.spec.name || "" };
        });
        // Check every ledger row item sits strictly inside its slanted row polygon
        const rowViolations = [];
        const pointInPoly = (x, y, pts) => {
          let inside = false;
          for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
            const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
            const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
            if (intersect) inside = !inside;
          }
          return inside;
        };
        for (const rowPoly of document.querySelectorAll("[data-ledger-row]")) {
          const idx = rowPoly.getAttribute("data-ledger-row");
          const pts = rowPoly.getAttribute("points").trim().split(/\s+/).map(pair => pair.split(",").map(Number));
          for (const item of document.querySelectorAll(`[data-ledger-row-item="${idx}"]`)) {
            let testPts;
            if (item.tagName.toLowerCase() === "polygon") {
              testPts = item.getAttribute("points").trim().split(/\s+/).map(pair => pair.split(",").map(Number));
            } else {
              const b = item.getBBox();
              testPts = [
                [b.x + 1, b.y + 1],
                [b.x + b.width - 1, b.y + 1],
                [b.x + b.width - 1, b.y + b.height - 1],
                [b.x + 1, b.y + b.height - 1]
              ];
            }
            if (!testPts.every(([cx, cy]) => pointInPoly(cx, cy, pts))) {
              const b = item.getBBox();
              rowViolations.push({ idx, text: (item.textContent || item.tagName).trim(), bbox: { x: b.x, y: b.y, w: b.width, h: b.height } });
            }
          }
        }
        // Check focus outline does not touch or run through the first BU label
        const focusOutline = document.querySelector("[data-focus-outline]");
        const focusLabel = document.querySelector("[data-focus-bu-label]");
        let focusClear = false;
        if (focusOutline && focusLabel) {
          const pts = focusOutline.getAttribute("points").trim().split(/\s+/).map(pair => pair.split(",").map(Number));
          const b = focusLabel.getBBox();
          const pad = 4;
          const corners = [
            [b.x - pad, b.y - pad],
            [b.x + b.width + pad, b.y - pad],
            [b.x + b.width + pad, b.y + b.height + pad],
            [b.x - pad, b.y + b.height + pad]
          ];
          focusClear = corners.every(([cx, cy]) => pointInPoly(cx, cy, pts));
        }
        const listedCount = [...document.querySelectorAll("svg text")].filter(t => t.textContent.trim() === "listed").length;
        return {
          expectedOes: bus.map(o => ({ id: o.id, name: o.name })),
          buLabels,
          ledgerChecks,
          rowViolations,
          focusClear,
          listedCount
        };
      });
      assert.equal(checks.buLabels.length, checks.expectedOes.length, "vision.html must render one plot label per BU.");
      for (const bu of checks.expectedOes) {
        const found = checks.buLabels.find(l => l.id === bu.id);
        assert(found && found.text === bu.name, `vision.html must display BU display name ${bu.name} (got ${found?.text})`);
      }
      for (const row of checks.ledgerChecks) {
        assert.equal(row.rendered, row.expected, `vision.html must not truncate registry name: ${row.rendered} != ${row.expected}`);
      }
      assert.deepEqual(checks.rowViolations, [], `vision.html registry items must stay inside row outline: ${JSON.stringify(checks.rowViolations)}`);
      assert(checks.focusClear, "vision.html focus outline must stay clear of the focused BU label.");
      assert.equal(checks.listedCount, 2, "vision.html must label both listed conduits.");
    });
    await checkReadmeArtPage("anatomy.html", errors, external, async (artPage, metrics) => {
      const expected = await artPage.evaluate(() => {
        const p = window.MKT_DATA.products.find(item => item.spec.id === "motor_claims_notification") || window.MKT_DATA.products[0];
        const buById = Object.fromEntries(window.MKT_DATA.bus.map(o => [o.id, o]));
        const readerRows = [...document.querySelectorAll("[data-reader-bu]")].map(row => ({
          id: row.getAttribute("data-reader-bu"),
          text: row.querySelector(".reader-bu").textContent.trim()
        }));
        const dashedInputs = [...document.querySelectorAll("[data-input-edge]")].filter(line => line.getAttribute("stroke-dasharray")).length;
        return {
          name: p.spec.name,
          ports: p.spec.outputPorts.map(port => port.name),
          expectedReaders: Object.keys(p.registry.use.reader_groups_by_bu || {}).map(id => ({ id, name: buById[id]?.name || id })),
          readerRows,
          dashedInputs
        };
      });
      assert(metrics.allText.includes(expected.name), `anatomy.html must display flagship name ${expected.name}`);
      for (const portName of expected.ports) {
        assert(metrics.allText.includes(portName), `anatomy.html must display output port ${portName}`);
      }
      for (const r of expected.expectedReaders) {
        const found = expected.readerRows.find(row => row.id === r.id);
        assert(found && found.text === r.name, `anatomy.html Read by must display BU name ${r.name} (got ${found?.text})`);
      }
      assert.equal(expected.dashedInputs, 0, "anatomy.html input edges must be styled consistently.");
    });
    await checkReadmeArtPage("journey.html", errors, external, async (artPage, metrics) => {
      for (const step of ["Find", "Check", "Request", "Change", "Where each record lives"]) {
        assert(metrics.allText.includes(step), `journey.html must display ${step}`);
      }
      assert(metrics.allText.includes("Matching stands light up on the plan."), "journey.html must use updated Station 1 copy.");
      assert(!metrics.allText.includes("Matching stands light up in every hall."), "journey.html must not keep old Station 1 copy.");
      assert(await artPage.locator('[data-lit="true"]').count() >= 1, "journey.html must light matching stands yellow.");
      const detail = await artPage.evaluate(() => {
        const p = window.MKT_DATA.products.find(item => item.spec.id === "motor_claims_notification") || window.MKT_DATA.products[0];
        const buById = Object.fromEntries(window.MKT_DATA.bus.map(o => [o.id, o]));
        const hallsCount = document.querySelectorAll("[data-hall]").length;
        const s2Text = document.querySelector('[data-screen="2"]')?.innerText || "";
        const s3Text = document.querySelector('[data-screen="3"]')?.innerText || "";
        const s3Ticked = document.querySelectorAll('[data-screen="3"] [data-ticked-port="true"]').length;
        const s4Text = document.querySelector('[data-screen="4"]')?.innerText || "";
        const endsByStation = [...document.querySelectorAll(".journey-card")].map(card => ({
          station: card.getAttribute("data-station"),
          tags: [...card.querySelectorAll(".journey-sys-tag")].map(t => t.textContent.trim())
        }));
        const openPr = (p.registry.open_prs && p.registry.open_prs[0]) || { branch: `change/${p.spec.id.replace(/_/g, "-")}-1` };
        return {
          hallsCount,
          s2Text,
          s3Text,
          s3Ticked,
          s4Text,
          endsByStation,
          flagshipName: p.spec.name,
          ownerName: buById[p.spec.tenant]?.name || p.spec.tenant,
          ports: p.spec.outputPorts.map(op => op.name),
          branch: openPr.branch,
          contractFile: `${p.spec.outputPorts[0].id}.odcs.yaml`
        };
      });
      assert.equal(detail.hallsCount, 1, "journey.html must show the hall plan fragment above station 1 only.");
      assert(detail.s2Text.includes(detail.flagshipName) && detail.s2Text.includes(detail.ownerName), "Station 2 miniature must show product name and owner.");
      for (const portName of detail.ports) {
        assert(detail.s2Text.includes(portName), `Station 2 miniature must list output port ${portName}`);
      }
      assert(detail.s3Ticked >= 1 && detail.s3Text.includes("Send request"), "Station 3 miniature must show a ticked port and Send request.");
      assert(detail.s4Text.includes(detail.branch) && detail.s4Text.includes(detail.contractFile), "Station 4 miniature must show branch and contract file.");
      for (const chk of ["lint", "test", "breaking"]) {
        assert(detail.s4Text.includes(chk), `Station 4 miniature must show check ${chk}`);
      }
      assert.deepEqual(detail.endsByStation, [
        { station: "1", tags: ["Unity Catalog"] },
        { station: "2", tags: ["Unity Catalog", "Git"] },
        { station: "3", tags: ["Access management", "Unity Catalog"] },
        { station: "4", tags: ["Git", "Unity Catalog"] }
      ]);
    });
    let httpOrigin;
    try { const served = await serve(); server = served.server; httpOrigin = served.url; }
    catch (error) {
      if (!/PermissionError|Operation not permitted/.test(error.message)) throw error;
      httpOrigin = "http://127.0.0.1:43877";
      const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2" };
      await page.route(`${httpOrigin}/**`, async route => {
        const relative = decodeURIComponent(new URL(route.request().url()).pathname).replace(/^\//, "");
        const filename = path.resolve(root, "prototype", relative);
        assert(filename.startsWith(path.join(root, "prototype") + path.sep));
        await route.fulfill({ status: 200, contentType: types[path.extname(filename)] || "application/octet-stream", body: fs.readFileSync(filename) });
      });
      console.log("HTTP origin checked with an in-memory static responder: the sandbox blocks localhost socket binding.");
    }
    let deleteApiCalled = false;
    await page.route(`${httpOrigin}/api/state`, async route => {
      if (route.request().method() === "DELETE") { deleteApiCalled = true; await route.fulfill({ status: 204, body: "" }); return; }
      await route.continue();
    });
    await page.goto(`${httpOrigin}/index.html#/find`);
    await page.waitForFunction(() => document.querySelectorAll("[data-row]").length === 50);
    assert.equal(await page.locator(".hall").count(), 10);
    await checkAgentStatic(page, async route => { await page.goto(`${httpOrigin}/index.html#/${route}`); await page.waitForFunction(() => document.querySelector("main h1")); }, noOverflow);
    await checkAgentHttp(page, httpOrigin, root, artifactDir, noOverflow);
    await page.evaluate(() => { localStorage.setItem("mkt.star.motor_claims_notification", "1"); });
    await page.goto(`${httpOrigin}/index.html#/about`);
    await page.waitForFunction(() => document.querySelector("#your-data"));
    await page.getByRole("button", { name: "Delete my app data", exact: true }).click();
    await page.getByRole("button", { name: "Confirm deletion", exact: true }).click();
    await page.waitForFunction(() => Object.keys(localStorage).filter(k => k.startsWith("mkt.")).length === 0);
    assert(deleteApiCalled, "Delete my app data must call DELETE api/state on HTTP origin.");
    assert.deepEqual(errors, [], "Browser errors occurred.");
    assert.deepEqual(external, [], "Runtime tried to access an external URL.");
    for (const name of ["architecture.png", "desktop-viewport.png", "product.png", "graph.png", "readme-vision.png", "readme-anatomy.png", "readme-journey.png"]) {
      fs.copyFileSync(path.join(artifactDir, name), path.join(imageDir, name));
    }
    const digest = filename => crypto.createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
    const captures = {};
    for (const dir of [artifactDir, imageDir]) for (const name of fs.readdirSync(dir).filter(name => name.endsWith(".png")).sort()) {
      const filename = path.join(dir, name);
      captures[path.relative(root, filename).split(path.sep).join("/")] = digest(filename);
    }
    const build = JSON.parse(fs.readFileSync(path.join(root, "MANIFEST.json"), "utf8"));
    const provenance = {build_id: build.build_id, runner_sha256: digest(__filename), captures};
    fs.writeFileSync(path.join(artifactDir, "provenance.json"), JSON.stringify(provenance, null, 2) + "\n");
    fs.writeFileSync(path.join(artifactDir, "README.md"), "# Browser captures\n\nGenerated by the offline browser smoke test on the public tree. The fixture clock and random sequence are fixed.\n\n" + Object.keys(captures).filter(name => name.startsWith("tests/artifacts/")).sort().map(name => `- [${path.basename(name)}](${path.basename(name)})`).join("\n") + "\n");
    for (const dir of [artifactDir, imageDir]) for (const name of fs.readdirSync(dir).sort()) {
      const filename = path.join(dir, name);
      if (!fs.statSync(filename).isFile()) continue;
      const relative = path.relative(root, filename).split(path.sep).join("/");
      build.files[relative] = {source: "tests/browser_smoke.cjs", source_sha256: provenance.runner_sha256, output_sha256: digest(filename), rules: {}, kind: "smoke"};
    }
    const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    fs.writeFileSync(path.join(root, "MANIFEST.json"), JSON.stringify(canonical(build), null, 2) + "\n");
    console.log("PASS: Task A2: no Agents nav link or #/agents route, per-person approvals with the MCP client shown, owner triage, approved product notes/issues/agent consumers with Hide, keyboard actions, file and HTTP fallback, and phone layouts with zero console errors.");
    console.log("PASS: Task A1: four per-port agent summaries, twelve read tool names, /mcp endpoint, JSON parity, keyboard disclosure and JSON scrolling, and phone layouts without overflow.");
    console.log("PASS: Task 23: aisle ring clearance at 1440px and 390px, secondary ink on product/Graph/Parts header metadata, and white/yellow double rings on selected tower tiles, rows and columns with AA contrast.");
    console.log("PASS: Task 22: hall-tint role checks, fresh-context Find captures with zero lit rings on cold load/hover/focus, one selected directory row with full rings and no side bar, and phone Filters disclosure with at least 50% hall-plan share.");
    console.log("PASS: Task 20: acrylic plates, shared Gold/Silver/Bronze/Uncertified stamps across app and README art, full selected-row rings, desktop and phone viewport bounds, ruled table heads, compact mobile toolbar and menu refresh, and custom Parts chevrons. Capture: directory-selected.png.");
    console.log("PASS: Task 19: ODCS 3.2.0, owner output-port drafts with repository files and stand codes, product Form/YAML edits, checklist gates, autosave, consumer-only proposals and phone layouts. New captures: add-port.png, edit-product.png.");
    console.log("PASS: Acrylic Stands: shared palette, AA text and hall-code chips, white/yellow selection rings with a contrasting petrol perimeter, all 15 tower tile count pairs, and night text selection.");
    console.log("PASS: Group control tower (night set, departure board, 10-hall x BU grid, marginal histograms, detail panel BU/hall/tile inspection, region/family-dim/search/hide-empty filters, 160ms brightness transition, 70-BU scroll & sticky header with zero overflow at 1440px, 390px mobile scroll with sticky first column, computed WCAG AA contrast); Two personas (Product owner BU A / Data Office) with sidebar persona menu, My products (#/mine) Needs you + owned rows + 12-week charts, Marketplace KPIs (#/kpis) 8 KPIs + BU split + sorting + region filter + Marketplace KPIs ODCS 3.2.0 metric view product, For my product service principal + input port PR, Guide page with two persona sections and five tours (S1-S5 end-to-end target checks, state restore, mobile bottom dock), No Fabric link, scope picker for 70 BUs (listbox ARIA, search, non-member notice, data office role), external platforms (Snowflake/BigQuery/PostgreSQL/SQL Server/Kafka, ODCS servers, Platform filter, external Use/the access management system/lineage/Governance Platforms table, CLI import sources); ODPS/ODCS document views, Owner/data office governance visibility, quality consistency, file and HTTP origins, 40 aisle strips, matching shares, paging by 50, linked selection, visibility/drafts/publish checklist, request modes and buy box, stars/sort/default view, per-column quality, My tasks, Governance coverage/demand/analyses, graph hide-unrelated and filters, Excel import, delete app data, WCAG 1.4.11 aisle outline contrast, domain products and parts/inputs, persisted app state, 1440px/1024px/390px layouts, no console errors or external requests.");
    console.log("PASS: Consuming services (Task 14: Consumers table on Use tab, Register a service YAML/checklist/PR draft, Request panel A registered service, breaking-change consumer impact list, My products consumer counts + 30-day review in Needs you, Governance unregistered SP & disallowed outbound analyses, graph service nodes + outside-group edges, Guide Consumers bullet, Open reserves view & input-ports/S3 fixes); Two personas (Product owner BU A / Data Office) with sidebar persona menu, My products (#/mine) Needs you + owned rows + 12-week charts, Marketplace KPIs (#/kpis) 8 KPIs + BU split + sorting + region filter + Marketplace KPIs ODCS 3.2.0 metric view product, For my product service principal + input port PR, Guide page with two persona sections and five tours (S1-S5 end-to-end target checks, state restore, mobile bottom dock), No Fabric link, scope picker for 70 BUs (listbox ARIA, search, non-member notice, data office role), external platforms (Snowflake/BigQuery/PostgreSQL/SQL Server/Kafka, ODCS servers, Platform filter, external Use/the access management system/lineage/Governance Platforms table, CLI import sources); ODPS/ODCS document views, Owner/data office governance visibility, quality consistency, file and HTTP origins, 40 aisle strips, matching shares, paging by 50, linked selection, visibility/drafts/publish checklist, request modes and buy box, stars/sort/default view, per-column quality, My tasks, Governance coverage/demand/analyses, graph hide-unrelated and filters, Excel import, delete app data, WCAG 1.4.11 aisle outline contrast, domain products and parts/inputs, persisted app state, 1440px/1024px/390px layouts, no console errors or external requests.");
    console.log(`Screenshots: ${path.relative(root, artifactDir)}`);
  } catch (error) {
    await page.screenshot({path: path.join(artifactDir, "failure" + ".png"), fullPage: true}).catch(() => {});
    throw error;
  } finally { server?.kill(); await browser.close(); }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
