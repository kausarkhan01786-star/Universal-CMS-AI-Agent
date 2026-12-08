import type {
  WebsiteMap,
  ReconnaissanceInput,
  ReconnaissanceResult,
} from "../reconnaissance/reconnaissance-types.js";
import type { WebsiteReconnaissanceService } from "../reconnaissance/website-reconnaissance.service.js";
import type { WebsiteMapCache } from "../reconnaissance/website-map-cache.js";
import type {
  WebsiteUnderstanding,
  TargetResolutionRequest,
  TargetResolutionResult,
  EditPlan,
  CapabilityReport,
} from "./semantic-types.js";
import { buildWebsiteUnderstanding } from "./semantic-classifier.js";
import { resolveTarget } from "./target-selector.js";
import { generateEditPlan, generateCapabilityReport } from "./edit-plan-generator.js";
import { SquarespaceBrowserError } from "../browser/browser-errors.js";

export interface WebsiteUnderstandingServiceOptions {
  reconnaissance: WebsiteReconnaissanceService;
  cache: WebsiteMapCache;
  /** Connection scope for cache reads; prevents cross-account map reuse. */
  cacheScope?: string;
}

export class WebsiteUnderstandingService {
  constructor(private readonly options: WebsiteUnderstandingServiceOptions) {}

  async understandWebsite(input: ReconnaissanceInput): Promise<{
    understanding: WebsiteUnderstanding;
    reconnaissanceResult: ReconnaissanceResult;
  }> {
    const reconResult = await this.options.reconnaissance.inspectWebsite(input);
    const understanding = buildWebsiteUnderstanding(reconResult.map);
    return { understanding, reconnaissanceResult: reconResult };
  }

  async getCachedUnderstanding(websiteId: string): Promise<WebsiteUnderstanding | null> {
    const cached = this.options.cache.get(websiteId, this.options.cacheScope);
    if (!cached) return null;
    return buildWebsiteUnderstanding(cached.map);
  }

  async selectTarget(request: TargetResolutionRequest): Promise<TargetResolutionResult> {
    const understanding = await this.getCachedUnderstanding(request.websiteId);
    if (!understanding) {
      return {
        query: request.naturalLanguageQuery,
        candidates: [],
        primaryTarget: null,
        isAmbiguous: true,
        ambiguityReason: "No website map cached. Run inspect_entire_website first.",
        requiresClarification: true,
        clarificationQuestions: ["Run inspect_entire_website to generate a website map."],
      };
    }
    return resolveTarget(request, understanding);
  }

  async generateEditPlan(
    websiteId: string,
    naturalLanguageRequest: string,
    context?: TargetResolutionRequest["context"]
  ): Promise<EditPlan> {
    const understanding = await this.getCachedUnderstanding(websiteId);
    if (!understanding) {
      throw new SquarespaceBrowserError(
        "WEBSITE_MAP_NOT_CACHED",
        "No website map cached. Run inspect_entire_website first.",
      );
    }

    const targetResolution = await this.selectTarget({
      websiteId,
      naturalLanguageQuery: naturalLanguageRequest,
      context: context ?? undefined,
    } as TargetResolutionRequest);

    return generateEditPlan(understanding, targetResolution, naturalLanguageRequest);
  }

  async getCapabilityReport(websiteId: string): Promise<CapabilityReport | null> {
    const cached = this.options.cache.get(websiteId, this.options.cacheScope);
    if (!cached) return null;

    const understanding = buildWebsiteUnderstanding(cached.map);
    return generateCapabilityReport(understanding, cached.map);
  }

  invalidateCache(websiteId: string): void {
    this.options.cache.invalidate(websiteId, this.options.cacheScope);
  }
}