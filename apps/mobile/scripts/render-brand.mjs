// Renders the source images @capacitor/assets turns into every Android mipmap and iOS
// AppIcon / splash size. The only input is assets/mark.svg, a copy of the brand master
// (crossengin-website brand/master/mark.svg); this script never edits it.
//
// The master uses exactly two colours, ink #0F1B2D and accent #0E8A84 (the brand
// README's rule), so the dark variants are made the way the brand script makes them:
// swap ink for white and keep the accent.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, "..", "assets");

export const INK = "#0F1B2D";
export const PAPER = "#FFFFFF";

/** The mark redrawn for a dark background: ink becomes white, the accent stays. */
export function darkMark(svg) {
  if (!svg.includes(INK)) throw new Error(`mark.svg no longer uses the ink colour ${INK}`);
  return svg.split(INK).join(PAPER);
}

async function render(svg, size, markFraction, background, file) {
  const markSize = Math.round(size * markFraction);
  const base = sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: background ?? { r: 0, g: 0, b: 0, alpha: 0 },
    },
  });
  const layers = [];
  if (markSize > 0) {
    const mark = await sharp(Buffer.from(svg), { density: 2400 }).resize(markSize, markSize).png().toBuffer();
    layers.push({ input: mark, gravity: "centre" });
  }
  const out = await base.composite(layers).png().toBuffer();
  await writeFile(join(assets, file), out);
}

async function main() {
  await mkdir(assets, { recursive: true });
  const light = await readFile(join(assets, "mark.svg"), "utf8");
  const dark = darkMark(light);
  // Full icon (iOS, legacy Android): the mark on paper with a margin.
  await render(light, 1024, 0.72, PAPER, "icon-only.png");
  // Adaptive icon: the launcher masks to a circle or squircle and may zoom the
  // foreground, so the mark sits inside the central 66% safe zone.
  await render(light, 1024, 0.5, null, "icon-foreground.png");
  await render(light, 1024, 0, PAPER, "icon-background.png");
  // Splash: a small centred mark, light and dark.
  await render(light, 2732, 0.18, PAPER, "splash.png");
  await render(dark, 2732, 0.18, INK, "splash-dark.png");
  console.log("rendered icon-only, icon-foreground, icon-background, splash, splash-dark");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
