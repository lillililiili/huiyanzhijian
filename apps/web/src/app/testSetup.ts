(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = () => undefined;
// Existing multi-metric unit tests cover all 4 metrics; cfg01MetricScope.test.tsx covers default single-metric WIRE_GAP mode.
if (typeof process !== "undefined" && process.env && !("VITE_ENABLED_METRICS" in process.env)) {
  process.env.VITE_ENABLED_METRICS = "ALL";
}
