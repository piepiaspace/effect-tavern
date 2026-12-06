// stylelint over the client stylesheets (#324). Whitespace belongs to oxfmt; what is off below was tried on the whole
// tree and its findings read: each line says why it does not fit this cascade.
export default {
  extends: ["stylelint-config-standard", "stylelint-plugin-defensive-css/configs/strict"],
  plugins: ["stylelint-plugin-use-baseline", "stylelint-declaration-strict-value", "./stylelint-hover-geometry.js"],
  rules: {
    "tavern/no-hover-geometry": true,
    // oxfmt owns blank lines
    "rule-empty-line-before": null,
    "at-rule-empty-line-before": null,
    "comment-empty-line-before": null,
    "declaration-empty-line-before": null,
    "custom-property-empty-line-before": null,
    "import-notation": "string",
    // the reset in tokens.css sets it once for every box
    "property-disallowed-list": ["box-sizing"],
    // no autoprefixer: each -webkit- prefix is hand-placed for WebKit (iOS 17 WebView, WKWebView)
    "property-no-vendor-prefix": null,
    // nesting makes it compare unrelated subtrees (.popup-list .tick vs .meter.gauge .tick): 131 hits, none an override bug
    "no-descending-specificity": null,
    // every token is defined in tokens.css; a fallback would be a second copy of it
    "defensive-css/require-custom-property-fallback": null,
    // layers are assigned at the @import in app.css
    "defensive-css/require-at-layer": null,
    // semantic HTML is styled by element inside its owner (.manifest h1)
    "defensive-css/require-pure-selectors": null,
    // rows are one line by design and ellipsize; wrapping is decided per row
    "defensive-css/require-flex-wrap": null,
    // grids are two or three tracks placed by order; a name would label nothing
    "defensive-css/require-named-grid-lines": null,
    // hairlines and icon boxes are px by design
    "defensive-css/no-fixed-sizes": null,
    // gradients fill the whole box, repeat never shows
    "defensive-css/require-background-repeat": null,
    // macOS, iOS and Android draw overlay scrollbars
    "defensive-css/require-scrollbar-gutter": null,
    // chrome is unselectable on purpose; reading surfaces opt back in (#226)
    "defensive-css/no-user-select-none": null,
    "plugin/use-baseline": [
      true,
      {
        available: "newly",
        // progressive enhancement: where unsupported the box just behaves as before
        ignoreProperties: {
          "overscroll-behavior": ["/^.+$/"],
          "overscroll-behavior-x": ["/^.+$/"],
          resize: ["/^.+$/"],
          "interpolate-size": ["/^.+$/"],
          "transition-behavior": ["/^.+$/"],
          "user-select": ["/^.+$/"],
          "background-clip": ["text"],
        },
      },
    ],
    "scale-unlimited/declaration-strict-value": [
      ["/color$/", "fill", "stroke"],
      { ignoreValues: ["transparent", "currentcolor", "inherit", "none", "unset", "initial"] },
    ],
  },
  overrides: [
    {
      files: ["src/tokens.css"],
      rules: { "scale-unlimited/declaration-strict-value": null, "property-disallowed-list": null },
    },
  ],
}
