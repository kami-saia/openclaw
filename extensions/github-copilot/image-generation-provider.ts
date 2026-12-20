// FORK: GitHub Copilot ImageGenerationProvider for gpt-image-2.5-flare (/v1/images/generations & /edits)
import type { ImageGenerationProvider } from "openclaw/plugin-sdk/image-generation";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { PROVIDER_ID } from "./models.js";

export const COPILOT_DEFAULT_IMAGE_MODEL = "gpt-image-2.5-flare";
export const COPILOT_IMAGE_MODELS = [COPILOT_DEFAULT_IMAGE_MODEL] as const;
export const COPILOT_IMAGE_SUPPORTED_SIZES = [
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "2048x2048",
  "2048x1152",
  "3840x2160",
  "2160x3840",
] as const;
export const COPILOT_IMAGE_OUTPUT_FORMATS = ["png", "jpeg", "webp"] as const;
export const COPILOT_IMAGE_BACKGROUNDS = ["transparent", "opaque", "auto"] as const;
export const COPILOT_IMAGE_QUALITIES = ["low", "medium", "high", "xhigh", "max", "auto"] as const;
export const COPILOT_IMAGE_MAX_COUNT = 4;
export const COPILOT_IMAGE_MAX_INPUT_IMAGES = 5;

const loadRuntime = createLazyRuntimeModule(() => import("./image-generation-provider.runtime.js"));

export function buildGithubCopilotImageCapabilities(): ImageGenerationProvider["capabilities"] {
  return {
    generate: {
      maxCount: COPILOT_IMAGE_MAX_COUNT,
      supportsSize: true,
      supportsAspectRatio: false,
      supportsResolution: false,
    },
    edit: {
      enabled: true,
      maxCount: COPILOT_IMAGE_MAX_COUNT,
      maxInputImages: COPILOT_IMAGE_MAX_INPUT_IMAGES,
      supportsSize: true,
      supportsAspectRatio: false,
      supportsResolution: false,
    },
    geometry: {
      sizes: [...COPILOT_IMAGE_SUPPORTED_SIZES],
      sizesByModel: {
        [COPILOT_DEFAULT_IMAGE_MODEL]: [],
      },
    },
    output: {
      formats: [...COPILOT_IMAGE_OUTPUT_FORMATS],
      qualities: [...COPILOT_IMAGE_QUALITIES],
      qualitiesByModel: {
        [COPILOT_DEFAULT_IMAGE_MODEL]: [...COPILOT_IMAGE_QUALITIES],
      },
      backgrounds: [...COPILOT_IMAGE_BACKGROUNDS],
    },
  };
}

export function buildGithubCopilotImageGenerationProvider(): ImageGenerationProvider {
  return {
    id: PROVIDER_ID,
    label: "GitHub Copilot",
    defaultModel: COPILOT_DEFAULT_IMAGE_MODEL,
    models: [...COPILOT_IMAGE_MODELS],
    capabilities: buildGithubCopilotImageCapabilities(),
    isConfiguredAsync: async (params) =>
      (await loadRuntime()).isGithubCopilotImageConfiguredAsync(params),
    generateImage: async (req) => (await loadRuntime()).generateGithubCopilotImage(req),
  };
}
