import { mount } from "@cloudflare/nimbus-docs/client";
import { animate, bindTrigger } from "kubai-icons/runtime";
import { icons, type IconName } from "./icons";

// An icon outside a control stands still.
mount("[data-kubai]", (svg) => {
  const host = svg.closest("a, button");
  if (!host) return () => {};
  const icon = icons[svg.dataset.kubai as IconName];
  const motion = animate(svg, icon, { variant: "outline" });
  const unbind = bindTrigger(host, motion, icon);
  return () => {
    unbind();
    motion.destroy();
  };
});
