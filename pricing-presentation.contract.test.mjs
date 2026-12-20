import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  MOVE_METERING_CONFIGURATION,
  OPENAI_COST_ACCOUNTING_DEFAULTS,
  PRICING_CONFIGURATION,
  resolvePricingPlan
} from "./pricing-packaging.mjs";
import { ALPHA_DISCOUNT_POLICY } from "./alpha-discount.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
const requestTimeoutMs = 5_000;
const startupTimeoutMs = 20_000;
const expectedSchemaVersion = "social-cues.pricing-presentation.v1";
const secretSentinel = "pricing-presentation-secret-sentinel";
const protectedFiles = {
  "package-lock.json": {
    sha256: "28662c27b2adb58d152b837de1da8e742a244800f0ae5b79b3029d7cfa37bc1f",
    objectId: "7ef54f2b11b83967af8170c16dd81f0ec40cd32f"
  }
};
let checks = 0;

function check(condition, message) {
  assert.ok(condition, message);
  checks += 1;
}

function equal(actual, expected, message) {
  assert.equal(actual, expected, message);
  checks += 1;
}

function deepEqual(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  checks += 1;
}

async function git(...args) {
  const { stdout } = await execFileAsync("git", args, { cwd: root, windowsHide: true });
  return stdout.trim();
}

async function availablePort() {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = address && typeof address === "object" ? address.port : 0;
  await new Promise(resolve => probe.close(resolve));
  check(port > 0, "A loopback port must be available for the pricing contract.");
  return port;
}

