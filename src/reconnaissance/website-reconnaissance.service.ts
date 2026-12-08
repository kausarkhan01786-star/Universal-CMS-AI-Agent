import { setTimeout as delay } from "node:timers/promises";
import type { SquarespaceBrowserService, WebsiteSummary } from "../browser/squarespace-browser.service.js";
import type { SquarespacePagesService, SquarespacePage, PageSection } from "../browser/squarespace-pages.service.js";
import type { SquarespaceDesignService } from "../browser/squarespace-design.service.js";
import type {
  WebsiteMap,
  WebsiteMapPage,
  WebsiteMapSection,
  WebsiteMapBlock,
  WebsiteMapNavigation,
  WebsiteMapDesign,
  WebsiteMapResponsive,
  WebsiteMapIdentity,
  ReconnaissanceInput,
  ReconnaissanceResult,
  ReconnaissanceCompleteness,
} from "./reconnaissance-types.js";
import { WebsiteMapCache } from "./website-map-cache.js";

export interface ReconnaissanceDependencies {
  readonly browser: Pick<SquarespaceBrowserService, "getWebsite" | "listWebsites" | "verifyWebsiteInAuthenticatedAccount">;
  readonly pages: Pick<SquarespacePagesService, "listPages" | "getPageDetails" | "inspectPageSections" | "inspectMobileResponsive" | "getNavigationStructure">;
  readonly design: Pick<SquarespaceDesignService, "inspectColorThemes">;
}

export class WebsiteReconnaissanceService {
  readonly cache: WebsiteMapCache;
  constructor(
    private readonly deps: ReconnaissanceDependencies,
    options: { cache?: WebsiteMapCache; cacheScope?: string } = {},
  ) {
    this.cache = options.cache ?? new WebsiteMapCache();
    this.cacheScope = options.cacheScope;
  }
  private readonly cacheScope: string | undefined;

