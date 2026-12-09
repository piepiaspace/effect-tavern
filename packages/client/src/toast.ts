import { createToaster } from "@ui-sdk/solid/toast"

export const toaster = createToaster({ duration: 4000 })

export const notify = {
  info: (description: string): void => {
    toaster.dismiss()
    toaster.info({ description })
  },
  error: (description: string): void => {
    toaster.dismiss()
    toaster.error({ description, duration: 5000 })
  },
}
