import { createToaster } from "@ui-sdk/solid/toast"

export const toaster = createToaster({ duration: 4000 })

export const notify = {
  info: (description: string): void => {
    toaster.info({ description })
  },
  error: (description: string): void => {
    toaster.error({ description, duration: 5000 })
  },
  dismiss: (): void => {
    toaster.dismiss()
  },
}