  async inspectWebsite(input: ReconnaissanceInput): Promise<ReconnaissanceResult> {
    const startedAt = Date.now();
    const website = this.deps.browser.getWebsite(input.websiteId);
    const websiteSummary = await this.deps.browser.verifyWebsiteInAuthenticatedAccount(input.websiteId);

    const allPages = await this.deps.pages.listPages(input.websiteId);
    const filteredPages = input.pageFilter
      ? allPages.filter((p) => input.pageFilter!.includes(p.id))
      : allPages;

    const navigation = await this.buildNavigation(input.websiteId, allPages);

    const inspectedPages: WebsiteMapPage[] = [];
    const failedPages: { pageId: string; error: string }[] = [];
    const truncatedPages: string[] = [];

    for (const page of filteredPages) {
      try {
        const pageMap = await this.inspectPage(input.websiteId, page);
        inspectedPages.push(pageMap);
        if (pageMap.sectionsTruncated || pageMap.sections.some((s) => s.textTruncated || s.blocksTruncated || s.blocks.some((b) => b.textTruncated))) {
          truncatedPages.push(page.id);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        failedPages.push({ pageId: page.id, error: errorMessage });
        inspectedPages.push({
          id: page.id,
          name: page.name,
          navigationTitle: page.navigationTitle,
          type: page.type,
          group: page.group,
          groupLabel: page.groupLabel,
          url: page.url,
          urlEvidence: { source: page.urlEvidence.source, status: page.urlEvidence.status },
          enabled: page.enabled,
          visibilityStatus: page.visibilityStatus,
          parentId: page.parentId,
          parentPath: page.parentPath,
          childPageIds: [],
          inspectionStatus: "failed",
          inspectionError: errorMessage,
          sections: [],
          sectionsTruncated: false,
          sectionCount: 0,
        });
      }
    }

    // Build child page IDs
    const pageById = new Map(inspectedPages.map((p) => [p.id, p]));
    for (const page of inspectedPages) {
      (page as unknown as { childPageIds: string[] }).childPageIds = allPages
        .filter((p) => p.parentId === page.id)
        .map((p) => p.id);
    }

    const design = await this.inspectDesign(input.websiteId, filteredPages[0]?.id);
    const responsive = await this.inspectResponsive(input.websiteId, filteredPages.find((p) => p.type === "page")?.id);

    const completeness = this.determineCompleteness(failedPages.length, truncatedPages.length, filteredPages.length);


    const confidence: "high" | "medium" | "low" =
      failedPages.length === 0 && truncatedPages.length === 0
        ? "high"
        : failedPages.length > 0
          ? "low"
          : "medium";

    const map: WebsiteMap = {
      version: "1.0",
      website: {
        websiteId: website.id,
        name: website.name,
        url: website.url,
        inspectedAt: new Date().toISOString(),
      },
      pages: inspectedPages,
      pageHierarchy: allPages.map((p) => ({
        parentId: p.parentId,
        childIds: allPages.filter((c) => c.parentId === p.id).map((c) => c.id),
      })),
      navigation,
      design,
      responsive,
      screenshots: [],
      completeness,
      failedPages,
      truncatedPages,
      unknownFields: this.identifyUnknownFields(design, responsive),
      source: "live_browser_inspection",
      confidence,
    };

    this.cache.set(input.websiteId, map, this.cacheScope);


    return {
      map,
      pagesInspected: inspectedPages.filter((p) => p.inspectionStatus === "inspected").length,
      pagesFailed: failedPages.length,
      pagesTruncated: truncatedPages.length,
      durationMs: Date.now() - startedAt,
    };
  }

  private async inspectPage(websiteId: string, page: SquarespacePage): Promise<WebsiteMapPage> {
    if (page.type === "folder" || !page.url) {
      return {
        id: page.id,
        name: page.name,
        navigationTitle: page.navigationTitle,
        type: page.type,
        group: page.group,
        groupLabel: page.groupLabel,
        url: page.url,
        urlEvidence: { source: page.urlEvidence.source, status: page.urlEvidence.status },
        enabled: page.enabled,
        visibilityStatus: page.visibilityStatus,
        parentId: page.parentId,
        parentPath: page.parentPath,
        childPageIds: [],
        inspectionStatus: "inspected",
        inspectionError: null,
        sections: [],
        sectionsTruncated: false,
        sectionCount: 0,
      };
    }

    const inspection = await this.deps.pages.inspectPageSections(websiteId, page.id);

    const sections: WebsiteMapSection[] = inspection.sections.map((s: PageSection) => ({
      id: s.id,
      theme: s.theme,
      layout: s.layout,
      headings: s.headings,
      visibleText: s.visibleText,
      textTruncated: s.textTruncated,
      blocks: s.blocks.map((b) => ({
        id: b.id,
        type: b.type,
        definitionName: b.definitionName ?? null,
        visibleText: b.visibleText,
        textTruncated: b.textTruncated,
      })),
      blocksTruncated: s.blocksTruncated,
    }));

    return {
      id: page.id,
      name: page.name,
      navigationTitle: page.navigationTitle,
      type: page.type,
      group: page.group,
      groupLabel: page.groupLabel,
      url: inspection.url,
      urlEvidence: { source: page.urlEvidence.source, status: page.urlEvidence.status },
      enabled: page.enabled,
      visibilityStatus: page.visibilityStatus,
      parentId: page.parentId,
      parentPath: page.parentPath,
      childPageIds: [],
      inspectionStatus: "inspected",
      inspectionError: null,
      sections,
      sectionsTruncated: inspection.sectionsTruncated,
      sectionCount: inspection.sections.length,
    };
  }

  private async buildNavigation(websiteId: string, pages: SquarespacePage[]): Promise<WebsiteMapNavigation> {
    try {
      const nav = await this.deps.pages.getNavigationStructure(websiteId);
      return {
        groups: nav.groups.map((g) => ({
          group: g.group,
          label: g.label,
          pageCount: g.pages.length,
          pageIds: g.pages.map((p) => p.id),
        })),
      };
    } catch {
      // Fallback: build from page list
      const groups = new Map<string, { label: string; ids: string[] }>();
      for (const page of pages) {
        if (!groups.has(page.group)) {
          groups.set(page.group, { label: page.groupLabel, ids: [] });
        }
        groups.get(page.group)!.ids.push(page.id);
      }
      return {
        groups: [...groups.entries()].map(([group, info]) => ({
          group,
          label: info.label,
          pageCount: info.ids.length,
          pageIds: info.ids,
        })),
      };
    }
  }

  private async inspectDesign(websiteId: string, pageId: string | undefined): Promise<WebsiteMapDesign> {
    if (!pageId) {
      return { colorThemes: null, inspected: false, error: "No page available for design inspection" };
    }
    try {
      const themes = await this.deps.design.inspectColorThemes(websiteId, pageId);
      return { colorThemes: themes, inspected: true, error: null };
    } catch (error) {
      return { colorThemes: null, inspected: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async inspectResponsive(websiteId: string, pageId: string | undefined): Promise<WebsiteMapResponsive> {
    if (!pageId) {
      return { desktop: null, tablet: null, mobile: null, inspected: false, error: "No page available for responsive inspection" };
    }
    try {
      const result = await this.deps.pages.inspectMobileResponsive(websiteId, pageId);
      return {
        desktop: { horizontalOverflow: result.desktop.horizontalOverflow },
        tablet: { horizontalOverflow: result.tablet.horizontalOverflow },
        mobile: { horizontalOverflow: result.mobile.horizontalOverflow },
        inspected: true,
        error: null,
      };
    } catch (error) {
      return {
        desktop: null,
        tablet: null,
        mobile: null,
        inspected: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private determineCompleteness(failed: number, truncated: number, total: number): ReconnaissanceCompleteness {
    if (failed > 0 && failed === total) return "failed";
    if (failed > 0 || truncated > 0) return "partial";
    return "complete";
  }

  private identifyUnknownFields(design: WebsiteMapDesign, responsive: WebsiteMapResponsive): string[] {
    const unknowns: string[] = [];
    if (!design.inspected) unknowns.push("color_themes");
    if (!responsive.inspected) unknowns.push("responsive_behavior");
    unknowns.push("typography", "button_styles", "header_footer", "seo_metadata", "image_inventory");
    return unknowns;
  }
}
