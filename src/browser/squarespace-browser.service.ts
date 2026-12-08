import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright";
import { SquarespaceBrowserError } from "./browser-errors.js";
import {
  awaitPlaywrightOperation,
  currentBrowserExecutionContext,
  ExecutionStoppedError,
  type BrowserExecutionContext,
} from "./browser-execution-context.js";
import {
  assertAllowedSquarespaceUrl,
  redactUrl,
  resolveProfileDirectory,
} from "./browser-security.js";
import { acquireBrowserProfileOwnership } from "./browser-profile-ownership.js";
import {
  classifySquarespaceAuthentication,
  waitForSquarespaceAuthentication,
  type SquarespaceAuthenticationSignals,
  type SquarespaceAuthenticationState,
} from "./squarespace-authentication.js";
import { logError, logInfo } from "../utils/logger.js";

const ACCOUNT_DASHBOARD_URL = "https://account.squarespace.com/";
const LOGIN_URL = "https://login.squarespace.com/";
const DEFAULT_TIMEOUT_MS = 30_000;
/** Squarespace config pages can load slowly; navigation gets a higher cap. */
const NAVIGATION_TIMEOUT_MS = 60_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const MAX_LOGIN_TIMEOUT_MS = 10 * 60_000;

export interface SquarespaceBrowserOptions {
  profileDirectory?: string;
  timeoutMs?: number;
  loginTimeoutMs?: number;
  authenticationCheckTimeoutMs?: number;
  authenticationPollIntervalMs?: number;
  launchPersistentContext?: (profileDirectory: string) => Promise<BrowserContext>;
}

export interface LoginResult {
  loggedIn: boolean;
  currentUrl: string;
}

export interface AuthenticationDiagnostics {
  pageCount: number;
  hostname: string;
  pathname: string;
  url: string;
  title: string;
  loginFormVisible: boolean;
  dashboardEvidenceVisible: boolean;
  dashboardMarkerPresent: boolean;
  websiteCardCount: number;
  authenticationState: SquarespaceAuthenticationState;
  authenticated: boolean;
}

export type AuthenticationSignals = SquarespaceAuthenticationSignals;

export interface WebsiteSummary {
  id: string;
  name: string;
  url: string;
}

export interface AuthenticatedWebsiteContext {
  website: WebsiteSummary;
  /** Server-generated browser-context generation, not a Squarespace account identity. */
  sessionContextId: string;
}

export interface PageInspection {
  title: string;
  url: string;
  visibleText: string;
  visibleTextTruncated: boolean;
  buttons: Array<{
    text: string;
    ariaLabel: string | null;
    disabled: boolean;
  }>;
  links: Array<{
    text: string;
    url: string;
  }>;
  inputs: Array<{
    type: string;
    name: string | null;
    placeholder: string | null;
    ariaLabel: string | null;
    disabled: boolean;
    required: boolean;
  }>;
}

type RawPageInspection = PageInspection;

interface DiscoveredWebsite {
  name: string;
  url: string;
}

export class SquarespaceBrowserService {
  private readonly profileDirectory: string;
  private readonly timeoutMs: number;
  private readonly loginTimeoutMs: number;
  private readonly authenticationCheckTimeoutMs: number;
  private readonly authenticationPollIntervalMs: number;
  private readonly launchPersistentContext: (profileDirectory: string) => Promise<BrowserContext>;
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private contextGenerationId: string | undefined;
  private launchPromise: Promise<void> | undefined;
  private pagePromise: Promise<Page> | undefined;
  private closePromise: Promise<void> | undefined;
  private closingContext: BrowserContext | undefined;
  private profileLeaseRelease: (() => Promise<void>) | undefined;
  private leaseReleasePromise: Promise<void> | undefined;
  private navigationCancellation: Promise<void> | undefined;
  private readonly websiteDestinations = new Map<string, WebsiteSummary>();

