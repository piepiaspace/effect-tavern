import { t } from "./i18n.ts"

/** First focusable control in the shell: skips repeated chrome and moves focus straight to the active `<main>`. */
export const SkipLink = (props: { target: string }) => (
  <a
    class="skip-link"
    href={`#${props.target}`}
    onClick={(e) => {
      e.preventDefault()
      document.getElementById(props.target)?.focus()
    }}
  >
    {t("side.skipToContent")}
  </a>
)
