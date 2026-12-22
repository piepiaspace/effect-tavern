// The site's one icon set: Kubai Line (MIT), the same drawings as the app (packages/client/src/icons.tsx), whose own
// marks (icons-custom.json) are read from there. Icon.astro draws them at build time; icon.client.ts moves them.
import arrowDown from "kubai-icons/line/icons/arrow-down";
import arrowRight from "kubai-icons/line/icons/arrow-right";
import arrowUp from "kubai-icons/line/icons/arrow-up";
import arrowLeft from "kubai-icons/line/icons/arrow-left";
import brain from "kubai-icons/line/icons/brain";
import check from "kubai-icons/line/icons/check";
import chevronDown from "kubai-icons/line/icons/chevron-down";
import chevronRight from "kubai-icons/line/icons/chevron-right";
import circleAlert from "kubai-icons/line/icons/circle-alert";
import clock from "kubai-icons/line/icons/clock";
import copy from "kubai-icons/line/icons/copy";
import cornerDownLeft from "kubai-icons/line/icons/corner-down-left";
import fileText from "kubai-icons/line/icons/file-text";
import info from "kubai-icons/line/icons/info";
import lightbulb from "kubai-icons/line/icons/lightbulb";
import loader from "kubai-icons/line/icons/loader-circle";
import menu from "kubai-icons/line/icons/menu";
import moon from "kubai-icons/line/icons/moon";
import pkg from "kubai-icons/line/icons/package";
import pause from "kubai-icons/line/icons/pause";
import play from "kubai-icons/line/icons/play";
import plug from "kubai-icons/line/icons/plug";
import search from "kubai-icons/line/icons/search";
import sidebar from "kubai-icons/line/icons/sidebar";
import squarePen from "kubai-icons/line/icons/square-pen";
import sun from "kubai-icons/line/icons/sun";
import terminal from "kubai-icons/line/icons/terminal";
import triangleAlert from "kubai-icons/line/icons/triangle-alert";
import x from "kubai-icons/line/icons/x";
import { lineIconMarkup, type KubaiIconData } from "kubai-icons/runtime";
import custom from "../../../packages/client/src/icons-custom.json";

const own = (name: keyof typeof custom): KubaiIconData => {
  const line = custom[name] as unknown as NonNullable<KubaiIconData["line"]>;
  const data: KubaiIconData = { name, viewBox: "0 0 24 24", style: "line", line, markup: "", tap: false };
  return { ...data, markup: lineIconMarkup(data, { strokeWidth: 2, variant: "outline" }) };
};

export const icons = {
  "arrow-down": arrowDown,
  "arrow-left": arrowLeft,
  "arrow-right": arrowRight,
  "arrow-up": arrowUp,
  brain,
  check,
  "chevron-down": chevronDown,
  "chevron-right": chevronRight,
  "circle-alert": circleAlert,
  clock,
  copy,
  "corner-down-left": cornerDownLeft,
  "file-text": fileText,
  github: own("github"),
  info,
  lightbulb,
  loader,
  menu,
  moon,
  package: pkg,
  pause,
  play,
  plug,
  search,
  sidebar,
  "square-pen": squarePen,
  "story-fork": own("story-fork"),
  sun,
  "tavern-card": own("tavern-card"),
  terminal,
  "triangle-alert": triangleAlert,
  x,
} satisfies Record<string, KubaiIconData>;

export type IconName = keyof typeof icons;

let drawn = 0;
/** An icon's markup, its internal ids unique to this drawing. */
export const markupOf = (name: IconName) =>
  lineIconMarkup(icons[name], { variant: "outline" }).replaceAll("__K__", `k${drawn++}`);