  constructor(options: SquarespaceBrowserOptions = {}) {
    this.profileDirectory = resolveProfileDirectory(
      options.profileDirectory?.trim() ||
        process.env.SQUARESPACE_BROWSER_PROFILE_DIR?.trim() ||
        undefined,
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.authenticationCheckTimeoutMs = options.authenticationCheckTimeoutMs ?? 10_000;
    this.authenticationPollIntervalMs = options.authenticationPollIntervalMs ?? 250;
    this.launchPersistentContext = options.launchPersistentContext ?? ((profileDirectory) =>
      chromium.launchPersistentContext(profileDirectory, {
        headless: false,
        acceptDownloads: false,
        timeout: this.timeoutMs,
      }));
    this.validateTimeout(this.timeoutMs, "timeoutMs");
    this.validateTimeout(this.loginTimeoutMs, "loginTimeoutMs");
    this.validateTimeout(this.authenticationCheckTimeoutMs, "authenticationCheckTimeoutMs");
    this.validateTimeout(this.authenticationPollIntervalMs, "authenticationPollIntervalMs");
    if (this.loginTimeoutMs > MAX_LOGIN_TIMEOUT_MS) {
      throw new RangeError(`loginTimeoutMs cannot exceed ${MAX_LOGIN_TIMEOUT_MS} milliseconds.`);
    }
  }

  async openLoginPage(): Promise<void> {
    const page = await this.getPage();
    await this.navigate(page, LOGIN_URL);
  }

  async waitForManualLogin(timeoutMs = this.loginTimeoutMs): Promise<LoginResult> {
    this.validateTimeout(timeoutMs, "timeoutMs");
    if (timeoutMs > MAX_LOGIN_TIMEOUT_MS) {
      throw new RangeError(`timeoutMs cannot exceed ${MAX_LOGIN_TIMEOUT_MS} milliseconds.`);
    }
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const page = await this.getPage();
      if (classifySquarespaceAuthentication(await this.getAuthenticationSignals(page)) === "authenticated") {
        return { loggedIn: true, currentUrl: redactUrl(page.url()) };
      }
      await delay(Math.min(1_000, Math.max(1, deadline - Date.now())));
    }

    throw new SquarespaceBrowserError(
      "LOGIN_TIMEOUT",
      `Manual login was not detected within ${timeoutMs} milliseconds. The browser remains open so you can finish signing in and retry.`,
    );
  }

  async isLoggedIn(): Promise<boolean> {
    const page = await this.getPage();
    if (!isAccountDashboardUrl(page.url())) {
      await this.navigate(page, ACCOUNT_DASHBOARD_URL);
    }
    const state = await this.waitForDashboardAuthentication(page);
    this.assertAuthenticationResolved(state);
    return state === "authenticated";
  }

  async getAuthenticationDiagnostics(): Promise<AuthenticationDiagnostics> {
    const page = await this.getPage();
    const signals = await this.getAuthenticationSignals(page);
    const diagnostics = {
      pageCount: this.context?.pages().filter((candidate) => !candidate.isClosed()).length ?? 0,
      url: redactUrl(page.url()),
      title: await page.title(),
      ...signals,
      authenticationState: classifySquarespaceAuthentication(signals),
      authenticated: classifySquarespaceAuthentication(signals) === "authenticated",
    };
    logInfo("squarespace_auth_session_inspected", {
      pageCount: diagnostics.pageCount,
      loginFormVisible: diagnostics.loginFormVisible,
      dashboardEvidenceVisible: diagnostics.dashboardEvidenceVisible,
      dashboardMarkerPresent: diagnostics.dashboardMarkerPresent,
      websiteCardCount: diagnostics.websiteCardCount,
      authenticated: diagnostics.authenticated,
    });
    return diagnostics;
  }

  async openAccountDashboard(): Promise<LoginResult> {
    const page = await this.getPage();
    await this.navigate(page, ACCOUNT_DASHBOARD_URL);
    const state = await this.waitForDashboardAuthentication(page);
    this.assertAuthenticationResolved(state);
    return {
      loggedIn: state === "authenticated",
      currentUrl: redactUrl(page.url()),
    };
  }

