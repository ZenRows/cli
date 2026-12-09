/**
 * `zenrows fetch <url> [flags]` → Protected Fetch.
 *
 * Defaults to Adaptive Stealth Mode (mode=auto). `--manual` switches to manual
 * control. Writes a secret-free run artifact under .zenrows/runs/.
 */
import { ensureApiKey } from "../../core/ensure-key.ts";
import { maybeNudgeClaim } from "../../core/nudge.ts";
import { assertUsable } from "../../core/capabilities.ts";
import { loadConfig } from "../../core/config.ts";
import { loadPolicy } from "../../core/policy.ts";
import { log } from "../../core/logger.ts";
import { newRunId, writeRun } from "../../core/artifacts.ts";
import { ToolkitError } from "../../core/errors.ts";
import { runFetch, type FetchOptions, type ResponseFormat } from "../../adapters/protected-fetch.ts";
import { formatRequestCost } from "../../core/http.ts";
import { parse, asString, asNumber, type Command, type RunContext } from "../command.ts";
import { printError, writeOut } from "../output.ts";
import { refreshClaimAdvice } from "../../core/claim-link.ts";

export const fetch_: Command = {
  name: "fetch",
  summary: "Retrieve a protected page (Fetch).",
  usage: "zenrows fetch <url> [--manual] [--js-render] [--premium-proxy] [--output md|text|html] [flags]",
  help: [
    "Flags:",
    "  --manual               disable Adaptive Stealth Mode, take manual control",
    "  --js-render            render JavaScript (manual mode only)",
    "  --premium-proxy        use residential IPs (manual mode only)",
    "  --proxy-country <cc>   geo-target (auto mode; in manual mode needs --premium-proxy)",
    "  --wait <ms>            fixed wait after load (needs --manual --js-render; auto mode may ignore it)",
    "  --wait-for <selector>  wait for a CSS selector (needs --manual --js-render; auto mode may ignore it)",
    "  --js-instructions <j>  JSON instructions to run on the page",
    "  --session-id <n>       keep the same IP across requests",
    "  --original-status      return the target's original HTTP status",
    "  --output <fmt>         html (default) | markdown | text | pdf",
    "  --screenshot           capture an above-the-fold screenshot",
    "  --include credits      return {content, encoding, credits}: the page plus the credits billed, in one JSON body",
    "  --out <file>           write the response body to a file",
    "  --timeout <ms>         client-side timeout (default 200000; above the API's own 180s budget)",
    "  --retries <n>          retry 429/502/503/504 and failed connects up to n times (default 0)",
    "  --no-signup            do not auto-create a Free plan account if no key exists",
    "  --json                 print a structured result",
    "",
    "Cost (credits per request): 1x normal · 5x --js-render · 10x --premium-proxy · 25x both.",
    "In auto mode you pay only for the configuration that succeeds; the exact charge is",
    "reported after every request (costCredits / X-Request-Credits).",
  ].join("\n"),
  async run(argv: string[], ctx: RunContext): Promise<number> {
    const { values, positionals } = parse(argv, {
      manual: { type: "boolean" },
      "js-render": { type: "boolean" },
      "premium-proxy": { type: "boolean" },
      "proxy-country": { type: "string" },
      wait: { type: "string" },
      "wait-for": { type: "string" },
      "js-instructions": { type: "string" },
      "session-id": { type: "string" },
      "original-status": { type: "boolean" },
      output: { type: "string" },
      screenshot: { type: "boolean" },
      include: { type: "string" },
      out: { type: "string" },
      timeout: { type: "string" },
      retries: { type: "string" },
      "no-signup": { type: "boolean" },
      json: { type: "boolean" },
    });

    const url = positionals[0];
    if (!url) {
      throw new ToolkitError({
        code: "INVALID_USAGE",
        message: "Missing URL.",
        likely_cause: "No positional <url> was provided.",
        next_action: "Usage: zenrows fetch <url> [flags]",
        suggested_commands: ["zenrows fetch https://example.com"],
      });
    }

    assertUsable("protected_fetch");
    const config = loadConfig();
    const policy = loadPolicy();
    const apiKey = await ensureApiKey(
      values["no-signup"] ? { ...policy, auto_signup: false } : policy,
      {
        onProvision: (a) => {
          log.info("No API key found — created a Zenrows Free plan account for you.");
          log.dim(`Claim it anytime (keeps your usage): ${a.claimUrl}`);
        },
      },
    );

    const opts: FetchOptions = {
      url,
      manual: values.manual === true,
      jsRender: values["js-render"] === true,
      premiumProxy: values["premium-proxy"] === true,
      proxyCountry: asString(values["proxy-country"]),
      wait: asNumber(values.wait),
      waitFor: asString(values["wait-for"]),
      jsInstructions: asString(values["js-instructions"]),
      sessionId: asNumber(values["session-id"]),
      originalStatus: values["original-status"] === true,
      output: normalizeOutput(asString(values.output)),
      screenshot: values.screenshot === true,
      include: normalizeInclude(values.include),
      timeoutMs: normalizeTimeout(values.timeout),
      retries: normalizeRetries(values.retries),
    };

    const runId = newRunId();
    const startedAt = new Date().toISOString();
    log.step(`Protected Fetch ${url} (${opts.manual ? "manual" : config.defaultMode})…`);

    try {
      const { result, params, mode } = await runFetch(opts, config, policy, apiKey);
      const finishedAt = new Date().toISOString();

      const safeParams = { ...params };
      delete (safeParams as Record<string, unknown>).apikey;

      // For binary responses (screenshot / PDF), the true byte count and the
      // faithful payload come from `raw`; text responses use the decoded body.
      const bytes = result.raw.length;
      const artifactName = result.isBinary
        ? opts.screenshot
          ? "response.png"
          : "response.pdf"
        : opts.include
          ? "response.json"
          : "response.txt";

      const runDir = writeRun(
        {
          runId,
          command: "zenrows fetch",
          capability: "protected_fetch",
          url,
          startedAt,
          finishedAt,
          status: "ok",
          request: { ...safeParams, mode },
          result: {
            httpStatus: result.status,
            bytes,
            contentType: result.contentType,
            finalUrl: result.finalUrl,
          },
          costUsd: result.costUsd,
          costCredits: result.costCredits,
          requestId: result.requestId,
        },
        { [artifactName]: result.isBinary ? result.raw : result.body },
      );

      if (values.out) {
        writeOut(values.out as string, result.isBinary ? result.raw : result.body);
        log.success(`Wrote ${bytes} bytes → ${values.out}`);
      }

      log.success(`HTTP ${result.status} · ${bytes} bytes · ${formatRequestCost(result.costUsd, result.costCredits)} · run ${runId}`);
      if (runDir) log.dim(`  artifact: ${runDir}`);

      if (ctx.json || values.json) {
        log.out(JSON.stringify({ ok: true, runId, mode, httpStatus: result.status, bytes, costUsd: result.costUsd, costCredits: result.costCredits, ...(opts.include ? { bodyCredits: bodyCredits(result.body) } : {}), requestId: result.requestId, finalUrl: result.finalUrl }, null, 2));
      } else if (!values.out) {
        if (result.isBinary) {
          // Never dump raw binary to the terminal — it corrupts the session and
          // is meaningless on screen. Tell the user how to capture it instead.
          log.info(`Binary ${opts.screenshot ? "screenshot" : "PDF"} response (${bytes} bytes). Re-run with --out <file> to save it.`);
        } else {
          log.out(result.body);
        }
      }
      await maybeNudgeClaim(config, {});
      return 0;
    } catch (caught) {
      // A quota error's claim advice is built from local state; check it is still current.
      const err = await refreshClaimAdvice(caught);
      writeRun({
        runId,
        command: "zenrows fetch",
        capability: "protected_fetch",
        url,
        startedAt,
        finishedAt: new Date().toISOString(),
        status: "error",
        request: { url, manual: opts.manual },
        error: err instanceof ToolkitError ? err.toJSON() : { message: String(err) },
      });
      printError(err, ctx.json || values.json === true);
      return 1;
    }
  },
};

