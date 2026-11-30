// The first extension for each raster format is the canonical name for pasted images.
export const IMAGE_EXTENSIONS_BY_KIND = {
  png: ["png"],
  jpeg: ["jpg", "jpeg"],
  gif: ["gif"],
  webp: ["webp"],
} as const;
