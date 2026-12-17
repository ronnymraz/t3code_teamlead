import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const TEAMLEAD_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/dev/teamlead-web-icon-192x192.png")
    : appVariant === "preview"
      ? require("../../../../assets/nightly/teamlead-web-icon-192x192.png")
      : require("../../../../assets/prod/teamlead-web-icon-192x192.png");