/**
 * `--timeout <ms>`, in milliseconds, matching `batch wait --timeout`.
 *
 * Rejects a non-numeric or non-positive value rather than silently falling back
 * to the default: an agent that passes `--timeout fast` must not get a green
 * result on a timeout the CLI never honored.
 */
export function normalizeTimeout(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const ms = asNumber(v);
  if (ms === undefined || ms <= 0) {
    throw new ToolkitError({
      code: "INVALID_USAGE",
      message: `Invalid --timeout value '${String(v)}'.`,
      likely_cause: "--timeout takes a positive number of milliseconds.",
      next_action: "Pass milliseconds, e.g. --timeout 180000 for three minutes.",
      suggested_commands: ["zenrows fetch <url> --timeout 180000"],
    });
  }
  return ms;
}

/** The values `--include` accepts. */
const INCLUDE_VALUES: ReadonlySet<string> = new Set(["credits"]);

/**
 * `--include <list>`: a comma-separated list of keys to return next to the page. Only `credits`
 * exists today. An unknown value is an error here, before a request is billed for a 400.
 */
export function normalizeInclude(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  const values = typeof v === "string" ? v.split(",") : [];
  if (values.length === 0 || values.some((x) => !INCLUDE_VALUES.has(x))) {
    throw new ToolkitError({
      code: "INVALID_USAGE",
      message: `Invalid --include value '${String(v)}'.`,
      likely_cause: "--include takes a comma-separated list; the only value today is credits.",
      next_action: "Pass --include credits to get the page and the credits billed in one JSON body.",
      suggested_commands: ["zenrows fetch <url> --include credits"],
    });
  }
  return values.join(",");
}

/** `credits` from an include=credits body, or null when the body is not one (an error, for example). */
export function bodyCredits(body: string): number | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const credits = (parsed as Record<string, unknown>).credits;
      if (typeof credits === "number" && Number.isInteger(credits)) return credits;
    }
  } catch {
    // not JSON: fall through
  }
  return null;
}

/** `--retries <n>`: a whole number, 0 or more. Like `--timeout`, a bad value is an error. */
export function normalizeRetries(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !/^\d+$/.test(v)) {
    throw new ToolkitError({
      code: "INVALID_USAGE",
      message: `Invalid --retries value '${String(v)}'.`,
      likely_cause: "--retries takes a whole number, 0 or more.",
      next_action: "Pass a count, e.g. --retries 2. 0, the default, sends the request once.",
    });
  }
  return Number(v);
}

export function normalizeOutput(v?: string): ResponseFormat | undefined {
  if (!v) return undefined;
  const map: Record<string, ResponseFormat> = {
    html: "html",
    md: "markdown",
    markdown: "markdown",
    text: "plaintext",
    plaintext: "plaintext",
    txt: "plaintext",
    pdf: "pdf",
  };
  const format = map[v.toLowerCase()];
  if (!format) {
    throw new ToolkitError({
      code: "INVALID_USAGE",
      message: `Unknown --output value '${v}'.`,
      likely_cause: "A format that isn't supported was passed to --output.",
      next_action: "Use one of: html, md (markdown), text (plaintext), pdf.",
      suggested_commands: [`zenrows fetch <url> --output md`],
    });
  }
  return format;
}