  async recoverSession(): Promise<LoginResult> {
    const page = await this.getPage();
    await this.navigate(page, ACCOUNT_DASHBOARD_URL);
    const state = await this.waitForDashboardAuthentication(page);
    this.assertAuthenticationResolved(state);
    return {
      loggedIn: state === "authenticated",
      currentUrl: redactUrl(page.url()),
    };
  }

  async listWebsites(execution?: BrowserExecutionContext): Promise<WebsiteSummary[]> {
    const page = await this.getPage();
    if (!isAccountDashboardUrl(page.url())) {
      await this.navigate(page, ACCOUNT_DASHBOARD_URL, execution);
    }
    const authenticationState = await this.waitForDashboardAuthentication(page, execution);
    if (authenticationState === "not_logged_in") {
      throw new SquarespaceBrowserError(
        "NOT_LOGGED_IN",
        "Squarespace shows a login page or sign-in form in the persistent browser. Sign in manually in that visible browser, then retry list_websites.",
      );
    }
    this.assertAuthenticationResolved(authenticationState);
    await this.waitForWebsiteCards(page);

    // tsx injects a __name helper that is unavailable inside Playwright's page context.
    const discovered = await page.evaluate<DiscoveredWebsite[], void>(
      `(() => {
        const cards = Array.from(document.querySelectorAll('[data-test="websiteCard"]'));
        const cardSites = cards.map((card) => {
          const link = card.querySelector('a[aria-label^="Go to website:"]');
          if (!link || !(link instanceof HTMLAnchorElement)) return null;
          const url = link.href;
          const hostname = new URL(url).hostname;
          const lines = (card.innerText || '').split(/\\n+/).map((line) => line.trim()).filter(Boolean);
          const name = lines.find((line) =>
            line.toLowerCase() !== 'go to website' &&
            !line.toLowerCase().includes(hostname.toLowerCase()) &&
            !/website trial|trial expired|^website selling$/i.test(line)
          );
          return { name: name || hostname, url };
        }).filter((site) => site !== null);
        if (cardSites.length > 0) return cardSites;
        return Array.from(document.querySelectorAll('a'))
          .filter((anchor) => anchor instanceof HTMLAnchorElement &&
            new URL(anchor.href).hostname !== 'account.squarespace.com' &&
            /\\/(?:websites|config)(?:\\/|$)/.test(new URL(anchor.href).pathname))
          .map((anchor) => {
            const element = anchor;
            return {
              name: element.innerText.trim() || element.getAttribute('aria-label') || new URL(element.href).hostname,
              url: element.href
            };
          });
      })()`,
      undefined,
    );

    this.websiteDestinations.clear();
    const uniqueSites = new Map<string, WebsiteSummary>();
    for (const website of discovered) {
      if (!isSquarespaceUrl(website.url)) {
        continue;
      }
      const canonicalUrl = new URL(website.url);
      canonicalUrl.search = "";
      canonicalUrl.hash = "";
      const id = createHash("sha256").update(canonicalUrl.toString()).digest("hex").slice(0, 16);
      if (!uniqueSites.has(id)) {
        const summary = {
          id,
          name: website.name,
          url: redactUrl(canonicalUrl.toString()),
        };
        this.websiteDestinations.set(id, summary);
        uniqueSites.set(id, summary);
      }
    }

    return [...uniqueSites.values()];
  }

  async verifyWebsiteInAuthenticatedAccount(
    websiteId: string,
    execution?: BrowserExecutionContext,
  ): Promise<AuthenticatedWebsiteContext> {
    const websites = await this.listWebsites(execution);
    const website = websites.find((candidate) => candidate.id === websiteId);
    if (!website) {
      throw new SquarespaceBrowserError(
        "WEBSITE_NOT_AUTHORIZED",
        "The selected website is not present in the currently authenticated Squarespace account dashboard.",
      );
    }
    if (!this.contextGenerationId) {
      throw new SquarespaceBrowserError(
        "AUTHENTICATED_CONTEXT_UNAVAILABLE",
        "The authenticated browser context could not be bound to this website task.",
      );
    }
    return { website, sessionContextId: this.contextGenerationId };
  }

