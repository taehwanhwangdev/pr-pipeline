// 일부러 넣은 버그: 할인율을 퍼센트가 아니라 그대로 뺀다.
export function applyDiscount(price: number, percent: number): number {
  return price - percent;
}
