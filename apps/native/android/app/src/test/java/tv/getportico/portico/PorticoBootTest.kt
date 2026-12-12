package tv.getportico.portico

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PorticoBootTest {
  @Test fun reducedMotionHonorsAnimatorOrTransitionScaleOff() {
    assertFalse(PorticoBoot.isReducedMotion(1f, 1f))
    assertFalse(PorticoBoot.isReducedMotion(0.5f, 0.5f))
    assertTrue(PorticoBoot.isReducedMotion(0f, 1f))
    assertTrue(PorticoBoot.isReducedMotion(1f, 0f))
    assertTrue(PorticoBoot.isReducedMotion(0f, 0f))
  }
}
