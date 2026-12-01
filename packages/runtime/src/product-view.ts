import type { Product, TableShape } from "./product.ts"
import { holds } from "./cond.ts"
type Row = Record<string, unknown>

/** A list the client offers above the input box, each item a next input the player may pick. */
export const composer = (p: Pick<Product, "surface">) => p.surface === "composer"

/** Rows a table shows and recalls, with their index in the stored array (the filter never renumbers). */
export const rows = (s: TableShape, v: unknown): Array<{ i: number; row: Row }> =>
  (v as Row[]).map((row, i) => ({ i, row })).filter(({ row }) => !s.filter || holds(s.filter, row))

/** Presentation names for explicit product roles. */
export const kindOf = (p: Pick<Product, "role">): "world" | "context" | "theater" =>
  p.role === "chronicle" ? "context" : p.role
