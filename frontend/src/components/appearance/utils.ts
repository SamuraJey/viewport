export function clampFocal(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}
