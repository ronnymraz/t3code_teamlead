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

import {
  BRAND_ASSET_PATHS,
  CHANNEL_BADGE_MIN_SIZE,
  DEVELOPMENT_PUBLIC_ICON_OVERRIDES,
  desktopIconSource,
  type WebAssetBrand,
} from "./lib/brand-assets.ts";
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

// Outlined caps keep the badges font-independent. Themed Android masks use the letter cutouts.
const badges = {
  development: {
    ink: "#093E4D",
    pill: "M47 90H81a13 13 0 0 1 0 26H47a13 13 0 0 1 0-26Z",
    letters: [
      "M44 95H49Q56 95 56 103T49 111H44ZM48 98.5V107.5H49Q52 107.5 52 103T49 98.5Z",
      "M58 95H69V98.5H62V101.25H68V104.75H62V107.5H69V111H58Z",
      "M70 95H74.3L77.5 106L80.7 95H85L79.8 111H75.2Z",
    ],
  },
  nightly: {
    ink: "#321643",
    pill: "M27 90H101a13 13 0 0 1 0 26H27a13 13 0 0 1 0-26Z",
    letters: [
      "M22 95H26L31 104V95H34.5V111H30.5L25.5 102V111H22Z",
      "M37 95H41V111H37Z",
      "M56 97L53.5 100Q52 98.4 50 98.4Q47 98.4 47 103T50 107.6H52.2V105H49.6V101.8H56V109.5Q53 111.3 50 111.3Q43 111.3 43 103T50 94.7Q54 94.7 56 97Z",
      "M58 95H62V101H67V95H71V111H67V105H62V111H58Z",
      "M72.5 95H85V98.6H80.75V111H76.75V98.6H72.5Z",
      "M86.5 95H90.5V107.4H97V111H86.5Z",
      "M94 95H98.5L101 101L103.5 95H108L103 105V111H99V105Z",
    ],
  },
};

function channelMark(brand: WebAssetBrand, chevrons: string, monochrome = false) {
  if (brand === "production") return chevrons;
  const { pill, letters, ink } = badges[brand];
  const backing = monochrome ? "" : `<path d="${pill}" fill="${ink}"/>`;
  return `<g transform="translate(16 0) scale(.75)">${chevrons}</g>${backing}<path d="${pill}${letters.join("")}" fill-rule="evenodd" fill="#FFFFFF"/>`;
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

  files.set(
    `${mobile}/android-notification-icon.png`,
    await sharp(Buffer.from(mark.replaceAll("currentColor", "white")), { density: 288 })
      .png()
      .toBuffer(),
  );
  for (const brand of ["production", "development", "nightly"] as const) {
    const output = BRAND_ASSET_PATHS[brand];
    const artwork = channelMark(brand, chevrons);
    const themed = channelMark(
      brand,
      chevrons.replace('stroke="#C4C8EF"', 'stroke="#FFFFFF" stroke-opacity=".58"'),
      true,
    );
    // Fit the tips and pill inside the 66dp safe circle on Android's 108dp canvas.
    const scale = brand === "production" ? 0.6 : 0.57;
    const adaptiveLayer = (body: string) =>
      png(
        svg(`<g transform="translate(64 64) scale(${scale}) translate(-64 -64)">${body}</g>`),
        432,
      );
    const foreground = await adaptiveLayer(artwork);
    const mono = await adaptiveLayer(themed);
    files.set(output.androidForeground, foreground);
    files.set(output.androidMonochrome, mono);
    const backdrop = variants[brand] + square;
    const gradient = await png(svg(backdrop), 432, true);
    files.set(output.androidBackground, gradient);
    if (brand !== "nightly") {
      const build = brand === "development" ? "debug" : "main";
      const drawable = `${android}/${build}/res/drawable-nodpi`;
      files.set(`${drawable}/ic_launcher_background.png`, gradient);
      files.set(`${drawable}/ic_launcher_foreground.png`, foreground);
      files.set(`${drawable}/ic_launcher_monochrome.png`, mono);
      if (!androidOnly) {
        const icon = brand === "development" ? "AppIconDev" : "AppIcon";
        const assets = `${ios}/${icon}.icon/Assets`;
        files.set(`${assets}/background.svg`, Buffer.from(svg(backdrop, 1024)));
        files.set(`${assets}/chevrons.svg`, Buffer.from(svg(artwork, 1024)));
      }
    }
    if (androidOnly) continue;

    const base = variants[brand] + rects.join("");
    const tile = svg(base + artwork);
    const plain = svg(base + chevrons);
    const simple = svg(`${base}<g transform="translate(-22 0)">${paths[1]}</g>`);
    const fullBleed = svg(backdrop + artwork);
    files.set(output.ios, await png(fullBleed, 1024, true));
    files.set(output.macos, await macIcon(tile));
    files.set(output.linux, await png(tile, 1024));
    for (const [size, image] of [
      [16, simple],
      [32, plain],
    ] as const) {
      files.set(
        desktopIconSource(output.macos, size),
        await sharp(await macIcon(image))
          .resize(size)
          .png()
          .toBuffer(),
      );
    }
    const sizes = await Promise.all(
      WINDOWS_ICON_SIZES.map(async (size) => ({
        size,
        contents: await png(
          size < 32 ? simple : size < CHANNEL_BADGE_MIN_SIZE ? plain : tile,
          size,
        ),
      })),
    );
    files.set(output.windows, encodePngIco(sizes));
    files.set(output.web["favicon.ico"], encodePngIco(sizes.filter(({ size }) => size <= 48)));
    for (const { size, contents } of sizes) {
      if (size >= 24 && size < CHANNEL_BADGE_MIN_SIZE)
        files.set(desktopIconSource(output.linux, size), contents);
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
