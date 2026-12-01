import assert from "node:assert/strict"
import { POINTER_FEEL, pressTransform, TOUCH_FEEL } from "../src/press.ts"
import { advanceSpring, type SpringState } from "../src/spring.ts"

// Underdamped spring (touch release): overshoots target before settling
{
  const s: SpringState = {
    value: 1.1,
    target: 1,
    velocity: 0,
    stiffness: TOUCH_FEEL.release[0],
    damping: TOUCH_FEEL.release[1],
  }
  let min = s.value
  for (let i = 0; i < 120; i++) {
    advanceSpring(s, 1 / 60)
    if (s.value < min) min = s.value
  }
  assert.ok(min < 1, `expected underdamped touch release to overshoot below 1, got min=${min}`)
  assert.ok(Math.abs(s.value - 1) < 1e-3, `expected spring to settle at 1, got ${s.value}`)
}

// Critically damped spring: approaches target without overshoot
{
  const stiffness = 400
  const damping = 2 * Math.sqrt(stiffness) // critical
  const s: SpringState = { value: 0, target: 1, velocity: 0, stiffness, damping }
  for (let i = 0; i < 120; i++) {
    advanceSpring(s, 1 / 60)
    assert.ok(s.value <= 1 + 1e-6, `critically damped spring overshot: ${s.value}`)
  }
  assert.ok(Math.abs(s.value - 1) < 1e-4)
}

// Overdamped spring: monotonically approaches target
{
  const s: SpringState = { value: 0, target: 1, velocity: 0, stiffness: 100, damping: 40 }
  let prev = s.value
  for (let i = 0; i < 180; i++) {
    advanceSpring(s, 1 / 60)
    assert.ok(s.value >= prev - 1e-9, `overdamped spring moved backwards: ${prev} -> ${s.value}`)
    assert.ok(s.value <= 1 + 1e-6)
    prev = s.value
  }
  assert.ok(Math.abs(s.value - 1) < 1e-3)
}

// Small buttons respect maxScale cap so dense toolbars never collide
{
  const [sx, sy, tx, ty] = pressTransform(24, 24, 0, 0, POINTER_FEEL, true)
  assert.equal(sx, POINTER_FEEL.maxScale)
  assert.equal(sy, POINTER_FEEL.maxScale)
  assert.equal(tx, 0)
  assert.equal(ty, 0)
}

// Horizontal drag stretches X, squashes Y, and pulls right
{
  const [sx, sy, tx, ty] = pressTransform(120, 32, 40, 0, POINTER_FEEL, true)
  assert.ok(sx > sy, `expected horizontal stretch sx=${sx} > sy=${sy}`)
  assert.ok(tx > 0 && tx < POINTER_FEEL.pull, `expected bounded right pull, got tx=${tx}`)
  assert.equal(ty, 0)
}

// Non-stretchable controls keep uniform scale and zero translation under drag
{
  const [sx, sy, tx, ty] = pressTransform(80, 28, 40, 20, POINTER_FEEL, false)
  assert.equal(sx, sy)
  assert.equal(tx, 0)
  assert.equal(ty, 0)
}

console.log("press ok")