  async switchWebsite(websiteId: string): Promise<void> {
    const website = this.websiteDestinations.get(websiteId);
    if (!website) {
      throw new SquarespaceBrowserError(
        "WEBSITE_NOT_FOUND",
        "That website is not in the latest listWebsites() result. Refresh the website list and select a returned ID.",
      );
    }
    await this.navigate(await this.getPage(), website.url);
  }

  getWebsite(websiteId: string): WebsiteSummary {
    const website = this.websiteDestinations.get(websiteId);
    if (!website) {
      throw new SquarespaceBrowserError(
        "WEBSITE_NOT_FOUND",
        "That website is not in the latest listWebsites() result. Call list_websites first and use a returned ID.",
      );
    }
    return website;
  }

  async openWebsitePages(websiteId: string): Promise<void> {
    const website = this.getWebsite(websiteId);
    const pagesUrl = new URL("/config/pages", website.url);
    await this.navigate(await this.getPage(), pagesUrl.toString());
  }

  async openWebsiteUrl(
    websiteId: string,
    destination: string,
    execution?: BrowserExecutionContext,
  ): Promise<void> {
    const website = this.getWebsite(websiteId);
    const target = assertAllowedSquarespaceUrl(destination);
    const siteOrigin = new URL(website.url).origin;
    if (target.origin !== siteOrigin) {
      throw new SquarespaceBrowserError(
        "INVALID_URL",
        "Page navigation must stay on the selected Squarespace website.",
      );
    }
    const page = await this.getPage();
    // Identity/origin checks above already passed. If the browser is already
    // on the target URL, skip the goto: reloading the heavy Squarespace
    // config app is slow and can time out during backup/inspection.
    if (isSameNavigationTarget(page.url(), target)) {
      (execution ?? currentBrowserExecutionContext())?.checkpoint();
      return;
    }
    await this.navigate(page, target.toString(), execution);
  }

  cancelActiveNavigation(): void {
    const page = this.page;
    if (!page || page.isClosed() || this.navigationCancellation) return;
    this.navigationCancellation = (async () => {
      let session: CDPSession | undefined;
      try {
        session = await page.context().newCDPSession(page);
        await session.send("Page.stopLoading");
      } catch (error) {
        logError("browser_navigation_cancel_failed", error);
      } finally {
        if (session) {
          try {
            await session.detach();
          } catch (error) {
            logError("browser_cancellation_session_detach_failed", error);
          }
        }
      }
    })().finally(() => {
      this.navigationCancellation = undefined;
    });
  }

  async getCurrentPage(): Promise<Page> {
    return this.getPage();
  }

  async inspectCurrentPage(execution?: BrowserExecutionContext): Promise<PageInspection> {
    const context = execution ?? currentBrowserExecutionContext();
    context?.checkpoint();
    const page = await this.getPage();
    const detailsPromise = page.evaluate<RawPageInspection, void>(
      `(${collectPageDetails.toString()})()`,
      undefined,
    );
    const details = context
      ? await awaitPlaywrightOperation(detailsPromise, context)
      : await detailsPromise;

    return {
      ...details,
      url: redactUrl(details.url),
      links: details.links.map((link) => ({ ...link, url: redactUrl(link.url) })),
    };
  }

  async captureScreenshot(
    fileName?: string,
    execution?: BrowserExecutionContext,
  ): Promise<string> {
    const context = execution ?? currentBrowserExecutionContext();
    context?.checkpoint();
    const page = await this.getPage();
    const safeFileName = this.validateScreenshotFileName(fileName);
    const screenshotsDirectory = join(this.profileDirectory, "screenshots");
    await mkdir(screenshotsDirectory, { recursive: true, mode: 0o700 });
    const screenshotPath = resolve(screenshotsDirectory, safeFileName);

    try {
      const screenshot = page.screenshot({
        path: screenshotPath,
        fullPage: true,
        timeout: Math.max(1, Math.min(this.timeoutMs, context?.remainingMs ?? this.timeoutMs)),
      });
      if (context) await awaitPlaywrightOperation(screenshot, context);
      else await screenshot;
      return screenshotPath;
    } catch (error) {
      if (error instanceof ExecutionStoppedError) throw error;
      if (context && error instanceof Error && error.name === "TimeoutError") {
        context.checkpoint();
        throw new ExecutionStoppedError("browser_operation_timeout");
      }
      throw new SquarespaceBrowserError(
        "SCREENSHOT_FAILED",
        "Could not capture the current page screenshot.",
        { cause: error },
      );
    }
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      const closing = this.closeOnce();
      this.closePromise = closing;
      void closing.catch(() => {
        if (this.closePromise === closing) this.closePromise = undefined;
      });
    }
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    await this.launchPromise?.catch(() => undefined);
    await this.pagePromise?.catch(() => undefined);
    const context = this.context;

