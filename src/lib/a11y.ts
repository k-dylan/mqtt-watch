import type { KeyboardEvent } from "react";

/**
 * role="radiogroup" 的方向键支持：←/↑ 上一项，→/↓ 下一项（循环），移动焦点并触发点击。
 * 保持 role="radio" + aria-checked 语义；各单选组在容器上 onKeyDown 接入即可。
 */
export function handleRadioGroupKeyDown(event: KeyboardEvent<HTMLElement>): void {
  const { key } = event;
  if (key !== "ArrowRight" && key !== "ArrowDown" && key !== "ArrowLeft" && key !== "ArrowUp") {
    return;
  }
  const radios = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'),
  );
  if (radios.length === 0) return;
  const current = radios.indexOf(document.activeElement as HTMLElement);
  if (current < 0) return;
  const delta = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
  const next = radios[(current + delta + radios.length) % radios.length];
  event.preventDefault();
  next.focus();
  next.click();
}
