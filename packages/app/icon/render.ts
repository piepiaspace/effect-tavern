// bun icon/render.ts: the app's icons from the Arch Aperture V2-B mark, drawn by Chrome. One drawing: the arch as a door
// with its gold edge turned back, a contact shadow, and the light inside.
// - resources/icon.png: full-bleed light icon (arch 55% of the height)
// - icon/foreground.png: the Android adaptive icon, plate included and opaque over all 108dp, because MyGo's background
//   layer takes a flat color only; the middle 72dp is exactly icon.png
// - icon/AppIcon.icns: macOS rounded plate (824/1024 grid)
// - icon/icon-dark.png: the dark variant, for when MyGo can declare one
import { fileURLToPath, pathToFileURL } from "node:url"
import { $ } from "bun"

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url))
const chrome = Bun.env["CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

const ARCH_D =
  "M 0 1024 L 0 487.619 C 0 218.314 218.314 0 487.619 0 C 756.924 0 975.238 218.314 975.238 487.619 L 975.238 1024 L 780.19 1024 L 780.19 536.381 C 780.19 449.276 733.721 368.788 658.286 325.236 C 583.281 615.073 400.049 865.144 146.286 1024 L 0 1024 Z"
const CONE_D =
  "M 780.19 1024 L 780.19 536.381 C 780.19 449.276 733.721 368.788 658.286 325.236 C 583.281 615.073 400.049 865.144 146.286 1024 Z"
const SHADOW_D =
  "M 658.286 325.236 C 583.281 615.073 400.049 865.144 146.286 1024 L 266 1024 C 460 878 612 638 658.286 325.236 Z"
const FOLD_D =
  "M 658.286 325.236 C 583.281 615.073 400.049 865.144 146.286 1024 L 84 1024 C 336 858 530 612 658.286 325.236 Z"

type Stops = ReadonlyArray<readonly [offset: number, color: string, opacity?: number]>
type Theme = Record<"plate" | "door" | "shadow" | "arch" | "fold", Stops>

const light: Theme = {
  plate: [
    [0, "#ff8148"],
    [0.52, "#f1602f"],
    [1, "#dc4822"],
  ],
  door: [
    [0, "#c92d17"],
    [0.38, "#ea5f28"],
    [0.74, "#fb9a3a"],
    [1, "#ffc352"],
  ],
  shadow: [
    [0, "#b22111"],
    [1, "#ac2813"],
  ],
  arch: [
    [0, "#ffffff"],
    [1, "#fff7ea"],
  ],
  fold: [
    [0, "#ffe3a3"],
    [0.55, "#ffc86b"],
    [1, "#f48a34"],
  ],
}

const dark: Theme = {
  plate: [
    [0, "#27211e"],
    [0.55, "#191513"],
    [1, "#100d0c"],
  ],
  door: [
    [0, "#a82412"],
    [0.35, "#e25322"],
    [0.72, "#fa9635"],
    [1, "#ffd166"],
  ],
  shadow: [
    [0, "#5e1108", 0.95],
    [1, "#8c1e0e", 0.85],
  ],
  arch: [
    [0, "#f5efe8"],
    [1, "#e5d9cc"],
  ],
  fold: [
    [0, "#ffe29c"],
    [0.55, "#ffbd59"],
    [1, "#eb7c28"],
  ],
}

const gradient = (id: keyof Theme, [x1, y1, x2, y2]: readonly [number, number, number, number], stops: Stops) =>
  `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stops.map(([o, c, a = 1]) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${a}"/>`).join("")}</linearGradient>`

/** The icon is the 0..1024 square; the plate runs 256 past it on every side, which is Android's 108dp around 72dp. */
const icon = (t: Theme, viewBox = "0 0 1024 1024") =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="${viewBox}"><defs>${[
    gradient("plate", [200, 0, 824, 1024], t.plate),
    gradient("door", [460, 325, 460, 1024], t.door),
    gradient("shadow", [400, 325, 260, 1024], t.shadow),
    gradient("arch", [488, 0, 488, 1024], t.arch),
    gradient("fold", [640, 325, 110, 1024], t.fold),
  ].join(
    "",
  )}</defs><rect x="-256" y="-256" width="1536" height="1536" fill="url(#plate)"/><g transform="translate(243.8 219.1) scale(0.55)"><path d="${CONE_D}" fill="url(#door)"/><path d="${SHADOW_D}" fill="url(#shadow)"/><path d="${ARCH_D}" fill="url(#arch)" fill-rule="evenodd"/><path d="${FOLD_D}" fill="url(#fold)"/></g></svg>`

const draw = async (out: string, plate: string) => {
  const html = at("./.render.html")
  await Bun.write(
    html,
    `<body style="margin:0;width:1024px;height:1024px;display:grid;place-items:center">${plate}</body>`,
  )
  await $`${chrome} --headless --hide-scrollbars --force-device-scale-factor=1 --window-size=1024,1024 --default-background-color=00000000 --screenshot=${out} ${pathToFileURL(html).href}`.quiet()
  await $`rm ${html}`
}

// a background image, so the macOS plate's inset highlight is painted over it
const plate = (size: number, radius: number, svg: string, shadow = "none") =>
  `<div style="width:${size}px;height:${size}px;border-radius:${radius}px;background:url('data:image/svg+xml,${encodeURIComponent(svg)}') 0 0 / 100% 100%;box-shadow:${shadow}"></div>`

await draw(at("../resources/icon.png"), plate(1024, 0, icon(light)))
await draw(at("./foreground.png"), plate(1024, 0, icon(light, "-256 -256 1536 1536")))
await draw(at("./icon-dark.png"), plate(1024, 0, icon(dark)))

const mac = at("./.mac.png")
await draw(mac, plate(824, 185, icon(light), "0 10px 20px rgb(0 0 0 / 0.24), inset 0 1.5px 0 rgb(255 255 255 / 0.18)"))
const set = at("./.AppIcon.iconset")
await $`mkdir -p ${set}`
for (const s of [16, 32, 128, 256, 512]) {
  await $`sips -Z ${s} ${mac} --out ${set}/icon_${s}x${s}.png`.quiet()
  await $`sips -Z ${s * 2} ${mac} --out ${set}/icon_${s}x${s}@2x.png`.quiet()
}
await $`iconutil -c icns ${set} -o ${at("./AppIcon.icns")} && rm -r ${set} ${mac}`