    if (context) {
      this.closingContext = context;
      try {
        await context.close();
      } catch (error) {
        // Keep the context and lease intact so a later close() can retry safely.
        throw error;
      } finally {
        this.closingContext = undefined;
      }
      if (this.context === context) {
        this.context = undefined;
        this.page = undefined;
        this.contextGenerationId = undefined;
        this.websiteDestinations.clear();
        await this.releaseBrowserProfileLease();
      }
    } else {
      this.page = undefined;
      this.contextGenerationId = undefined;
      this.websiteDestinations.clear();
      await this.releaseBrowserProfileLease();
    }
  }

  private async getPage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) {
      return this.page;
    }
    if (this.pagePromise) return this.pagePromise;

    const creation = this.getOrCreatePage();
    this.pagePromise = creation;
    try {
      return await creation;
    } finally {
      if (this.pagePromise === creation) this.pagePromise = undefined;
    }
  }

  private async getOrCreatePage(): Promise<Page> {
    let context = this.context;
    if (!context) {
      await this.launchContext();
      context = this.context;
    }

    if (!context) {
      throw new SquarespaceBrowserError(
        "BROWSER_CLOSED",
        "Chromium closed before a page could be created. Call recoverSession() to reopen the saved profile.",
      );
    }

    const pages = context.pages().filter((candidate) => !candidate.isClosed());
    const existingPage = pages.find((candidate) => candidate.url() !== "about:blank") ??
      pages[0];
    if (existingPage) {
      this.page = existingPage;
      this.setPageTimeouts(existingPage);
      return existingPage;
    }

    try {
      this.page = await context.newPage();
      this.setPageTimeouts(this.page);
      return this.page;
    } catch (error) {
      this.context = undefined;
      this.page = undefined;
      throw new SquarespaceBrowserError(
        "BROWSER_CLOSED",
        "The persistent browser session closed unexpectedly. Call recoverSession() to reopen the saved profile.",
        { cause: error },
      );
    }
  }

  private setPageTimeouts(page: Page): void {
    page.setDefaultTimeout(this.timeoutMs);
    page.setDefaultNavigationTimeout(this.timeoutMs);
  }

  private async launchContext(): Promise<void> {
    if (this.launchPromise) return this.launchPromise;
    const launch = this.launchContextOnce();
    this.launchPromise = launch;
    try {
      await launch;
    } finally {
      if (this.launchPromise === launch) this.launchPromise = undefined;
    }
  }

  private async launchContextOnce(): Promise<void> {
    await this.leaseReleasePromise;
    await mkdir(this.profileDirectory, { recursive: true, mode: 0o700 });
    this.profileLeaseRelease = await acquireBrowserProfileOwnership(this.profileDirectory);

    try {
      const context = await this.launchPersistentContext(this.profileDirectory);
      this.context = context;
      this.contextGenerationId = randomUUID();
      context.on("close", () => {
        if (this.context === context) {
          if (this.closingContext === context) return;
          this.context = undefined;
          this.page = undefined;
          this.contextGenerationId = undefined;
          this.websiteDestinations.clear();
          void this.releaseBrowserProfileLease().catch((error: unknown) => {
            logError("browser_profile_lease_release_failed", error);
          });
        }
      });
    } catch (error) {
      await this.releaseBrowserProfileLease();
      if (error instanceof SquarespaceBrowserError) throw error;
      const causeMessage = error instanceof Error ? error.message : "";
      const hint = causeMessage.includes("Executable doesn't exist")
        ? "Playwright Chromium is not installed; run `npx playwright install chromium` and retry."
        : "If another browser is using this profile, stop that owner before retrying. Do not delete the profile to recover a session.";
      throw new SquarespaceBrowserError(
        "BROWSER_LAUNCH_FAILED",
        `Could not launch visible Chromium with the persistent profile. ${hint}`,
        { cause: error },
      );
    }
  }

  private async releaseBrowserProfileLease(): Promise<void> {
    if (this.leaseReleasePromise) return this.leaseReleasePromise;
    const release = this.profileLeaseRelease;
    if (!release) return;
    const releasePromise = release().then(() => {
      if (this.profileLeaseRelease === release) this.profileLeaseRelease = undefined;
    }).finally(() => {
      this.leaseReleasePromise = undefined;
    });
    this.leaseReleasePromise = releasePromise;
    return releasePromise;
  }

  private async navigate(
    page: Page,
    destination: string,
    execution?: BrowserExecutionContext,
  ): Promise<void> {
    const url = assertAllowedSquarespaceUrl(destination);
    const context = execution ?? currentBrowserExecutionContext();
    const timeoutCapMs = Math.max(this.timeoutMs, NAVIGATION_TIMEOUT_MS);
    try {
      const navigation = page.goto(url.toString(), {
        waitUntil: "domcontentloaded",
        timeout: Math.max(1, Math.min(timeoutCapMs, context?.remainingMs ?? timeoutCapMs)),
      });
      if (context) {
        await awaitPlaywrightOperation(
          navigation,
          context,
          () => this.cancelActiveNavigation(),
        );
      } else {
        await navigation;
      }
    } catch (error) {
      if (error instanceof ExecutionStoppedError) throw error;
      if (context && error instanceof Error && error.name === "TimeoutError") {
        context.checkpoint();
        throw new ExecutionStoppedError("browser_operation_timeout");
      }
      throw new SquarespaceBrowserError(
        "NAVIGATION_FAILED",
        `Could not open ${url.origin}${url.pathname}. Check connectivity and retry.`,
        { cause: error },
      );
    }
  }

  private async waitForDashboardAuthentication(
    page: Page,
    execution?: BrowserExecutionContext,
  ): Promise<SquarespaceAuthenticationState> {
    if (execution) execution.checkpoint();
    const state = await waitForSquarespaceAuthentication(
      () => this.getAuthenticationSignals(page),
      {
        timeoutMs: Math.min(this.authenticationCheckTimeoutMs, execution?.remainingMs ?? this.authenticationCheckTimeoutMs),
        pollIntervalMs: this.authenticationPollIntervalMs,
        delay: async (milliseconds) => {
          if (execution) {
            await awaitPlaywrightOperation(delay(milliseconds), execution);
          } else {
            await delay(milliseconds);
          }
        },
      },
    );
    logInfo("squarespace_authentication_result", {
      pageCount: this.context?.pages().filter((candidate) => !candidate.isClosed()).length ?? 0,
      state,
    });
    if (execution) execution.checkpoint();
    return state;
  }

  private assertAuthenticationResolved(state: SquarespaceAuthenticationState): void {
    if (state === "pending") {
      throw new SquarespaceBrowserError(
        "AUTH_CHECK_PENDING",
        "Squarespace authentication is still loading and could not be verified. Wait for the visible account dashboard to finish loading, then retry.",
      );
    }
  }

  private async getAuthenticationSignals(page: Page): Promise<AuthenticationSignals> {
    const currentUrl = new URL(page.url());
    const loginFormVisible = await page
      .locator('input[type="password"], form[action*="login"], form[action*="sign-in"]')
      .evaluateAll((elements) => elements.some((element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.visibility !== "hidden" &&
          style.display !== "none" &&
          rect.width > 0 &&
          rect.height > 0;
      }));
    const dashboardEvidenceVisible = await page
      .getByText(/websites|domains|billing/i)
      .first()
      .isVisible();
    const dashboardMarkerPresent = await page
      .locator('[data-test="account-dashboard-page"]')
      .count() > 0;
    const websiteCardCount = await page.locator('[data-test="websiteCard"]').count();
    return {
      hostname: currentUrl.hostname,
      pathname: currentUrl.pathname,
      loginFormVisible,
      dashboardEvidenceVisible,
      dashboardMarkerPresent,
      websiteCardCount,
    };
  }

  private async waitForWebsiteCards(page: Page): Promise<void> {
    const deadline = Date.now() + Math.min(this.timeoutMs, 15_000);
    const websiteCards = page.locator('[data-test="websiteCard"]');
    while (Date.now() < deadline) {
      if (await websiteCards.count() > 0) {
        return;
      }
      await delay(Math.min(250, Math.max(1, deadline - Date.now())));
    }

    throw new SquarespaceBrowserError(
      "WEBSITES_NOT_LOADED",
      "The account dashboard is authenticated, but its website cards did not load. Retry list_websites after the dashboard finishes loading.",
    );
  }

  private validateTimeout(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive safe integer in milliseconds.`);
    }
  }

  private validateScreenshotFileName(fileName?: string): string {
    if (!fileName) {
      return `squarespace-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
    }

    if (
      basename(fileName) !== fileName ||
      extname(fileName).toLowerCase() !== ".png" ||
      fileName === "." ||
      fileName === ".."
    ) {
      throw new SquarespaceBrowserError(
        "INVALID_SCREENSHOT_NAME",
        "Screenshot names must be a plain .png filename without directory components.",
      );
    }
    return fileName;
  }
}