function minimalSystemEnv() {
  const env = {};
  for (const key of ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function redactedOutput(value = "") {
  return String(value)
    .replaceAll(secretSentinel, "[redacted]")
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
    .slice(-2_000);
}

async function waitForHealth(baseUrl, child, output) {
  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Social Cues exited before startup. ${redactedOutput(output())}`);
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(requestTimeoutMs) });
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`Social Cues did not become healthy before timeout. ${redactedOutput(output())}`);
}

async function terminateChild(child) {
  if (!child || child.exitCode !== null) return;
  const closed = once(child, "close").catch(() => []);
  child.kill();
  await Promise.race([closed, delay(3_000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.race([once(child, "close").catch(() => []), delay(2_000)]);
}

async function request(baseUrl, pathname, { method = "GET" } = {}) {
  const headers = {};
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) headers.Origin = baseUrl;
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const text = await response.text();
  let body = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return {
    status: response.status,
    contentType: response.headers.get("content-type") || "",
    text,
    body
  };
}

async function artifactInventory(directory) {
  let files = 0;
  let directories = 0;
  let bytes = 0;
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        directories += 1;
        await visit(entryPath);
      } else if (entry.isFile()) {
        files += 1;
        bytes += (await stat(entryPath)).size;
      }
    }
  }
  await visit(directory);
  return { files, directories, bytes };
}

function collectObjectKeys(value, keys = []) {
  if (!value || typeof value !== "object") return keys;
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, keys);
    return keys;
  }
  for (const [key, nested] of Object.entries(value)) {
    keys.push(key);
    collectObjectKeys(nested, keys);
  }
  return keys;
}

async function sourceChecks() {
  const [serverSource, appSource, seedSource, packageSource, moduleSource, envExampleSource] = await Promise.all([
    readFile(path.join(root, "server.mjs"), "utf8"),
    readFile(path.join(root, "social-cues-app.html"), "utf8"),
    readFile(path.join(root, "social-cues-model-seed.json"), "utf8"),
    readFile(path.join(root, "package.json"), "utf8"),
    readFile(path.join(root, "pricing-packaging.mjs"), "utf8"),
    readFile(path.join(root, ".env.example"), "utf8")
  ]);
  const seed = JSON.parse(seedSource);
  const packageJson = JSON.parse(packageSource);

  check(/from\s+["']\.\/pricing-packaging\.mjs["']/.test(serverSource), "The server must import the tracked canonical pricing module.");
  check(!/from\s+["']\.\/stripe-billing-lifecycle\.mjs["']/.test(serverSource), "Pricing presentation must not import the Stripe lifecycle module directly.");
  equal(packageJson.scripts["test:pricing-presentation"], "node pricing-presentation.contract.test.mjs", "The pricing presentation script must invoke only its contract.");
  for (const script of ["test:pricing", "test:auth-verification", "test:workspace-authorization", "test:twitch-oauth-readiness", "test:vizard", "test:vizard-connection-service", "test:vizard-connection-management", "test:vizard-connection-management:runtime", "test:vizard-connection-management:postgrest"]) {
    check(typeof packageJson.scripts[script] === "string" && packageJson.scripts[script].length > 0, `Package script ${script} must remain present.`);
  }

  const importSpecifiers = [
    ...serverSource.matchAll(/from\s+["'](\.[^"']+)["']/g),
    ...serverSource.matchAll(/import\s*\(\s*["'](\.[^"']+)["']\s*\)/g)
  ].map(match => match[1]);
  check(importSpecifiers.length > 0, "The server must expose local imports for tracking checks.");
  for (const specifier of new Set(importSpecifiers)) {
    const resolved = path.resolve(root, specifier);
    check(existsSync(resolved), `Local import ${specifier} must resolve.`);
    const relative = path.relative(root, resolved).replaceAll(path.sep, "/");
    equal(await git("ls-files", "--error-unmatch", "--", relative), relative, `Local import ${specifier} must be tracked.`);
  }

  for (const [file, expected] of Object.entries(protectedFiles)) {
    const bytes = await readFile(path.join(root, file));
    equal(crypto.createHash("sha256").update(bytes).digest("hex"), expected.sha256, `${file} raw SHA-256 must remain unchanged.`);
    equal(await git("hash-object", `--path=${file}`, "--", file), expected.objectId, `${file} normalized Git object must remain unchanged.`);
    equal(await git("rev-parse", `HEAD:${file}`), expected.objectId, `${file} committed object must remain unchanged.`);
    equal(await git("diff", "--", file), "", `${file} must have no working diff.`);
  }
  check(!/process\.env|fetch\s*\(|https?:\/\//i.test(moduleSource), "The canonical pricing domain must remain pure and provider-hermetic.");
  equal(await git("ls-files", "--error-unmatch", "--", "pricing-packaging.contract.test.mjs"), "pricing-packaging.contract.test.mjs", "The focused pricing contract must remain tracked.");

  check(appSource.includes('fetch("/api/pricing"'), "The application must request the public pricing API.");
  check(appSource.includes("Pricing unavailable. No fallback price is shown."), "The application must render a fail-closed pricing state.");
  check(appSource.includes("pricingResult.value.payload.pricing"), "The application must render pricing from the server response.");
  check(appSource.includes("plans.map(plan =>"), "Canonical plans must render from response data.");
  check(appSource.includes("Move-pack purchase") && appSource.includes("Planned Move packs"), "The application must disclose Move-pack purchase as planned and unavailable.");
  check(!/Founder Audit|Campaign Build|Managed Proof Sprint|Social Cues Pro\b|\$299|\$499|\$49\s*\/\s*mo/i.test(appSource), "The application must contain no retired plan catalog.");
  check(!appSource.includes('/api/billing/checkout'), "The application must not invoke checkout.");
  check(!appSource.includes('/api/billing/portal'), "The application must not invoke the billing portal.");
  check(/id="createCheckout" disabled/.test(appSource), "The checkout control must begin disabled.");
  check(/id="manageSubscription" disabled/.test(appSource), "The billing portal control must begin disabled.");
  check(appSource.includes("data-opusclip-connect") && appSource.includes("/api/opusclip/readiness"), "OpusClip OAuth connection controls must remain represented.");
  check(!appSource.includes("data-vizard-credential-form"), "Retired Vizard API-key controls must not remain in the active Accounts UI.");

  deepEqual(seed.billing, {
    status: "Not configured",
    selectedPlanId: "business",
    checkoutMode: "unavailable",
    offers: []
  }, "The seed billing state must remain minimal and fail closed.");
  check(!Object.hasOwn(seed.billing, "paymentLink"), "The seed must not carry a payment-link field.");
  check(resolvePricingPlan(seed.billing.selectedPlanId).ok, "The seed-selected plan must resolve through P0.");
  check(!/monthlyPrice|priceCents|stripePrice|https?:\/\/(?:checkout|buy)\.stripe\.com|\$\d+/i.test(seedSource), "The seed must contain no authoritative prices or payment URL.");

  check(serverSource.includes('url.pathname === "/api/pricing" && req.method === "GET"'), "The server must expose only a GET pricing API route.");
  check(serverSource.includes('"/api/pricing"') && serverSource.includes("anonymousApiGetPaths"), "The pricing API must be on the anonymous GET allowlist.");
  check(serverSource.includes("unavailablePricingEnvelope"), "The API must include a sanitized unavailable envelope.");
  check(serverSource.includes("pricingUnavailablePageHtml"), "The public page must include a fail-closed unavailable view.");
  check(!serverSource.includes("buildPricingPresentation"), "Pricing presentation must not depend on the legacy Stripe-aware adapter.");
  check(serverSource.includes("OPENAI_COST_ACCOUNTING_DEFAULTS"), "The server must use the canonical OpenAI cost-accounting defaults.");
  check(serverSource.includes("openaiModel === OPENAI_COST_ACCOUNTING_DEFAULTS.model"), "OpenAI defaults must apply only to gpt-4.1-mini unless explicitly overridden.");
  for (const expected of [
    "OPENAI_DAILY_REQUEST_LIMIT || 40",
    "OPENAI_MONTHLY_REQUEST_LIMIT || 500",
    "OPENAI_MONTHLY_TOKEN_LIMIT || 1500000"
  ]) check(serverSource.includes(expected), `The server must preserve ${expected}.`);
  check(envExampleSource.includes("OPENAI_INPUT_COST_PER_MILLION_MICROUSD=400000"), "The example environment must publish the gpt-4.1-mini input-cost default.");
  check(envExampleSource.includes("OPENAI_OUTPUT_COST_PER_MILLION_MICROUSD=1600000"), "The example environment must publish the gpt-4.1-mini output-cost default.");

  return { serverSource, appSource, seed, packageJson };
}

async function runtimeChecks() {
  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const artifactRoot = path.join(root, ".tmp", `pricing-presentation-${process.pid}-${Date.now()}`);
  const dataDir = path.join(artifactRoot, "data");
  const guardPath = path.join(artifactRoot, "external-request-guard.mjs");
  const externalLogPath = path.join(artifactRoot, "external-http-requests.ndjson");
  await mkdir(dataDir, { recursive: true });
  await writeFile(guardPath, `
import { appendFile } from "node:fs/promises";
const originalFetch = globalThis.fetch;
const logPath = process.env.SOCIAL_CUES_TEST_EXTERNAL_REQUEST_LOG || "";
const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
globalThis.fetch = async (input, init = {}) => {
  const rawUrl = input instanceof URL || typeof input === "string" ? String(input) : String(input?.url || "");
  const target = new URL(rawUrl);
  if (["http:", "https:"].includes(target.protocol) && !loopbackHosts.has(target.hostname)) {
    if (logPath) await appendFile(logPath, JSON.stringify({ method: String(init?.method || input?.method || "GET").toUpperCase(), origin: target.origin }) + "\\n", "utf8");
    throw new Error("External HTTP request blocked by the pricing presentation guard.");
  }
  return originalFetch(input, init);
};
`, "utf8");

  const env = {
    ...minimalSystemEnv(),
    PORT: String(port),
    HOST: "127.0.0.1",
    NODE_ENV: "test",
    VERCEL: "1",
    AUTH_PROVIDER: "",
    AUTH_SESSION_SECRET: "pricing-contract-session-secret-with-sufficient-length",
    OAUTH_TOKEN_ENCRYPTION_KEY: "pricing-contract-encryption-secret-with-sufficient-length",
    SUPABASE_ENABLED: "false",
    SENTRY_DSN: "",
    PUBLIC_APP_URL: baseUrl,
    SOCIAL_CUES_DATA_DIR: dataDir,
    SOCIAL_CUES_PROMO_CODES: "[]",
    SOCIAL_CUES_TEST_EXTERNAL_REQUEST_LOG: externalLogPath,
    SOCIAL_CUES_PRICING_SECRET_SENTINEL: secretSentinel,
    AUTOMATIC_PUBLISHING_ENABLED: "false"
  };
  const child = spawn(process.execPath, [`--import=${pathToFileURL(guardPath).href}`, "server.mjs"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout = (stdout + chunk).slice(-30_000); });
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-30_000); });
  try {
    await waitForHealth(baseUrl, child, () => stdout + stderr);

    const firstApi = await request(baseUrl, "/api/pricing");
    equal(firstApi.status, 200, "Public GET /api/pricing must succeed without a session.");
    check(/^application\/json\b/i.test(firstApi.contentType), "GET /api/pricing must return JSON.");
    equal(firstApi.body?.ok, true, "Pricing API success must be explicit.");
    equal(firstApi.body?.schemaVersion, expectedSchemaVersion, "Pricing API schema version must be stable.");
    equal(firstApi.body?.pricing?.status, "available", "Pricing catalog must report available when P0 resolves.");
    equal(firstApi.body?.pricing?.catalogVersion, PRICING_CONFIGURATION.version, "API catalog version must match P0.");
    equal(firstApi.body?.pricing?.defaultPlanId, PRICING_CONFIGURATION.defaultPlanId, "API default plan must match P0.");
    equal(firstApi.body?.pricing?.currency, "usd", "API currency must be USD.");
    equal(firstApi.body?.pricing?.billingInterval, "month", "API interval must be monthly.");
    deepEqual(firstApi.body?.pricing?.plans.map(plan => plan.id), ["business", "growth", "agency"], "API plan order must be canonical.");
    deepEqual(firstApi.body?.pricing?.plans.map(plan => plan.monthlyPriceCents), [5000, 10000, 15000], "API amounts must match the canonical pricing package exactly.");
    deepEqual(firstApi.body?.pricing?.plans.map(plan => plan.monthlyPriceDisplay), ["$50 / month", "$100 / month", "$150 / month"], "API monthly displays must derive from the canonical pricing package.");
    for (let index = 0; index < PRICING_CONFIGURATION.plans.length; index += 1) {
      const expected = PRICING_CONFIGURATION.plans[index];
      const actual = firstApi.body.pricing.plans[index];
      equal(actual.name, expected.name, `Plan ${expected.id} name must match P0.`);
      equal(actual.currency, expected.currency, `Plan ${expected.id} currency must match P0.`);
      equal(actual.billingInterval, expected.billingInterval, `Plan ${expected.id} interval must match P0.`);
      deepEqual(actual.allowances.map(item => item.id), expected.allowances.map(item => item.id), `Plan ${expected.id} allowances must preserve P0 order.`);
      deepEqual(actual.capabilities.map(item => item.id), expected.capabilities.map(item => item.id), `Plan ${expected.id} capabilities must preserve P0 order.`);
      equal(actual.support.serviceLevelAgreement, null, `Plan ${expected.id} must not promise an SLA.`);
      equal(actual.support.guaranteedResponseTime, null, `Plan ${expected.id} must not promise a response time.`);
      equal(actual.checkout.available, false, `Plan ${expected.id} checkout must be unavailable.`);
      for (const allowanceId of ["moves", "media-storage", "automation"]) {
        equal(actual.allowances.find(item => item.id === allowanceId)?.serverBounded, true, `${expected.id} ${allowanceId} must remain server bounded.`);
      }
    }
    deepEqual(firstApi.body.pricing.plans.map(plan => plan.allowances.find(item => item.id === "moves")?.limit), [250, 750, 1500], "API Move allowances must match the plan package.");
    deepEqual(firstApi.body.pricing.plans.map(plan => plan.allowances.find(item => item.id === "moves")?.pooled), [false, false, true], "Only the Agency Move allowance may be pooled.");
    deepEqual(firstApi.body.pricing.standardExperiences, PRICING_CONFIGURATION.standardExperiences, "Guided setup must be a canonical standard experience.");
    for (const plan of firstApi.body.pricing.plans) {
      check(plan.capabilities.some(capability => capability.id === "guided-setup"), `${plan.id} must include guided setup and onboarding.`);
    }
    check(!firstApi.body.pricing.services.some(service => /guided|pilot/i.test(`${service.id} ${service.name}`)), "Guided setup must not remain a separately priced service or pilot.");
    deepEqual(firstApi.body.pricing.alphaDiscount, {
      policyId: ALPHA_DISCOUNT_POLICY.id,
      label: "Alpha discount: 20% off forever",
      percentOff: 20,
      duration: "forever",
      appliesTo: "subscription",
      applicablePlanIds: ["business", "growth", "agency"],
      accountScoped: true,
      reusableAfterCancellation: true,
      checkoutAvailable: false,
      grants: ALPHA_DISCOUNT_POLICY.grants
    }, "Pricing must expose only the canonical discount policy.");
    equal(firstApi.body.pricing.moves.definition, MOVE_METERING_CONFIGURATION.definition, "The public Move definition must remain canonical.");
    equal(firstApi.body.pricing.moves.enforcementStatus, "not_active", "Move balance enforcement must remain inactive.");
    deepEqual(firstApi.body.pricing.moves.zeroMoveActivities.map(item => item.moves), [0, 0, 0, 0], "Ordinary activity must remain zero-Move.");
    deepEqual(firstApi.body.pricing.moves.weights.map(item => item.moves), [1, 1, 1, 5, 25], "Public Move weights must remain canonical.");
    for (const futureId of ["image-generation", "rendered-video-minute"]) {
      const future = firstApi.body.pricing.moves.weights.find(item => item.id === futureId);
      equal(future.availability, "planned", `${futureId} must remain planned.`);
      equal(future.meteringStatus, "planned", `${futureId} must not claim live metering.`);
    }
    deepEqual(
      firstApi.body.pricing.moves.packs.map(({ moves, priceCents, priceDisplay, status, purchase }) => ({ moves, priceCents, priceDisplay, status, purchase })),
      [
        { moves: 100, priceCents: 1000, priceDisplay: "$10", status: "planned", purchase: { available: false, status: "unavailable" } },
        { moves: 500, priceCents: 4000, priceDisplay: "$40", status: "planned", purchase: { available: false, status: "unavailable" } },
        { moves: 1500, priceCents: 10000, priceDisplay: "$100", status: "planned", purchase: { available: false, status: "unavailable" } }
      ],
      "Move packs must publish exact planned prices without enabling purchase."
    );
    deepEqual(firstApi.body.pricing.moves.includedMoves, { resetCadence: "billing_cycle", rollover: false }, "Included Moves must reset each billing cycle without rollover.");
    deepEqual(firstApi.body.pricing.moves.purchasedMoves, { purchaseExecutionAvailable: false, purchaseStatus: "planned", expirationMonths: 12, requiresActiveSubscription: true }, "Purchased Move terms must remain planned and billing-held.");
    equal(firstApi.body.pricing.checkout.available, false, "Catalog checkout must be unavailable.");
    equal(firstApi.body.pricing.billingActivation.available, false, "Billing activation must be unavailable.");
    const opusclip = firstApi.body.pricing.providers.find(provider => provider.id === "opusclip");
    equal(opusclip?.status, "available", "OpusClip must remain available.");
    equal(opusclip?.availability, "customer-owned-oauth", "OpusClip must remain customer-owned OAuth.");
    equal(firstApi.body.pricing.providers.some(provider => provider.id === "vizard"), false, "Retired Vizard must not remain in the active catalog.");
    const elevenlabs = firstApi.body.pricing.providers.find(provider => provider.id === "elevenlabs");
    equal(elevenlabs?.status, "available", "ElevenLabs must remain available.");
    equal(elevenlabs?.availability, "platform-funded-metered", "ElevenLabs voiceovers must remain platform-funded and metered.");

    const responseKeys = collectObjectKeys(firstApi.body).map(key => key.toLowerCase());
    for (const forbiddenKey of ["stripepriceid", "paymentlink", "credentialreadiness", "environmentvalues", "margin", "costassumption", "costaccounting", "inputcostpermillionmicrousd", "outputcostpermillionmicrousd", "rateunit"]) {
      check(!responseKeys.includes(forbiddenKey), `Pricing API must omit ${forbiddenKey}.`);
    }
    for (const forbiddenText of [secretSentinel, "STRIPE_SECRET_KEY", "STRIPE_PRICE_", "checkout.stripe.com", "buy.stripe.com", "price_"]) {
      check(!firstApi.text.includes(forbiddenText), `Pricing API must not expose ${forbiddenText}.`);
    }

    firstApi.body.pricing.plans[0].name = "Mutated";
    firstApi.body.pricing.plans[0].monthlyPriceCents = 1;
    const secondApi = await request(baseUrl, "/api/pricing");
    equal(secondApi.body?.pricing?.plans?.[0]?.name, "Business", "A response mutation must not alter the catalog.");
    equal(secondApi.body?.pricing?.plans?.[0]?.monthlyPriceCents, 5000, "A response mutation must not alter canonical pricing.");

    const apiMutation = await request(baseUrl, "/api/pricing", { method: "POST" });
    check(apiMutation.status >= 400, "Non-GET pricing API requests must fail closed.");
    equal(apiMutation.body?.ok, false, "Non-GET pricing API requests must not succeed.");

    const page = await request(baseUrl, "/pricing");
    equal(page.status, 200, "GET /pricing must succeed.");
    check(/^text\/html\b/i.test(page.contentType), "GET /pricing must return HTML.");
    for (const plan of ["Business", "Growth", "Agency"]) check(page.text.includes(`>${plan}<`), `/pricing must render ${plan}.`);
    for (const price of ["$50 / month", "$100 / month", "$150 / month"]) check(page.text.includes(price), `/pricing must render ${price}.`);
    check(page.text.indexOf("Business") < page.text.indexOf("Growth") && page.text.indexOf("Growth") < page.text.indexOf("Agency"), "/pricing must preserve canonical plan order.");
    equal((page.text.match(/data-pricing-plan=/g) || []).length, 3, "/pricing must render exactly three plan cards.");
    equal((page.text.match(/disabled aria-disabled="true"/g) || []).length, 3, "Every pricing card checkout control must be disabled.");
    check(page.text.includes("USD, billed monthly"), "/pricing must identify USD and monthly billing.");
    check(page.text.includes("OpusClip") && page.text.includes("ElevenLabs") && !page.text.includes("Vizard"), "/pricing must disclose OpusClip and platform-funded ElevenLabs without retired Vizard.");
    check(page.text.includes("How Moves work") && page.text.includes("One Move is one meaningful AI or automated result."), "/pricing must explain the Move unit.");
    check(page.text.includes("100 Move pack") && page.text.includes("500 Move pack") && page.text.includes("1,500 Move pack"), "/pricing must render all planned Move packs.");
    check(page.text.includes("Planned for purchase after Stripe billing is verified."), "/pricing must keep Move-pack purchase on billing HOLD.");
    check(page.text.includes("future-only") && page.text.includes("planned / planned"), "/pricing must identify future Move weights as planned rather than live.");
    check(page.text.includes("Guided setup and onboarding") && page.text.includes("included for every Social Cues user on Business, Growth, and Agency"), "/pricing must present guided setup as universal.");
    check(page.text.includes("Alpha discount: 20% off forever"), "/pricing must present the exact Alpha discount truth.");
    check(page.text.includes("does not grant app access") && page.text.includes("Checkout remains unavailable"), "/pricing must keep Alpha redemption and checkout fail closed.");
    check(!/Guided services remain separate|Guided Pilot/i.test(page.text), "/pricing must not present guided setup or a pilot as a separate service.");
    for (const forbidden of [/Founder Audit/i, /Campaign Build/i, /Managed Proof Sprint/i, /Social Cues Pro\b/i, /\$299/i, /\$499/i, /\$49\s*\/\s*mo/i, /annual/i, /promotion/i, /founding/i, /unlimited/i, /checkout\.stripe\.com/i, /buy\.stripe\.com/i, /price_/i, /<s\b/i]) {
      check(!forbidden.test(page.text), `/pricing must exclude ${forbidden}.`);
    }
    const pageMutation = await request(baseUrl, "/pricing", { method: "POST" });
    equal(pageMutation.status, 405, "Non-GET /pricing requests must be rejected.");

    const landing = await request(baseUrl, "/");
    equal(landing.status, 200, "The landing page must remain available.");
    check(landing.text.includes('href="/pricing"'), "The landing page must expose the read-only pricing page.");
    check(!landing.text.includes('/api/billing/checkout'), "The landing page must not invoke checkout.");
    check(!/checkout\.stripe\.com|buy\.stripe\.com/i.test(landing.text), "The landing page must not contain a payment URL.");

    const portal = await request(baseUrl, "/portal");
    equal(portal.status, 200, "The account portal must remain available.");
    check(/id="portalCheckout" disabled/.test(portal.text), "The portal checkout control must remain disabled.");
    check(!portal.text.includes('/api/billing/checkout'), "The portal must not invoke checkout.");
    check(!portal.text.includes('/api/billing/portal'), "The portal must not invoke billing management.");
    check(!/checkout\.stripe\.com|buy\.stripe\.com/i.test(portal.text), "The portal must not contain a payment URL.");

    await terminateChild(child);
    const externalLog = await readFile(externalLogPath, "utf8").catch(() => "");
    equal(externalLog.trim(), "", "The P1 runtime contract must make zero external requests.");
    check(!stdout.includes(secretSentinel), "The server stdout must not expose the sentinel.");
    check(!stderr.includes(secretSentinel), "The server stderr must not expose the sentinel.");
    check(!page.text.includes(secretSentinel) && !landing.text.includes(secretSentinel) && !portal.text.includes(secretSentinel), "HTML responses must not expose the sentinel.");

    return { artifactRoot, artifacts: await artifactInventory(artifactRoot) };
  } finally {
    await terminateChild(child);
  }
}

async function run() {
  await sourceChecks();
  const runtime = await runtimeChecks();
  console.log(JSON.stringify({
    ok: true,
    checks,
    schemaVersion: expectedSchemaVersion,
    plans: PRICING_CONFIGURATION.plans.length,
    realProviderRequests: 0,
    productionRequests: 0,
    secretsExposed: 0,
    artifactRoot: path.relative(root, runtime.artifactRoot).replaceAll(path.sep, "/"),
    artifacts: runtime.artifacts
  }));
}

run().catch(error => {
  console.error(redactedOutput(error?.stack || error?.message || error));
  process.exitCode = 1;
});
