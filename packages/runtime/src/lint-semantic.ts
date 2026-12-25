/** Short labels can be valid when they anchor extraction to a moment in the scene. */
export const warnsShortStatePrompt = (prompt: string) =>
  prompt.length < 12 &&
  !/(unchanged|keep|same|保持|不变|未提及|没提)/iu.test(prompt) &&
  !/(结束时|之后的|当前|此刻的|at the end of|after this scene)/iu.test(prompt)