function isSameNavigationTarget(currentUrl: string, target: URL): boolean {
  let current: URL;
  try {
    current = new URL(currentUrl);
  } catch {
    return false;
  }
  const normalizePath = (pathname: string): string =>
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return (
    current.origin === target.origin &&
    normalizePath(current.pathname) === normalizePath(target.pathname) &&
    current.search === target.search
  );
}

function isSquarespaceUrl(value: string): boolean {
  try {
    assertAllowedSquarespaceUrl(value);
    return true;
  } catch {
    return false;
  }
}

function isAccountDashboardUrl(value: string): boolean {
  try {
    const current = new URL(value);
    const dashboard = new URL(ACCOUNT_DASHBOARD_URL);
    return current.origin === dashboard.origin && current.pathname === dashboard.pathname;
  } catch {
    return false;
  }
}

export function isAuthenticatedSquarespaceDashboard(
  signals: AuthenticationSignals,
): boolean {
  return classifySquarespaceAuthentication(signals) === "authenticated";
}

function collectPageDetails(): RawPageInspection {
  const maxTextLength = 20_000;
  const visibleText = document.body?.innerText ?? "";
  const buttons = Array.from(
    document.querySelectorAll<HTMLButtonElement>(
      'button, input[type="button"], input[type="submit"]',
    ),
  )
    .filter((element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0
      );
    })
    .map((button) => ({
      text: (button.innerText || button.getAttribute("value") || "").trim(),
      ariaLabel: button.getAttribute("aria-label"),
      disabled: button.hasAttribute("disabled"),
    }));
  const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("a"))
    .filter((element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0
      );
    })
    .map((link) => ({
      text: link.innerText.trim() || link.getAttribute("aria-label") || "",
      url: link.href,
    }));
  const inputs = Array.from(
    document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      "input, textarea, select",
    ),
  )
    .filter((element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0
      );
    })
    .map((input) => ({
      type: input instanceof HTMLInputElement ? input.type : input.tagName.toLowerCase(),
      name: input.getAttribute("name"),
      placeholder: input.getAttribute("placeholder"),
      ariaLabel: input.getAttribute("aria-label"),
      disabled: input.disabled,
      required: input.required,
    }));

  return {
    title: document.title,
    url: window.location.href,
    visibleText: visibleText.slice(0, maxTextLength),
    visibleTextTruncated: visibleText.length > maxTextLength,
    buttons,
    links,
    inputs,
  };
}
