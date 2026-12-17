#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import sharp from "sharp";

import { BRAND_ASSET_PATHS, DEVELOPMENT_PUBLIC_ICON_OVERRIDES } from "./lib/brand-assets.ts";
import { encodePngIco, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const mobile = "apps/mobile/assets";
const nitro = "apps/mobile-nitro";
const android = `${nitro}/android/app/src`;
const ios = `${nitro}/ios/ReactNitro`;

class IconRenderError extends Schema.TaggedError<IconRenderError>()("IconRenderError", {
  cause: Schema.Defect(),
}) {}

class StaleIcons extends Schema.TaggedError<StaleIcons>()("StaleIcons", {
  files: Schema.Array(Schema.String),
}) {
  override get message() {
    return `Run vp run icons:export to update:\n${this.files.join("\n")}`;
  }
}

function svg(body: string, size = 128) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128">${body}</svg>\n`;
}

function png(source: string, size: number, opaque = false) {
  const image = sharp(Buffer.from(source), { density: (72 * Math.max(128, size)) / 128 }).resize(
    size,
  );
  return (opaque ? image.removeAlpha() : image).png().toBuffer();
}

async function macIcon(tile: string) {
  const body = await png(tile, 824);
  const shadow = await sharp(body)
    .extend({ top: 116, bottom: 84, left: 100, right: 100, background: "#00000000" })
    .linear([0, 0, 0, 0.32], [0, 0, 0, 0])
    .png()
    .toBuffer();
  const blurred = await sharp(shadow).blur(22).png().toBuffer();
  return sharp(blurred)
    .composite([{ input: body, top: 100, left: 100 }])
    .png()
    .toBuffer();
}

async function renderIcons(source: string, mark: string, androidOnly: boolean) {
  const files = new Map<string, Buffer>();
  const paths = source.match(/<path\b[^>]*\/>/g);
  const defs = source.match(/<defs>[^]*?<\/defs>/)?.[0];
  const rects = source.match(/<rect\b[^>]*\/>/g);
  if (paths?.length !== 2 || !defs || rects?.length !== 2) {
    throw new Error("Expected a Dusk gradient, tile, rim and two chevron paths.");
  }
  const chevrons = paths.join("");
  const square = rects[0]!.replace(/ rx="[^"]*"/, "");
  const variants = {
    production: defs,
    development: defs.replace("#546EC6", "#199D9A").replace("#433679", "#11516C"),
    nightly: defs.replace("#546EC6", "#8E487F").replace("#433679", "#321643"),
  };

  // The farthest tip must fit inside Android's 66dp safe circle on the 108dp canvas.
  const foreground = svg(`<g transform="translate(25.6 25.6) scale(.6)">${chevrons}</g>`);
  const adaptive = await png(foreground, 432);
  const mono = await png(
    foreground.replace('stroke="#C4C8EF"', 'stroke="#FFFFFF" stroke-opacity=".58"'),
    432,
  );
  files.set(`${mobile}/android-icon-foreground.png`, adaptive);
  files.set(`${mobile}/android-icon-mark.png`, mono);
  files.set(
    `${mobile}/android-notification-icon.png`,
    await sharp(Buffer.from(mark.replaceAll("currentColor", "white")), { density: 288 })
      .png()
      .toBuffer(),
  );
  files.set(`${android}/main/res/drawable-nodpi/ic_launcher_foreground.png`, adaptive);
  files.set(`${android}/main/res/drawable-nodpi/ic_launcher_monochrome.png`, mono);

  for (const brand of ["production", "development", "nightly"] as const) {
    const output = BRAND_ASSET_PATHS[brand];
    const backdrop = variants[brand] + square;
    const gradient = await png(svg(backdrop), 432, true);
    files.set(output.androidBackground, gradient);
    if (brand !== "nightly") {
      const build = brand === "development" ? "debug" : "main";
      files.set(`${android}/${build}/res/drawable-nodpi/ic_launcher_background.png`, gradient);
      if (!androidOnly) {
        const icon = brand === "development" ? "AppIconDev" : "AppIcon";
        const assets = `${ios}/${icon}.icon/Assets`;
        files.set(`${assets}/background.svg`, Buffer.from(svg(backdrop, 1024)));
        files.set(`${assets}/chevrons.svg`, Buffer.from(svg(chevrons, 1024)));
      }
    }
    if (androidOnly) continue;

    const tile = svg(variants[brand] + rects.join("") + chevrons);
    const fullBleed = svg(backdrop + chevrons);
    files.set(output.ios, await png(fullBleed, 1024, true));
    files.set(output.macos, await macIcon(tile));
    files.set(output.linux, await png(tile, 1024));
    const sizes = await Promise.all(
      WINDOWS_ICON_SIZES.map(async (size) => ({
        size,
        contents: await png(tile, size),
      })),
    );
    files.set(output.windows, encodePngIco(sizes));
    files.set(output.web["favicon.ico"], encodePngIco(sizes.filter(({ size }) => size <= 48)));
    for (const { size, contents } of sizes) {
      if (size === 16) files.set(output.web["favicon-16x16.png"], contents);
      if (size === 32) files.set(output.web["favicon-32x32.png"], contents);
    }
    files.set(output.web["apple-touch-icon.png"], await png(fullBleed, 180, true));
    files.set(output.web["icon-192x192.png"], await png(tile, 192));
    files.set(output.web["icon-512x512.png"], await png(tile, 512));
  }

  if (!androidOnly) {
    for (const copy of DEVELOPMENT_PUBLIC_ICON_OVERRIDES) {
      files.set(copy.targetRelativePath, files.get(copy.sourceRelativePath)!);
    }
    files.set(
      "apps/docs/public/favicon.ico",
      files.get(BRAND_ASSET_PATHS.production.web["favicon.ico"])!,
    );
    files.set(
      "apps/docs/public/apple-touch-icon.png",
      files.get(BRAND_ASSET_PATHS.production.web["apple-touch-icon.png"])!,
    );
    files.set("apps/docs/public/logo.svg", Buffer.from(source));
    const template = Buffer.from(mark.replaceAll("currentColor", "#000000"));
    files.set(`${mobile}/widget/TeamLeadMark.svg`, template);
    for (const target of [ios, `${ios}Widgets`]) {
      files.set(`${target}/Assets.xcassets/TeamLeadMark.imageset/TeamLeadMark.svg`, template);
    }
  }
  return files;
}

