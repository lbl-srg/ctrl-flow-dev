export function isInViewPort($el: HTMLElement): boolean {
  const bounding = $el.getBoundingClientRect();

  if (
    bounding.top >= 0 &&
    bounding.left >= 0 &&
    bounding.right <=
      (window.innerWidth || document.documentElement.clientWidth) &&
    bounding.bottom <=
      (window.innerHeight || document.documentElement.clientHeight)
  ) {
    return true;
  } else {
    return false;
  }
}

export function scrollToSelector(selector: string) {
  const $el = document.querySelector(selector);
  if ($el) $el.scrollIntoView({ behavior: "smooth" });
}

export function getAll(selector: string): HTMLElement[] {
  return Array.from(document.querySelectorAll(selector));
}

export function getPath($el: HTMLElement): string {
  const idStr = $el.getAttribute("id") || "";
  return idStr.split("-")[1];
}
