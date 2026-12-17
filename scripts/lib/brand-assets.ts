function iconPaths(directory: "dev" | "nightly" | "prod") {
  const prefix = `assets/${directory}/teamlead`;
  return {
    ios: `${prefix}-ios-1024.png`,
    macos: `${prefix}-macos-1024.png`,
    linux: `${prefix}-universal-1024.png`,
    windows: `${prefix}-windows.ico`,
    androidBackground: `apps/mobile/assets/android-icon-background-${directory}.png`,
    web: {
      "favicon.ico": `${prefix}-web-favicon.ico`,
      "favicon-16x16.png": `${prefix}-web-favicon-16x16.png`,
      "favicon-32x32.png": `${prefix}-web-favicon-32x32.png`,
      "apple-touch-icon.png": `${prefix}-web-apple-touch-180.png`,
      "icon-192x192.png": `${prefix}-web-icon-192x192.png`,
      "icon-512x512.png": `${prefix}-web-icon-512x512.png`,
    },
  };
}

export const BRAND_ASSET_PATHS = {
  development: iconPaths("dev"),
  nightly: iconPaths("nightly"),
  production: iconPaths("prod"),
};

export type WebAssetBrand = keyof typeof BRAND_ASSET_PATHS;

export const WEB_ASSET_CHANNELS = ["latest", "nightly"] as const;
export type WebAssetChannel = (typeof WEB_ASSET_CHANNELS)[number];

export function resolveWebAssetBrandForChannel(channel: WebAssetChannel): WebAssetBrand {
  return channel === "nightly" ? "nightly" : "production";
}

export function resolveWebIconOverrides(brand: WebAssetBrand, targetDirectory: string) {
  return Object.entries(BRAND_ASSET_PATHS[brand].web).map(([file, sourceRelativePath]) => ({
    sourceRelativePath,
    targetRelativePath: `${targetDirectory}/${file}`,
  }));
}

export const DEVELOPMENT_ICON_OVERRIDES = resolveWebIconOverrides("development", "dist/client");
export const DEVELOPMENT_PUBLIC_ICON_OVERRIDES = resolveWebIconOverrides(
  "development",
  "apps/web/public",
);