// Keep only the vector lockup. The tagline uses a platform font and is too small at launch size.
async function renderSplash(source: string, background: string) {
  const lockup = source
    .replace(/<text\b.*?<\/text>/s, "")
    .replace("411 103", "411 76")
    .replace('height="206"', 'height="152"');
  const logo = await sharp(Buffer.from(lockup), { density: 144 }).resize(1152).png().toBuffer();
  return sharp({ create: { width: 1920, height: 1140, channels: 3, background } })
    .composite([{ input: logo, gravity: "centre" }])
    .png()
    .toBuffer();
}

export const exportBrandIcons = Effect.fn("exportBrandIcons")(function* (
  check: boolean,
  androidOnly = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "..");
  const source = yield* fs.readFileString(path.join(root, "assets/dusk/icon.svg"));
  const mark = yield* fs.readFileString(path.join(root, "assets/dusk/teamlead.svg"));
  const files = yield* Effect.tryPromise({
    try: () => renderIcons(source, mark, androidOnly),
    catch: (cause) => new IconRenderError({ cause }),
  });
  if (!androidOnly) {
    for (const scheme of ["light", "dark"] as const) {
      const lockup = yield* fs.readFileString(path.join(root, `assets/dusk/lockup-${scheme}.svg`));
      const background = scheme === "light" ? "#F5F6FB" : "#0D2145";
      const splash = yield* Effect.tryPromise({
        try: () => renderSplash(lockup, background),
        catch: (cause) => new IconRenderError({ cause }),
      });
      files.set(`${mobile}/splash/welcome-${scheme}.png`, splash);
    }
  }
  const stale = [];
  for (const [name, contents] of files) {
    const target = path.join(root, name);
    if ((yield* fs.exists(target)) && contents.equals(yield* fs.readFile(target))) continue;
    if (check) {
      stale.push(name);
    } else {
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFile(target, contents);
    }
  }
  if (stale.length) return yield* new StaleIcons({ files: stale });
  yield* Console.log(`${check ? "Verified" : "Exported"} ${files.size} TeamLead assets.`);
});

export const exportBrandIconsCommand = Command.make(
  "export-brand-icons",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Compare outputs without writing."),
    ),
    android: Flag.Boolean("android").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Only render Android artwork."),
    ),
  },
  ({ check, android }) => exportBrandIcons(check, android),
);

if (import.meta.main) {
  Command.run(exportBrandIconsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
