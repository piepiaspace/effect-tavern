import { eslintCompatPlugin } from "vite-plus/lint/plugins"

import { knownDesignToken } from "./rules/design-tokens.ts"
import { noEnvOutsideConfig } from "./rules/no-env-outside-config.ts"
import { noFixedSleepRule } from "./rules/no-fixed-sleep.ts"
import { noBareToolbarText } from "./rules/no-bare-toolbar-text.ts"
import { noRawHtmlControls } from "./rules/no-raw-html-controls.ts"

import { documentedIdAssertion, documentedDefect, noDie, noOrDie, noYieldInLoop } from "./rules/effect.ts"
import { noIdAssertion } from "./rules/no-id-assertion.ts"
import { noKeptTranslation } from "./rules/no-kept-translation.ts"
import { noRecordStringAny } from "./rules/no-record-string-any.ts"
import { noConstantPin, noSourceTextAssertions, noWeakOnlyAssertions } from "./rules/test-quality.ts"
import { noButtonGuidanceArrow, noHairlineDivider, noUiMono, noUiSlop } from "./rules/ui-craft.ts"

export default eslintCompatPlugin({
  meta: { name: "tavern" },
  rules: {
    "known-design-token": knownDesignToken,
    "no-env-outside-config": noEnvOutsideConfig,
    "no-fixed-sleep": noFixedSleepRule,
    "no-bare-toolbar-text": noBareToolbarText,
    "no-raw-html-controls": noRawHtmlControls,
    "documented-defect": documentedDefect,
    "no-effect-die": noDie,
    "no-effect-or-die": noOrDie,
    "no-yield-in-loop": noYieldInLoop,
    "documented-id-assertion": documentedIdAssertion,
    "no-id-assertion": noIdAssertion,
    "no-record-string-any": noRecordStringAny,
    "no-constant-pin": noConstantPin,
    "no-source-text-assertions": noSourceTextAssertions,
    "no-weak-only-assertions": noWeakOnlyAssertions,
    "no-ui-mono": noUiMono,
    "no-hairline-divider": noHairlineDivider,
    "no-button-guidance-arrow": noButtonGuidanceArrow,
    "no-ui-slop": noUiSlop,
    "no-kept-translation": noKeptTranslation,
  },
})
